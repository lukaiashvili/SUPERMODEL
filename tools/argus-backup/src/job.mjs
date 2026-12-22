// One full backup, start to finish: collect, encrypt, reopen and check, restore into an isolated PostgreSQL, publish.
// The final file name appears only when every step has passed. The password stays in this process's memory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { createArchive, openAndVerify, sha256Sums } from './zip.mjs';
import { openProductionDump, railwayStatus, serviceVariables } from './remote.mjs';
import { collectProject, checkBundle } from './project.mjs';
import { compareInventory, countInventory } from '../restore/lib/inventory.mjs';
import { findPgBin, createCluster, stopCluster, loadDump, inventory } from '../restore/lib/localpg.mjs';

const restoreDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'restore');
const FORMAT = 'argus-full-backup/1';
const ATTEMPTS = 2; // of the whole database step; a broken connection alone continues where it stopped
/** Share of the whole bar, in percent, at which each stage starts. */
export const STAGES = {
  prepare: [0, 'Checking Git, Railway and free space'],
  collect: [3, 'Collecting code, Git history, configuration and secrets'],
  database: [6, 'Downloading and encrypting the Production database'],
  finish: [76, 'Finishing the encrypted ZIP'],
  verify: [78, 'Reopening the ZIP and checking every checksum'],
  restore: [82, 'Restore test in an isolated local PostgreSQL'],
};

export const passwordProblem = (p) => {
  if (typeof p !== 'string' || p.length < 20) return 'Use at least 20 characters.';
  if (!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])$/.test(p)) return 'Use English letters, digits, spaces and symbols only: unzip programs read other letters differently.';
  if (new Set(p).size < 8) return 'Use more varied characters.';
  return null;
};

/** ARGUS_BACKUP_YYYY-MM-DD_vVERSION.zip; a second backup of the same day gets _2, so an earlier file is never replaced. */
export function backupName(dir, version, now = new Date()) {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  const base = `ARGUS_BACKUP_${day}_v${String(version).replace(/[^\w.-]/g, '')}`;
  for (let i = 1; ; i++) { const name = `${base}${i === 1 ? '' : `_${i}`}.zip`; if (!fs.existsSync(path.join(dir, name))) return name; }
}

const envText = (vars) => Object.entries(vars).map(([k, v]) => `${k}=${/^[\w./:@%+,-]*$/.test(v) ? v : JSON.stringify(v)}`).join('\n') + '\n';

/** Values that must never reach a message, whatever produced it. */
export function redactor(secrets) {
  const values = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 8))].sort((a, b) => b.length - a.length);
  return (m) => { let s = String(m).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@\S+/gi, '[address]'); for (const v of values) s = s.split(v).join('[secret]'); return s; };
}

/**
 * deps lets a test replace Production with a local database; report receives plain progress, never a secret.
 */
