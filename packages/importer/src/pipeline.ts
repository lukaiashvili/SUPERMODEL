// Import pipeline: raw payload -> raw_match_data (append-only) -> job -> normalize -> store -> validate.
import crypto from 'node:crypto';
import { getPool, withTransaction } from '@fa/db';
import { normalize } from './whoscored/normalize.ts';
import { storeMatch } from './store.ts';
import { validateMatch } from './validate.ts';
import type { CapturePayload, PageMeta } from './whoscored/types.ts';

export interface IngestInput { payload: CapturePayload; meta: PageMeta | null; captureMethod: string; requestedBy?: string; captureTokenId?: number | null }

/** Stores the raw payload (deduplicated by content hash) and queues a normalize job. */
export async function ingestRaw(input: IngestInput): Promise<{ rawId: number; jobId: number; duplicatePayload: boolean }> {
  const { payload, meta } = input;
  const matchId = Number(payload?.matchId);
  if (!Number.isInteger(matchId) || matchId <= 0) throw new Error('payload.matchId must be a positive integer');
  const text = JSON.stringify(payload);
  const sha = crypto.createHash('sha256').update(text).digest('hex');
  return withTransaction(async (c) => {
    const ins = await c.query(
      `INSERT INTO raw_match_data (source, source_match_id, source_url, capture_method, payload_sha256, payload_bytes, payload, page_meta, capture_token_id)
       VALUES ('whoscored',$1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8) ON CONFLICT (source, source_match_id, payload_sha256) DO NOTHING RETURNING id`,
      [matchId, meta?.url ?? null, input.captureMethod, sha, Buffer.byteLength(text), text, meta ? JSON.stringify(meta) : null, input.captureTokenId ?? null]);
    let rawId: number;
    let duplicatePayload = false;
    if (ins.rows.length) rawId = Number(ins.rows[0].id);
    else {
      duplicatePayload = true;
      rawId = Number((await c.query(`SELECT id FROM raw_match_data WHERE source='whoscored' AND source_match_id=$1 AND payload_sha256=$2`, [matchId, sha])).rows[0].id);
      // keep the freshest page meta if this identical payload is captured again
      if (meta) await c.query('UPDATE raw_match_data SET page_meta = COALESCE(page_meta, $2::jsonb) WHERE id=$1', [rawId, JSON.stringify(meta)]);
    }
    const job = await c.query(`INSERT INTO data_import_jobs (job_type, source_match_id, raw_id, requested_by, log) VALUES ('normalize',$1,$2,$3,$4::jsonb) RETURNING id`,
      [matchId, rawId, input.requestedBy ?? input.captureMethod, JSON.stringify([{ at: new Date().toISOString(), msg: `raw payload ${duplicatePayload ? 'already stored (identical)' : 'stored'} as #${rawId} (${Buffer.byteLength(text)} bytes)` }])]);
    return { rawId, jobId: Number(job.rows[0].id), duplicatePayload };
  });
}

/** Queue a reprocess of the latest raw payload of a match (no re-scrape needed). */
export async function queueReprocess(sourceMatchId: number, requestedBy: string): Promise<number> {
  const pool = getPool();
  const raw = await pool.query(`SELECT id FROM raw_match_data WHERE source='whoscored' AND source_match_id=$1 ORDER BY captured_at DESC, id DESC LIMIT 1`, [sourceMatchId]);
  if (!raw.rows.length) throw new Error(`No raw payload stored for match ${sourceMatchId} — capture it first`);
  const r = await pool.query(`INSERT INTO data_import_jobs (job_type, source_match_id, raw_id, requested_by) VALUES ('reprocess',$1,$2,$3) RETURNING id`,
    [sourceMatchId, raw.rows[0].id, requestedBy]);
  return Number(r.rows[0].id);
}

const appendLog = (msg: string) => JSON.stringify([{ at: new Date().toISOString(), msg }]);

/** Claim the next due job (safe with several workers: SKIP LOCKED). */
export async function claimNextJob(workerId: string): Promise<number | null> {
  const r = await getPool().query(
    `UPDATE data_import_jobs SET status='running', locked_by=$1, started_at=now(), attempts=attempts+1, log = log || $2::jsonb,
       lease_expires_at = now() + interval '600 seconds'
     WHERE id = (SELECT id FROM data_import_jobs WHERE status='queued' AND next_attempt_at <= now() ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id`, [workerId, appendLog(`claimed by ${workerId}`)]);
  return r.rows.length ? Number(r.rows[0].id) : null;
}

