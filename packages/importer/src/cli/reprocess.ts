// Re-normalize a match from its latest stored raw payload (no source access):
//   npm run reprocess -- 1983546
import { closePool } from '@fa/db';
import { queueReprocess, claimJob, processJob } from '../pipeline.ts';

const id = Number(process.argv[2]);
if (!Number.isInteger(id)) { console.error('usage: reprocess <whoscoredMatchId>'); process.exit(2); }
const jobId = await queueReprocess(id, 'cli');
await claimJob(jobId, 'cli');
const res = await processJob(jobId);
console.log(`job #${jobId}: ${res.status}`);
if ('counts' in res) console.log('match', res.matchId, 'completeness', res.completeness, JSON.stringify(res.counts));
else console.log('error:', res.error);
if ('checks' in res && res.checks) for (const c of res.checks) console.log(`  [${c.status.padEnd(13)}] ${c.check_key}: ${c.message}`);
await closePool();
