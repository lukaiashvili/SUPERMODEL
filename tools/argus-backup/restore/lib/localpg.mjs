// A PostgreSQL cluster of its own on 127.0.0.1, used for the restore test and for a real restore.
// Nothing here can reach another server: the address is fixed and the data folder must be new.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { SESSION_SQL, INVENTORY_SQL, parseInventory } from './inventory.mjs';

export const DB_NAME = 'argus', DB_USER = 'argus_local', HOST = '127.0.0.1';
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);

/** The bin folder of PostgreSQL 18 or newer, or null. ARGUS_PG_BIN overrides the search. */
export function findPgBin() {
  const roots = process.platform === 'win32' ? [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PostgreSQL')] : ['/usr/lib/postgresql'];
  const found = roots.flatMap((r) => (fs.existsSync(r) ? fs.readdirSync(r).filter((v) => Number(v) >= 18).sort((a, b) => Number(a) - Number(b)).map((v) => path.join(r, v, 'bin')) : []));
  return [process.env.ARGUS_PG_BIN, ...found].find((d) => d && fs.existsSync(path.join(d, exe('initdb')))) ?? null;
}

/** Runs a program and returns its stdout. input may be a string or a stream; the error carries the last stderr lines only. */
export async function run(file, args, { input, env, cwd, signal, ignoreOutput } = {}) {
  const c = spawn(file, args, { cwd, env: { ...process.env, ...env }, windowsHide: true, signal, stdio: [input === undefined ? 'ignore' : 'pipe', ignoreOutput ? 'ignore' : 'pipe', ignoreOutput ? 'ignore' : 'pipe'] });
  const out = []; let err = '';
  c.stdout?.on('data', (d) => out.push(d));
  c.stderr?.on('data', (d) => { err = (err + d).slice(-4000); });
  const closed = new Promise((res, rej) => { c.once('error', rej); c.once('close', res); });
  closed.catch(() => undefined);
  let inputError;
  if (typeof input === 'string') { c.stdin.on('error', () => undefined); c.stdin.end(input); }
  else if (input) await pipeline(input, c.stdin).catch((e) => { inputError = e; });
  const code = await closed;
  if (code !== 0) throw new Error(`${path.basename(file)} failed (${code}): ${err.trim().split('\n').slice(-4).join(' | ')}`);
  if (inputError) throw inputError;
  return Buffer.concat(out);
}

const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, HOST, () => { const { port } = s.address(); s.close(() => res(port)); }); });

/** Creates and starts a new cluster in dataDir. temporary: faster, for a copy that is deleted afterwards. */
export async function createCluster(bin, dataDir, { port, temporary = false, signal } = {}) {
  if (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length) throw new Error(`${dataDir} is not empty`);
  fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  const password = crypto.randomBytes(24).toString('hex');
  const pw = `${dataDir}.pw`;
  fs.writeFileSync(pw, password, { mode: 0o600 });
  try {
    await run(path.join(bin, exe('initdb')), ['-D', dataDir, '-U', DB_USER, '-E', 'UTF8', '--locale=C', '--auth=scram-sha-256', `--pwfile=${pw}`, ...(temporary ? ['--no-sync'] : [])], { signal });
  } finally { fs.rmSync(pw, { force: true }); }
  port ??= await freePort();
  fs.appendFileSync(path.join(dataDir, 'postgresql.conf'), [
    '', `listen_addresses = '${HOST}'`, `port = ${port}`, "unix_socket_directories = ''", "max_wal_size = '4GB'", "maintenance_work_mem = '256MB'",
    ...(temporary ? ['fsync = off', 'synchronous_commit = off', 'full_page_writes = off', 'autovacuum = off'] : []), ''].join('\n'));
  const cluster = { bin, dataDir, port, password };
  await startCluster(cluster);
  return cluster;
}

// pg_ctl's server inherits open pipes and would keep them open, so its output goes to a file instead.
export const startCluster = (c) => run(path.join(c.bin, exe('pg_ctl')), ['-D', c.dataDir, '-l', `${c.dataDir}.log`, '-w', '-t', '60', 'start'], { ignoreOutput: true });
export const stopCluster = (c) => run(path.join(c.bin, exe('pg_ctl')), ['-D', c.dataDir, '-m', 'fast', '-w', 'stop'], { ignoreOutput: true });

// PG* variables of the calling computer must never redirect a restore to another server.
const pgEnv = (c) => ({ PGHOST: HOST, PGHOSTADDR: HOST, PGPORT: String(c.port), PGUSER: DB_USER, PGPASSWORD: c.password, PGDATABASE: 'postgres', PGSERVICE: undefined, PGOPTIONS: undefined, PGSSLMODE: 'disable', PGCLIENTENCODING: 'UTF8' });
export const psql = (c, sql, { db = DB_NAME, signal } = {}) =>
  run(path.join(c.bin, exe('psql')), ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', HOST, '-p', String(c.port), '-U', DB_USER, '-d', db], { input: sql, env: pgEnv(c), signal }).then((b) => b.toString('utf8'));

/** Loads a pg_dump custom-format stream into a new database of this cluster. */
export async function loadDump(c, dump, { signal } = {}) {
  await psql(c, `CREATE DATABASE ${DB_NAME} ENCODING 'UTF8' TEMPLATE template0;`, { db: 'postgres', signal });
  await run(path.join(c.bin, exe('pg_restore')), ['--exit-on-error', '--no-owner', '--no-privileges', '-h', HOST, '-p', String(c.port), '-U', DB_USER, '-d', DB_NAME], { input: dump, env: pgEnv(c), signal });
}

export const inventory = async (c, { signal } = {}) => parseInventory(await psql(c, `${SESSION_SQL}\nBEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n${INVENTORY_SQL}\nCOMMIT;\n`, { signal }));
export const localUrl = (c) => `postgres://${DB_USER}:${c.password}@${HOST}:${c.port}/${DB_NAME}`;
