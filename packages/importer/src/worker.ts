// Import worker: processes queued jobs one at a time (sequential by design), with retry/backoff
// handled by pipeline.processJob. Runs forever; safe to run several instances (SKIP LOCKED).
import os from 'node:os';
import { closePool } from '@fa/db';
import { claimNextJob, processJob, recoverExpiredLeases } from './pipeline.ts';

const workerId = `${os.hostname()}:${process.pid}`;
const pollMs = Number(process.env.IMPORT_POLL_SECONDS ?? 10) * 1000;
let stopping = false;

async function recoverStale() {
  // Jobs whose lease ran out (their worker died) go back to the queue, or fail when out of attempts.
  const r = await recoverExpiredLeases();
  if (r.requeued || r.failed) console.log(`[worker] recovered expired leases: ${r.requeued} requeued, ${r.failed} failed`);
}

async function loop() {
  console.log(`[worker] ${workerId} started; polling every ${pollMs / 1000}s`);
  await recoverStale();
  while (!stopping) {
    const id = await claimNextJob(workerId).catch((e) => { console.error('[worker] claim failed', e.message); return null; });
    if (id === null) { await new Promise((r) => setTimeout(r, pollMs)); continue; }
    const t0 = Date.now();
    const res = await processJob(id);
    console.log(`[worker] job ${id} -> ${res.status} in ${Date.now() - t0}ms${'error' in res && res.error ? `: ${res.error}` : ''}`);
  }
  await closePool();
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { stopping = true; });
loop().catch((e) => { console.error(e); process.exit(1); });
