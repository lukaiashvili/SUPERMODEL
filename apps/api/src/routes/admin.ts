// Administrative endpoints — every route requires `Authorization: Bearer <ADMIN_TOKEN>`.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool } from '@fa/db';
import { ingestRaw, queueReprocess, claimJob, processJob, seasonReport, auditMatch } from '@fa/importer';
import { isAdmin } from '../auth.ts';
import { captureTokenAdminRoutes } from './capture.ts';
import { backupAdminRoutes, storedBackupAdminRoutes } from './backups.ts';
import { vortexAdminRoutes } from './vortex.ts';
import { vortexPlayerAdminRoutes } from './vortex-player.ts';
import { kairosValueAdminRoutes } from './kairos-value.ts';
import { savedAdminRoutes } from './saved.ts';
import { oddsAdminRoutes } from './odds.ts';

export async function adminRoutes(app: FastifyInstance) {
  const db = getPool();
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    if (!isAdmin(req.headers.authorization)) return reply.status(401).send({ error: 'Admin token required' });
  });

  app.get('/check', async () => ({ ok: true }));
  await app.register(captureTokenAdminRoutes); // child plugin: inherits the admin auth hook above
  await app.register(backupAdminRoutes);
  await app.register(storedBackupAdminRoutes);
  await app.register(vortexAdminRoutes);
  await app.register(vortexPlayerAdminRoutes);
  await app.register(kairosValueAdminRoutes);
  await app.register(savedAdminRoutes);
  await app.register(oddsAdminRoutes);

  // Read-only end-to-end audit (SQL evidence + raw-source comparison) of one match.
  app.get('/audit/:sourceMatchId', async (req) => {
    const { sourceMatchId } = z.object({ sourceMatchId: z.coerce.number().int().positive() }).parse(req.params);
    return auditMatch(db, sourceMatchId);
  });

  app.get('/jobs', async (req) => {
    const q = z.object({ status: z.string().max(20).optional(), matchId: z.coerce.number().int().optional(),
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const p: unknown[] = [];
    const w: string[] = [];
    if (q.status) { p.push(q.status); w.push(`j.status=$${p.length}`); }
    if (q.matchId) { p.push(q.matchId); w.push(`j.source_match_id=$${p.length}`); }
    const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
    const total = (await db.query(`SELECT count(*)::int AS n FROM data_import_jobs j ${where}`, p)).rows[0].n;
    p.push(q.pageSize, (q.page - 1) * q.pageSize);
    const rows = (await db.query(`SELECT j.id, j.job_type, j.source_match_id, j.raw_id, j.status, j.attempts, j.max_attempts, j.started_at, j.finished_at,
        j.record_counts, j.error, j.log, j.requested_by, j.created_at, m.id AS match_id, ht.name AS home_team, at.name AS away_team
      FROM data_import_jobs j LEFT JOIN matches m ON m.source='whoscored' AND m.source_id=j.source_match_id
      LEFT JOIN teams ht ON ht.id=m.home_team_id LEFT JOIN teams at ON at.id=m.away_team_id
      ${where} ORDER BY j.id DESC LIMIT $${p.length - 1} OFFSET $${p.length}`, p)).rows;
    return { total, page: q.page, pageSize: q.pageSize, rows, report: await seasonReport(db) };
  });

  /** Receives a browser capture ({payload, meta}), stores raw, and processes it immediately. */
  app.post('/ingest', async (req, reply) => {
    const body = z.object({ payload: z.object({ matchId: z.coerce.number().int().positive() }).passthrough(), meta: z.record(z.unknown()).nullable().optional() })
      .parse(req.body);
    const { rawId, jobId, duplicatePayload } = await ingestRaw({ payload: body.payload as never, meta: (body.meta ?? null) as never, captureMethod: 'browser-capture', requestedBy: 'capture' });
    if (!(await claimJob(jobId, 'api'))) return reply.status(202).send({ rawId, jobId, status: 'queued' });
    const res = await processJob(jobId);
    return {
      rawId, jobId, duplicatePayload, status: res.status,
      ...('matchId' in res ? { matchId: res.matchId, completeness: res.completeness, counts: res.counts, checks: res.checks } : { error: res.error }),
    };
  });

  app.post('/matches/:sourceMatchId/reprocess', async (req) => {
    const { sourceMatchId } = z.object({ sourceMatchId: z.coerce.number().int().positive() }).parse(req.params);
    const jobId = await queueReprocess(sourceMatchId, 'admin');
    await claimJob(jobId, 'api');
    const res = await processJob(jobId);
    return { jobId, status: res.status, ...('matchId' in res ? { completeness: res.completeness, counts: res.counts } : { error: res.error }) };
  });

  app.post('/jobs/:id/retry', async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const r = await db.query(`UPDATE data_import_jobs SET status='queued', attempts=0, next_attempt_at=now(), error=NULL,
        log = log || jsonb_build_array(jsonb_build_object('at', now(), 'msg', 'manual retry')) WHERE id=$1 AND status IN ('failed','partial','cancelled') RETURNING id`, [id]);
    if (!r.rowCount) return reply.status(409).send({ error: 'Job is not in a retryable state' });
    await claimJob(id, 'api');
    const res = await processJob(id);
    return { jobId: id, status: res.status };
  });

  app.get('/raw/:sourceMatchId', async (req) => {
    const { sourceMatchId } = z.object({ sourceMatchId: z.coerce.number().int().positive() }).parse(req.params);
    const rows = (await db.query(`SELECT id, capture_method, captured_at, payload_bytes, payload_sha256, source_url, page_meta,
        jsonb_object_keys_count.keys FROM raw_match_data r,
        LATERAL (SELECT array_agg(k) AS keys FROM jsonb_object_keys(r.payload) k) jsonb_object_keys_count
      WHERE source='whoscored' AND source_match_id=$1 ORDER BY captured_at DESC`, [sourceMatchId])).rows;
    return { rows };
  });

  /** Download one raw payload exactly as stored. */
  app.get('/raw/:sourceMatchId/:rawId/download', async (req, reply) => {
    const { sourceMatchId, rawId } = z.object({ sourceMatchId: z.coerce.number().int(), rawId: z.coerce.number().int() }).parse(req.params);
    const r = (await db.query(`SELECT payload FROM raw_match_data WHERE id=$1 AND source_match_id=$2`, [rawId, sourceMatchId])).rows[0];
    if (!r) return reply.status(404).send({ error: 'Not found' });
    return reply.header('Content-Disposition', `attachment; filename="whoscored-${sourceMatchId}-raw-${rawId}.json"`).send(r.payload);
  });
}
