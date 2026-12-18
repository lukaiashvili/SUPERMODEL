// Import a captured payload from a JSON file (the same shape the browser capture POSTs):
//   npm run import:file -- path/to/capture.json
// File shape: { "payload": { matchId, matchCentreData, ... }, "meta": { url, breadcrumb, ... } }
import fs from 'node:fs';
import { closePool } from '@fa/db';
import { ingestRaw, claimJob, processJob } from '../pipeline.ts';

const file = process.argv[2];
if (!file) { console.error('usage: import-file <capture.json>'); process.exit(2); }
const body = JSON.parse(fs.readFileSync(file, 'utf8'));
const payload = body.payload ?? body;
const meta = body.meta ?? null;
const { rawId, jobId, duplicatePayload } = await ingestRaw({ payload, meta, captureMethod: 'file', requestedBy: 'cli' });
console.log(`raw #${rawId}${duplicatePayload ? ' (identical payload already stored)' : ''}, job #${jobId}`);
await claimJob(jobId, 'cli');
const res = await processJob(jobId);
console.log(JSON.stringify(res && { status: res.status, ...('counts' in res ? { matchId: res.matchId, counts: res.counts, completeness: res.completeness } : { error: res.error }) }, null, 2));
if ('checks' in res && res.checks) for (const c of res.checks) console.log(`  [${c.status.padEnd(13)}] ${c.check_key}: ${c.message}`);
await closePool();
