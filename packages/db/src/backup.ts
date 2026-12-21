// Logical backup, restore and verification for the Football Analytics database.
//
//   backup  <outDir>                      reads DATABASE_URL, writes <outDir>/fa-backup-<UTC stamp>/
//   restore <backupDir> <emptyTargetUrl>  builds the schema with the migrations, loads every table, compares
//   verify  <backupDir> <databaseUrl>     compares a live database with a backup manifest (read-only)
//
// A backup folder holds: manifest.json (row counts + order-independent content checksums per table),
// data/<table>.ndjson.gz (every row as a JSON array of Postgres text values; columns + types in the manifest), raw/<source match id>-<raw id>.json.gz (each raw payload on its own),
// migrations/*.sql, and SHA256SUMS for every file. Nothing here writes to the source database, and
// restore refuses a target that already has tables, so it can never overwrite an existing database.
// pg_dump is not needed (it is not installed here); the format is plain JSON so it stays readable without Postgres.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../migrations');
const FORMAT = 'fa-logical-backup/2';

type TableInfo = { table: string; columns: Column[]; rows: number; contentMd5: string; file: string; sha256: string; bytes: number };
type Manifest = {
  format: string; createdAt: string; database: string; serverVersion: string; migrations: string[];
  tables: TableInfo[]; raw: { files: number; bytes: number }; totalRows: number;
  sequences: SeqInfo[]; constraints: Record<string, number>;
};
type SeqInfo = { name: string; lastValue: string; isCalled: boolean };

/** Every sequence of the public schema with its exact state (restored as is, not recomputed). */
async function sequenceState(c: pg.Client): Promise<SeqInfo[]> {
  const names = (await c.query(`SELECT sequencename FROM pg_sequences WHERE schemaname='public' ORDER BY 1`)).rows.map((r) => r.sequencename as string);
  const out: SeqInfo[] = [];
  for (const name of names) {
    const r = (await c.query(`SELECT last_value::text AS v, is_called FROM public.${ident(name)}`)).rows[0];
    out.push({ name, lastValue: r.v, isCalled: r.is_called });
  }
  return out;
}

/** Counts of tables, constraints by kind and indexes: a restored schema must have exactly the same.
 * NOT NULL entries (contype 'n', Postgres 18+) are left out so a backup compares across server versions. */
async function constraintCounts(c: pg.Client): Promise<Record<string, number>> {
  const kinds: Record<string, string> = { f: 'foreignKeys', p: 'primaryKeys', u: 'unique', c: 'checks', x: 'exclusion', t: 'constraintTriggers' };
  const out: Record<string, number> = {};
  for (const r of (await c.query(`SELECT contype, count(*)::int AS n FROM pg_constraint k JOIN pg_namespace n ON n.oid=k.connamespace WHERE n.nspname='public' AND contype <> 'n' GROUP BY 1`)).rows)
    out[kinds[r.contype as string] ?? r.contype] = r.n;
  out.indexes = Number((await c.query(`SELECT count(*) FROM pg_indexes WHERE schemaname='public'`)).rows[0].count);
  out.tables = Number((await c.query(`SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'`)).rows[0].count);
  return out;
}

