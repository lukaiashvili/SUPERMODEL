// Database backups made inside Railway, downloaded through a single-use, time-limited link.
//
//   POST /api/admin/backups            (admin) start a backup of this service's own database
//   GET  /api/admin/backups/:id        (admin) status; when ready it carries a download link
//   GET  /api/backups/download/:token  (link) streams the .tar once, then the link and the file are gone
//
// The database never gets a public address: the backup is taken here, over the private network.
// The link token is random, kept only as a SHA-256 in memory, expires after 30 minutes and works once.
// No connection string, password or token is ever logged or returned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { backup, verify, checkFiles } from '@fa/db/src/backup.ts';
import { writeTar } from '@fa/db/src/tar.ts';
import { listStored, openStored, storeConfigured } from '@fa/db/src/backup-store.ts';

const LINK_TTL_MS = 30 * 60 * 1000;
const workDir = path.join(os.tmpdir(), 'fa-backups');
type Job = {
  id: string; status: 'running' | 'ready' | 'failed' | 'downloaded' | 'expired'; startedAt: string; finishedAt?: string;
  error?: string; tarFile?: string; tarBytes?: number; tarSha256?: string; summary?: unknown;
  linkHash?: string; linkExpiresAt?: number; readyAt?: number;
  /** Set for a copy kept in the backup bucket: the link streams it from there and the bucket copy stays. */
  storedKey?: string;
};
const jobs = new Map<string, Job>();
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function discard(job: Job, status: Job['status']) {
  if (job.tarFile && !job.storedKey) fs.rmSync(job.tarFile, { force: true });
  job.tarFile = undefined; job.linkHash = undefined; job.status = status;
}
// An expired link loses its file; a ready backup nobody asked a link for is dropped after 2 hours.
const UNCLAIMED_MS = 2 * 3600 * 1000;
setInterval(() => {
  for (const j of jobs.values()) if (j.status === 'ready' && (j.linkExpiresAt ? j.linkExpiresAt < Date.now() : (j.readyAt ?? 0) + UNCLAIMED_MS < Date.now())) discard(j, 'expired');
}, 60_000).unref();

const publicView = (j: Job) => ({
  id: j.id, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt, error: j.error,
  tarBytes: j.tarBytes, tarSha256: j.tarSha256, summary: j.summary,
  linkExpiresAt: j.linkExpiresAt ? new Date(j.linkExpiresAt).toISOString() : undefined,
});