/** How long a claimed job may run before another worker may take it over (its process is presumed dead). */
export const JOB_LEASE_SECONDS = 10 * 60;

/** Mark a job as running directly (used when the API processes a fresh capture immediately). */

export async function claimJob(jobId: number, workerId: string): Promise<boolean> {
  const r = await getPool().query(`UPDATE data_import_jobs SET status='running', locked_by=$2, started_at=now(), attempts=attempts+1,
       lease_expires_at = now() + ($4 || ' seconds')::interval, log = log || $3::jsonb
     WHERE id=$1 AND status='queued' RETURNING id`, [jobId, workerId, appendLog(`claimed by ${workerId}`), String(JOB_LEASE_SECONDS)]);
  return r.rows.length > 0;
}

/** Jobs left 'running' by a process that died (lease ran out) go back to the queue, or fail when out of attempts. */
export async function recoverExpiredLeases(): Promise<{ requeued: number; failed: number }> {
  const r = await getPool().query(`UPDATE data_import_jobs SET
       status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
       finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END,
       error = 'lease expired: the worker stopped before finishing', locked_by = NULL, lease_expires_at = NULL,
       next_attempt_at = now(), log = log || $1::jsonb
     WHERE status='running' AND COALESCE(lease_expires_at, started_at + interval '15 minutes') < now() RETURNING status`, [appendLog('lease expired; recovered')]);
  return { requeued: r.rows.filter((x) => x.status === 'queued').length, failed: r.rows.filter((x) => x.status === 'failed').length };
}

export async function processJob(jobId: number) {
  const pool = getPool();
  const job = (await pool.query('SELECT * FROM data_import_jobs WHERE id=$1', [jobId])).rows[0];
  if (!job) throw new Error(`job ${jobId} not found`);
  try {
    const raw = (await pool.query('SELECT payload, page_meta FROM raw_match_data WHERE id=$1', [job.raw_id])).rows[0];
    if (!raw) throw new Error(`raw payload #${job.raw_id} missing`);
    const normalized = normalize(raw.payload, raw.page_meta);
    const result = await withTransaction(async (c) => {
      const stored = await storeMatch(c, normalized, Number(job.raw_id));
      const v = await validateMatch(c, stored.matchId, normalized, jobId);
      return { ...stored, ...v };
    });
    const status = result.importStatus === 'imported' ? 'succeeded' : result.importStatus === 'partial' ? 'partial' : 'failed';
    // Older queued retries for this match are superseded by this successful processing.
    await pool.query(`UPDATE data_import_jobs SET status='cancelled', finished_at=now(), log = log || $3::jsonb
      WHERE source_match_id=$1 AND id < $2 AND status='queued'`, [job.source_match_id, jobId, appendLog(`superseded by job #${jobId}`)]);
    await pool.query(`UPDATE data_import_jobs SET status=$2, finished_at=now(), record_counts=$3::jsonb, error=$4, log = log || $5::jsonb WHERE id=$1`,
      [jobId, status, JSON.stringify({ ...result.counts, completeness: result.completeness }),
        status === 'succeeded' ? null : result.checks.filter((c) => c.status === 'failed').map((c) => `${c.check_key}: ${c.message}`).join('\n'),
        appendLog(`normalized + stored match #${result.matchId}; completeness ${result.completeness}%; ${status}`)]);
    return { status, ...result };
  } catch (err) {
    const msg = (err as Error).message;
    const retry = job.attempts < job.max_attempts;
    await pool.query(`UPDATE data_import_jobs SET status=$2, finished_at=CASE WHEN $2='failed' THEN now() END, error=$3,
        next_attempt_at = now() + ($4 || ' seconds')::interval, log = log || $5::jsonb WHERE id=$1`,
      [jobId, retry ? 'queued' : 'failed', msg, String(30 * 2 ** job.attempts), appendLog(`error: ${msg}${retry ? ' — will retry' : ''}`)]);
    if (!retry) await pool.query(`UPDATE matches SET import_status='failed' WHERE source='whoscored' AND source_id=$1`, [job.source_match_id]);
    return { status: retry ? 'queued' : 'failed', error: msg };
  }
}