export async function runBackup({ cfg, password, signal, report, deps = {} }) {
  const d = { openProductionDump, railwayStatus, serviceVariables, collectProject, findPgBin, ...deps };
  const started = Date.now();
  const secrets = [password];
  const warnings = [];
  const stage = (name, extra = {}) => { signal.throwIfAborted(); report({ stage: name, label: STAGES[name][1], percent: STAGES[name][0], bytes: undefined, totalBytes: undefined, ...extra }); };
  const within = (name, next, share) => STAGES[name][0] + (STAGES[next][0] - STAGES[name][0]) * Math.min(share, 0.99);
  const partial = path.join(cfg.outputDir, `.argus-${process.pid}-${started}.partial`);
  const work = path.join(cfg.outputDir, `.argus-restore-test-${process.pid}-${started}`);
  let archive;
  try {
    stage('prepare');
    fs.mkdirSync(cfg.outputDir, { recursive: true });
    const free = Number((await fs.promises.statfs(cfg.outputDir)).bavail) * Number((await fs.promises.statfs(cfg.outputDir)).bsize);
    if (free < 6 * 1024 ** 3) throw new Error(`Only ${(free / 1024 ** 3).toFixed(1)} GB is free on the disk; the backup and its restore test need 6 GB.`);
    const railway = await d.railwayStatus(cfg, signal);
    const services = railway.services.edges.map((e) => e.node.name);
    if (!services.includes(cfg.postgresService)) throw new Error(`Railway project has no service named ${cfg.postgresService}`);

    stage('collect');
    const vars = {};
    for (const s of services) { vars[s] = await d.serviceVariables(cfg, s, signal); secrets.push(...Object.entries(vars[s]).filter(([k]) => !/^RAILWAY_|_(REGION|BUCKET|KEEP)$/.test(k)).map(([, v]) => v)); }
    const project = await d.collectProject(cfg, signal);
    warnings.push(...project.warnings);
    const deployed = [...new Set((JSON.stringify(railway).match(/"commitHash":"[0-9a-f]{40}/g) ?? []).map((m) => m.slice(14)))];

    // The contents before the database. Kept in memory, so a broken connection can start the archive over without collecting again.
    const fixed = [
      ...['RESTORE.md', 'ACCOUNTS.md', 'restore.cmd', 'restore.mjs', 'lib/inventory.mjs', 'lib/localpg.mjs'].map((f) => ({ path: f, body: fs.readFileSync(path.join(restoreDir, f)) })),
      ...project.files,
      ...Object.entries(vars).flatMap(([s, v]) => [{ path: `secrets/railway/${s}.json`, body: JSON.stringify(v, null, 2) }, { path: `secrets/railway/${s}.env.txt`, body: envText(v) }]),
      { path: 'config/railway-project.json', body: JSON.stringify(railway, null, 2) },
    ];

    let inv, dump, dumpBytes = 0;
    for (let attempt = 1; ; attempt++) {
      stage('database', { attempt, label: 'Reading the Production database (about a minute)' });
      try {
        archive = createArchive(partial, password);
        for (const f of fixed) await archive.add(f.path, f.body, { compress: f.compress });
        inv = undefined;
        let total = 0;
        dump = await d.openProductionDump(cfg, {
          onInventory: (i, size) => { inv = i; total = size; report({ label: STAGES.database[1] }); },
          onBytes: (b) => { dumpBytes = b; report({ bytes: b, totalBytes: total, percent: within('database', 'finish', b / total) }); },
        }, signal);
        await archive.add('database/argus.dump', dump, { compress: false });
        break;
      } catch (e) {
        dump?.destroy();
        await archive?.abort(); archive = undefined;
        if (signal.aborted || attempt >= ATTEMPTS || e.code === 'ENOSPC') throw e;
        warnings.push(`The database download was interrupted and started again (attempt ${attempt + 1} of ${ATTEMPTS}).`);
        await new Promise((r) => setTimeout(r, deps.retryDelayMs ?? 5000));
        signal.throwIfAborted();
      }
    }

    stage('finish');
    const applied = Object.keys(inv.migration ?? {});
    const missing = applied.filter((m) => !project.migrations.includes(m));
    if (missing.length) warnings.push(`Migrations applied in Production but not in main: ${missing.join(', ')}`);
    const manifest = {
      format: FORMAT, createdAt: new Date().toISOString(), version: project.version, git: { ...project.git, deployed },
      migrations: { applied, inRepository: project.migrations }, database: { ...inv.meta.server, ...countInventory(inv), dumpBytes },
      secrets: { railwayServices: Object.fromEntries(Object.entries(vars).map(([s, v]) => [s, Object.keys(v)])), localEnvFiles: project.envFiles },
      requires: { node: '>=22', postgresql: '>=18', git: 'any recent version' }, madeOn: { os: `${os.type()} ${os.release()}`, node: process.version }, warnings,
    };
    await archive.add('database/inventory.json', JSON.stringify(inv, null, 1));
    await archive.add('manifest.json', JSON.stringify(manifest, null, 2));
    await archive.add('SHA256SUMS', sha256Sums(archive.files));
    const closed = await archive.close();
    archive = undefined;

    stage('verify');
    const opened = await openAndVerify(partial, password, closed, (n, size) => report({ percent: within('verify', 'restore', n / size) }));

    stage('restore');
    let restoreTest = { status: 'skipped' };
    const bin = d.findPgBin();
    fs.mkdirSync(work, { recursive: true });
    await checkBundle(cfg, await opened.read('code/argus.bundle'), path.join(work, 'git'), project.git.main, signal);
    if (!bin) warnings.push('PostgreSQL 18 is not installed on this computer, so the restore test was skipped. All checksums were verified.');
    else {
      const cluster = await createCluster(bin, path.join(work, 'pg'), { temporary: true, signal });
      try {
        // The whole step takes minutes, so it says what it is doing: rows by bytes read, then indexes, then the comparison.
        let read = 0;
        const counted = opened.open('database/argus.dump').compose(new Transform({
          transform(c, _e, next) { read += c.length; report({ percent: 84 + 8 * Math.min(read / dumpBytes, 1), label: 'Restore test: loading every row into a temporary local PostgreSQL' }); next(null, c); },
          flush(next) { report({ percent: 92, label: 'Restore test: building indexes and checking constraints' }); next(); },
        }));
        await loadDump(cluster, counted, { signal });
        report({ percent: 95, label: 'Restore test: comparing every table with Production' });
        const errors = compareInventory(JSON.parse(await opened.read('database/inventory.json')), await inventory(cluster, { signal }));
        if (errors.length) throw new Error(`The restored database differs from Production: ${errors.slice(0, 5).join('; ')}`);
        restoreTest = { status: 'passed', ...countInventory(inv) };
      } finally { await stopCluster(cluster); }
    }

    signal.throwIfAborted();
    const name = backupName(cfg.outputDir, project.version);
    const file = path.join(cfg.outputDir, name);
    fs.renameSync(partial, file);
    // Explorer cannot open AES-256 ZIPs, so the way to open one lies next to it. It holds no secret.
    fs.copyFileSync(path.join(restoreDir, 'OPEN-BACKUP.cmd'), path.join(cfg.outputDir, 'OPEN-BACKUP.cmd'));
    return { name, path: file, bytes: fs.statSync(file).size, dumpBytes, filesInside: opened.files, commit: project.git.main, migrations: applied.length, restoreTest, warnings, seconds: Math.round((Date.now() - started) / 1000) };
  } catch (e) {
    await archive?.abort().catch(() => undefined);
    fs.rmSync(partial, { force: true });
    if (signal.aborted) throw Object.assign(new Error('Cancelled. Nothing was saved.'), { cancelled: true });
    throw new Error(redactor(secrets)(e.code === 'ENOSPC' ? 'The disk is full.' : e.message));
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

/**
 * Leftovers of a run that was killed (power cut, restart), including a restored copy of the database.
 * Only this tool's own dot-names. Call it only when no other copy of the helper is running.
 */
export async function cleanLeftovers(dir) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (!/^\.argus-(restore-test-\d+-\d{13}|\d+-\d{13}\.partial)$/.test(f)) continue;
    const dataDir = path.join(dir, f, 'pg'), bin = findPgBin();
    if (bin && fs.existsSync(path.join(dataDir, 'postmaster.pid'))) await stopCluster({ bin, dataDir }).catch(() => undefined);
    fs.rmSync(path.join(dir, f), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}