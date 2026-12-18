// Takes a backup inside the running service and downloads it to this computer.
//   ADMIN_TOKEN=… node scripts/railway-backup.mjs <baseUrl> <outDir>
// Prints no secrets: neither the admin token nor the single-use download link.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const [base, outDir] = process.argv.slice(2);
const admin = process.env.ADMIN_TOKEN;
if (!base || !outDir || !admin) { console.error('usage: ADMIN_TOKEN=… node scripts/railway-backup.mjs <baseUrl> <outDir>'); process.exit(2); }
const api = async (p, method = 'GET') => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${admin}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, body: method === 'POST' ? '{}' : undefined });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${p.replace(/\/download\/.*/, '/download/[redacted]')} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};

// --stored: download the newest verified weekly copy from the bucket instead of taking a new snapshot.
const stored = process.argv[4] === '--stored';
let job;
if (stored) {
  const list = await api('/api/admin/backups/stored');
  const newest = list.rows.find((r) => r.verified);
  if (!newest) throw new Error('no verified stored backup');
  console.log(`stored copies: ${list.rows.length} (keep ${list.keep}); newest verified ${newest.key}`);
  job = { id: null, status: 'ready', summary: { ...newest.summary, folder: newest.key.replace(/^weekly\//, '').replace(/\.tar$/, '') }, tarSha256: newest.sha256, storedKey: newest.key };
} else job = await api('/api/admin/backups', 'POST');
if (!stored) console.log(`backup ${job.id} started inside the service`);
while (job.status === 'running') { await new Promise((r) => setTimeout(r, 2000)); job = await api(`/api/admin/backups/${job.id}`); }
if (job.status !== 'ready') throw new Error(`backup ${job.status}: ${job.error}`);
console.log('ready:', JSON.stringify(job.summary));
const link = stored
  ? await (await fetch(base + '/api/admin/backups/stored/link', { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ key: job.storedKey }) })).json()
  : await api(`/api/admin/backups/${job.id}/link`, 'POST');
console.log(`single-use link created, expires ${link.expiresAt}`);

fs.mkdirSync(outDir, { recursive: true });
const tarPath = path.join(outDir, `${job.summary.folder}.tar`);
const r = await fetch(base + link.downloadPath);
if (!r.ok) throw new Error(`download failed: ${r.status}`);
await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(tarPath));
const got = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');
console.log(`downloaded ${fs.statSync(tarPath).size} bytes; SHA-256 ${got === job.tarSha256 ? 'matches' : 'DOES NOT MATCH'} the server's`);
if (got !== job.tarSha256) process.exit(1);

const reuse = await fetch(base + link.downloadPath);
console.log(`second use of the same link → ${reuse.status} ${reuse.status === 404 ? '(refused, as intended)' : '(UNEXPECTED)'}`);
if (!stored) { const after = await api(`/api/admin/backups/${job.id}`); console.log(`server copy after download: ${after.status}`); }
else console.log('bucket copy is kept (weekly retention manages it)');

const x = spawnSync('tar', ['-xf', tarPath, '-C', outDir], { encoding: 'utf8' });
if (x.status !== 0) throw new Error(`tar extract failed: ${x.stderr}`);
const folder = path.join(outDir, job.summary.folder);
console.log(`extracted to ${folder}`);
console.log(`BACKUP_DIR=${folder}`);
process.exit(reuse.status === 404 ? 0 : 1);