async function runBackup(job: Job) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  fs.mkdirSync(workDir, { recursive: true });
  const dir = await backup(url, workDir);
  // The snapshot must still match the live database it came from (it does unless rows changed meanwhile).
  const errors = [...checkFiles(dir), ...(await verify(dir, url))];
  if (errors.length) throw new Error(`Backup verification failed: ${errors.slice(0, 5).join('; ')}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const tarFile = `${dir}.tar`;
  await writeTar(dir, tarFile);
  fs.rmSync(dir, { recursive: true, force: true });
  job.tarFile = tarFile;
  job.tarBytes = fs.statSync(tarFile).size;
  job.tarSha256 = crypto.createHash('sha256').update(fs.readFileSync(tarFile)).digest('hex');
  job.summary = { folder: path.basename(dir), tables: manifest.tables.length, totalRows: manifest.totalRows, rawFiles: manifest.raw.files,
    sequences: manifest.sequences.length, constraints: manifest.constraints, serverVersion: manifest.serverVersion, createdAt: manifest.createdAt };
}

export async function backupAdminRoutes(app: FastifyInstance) {
  app.post('/backups', async (_req, reply) => {
    if ([...jobs.values()].some((j) => j.status === 'running')) return reply.status(409).send({ error: 'A backup is already running' });
    const job: Job = { id: crypto.randomUUID(), status: 'running', startedAt: new Date().toISOString() };
    jobs.set(job.id, job);
    runBackup(job)
      .then(() => { job.status = 'ready'; job.readyAt = Date.now(); job.finishedAt = new Date().toISOString(); })
      .catch((e) => { job.status = 'failed'; job.error = (e as Error).message.replace(/postgres(ql)?:\/\/\S+/gi, '[db url]'); job.finishedAt = new Date().toISOString(); app.log.error({ backup: job.id, err: job.error }, 'backup failed'); });
    return reply.status(202).send(publicView(job));
  });
  app.get('/backups/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const job = jobs.get(id);
    if (!job) return reply.status(404).send({ error: 'Unknown backup (backups are kept only until downloaded or the service restarts)' });
    return publicView(job);
  });
  // A fresh single-use link; asking again replaces the previous link.
  app.post('/backups/:id/link', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const job = jobs.get(id);
    if (!job || job.status !== 'ready') return reply.status(409).send({ error: 'Backup is not ready' });
    const token = crypto.randomBytes(32).toString('base64url');
    job.linkHash = sha256(token);
    job.linkExpiresAt = Date.now() + LINK_TTL_MS;
    return { downloadPath: `/api/backups/download/${token}`, expiresAt: new Date(job.linkExpiresAt).toISOString(), tarSha256: job.tarSha256, tarBytes: job.tarBytes };
  });
}

/** Weekly copies in the private bucket: list them, and get a single-use 30-minute link for one. */
export async function storedBackupAdminRoutes(app: FastifyInstance) {
  app.get('/backups/stored', async (_req, reply) => {
    if (!storeConfigured()) return reply.status(503).send({ error: 'Backup bucket is not configured' });
    return { keep: Number(process.env.BACKUP_KEEP ?? 4), rows: await listStored() };
  });
  app.post('/backups/stored/link', async (req, reply) => {
    if (!storeConfigured()) return reply.status(503).send({ error: 'Backup bucket is not configured' });
    const { key } = z.object({ key: z.string().regex(/^weekly\/[\w.-]+\.tar$/) }).parse(req.body);
    const stored = (await listStored()).find((b) => b.key === key);
    if (!stored?.verified) return reply.status(404).send({ error: 'No verified backup with that key' });
    const token = crypto.randomBytes(32).toString('base64url');
    const job: Job = { id: crypto.randomUUID(), status: 'ready', startedAt: new Date().toISOString(), storedKey: key, tarBytes: stored.bytes, tarSha256: stored.sha256,
      linkHash: sha256(token), linkExpiresAt: Date.now() + LINK_TTL_MS, summary: stored.summary };
    jobs.set(job.id, job);
    return { downloadPath: `/api/backups/download/${token}`, expiresAt: new Date(job.linkExpiresAt!).toISOString(), tarSha256: stored.sha256, tarBytes: stored.bytes, key };
  });
}

export async function backupDownloadRoutes(app: FastifyInstance) {
  app.get('/backups/download/:token', async (req, reply) => {
    const { token } = z.object({ token: z.string().min(20).max(100) }).parse(req.params);
    const h = sha256(token);
    const job = [...jobs.values()].find((j) => j.linkHash && crypto.timingSafeEqual(Buffer.from(j.linkHash), Buffer.from(h)));
    if (!job || job.status !== 'ready' || !(job.tarFile || job.storedKey) || (job.linkExpiresAt ?? 0) < Date.now()) return reply.status(404).send({ error: 'Link is invalid, expired or already used' });
    // Single use: the link is spent the moment the download starts.
    job.linkHash = undefined;
    const file = job.tarFile ?? job.storedKey!;
    const stream = job.storedKey ? (await openStored(job.storedKey)).stream : fs.createReadStream(file);
    stream.on('close', () => discard(job, 'downloaded'));
    return reply
      .header('Content-Type', 'application/x-tar')
      .header('Content-Length', String(job.tarBytes))
      .header('Content-Disposition', `attachment; filename="${path.basename(file)}"`)
      .header('X-Content-SHA256', job.tarSha256 ?? '')
      .header('Cache-Control', 'no-store')
      .send(stream);
  });
}