const sha256File = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
/** Database name only: the connection string (host, password) never goes into a backup. */
const dbName = (url: string) => { try { return new URL(url).pathname.replace(/^\//, '') || '?'; } catch { return '?'; } };

export type Column = { name: string; type: string };
/** Stored columns of a table in order, with their exact types (generated columns are recomputed, not stored). */
export async function tableColumns(c: pg.Client, table: string): Promise<Column[]> {
  return (await c.query(`SELECT attname AS name, format_type(atttypid, atttypmod) AS type FROM pg_attribute
    WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`, [`public.${ident(table)}`])).rows;
}
/** How every row is written: a JSON array of each column's PostgreSQL text form, JSON null only for SQL NULL.
 * The text form is Postgres's own exact representation (what pg_dump uses), so numeric, float NaN/Infinity,
 * timestamps, bytea, arrays and a JSONB value of JSON null all come back unchanged. */
export const exportRowsSql = (table: string, cols: Column[]) =>
  `SELECT to_json(ARRAY[${cols.map((c) => `${ident(c.name)}::text`).join(', ')}]::text[])::text AS j FROM ${ident(table)}`;
/** How rows are read back: each text value goes through its column type's own input function. */
export async function insertJsonRows(c: pg.Client, table: string, cols: Column[], lines: string[]) {
  if (!lines.length) return;
  await c.query(`INSERT INTO ${ident(table)} (${cols.map((x) => ident(x.name)).join(', ')}) OVERRIDING SYSTEM VALUE
    SELECT ${cols.map((x, i) => `(e->>${i})::${x.type}`).join(', ')} FROM jsonb_array_elements($1::jsonb) e`, [`[${lines.join(',')}]`]);
}

export async function connect(url: string) {
  const c = new pg.Client({ connectionString: url, ssl: /sslmode=require/.test(url) ? { rejectUnauthorized: false } : undefined });
  await c.connect();
  await c.query(`SET TimeZone='UTC'; SET DateStyle='ISO, YMD'; SET extra_float_digits=3`);
  return c;
}

/** Base tables of the public schema, parents before children (foreign-key order). */
async function tablesInFkOrder(c: pg.Client): Promise<string[]> {
  const tables = (await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1`)).rows.map((r) => r.table_name as string);
  const deps = (await c.query(`SELECT tc.table_name AS child, ccu.table_name AS parent FROM information_schema.table_constraints tc
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type='FOREIGN KEY' AND tc.table_schema='public'`)).rows as { child: string; parent: string }[];
  const out: string[] = [], seen = new Set<string>();
  const visit = (t: string, stack: Set<string>) => {
    if (seen.has(t) || stack.has(t)) return;
    stack.add(t);
    for (const d of deps) if (d.child === t && d.parent !== t) visit(d.parent, stack);
    seen.add(t); out.push(t);
  };
  for (const t of tables) visit(t, new Set());
  return out;
}

/** Row count and a checksum that does not depend on row order, physical layout or database encoding.
 * The row alias is deliberately unusual: a column with the same name as the alias would be hashed instead of the row. */
async function tableFingerprint(c: pg.Client, table: string) {
  const r = await c.query(`SELECT count(*)::bigint AS n, coalesce(md5(string_agg(h, ',' ORDER BY h)), '') AS md5
    FROM (SELECT md5(convert_to(_fa_row::text, 'UTF8')) AS h FROM ${ident(table)} _fa_row) x`);
  return { rows: Number(r.rows[0].n), contentMd5: r.rows[0].md5 as string };
}

async function writeGzLines(file: string, produce: (write: (line: string) => Promise<void>) => Promise<void>) {
  const gz = zlib.createGzip({ level: 6 });
  const out = fs.createWriteStream(file);
  gz.pipe(out);
  const write = (line: string) => new Promise<void>((res) => { if (gz.write(line + '\n')) res(); else gz.once('drain', res); });
  await produce(write);
  await new Promise<void>((res, rej) => { out.on('finish', res); out.on('error', rej); gz.end(); });
}

export async function backup(url: string, outRoot: string) {
  const c = await connect(url);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(outRoot, `fa-backup-${stamp}`);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'raw'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });
  try {
    // One REPEATABLE READ snapshot: every table and checksum describes the same moment.
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const tables = await tablesInFkOrder(c);
    const infos: TableInfo[] = [];
    for (const table of tables) {
      const fp = await tableFingerprint(c, table);
      const columns = await tableColumns(c, table);
      const file = `data/${table}.ndjson.gz`;
      await writeGzLines(path.join(dir, file), async (write) => {
        await c.query(`DECLARE cur NO SCROLL CURSOR FOR ${exportRowsSql(table, columns)}`);
        for (;;) {
          const rows = (await c.query('FETCH 2000 FROM cur')).rows;
          if (!rows.length) break;
          for (const r of rows) await write(r.j);
        }
        await c.query('CLOSE cur');
      });
      const st = fs.statSync(path.join(dir, file));
      infos.push({ table, ...fp, columns, file, sha256: sha256File(path.join(dir, file)), bytes: st.size });
      console.log(`[backup] ${table}: ${fp.rows} rows`);
    }
    // Each raw source payload also as its own file, exactly as stored.
    let rawFiles = 0, rawBytes = 0;
    if (tables.includes('raw_match_data')) {
      await c.query(`DECLARE rawcur NO SCROLL CURSOR FOR SELECT id, source, source_match_id, payload::text AS p FROM raw_match_data ORDER BY id`);
      for (;;) {
        const rows = (await c.query('FETCH 50 FROM rawcur')).rows;
        if (!rows.length) break;
        for (const r of rows) {
          const f = path.join(dir, 'raw', `${r.source}-${r.source_match_id}-raw${r.id}.json.gz`);
          fs.writeFileSync(f, zlib.gzipSync(r.p));
          rawFiles++; rawBytes += fs.statSync(f).size;
        }
      }
      await c.query('CLOSE rawcur');
    }
    const migrations = tables.includes('schema_migrations')
      ? (await c.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name as string) : [];
    const serverVersion = (await c.query('SHOW server_version')).rows[0].server_version as string;
    const sequences = await sequenceState(c);
    const constraints = await constraintCounts(c);
    await c.query('COMMIT');
    for (const f of fs.readdirSync(migrationsDir)) fs.copyFileSync(path.join(migrationsDir, f), path.join(dir, 'migrations', f));
    const manifest: Manifest = {
      format: FORMAT, createdAt: new Date().toISOString(), database: dbName(url), serverVersion, migrations,
      tables: infos, raw: { files: rawFiles, bytes: rawBytes }, totalRows: infos.reduce((s, t) => s + t.rows, 0), sequences, constraints,
    };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    // SHA256SUMS over every file, manifest included.
    const files: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(dir);
    fs.writeFileSync(path.join(dir, 'SHA256SUMS'), files.sort().map((f) => `${sha256File(f)}  ${path.relative(dir, f).replace(/\\/g, '/')}`).join('\n') + '\n');
    console.log(`[backup] done: ${dir} (${infos.length} tables, ${manifest.totalRows} rows, ${rawFiles} raw files)`);
    return dir;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}

/** Checks every file against SHA256SUMS. */
export function checkFiles(dir: string): string[] {
  const errors: string[] = [];
  for (const line of fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const [hash, rel] = line.split(/\s{2}/);
    const f = path.join(dir, rel);
    if (!fs.existsSync(f)) errors.push(`missing file ${rel}`);
    else if (sha256File(f) !== hash) errors.push(`checksum mismatch ${rel}`);
  }
  return errors;
}

/** Compares a database with a backup manifest: same tables, same row counts, same content checksums. Read-only. */
export async function verify(dir: string, url: string) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const c = await connect(url);
  const errors: string[] = [];
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const live = new Set(await tablesInFkOrder(c));
    for (const t of manifest.tables) {
      if (!live.has(t.table)) { errors.push(`${t.table}: missing`); continue; }
      const fp = await tableFingerprint(c, t.table);
      if (fp.rows !== t.rows) errors.push(`${t.table}: rows ${fp.rows} ≠ backup ${t.rows}`);
      else if (fp.contentMd5 !== t.contentMd5) errors.push(`${t.table}: content differs`);
    }
    for (const t of live) if (!manifest.tables.some((m) => m.table === t)) errors.push(`${t}: not in backup`);
    const seqs = new Map((await sequenceState(c)).map((s) => [s.name, s]));
    for (const s of manifest.sequences ?? []) {
      const l = seqs.get(s.name);
      if (!l) errors.push(`sequence ${s.name}: missing`);
      else if (l.lastValue !== s.lastValue || l.isCalled !== s.isCalled) errors.push(`sequence ${s.name}: ${l.lastValue}/${l.isCalled} ≠ backup ${s.lastValue}/${s.isCalled}`);
    }
    const cons = await constraintCounts(c);
    for (const [k, v] of Object.entries(manifest.constraints ?? {})) if ((cons[k] ?? 0) !== v) errors.push(`${k}: ${cons[k] ?? 0} ≠ backup ${v}`);
    // Constraints added NOT VALID would not have been checked against the restored rows.
    const notValid = Number((await c.query(`SELECT count(*) FROM pg_constraint k JOIN pg_namespace n ON n.oid=k.connamespace WHERE n.nspname='public' AND NOT k.convalidated`)).rows[0].count);
    if (notValid) errors.push(`${notValid} constraints are not validated`);
    // Guards such as append-only and no-leakage must be active again after a restore.
    const disabled = Number((await c.query(`SELECT count(*) FROM pg_trigger tg JOIN pg_class k ON k.oid=tg.tgrelid JOIN pg_namespace n ON n.oid=k.relnamespace
      WHERE n.nspname='public' AND NOT tg.tgisinternal AND tg.tgenabled = 'D'`)).rows[0].count);
    if (disabled) errors.push(`${disabled} triggers are disabled`);
    await c.query('COMMIT');
  } finally { await c.end(); }
  return errors;
}

export async function restore(dir: string, targetUrl: string) {
  const fileErrors = checkFiles(dir);
  if (fileErrors.length) throw new Error(`Backup files damaged: ${fileErrors.join('; ')}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  if (manifest.format !== FORMAT) throw new Error(`Unknown backup format ${manifest.format}`);
  const c = await connect(targetUrl);
  try {
    const existing = Number((await c.query(`SELECT count(*) FROM information_schema.tables WHERE table_schema='public'`)).rows[0].count);
    if (existing > 0) throw new Error(`Target database ${dbName(targetUrl)} already has ${existing} tables; restore only goes into an empty database.`);
    // Production is UTF8; a target with another encoding would reject or alter characters (names, Georgian text).
    const enc = (await c.query('SHOW server_encoding')).rows[0].server_encoding;
    if (enc !== 'UTF8') throw new Error(`Target database encoding is ${enc}; restore needs UTF8.`);
  } finally { await c.end(); }

  // Schema from the backup's own migration files (same as production), via the normal migrator.
  const mig = spawnSync(process.execPath, ['--import', 'tsx', path.join(here, 'migrate.ts')], {
    env: { ...process.env, DATABASE_URL: targetUrl, FA_MIGRATIONS_DIR: path.join(dir, 'migrations') }, stdio: 'inherit',
  });
  if (mig.status !== 0) throw new Error('Migrations failed on the restore target');

  const t = await connect(targetUrl);
  try {
    await t.query('BEGIN');
    // Rows go back exactly as they were: user triggers (append-only and leakage guards, which judge new rows) are
    // paused while the tables are emptied (some also forbid TRUNCATE) and loaded. Foreign keys are not user triggers and stay enforced.
    for (const x of manifest.tables) await t.query(`ALTER TABLE ${ident(x.table)} DISABLE TRIGGER USER`);
    // Migrations seed some rows; the backup is the truth, so this fresh target is emptied and loaded from it.
    await t.query(`TRUNCATE ${manifest.tables.map((x) => ident(x.table)).join(', ')} RESTART IDENTITY CASCADE`);
    for (const info of manifest.tables) {
      const lines = readline.createInterface({ input: fs.createReadStream(path.join(dir, info.file)).pipe(zlib.createGunzip()), crlfDelay: Infinity });
      let batch: string[] = [], n = 0;
      const flush = async () => {
        if (!batch.length) return;
        await insertJsonRows(t, info.table, info.columns, batch);
        n += batch.length; batch = [];
      };
      for await (const line of lines) { if (line) { batch.push(line); if (batch.length >= 1000) await flush(); } }
      await flush();
      console.log(`[restore] ${info.table}: ${n} rows`);
    }
    for (const x of manifest.tables) await t.query(`ALTER TABLE ${ident(x.table)} ENABLE TRIGGER USER`);
    // Sequences get exactly the state they had in the snapshot (which can be above max(id) after rollbacks).
    for (const s of manifest.sequences) await t.query(`SELECT setval($1, $2::bigint, $3)`, [`public.${ident(s.name)}`, s.lastValue, s.isCalled]);
    await t.query('COMMIT');
  } catch (e) {
    await t.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { await t.end(); }
  return verify(dir, targetUrl);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, a, b] = process.argv.slice(2);
  const run = async () => {
    if (cmd === 'backup' && a) {
      if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
      const dir = await backup(process.env.DATABASE_URL, a);
      const errs = await verify(dir, process.env.DATABASE_URL);
      console.log(errs.length ? `[backup] VERIFY FAILED (database changed during backup?): ${errs.join('; ')}` : '[backup] verified against source: counts and checksums match');
      return errs.length ? 1 : 0;
    }
    if (cmd === 'restore' && a && b) {
      const errs = await restore(a, b);
      console.log(errs.length ? `[restore] FAIL: ${errs.join('; ')}` : '[restore] PASS: every table matches the backup (rows + content checksums)');
      return errs.length ? 1 : 0;
    }
    if (cmd === 'verify' && a && b) {
      const errs = [...checkFiles(a), ...(await verify(a, b))];
      console.log(errs.length ? `[verify] FAIL: ${errs.join('; ')}` : '[verify] PASS');
      return errs.length ? 1 : 0;
    }
    console.error('usage: backup <outDir> | restore <backupDir> <emptyTargetUrl> | verify <backupDir> <databaseUrl>');
    return 2;
  };
  run().then((code) => process.exit(code)).catch((e) => { console.error(e.message); process.exit(1); });
}
