// Retry / resume / duplicate-prevention / crash-recovery test against a THROW-AWAY database.
//   DATABASE_URL=<temp db> node --import tsx packages/importer/scripts/recovery-test.mts <match-capture.json>
// Refuses to run unless the database name contains "test".
import fs from 'node:fs';
import { getPool, closePool } from '@fa/db';
import { ingestRaw, claimJob, claimNextJob, processJob, recoverExpiredLeases } from '../src/pipeline.ts';
import { auditMatch } from '../src/audit.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const file = process.argv[2];
if (!file) throw new Error('usage: recovery-test.mts <match-capture.json>');
const capture = JSON.parse(fs.readFileSync(file, 'utf8'));
const payload = capture.payload ?? capture, meta = capture.meta ?? null;
const pool = getPool();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + JSON.stringify(detail)}`); if (!ok) failures++; };
const one = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];
const counts = async (matchSource: number) => one(`SELECT (SELECT count(*) FROM matches WHERE source_id=$1)::int AS matches,
    (SELECT count(*) FROM match_events e JOIN matches m ON m.id=e.match_id WHERE m.source_id=$1)::int AS events,
    (SELECT count(*) FROM player_match_stats s JOIN matches m ON m.id=s.match_id WHERE m.source_id=$1)::int AS player_stats,
    (SELECT count(*) FROM raw_match_data WHERE source_match_id=$1)::int AS raw`, [matchSource]);
const job = (id: number) => one('SELECT status, attempts, max_attempts, error, next_attempt_at, lease_expires_at FROM data_import_jobs WHERE id=$1', [id]);
const MID = Number(payload.matchId);

// 1. First import, then the identical capture again: one raw row, identical data.
const a = await ingestRaw({ payload, meta, captureMethod: 'test' });
await claimJob(a.jobId, 'w1'); const r1 = await processJob(a.jobId);
const c1 = await counts(MID);
const b = await ingestRaw({ payload, meta, captureMethod: 'test' });
await claimJob(b.jobId, 'w1'); await processJob(b.jobId);
const c2 = await counts(MID);
check('first import succeeds', r1.status === 'succeeded', { status: r1.status });
check('duplicate capture: same raw row, no duplicated data', b.duplicatePayload && b.rawId === a.rawId && JSON.stringify(c1) === JSON.stringify(c2), c2);
const au = await auditMatch(pool, MID);
check('audit PASS after re-import', au.verdict === 'PASS', au.verdict);

// 2. Two workers race for one queued job: exactly one gets it (FOR UPDATE SKIP LOCKED).
const q = await pool.query(`INSERT INTO data_import_jobs (job_type, source_match_id, raw_id, requested_by) VALUES ('reprocess',$1,$2,'test') RETURNING id`, [MID, a.rawId]);
const qid = Number(q.rows[0].id);
const [w1, w2] = await Promise.all([claimNextJob('race-1'), claimNextJob('race-2')]);
check('concurrent claim: exactly one worker gets the job', [w1, w2].filter((x) => x === qid).length === 1 && [w1, w2].filter((x) => x !== null).length === 1, { w1, w2 });

// 3. Worker dies mid-job: lease expires, job is requeued, another worker finishes it.
await pool.query(`UPDATE data_import_jobs SET lease_expires_at = now() - interval '1 second' WHERE id=$1`, [qid]);
const rec = await recoverExpiredLeases();
const afterRec = await job(qid);
check('expired lease: job back in the queue', rec.requeued === 1 && afterRec.status === 'queued' && /lease expired/.test(afterRec.error), { rec, status: afterRec.status });
const again = await claimNextJob('w2');
const r3 = again === qid ? await processJob(qid) : null;
const j3 = await job(qid);
check('recovered job completes on the next worker (attempt 2)', r3?.status === 'succeeded' && j3.attempts === 2, { status: j3.status, attempts: j3.attempts });
check('data unchanged after recovery', JSON.stringify(await counts(MID)) === JSON.stringify(c1));

// 4. Lease expires with no attempts left: job fails instead of looping forever.
const q4 = Number((await pool.query(`INSERT INTO data_import_jobs (job_type, source_match_id, raw_id, requested_by, status, attempts, max_attempts, started_at, lease_expires_at)
  VALUES ('reprocess',$1,$2,'test','running',3,3, now() - interval '20 minutes', now() - interval '1 minute') RETURNING id`, [MID, a.rawId])).rows[0].id);
await recoverExpiredLeases();
check('exhausted job fails after its last lease', (await job(q4)).status === 'failed');

// 5. A failing job is retried with backoff, and succeeds once the cause is fixed (resume).
// The failure: a raw row of this match whose payload cannot be normalized (matchCentreData missing its teams).
const unusable = await ingestRaw({ payload: { matchId: MID, matchCentreData: { note: 'unusable test payload' } } as never, meta, captureMethod: 'test' });
await pool.query(`UPDATE data_import_jobs SET status='cancelled' WHERE id=$1`, [unusable.jobId]);
const raw2 = Number((await pool.query(`INSERT INTO data_import_jobs (job_type, source_match_id, raw_id, requested_by) VALUES ('reprocess',$1,$2,'test') RETURNING id`, [MID, unusable.rawId])).rows[0].id);
await claimJob(raw2, 'w3'); const f1 = await processJob(raw2); const jf = await job(raw2);
const backoffSec = (new Date(jf.next_attempt_at).getTime() - Date.now()) / 1000;
check('failure is queued for retry with backoff', f1.status === 'queued' && jf.attempts === 1 && backoffSec > 30 && backoffSec <= 61, { status: f1.status, backoffSec: Math.round(backoffSec) });
await pool.query(`UPDATE data_import_jobs SET raw_id=$2, next_attempt_at=now() WHERE id=$1`, [raw2, a.rawId]); // the cause is fixed
const resumed = await claimNextJob('w3'); const f2 = resumed === raw2 ? await processJob(raw2) : null;
check('retry succeeds after the cause is fixed', f2?.status === 'succeeded', { resumed, status: f2?.status });

// 6. A job that keeps failing stops after max_attempts and marks nothing as imported.
const bad = Number((await pool.query(`INSERT INTO data_import_jobs (job_type, source_match_id, raw_id, requested_by, max_attempts) VALUES ('reprocess',$1,$2,'test', 2) RETURNING id`, [MID, unusable.rawId])).rows[0].id);
for (let i = 0; i < 2; i++) { await pool.query(`UPDATE data_import_jobs SET next_attempt_at=now() WHERE id=$1`, [bad]); await claimJob(bad, 'w4'); await processJob(bad); }
check('permanently failing job stops after max attempts', (await job(bad)).status === 'failed', await job(bad));
await pool.query(`UPDATE matches SET import_status='imported' WHERE source_id=$1`, [MID]); // undo the flag set by the test failure above

// 7. A crash inside the store transaction leaves nothing half-written.
const broken = JSON.parse(JSON.stringify(payload));
broken.matchId = 990000001;
broken.matchCentreData.events[1000].id = 'not-a-number'; // rejected by the database deep inside the store transaction
const bk = await ingestRaw({ payload: broken, meta, captureMethod: 'test' });
await claimJob(bk.jobId, 'w5'); const rb = await processJob(bk.jobId);
const cb = await counts(990000001);
check('failed import leaves no partial match data (raw kept)', rb.status !== 'succeeded' && cb.matches === 0 && cb.events === 0 && cb.raw === 1, { status: rb.status, ...cb });

await closePool();
console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
