// Weekly backups kept in a private S3-compatible bucket (Railway Bucket).
//
// A weekly run: snapshot → verify against the live database → tar → upload → download it again and compare
// SHA-256 → write a ".verified.json" marker. Only after that marker exists are older copies pruned, keeping the
// newest KEEP verified ones. A failed run deletes nothing. Credentials come from the environment only and are
// never logged.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { backup, verify, checkFiles } from './backup.ts';
import { writeTar } from './tar.ts';

export const KEEP = Number(process.env.BACKUP_KEEP ?? 4);
// BACKUP_PREFIX is only for tests (a separate folder in the bucket); production copies live under weekly/.
const PREFIX = process.env.BACKUP_PREFIX ?? 'weekly/';
const WEEK_MS = 7 * 24 * 3600 * 1000;

export function storeConfigured() {
  return !!(process.env.BACKUP_BUCKET && process.env.BACKUP_S3_ENDPOINT && process.env.BACKUP_S3_ACCESS_KEY_ID && process.env.BACKUP_S3_SECRET_ACCESS_KEY);
}
let client: S3Client | undefined;
function s3() {
  if (!storeConfigured()) throw new Error('Backup bucket is not configured (BACKUP_BUCKET, BACKUP_S3_ENDPOINT, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY)');
  client ??= new S3Client({
    endpoint: process.env.BACKUP_S3_ENDPOINT, region: process.env.BACKUP_S3_REGION ?? 'auto', forcePathStyle: process.env.BACKUP_S3_PATH_STYLE === '1',
    credentials: { accessKeyId: process.env.BACKUP_S3_ACCESS_KEY_ID!, secretAccessKey: process.env.BACKUP_S3_SECRET_ACCESS_KEY! },
  });
  return client;
}
const Bucket = () => process.env.BACKUP_BUCKET!;

export type StoredBackup = { key: string; bytes: number; lastModified: string; verified: boolean; sha256?: string; summary?: unknown };

async function getText(Key: string) {
  const r = await s3().send(new GetObjectCommand({ Bucket: Bucket(), Key }));
  return await r.Body!.transformToString();
}

/** All stored weekly backups, newest first, with their verification markers. */
export async function listStored(): Promise<StoredBackup[]> {
  const objs: { Key?: string; Size?: number; LastModified?: Date }[] = [];
  let token: string | undefined;
  do {
    const r = await s3().send(new ListObjectsV2Command({ Bucket: Bucket(), Prefix: PREFIX, ContinuationToken: token }));
    objs.push(...(r.Contents ?? [])); token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  const markers = new Set(objs.map((o) => o.Key!).filter((k) => k.endsWith('.verified.json')));
  const out: StoredBackup[] = [];
  for (const o of objs.filter((x) => x.Key!.endsWith('.tar'))) {
    const verified = markers.has(`${o.Key}.verified.json`);
    const marker = verified ? JSON.parse(await getText(`${o.Key}.verified.json`)) : undefined;
    out.push({ key: o.Key!, bytes: o.Size ?? 0, lastModified: (o.LastModified ?? new Date(0)).toISOString(), verified, sha256: marker?.sha256, summary: marker?.summary });
  }
  return out.sort((a, b) => b.key.localeCompare(a.key));
}

export async function openStored(key: string) {
  if (!key.startsWith(PREFIX) || !key.endsWith('.tar')) throw new Error('Not a stored backup');
  if (key.includes('..')) throw new Error('Not a stored backup');
  const r = await s3().send(new GetObjectCommand({ Bucket: Bucket(), Key: key }));
  return { stream: r.Body as Readable, bytes: Number(r.ContentLength ?? 0) };
}

async function sha256OfStored(key: string) {
  const { stream } = await openStored(key);
  const h = crypto.createHash('sha256');
  for await (const chunk of stream) h.update(chunk as Buffer);
  return h.digest('hex');
}

export type WeeklyResult = { status: 'skipped' | 'created'; reason?: string; key?: string; sha256?: string; bytes?: number; pruned?: string[]; kept?: string[] };

/** Runs the weekly backup if the newest verified copy is older than a week (or force). */
export async function runWeeklyBackup(opts: { force?: boolean; log?: (m: string) => void } = {}): Promise<WeeklyResult> {
  const log = opts.log ?? console.log;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const before = await listStored();
  const newest = before.find((b) => b.verified);
  // A little under a week, so a weekly schedule never skips because of a few minutes' drift.
  if (!opts.force && newest && Date.now() - Date.parse(newest.lastModified) < WEEK_MS - 6 * 3600 * 1000)
    return { status: 'skipped', reason: `newest verified backup ${newest.key} is from ${newest.lastModified}` };

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-weekly-'));
  try {
    const dir = await backup(url, work);
    const errors = [...checkFiles(dir), ...(await verify(dir, url))];
    if (errors.length) throw new Error(`snapshot verification failed: ${errors.slice(0, 5).join('; ')}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const tar = `${dir}.tar`;
    await writeTar(dir, tar);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tar)).digest('hex');
    const bytes = fs.statSync(tar).size;
    const key = `${PREFIX}${path.basename(dir)}.tar`;
    await s3().send(new PutObjectCommand({ Bucket: Bucket(), Key: key, Body: fs.createReadStream(tar), ContentLength: bytes, ContentType: 'application/x-tar', Metadata: { sha256 } }));
    // Read it back from the bucket: only a copy that comes back byte-identical counts.
    const back = await sha256OfStored(key);
    if (back !== sha256) throw new Error(`uploaded copy differs (sha256 ${back} ≠ ${sha256}); nothing pruned`);
    const summary = { tables: manifest.tables.length, totalRows: manifest.totalRows, rawFiles: manifest.raw.files, sequences: manifest.sequences.length, constraints: manifest.constraints, createdAt: manifest.createdAt, serverVersion: manifest.serverVersion };
    await s3().send(new PutObjectCommand({ Bucket: Bucket(), Key: `${key}.verified.json`, Body: JSON.stringify({ sha256, bytes, verifiedAt: new Date().toISOString(), summary }, null, 2), ContentType: 'application/json' }));
    log(`[weekly-backup] stored and verified ${key} (${bytes} bytes, ${manifest.totalRows} rows)`);

    // Prune only now: keep the KEEP newest verified copies; remove older ones and failed (unverified) leftovers older than this one.
    const all = await listStored();
    const verified = all.filter((b) => b.verified);
    const keep = new Set(verified.slice(0, KEEP).map((b) => b.key));
    const drop = all.filter((b) => !keep.has(b.key) && b.key < key).map((b) => b.key);
    if (drop.length) {
      await s3().send(new DeleteObjectsCommand({ Bucket: Bucket(), Delete: { Objects: drop.flatMap((k) => [{ Key: k }, { Key: `${k}.verified.json` }]) } }));
      log(`[weekly-backup] pruned ${drop.length}: ${drop.join(', ')}`);
    }
    return { status: 'created', key, sha256, bytes, pruned: drop, kept: [...keep] };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
