// The whole pipeline without Production: a small local PostgreSQL stands in for it, and a small Git repository for the project.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { resumable, parsePrepared } from '../src/remote.mjs';
import { runBackup } from '../src/job.mjs';
import { findGit } from '../src/project.mjs';
import { createArchive, openAndVerify } from '../src/zip.mjs';
import { findPgBin, createCluster, stopCluster, psql, run, inventory, DB_NAME } from '../restore/lib/localpg.mjs';

const PASSWORD = 'throw-away test password 1', SECRET = 'S3cretValue-that-must-stay-inside';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
/** A connection that delivers data from an offset and breaks after `limit` bytes; limit 0 never answers. */
const connection = (data, offset, limit) => {
  const c = new EventEmitter();
  c.stdout = limit === 0 ? new Readable({ read() {} }) : Readable.from((function* () { for (let i = offset; i < Math.min(data.length, offset + limit); i += 1000) yield data.subarray(i, Math.min(i + 1000, offset + limit)); })());
  c.kill = () => c.stdout.destroy();
  return c;
};

test('a download that breaks or stalls continues where it stopped', async () => {
  const data = crypto.randomBytes(50_000), offsets = [];
  const limits = [12_345, 0, 1, 20_000, 99_999];
  const s = resumable({ bytes: data.length, sha256: sha(data), stallMs: 40, waitMs: () => 1, open: (o) => { offsets.push(o); return connection(data, o, limits[offsets.length - 1]); } });
  assert.ok(Buffer.concat(await s.toArray()).equals(data));
  assert.deepEqual(offsets, [0, 12_345, 12_345, 12_346, 32_346]);
});

test('wrong bytes are refused, a dead connection gives up, cancel stops at once', async () => {
  const data = crypto.randomBytes(5000);
  await assert.rejects(resumable({ bytes: 5000, sha256: sha('other'), open: (o) => connection(data, o, 9999) }).toArray(), /damaged/);
  let n = 0;
  await assert.rejects(resumable({ bytes: 5000, sha256: sha(data), tries: 3, stallMs: 5, waitMs: () => 1, open: () => { n++; return connection(data, 0, 0); } }).toArray(), /did not come back/);
  assert.equal(n, 3);
  const ac = new AbortController(); setTimeout(() => ac.abort(), 20);
  const t = Date.now();
  await assert.rejects(resumable({ bytes: 5000, sha256: sha(data), signal: ac.signal, open: () => connection(data, 0, 0) }).toArray());
  assert.ok(Date.now() - t < 2000);
});

test('an answer without a finished dump is refused', () => {
  const ok = '{"k":"meta","name":"server","v":{}}\n{"k":"table","name":"a","v":{"rows":0,"md5":""}}\n';
  assert.throws(() => parsePrepared(ok), /did not finish/);
  assert.throws(() => parsePrepared(`${ok}{"k":"dump","name":"file","v":{"dir":"/tmp/x; rm -rf /","bytes":1,"sha256":"${'a'.repeat(64)}"}}`), /did not finish/);
});

// Some computers have this Git setting; the backup must work there too.
Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' });
const bin = findPgBin();
test('full backup: collect, encrypt, verify, restore, compare; and every failure leaves nothing behind', { skip: !bin && 'PostgreSQL 18 not installed' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-full-'));
  const repoDir = path.join(root, 'repo'), outputDir = path.join(root, 'out');
  const cluster = await createCluster(bin, path.join(root, 'source'), { temporary: true });
  t.after(async () => { await stopCluster(cluster); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });

  // The stand-in database has one of everything a backup must bring back.
  await psql(cluster, `CREATE DATABASE ${DB_NAME} ENCODING 'UTF8' TEMPLATE template0;`, { db: 'postgres' });
  await psql(cluster, `CREATE TABLE schema_migrations (name text PRIMARY KEY); INSERT INTO schema_migrations VALUES ('001_a.sql');
    CREATE TABLE team (id bigserial PRIMARY KEY, name text NOT NULL UNIQUE, x numeric CHECK (x > -5), f float8, j jsonb, at timestamptz DEFAULT now(), up text GENERATED ALWAYS AS (upper(name)) STORED);
    CREATE TABLE game (id int PRIMARY KEY, team_id bigint REFERENCES team(id)); CREATE INDEX game_team ON game(team_id);
    INSERT INTO team(name,x,f,j) SELECT 'გუნდი '||g, g/7.0, 'NaN', '{"a":null}' FROM generate_series(1,500) g; INSERT INTO game SELECT g, g FROM generate_series(1,500) g; SELECT setval('team_id_seq', 9000, false);
    CREATE VIEW v AS SELECT name, x FROM team WHERE x > 1;
    CREATE FUNCTION no_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'append only'; END $$; CREATE TRIGGER guard BEFORE UPDATE ON game FOR EACH ROW EXECUTE FUNCTION no_change();`);
  const inv = await inventory(cluster);
  const pgDump = path.join(bin, process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump');
  const dump = await run(pgDump, ['-Fc', '-h', '127.0.0.1', '-p', String(cluster.port), '-U', 'argus_local', DB_NAME], { env: { PGPASSWORD: cluster.password } });

  const git = findGit();
  const g = (cwd, ...a) => { const r = spawnSync(git, ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  fs.mkdirSync(path.join(repoDir, 'packages/db/migrations'), { recursive: true });
  const put = (f, s) => fs.writeFileSync(path.join(repoDir, f), s);
  put('package.json', '{"version":"0.1.0"}'); put('.gitignore', '.env\n'); put('.env', `ADMIN_TOKEN=${SECRET}\n`); put('packages/db/migrations/001_a.sql', 'select 1;');
  g(repoDir, 'init', '-q', '-b', 'main'); g(repoDir, 'add', '.'); g(repoDir, 'commit', '-qm', 'one');
  g(root, 'clone', '-q', '--bare', repoDir, 'origin.git'); g(repoDir, 'remote', 'add', 'origin', path.join(root, 'origin.git')); g(repoDir, 'fetch', '-q', 'origin');
  put('package.json', '{"version":"0.1.0","edited":true}'); put('new file ქ.txt', 'not committed');

  const stages = [];
  const deps = {
    railwayStatus: async () => ({ services: { edges: [{ node: { name: 'Postgres' } }, { node: { name: 'SUPERMODEL' } }] } }),
    serviceVariables: async (_c, s) => ({ RAILWAY_SERVICE_NAME: s, ADMIN_TOKEN: SECRET, MULTI: 'a b"c' }),
    openProductionDump: async (_c, h) => { h.onInventory(inv, dump.length); return resumable({ bytes: dump.length, sha256: sha(dump), waitMs: () => 1, onBytes: h.onBytes, open: (o) => connection(dump, o, 9000) }); },
    retryDelayMs: 1,
  };
  const go = (d = {}, signal = new AbortController().signal) => runBackup({ cfg: { repoDir, outputDir, postgresService: 'Postgres' }, password: PASSWORD, signal, report: (p) => stages.push(p), deps: { ...deps, ...d } });

  const r = await go();
  assert.match(r.name, /^ARGUS_BACKUP_\d{4}-\d\d-\d\d_v0\.1\.0\.zip$/);
  assert.equal(r.restoreTest.status, 'passed');
  assert.ok(fs.existsSync(path.join(outputDir, 'OPEN-BACKUP.cmd')), 'the way to open the ZIP lies next to it');
  assert.deepEqual(r.warnings, []);
  assert.equal(JSON.stringify([stages, r]).includes(SECRET) || JSON.stringify([stages, r]).includes(PASSWORD), false);
  const pct = stages.map((s) => s.percent).filter((n) => n !== undefined);
  assert.deepEqual(pct, [...pct].sort((a, b) => a - b), 'progress never goes back');

  const v = await openAndVerify(r.path, PASSWORD);
  const text = async (n) => (await v.read(n)).toString('utf8');
  assert.match(await text('secrets/local/.env'), new RegExp(SECRET));
  assert.match(await text('secrets/railway/SUPERMODEL.json'), new RegExp(SECRET));
  assert.match(await text('code/uncommitted/changes.patch'), /edited/);
  assert.equal(await text('code/uncommitted/files/new file ქ.txt'), 'not committed');
  const m = JSON.parse(await text('manifest.json'));
  assert.deepEqual([m.version, m.migrations.applied, m.git.uncommittedFiles, m.database.tables, m.database.rows], ['0.1.0', ['001_a.sql'], 2, 3, 1001]);
  assert.equal(JSON.stringify(m).includes(SECRET), false);
  assert.equal(fs.readFileSync(r.path).includes(SECRET), false);
  assert.match((await go()).name, /_2\.zip$/);

  const before = fs.readdirSync(outputDir).sort();
  // A database that comes back different must fail, even though the file itself is intact.
  const changed = structuredClone(inv); changed.table.team.md5 = 'x'; changed.sequence.team_id_seq = '1/true';
  await assert.rejects(go({ openProductionDump: async (c, h) => deps.openProductionDump(c, { ...h, onInventory: (_i, n) => h.onInventory(changed, n) }) }), /sequence team_id_seq: content differs; table team: content differs/);
  await assert.rejects(go({ openProductionDump: async () => { throw new Error(`no route to postgres://u:p@h/d ${SECRET}`); } }), (e) => !e.message.includes(SECRET) && !e.message.includes('u:p@'));
  const ac = new AbortController();
  await assert.rejects(go({ openProductionDump: async (c, h, s) => { h.onInventory(inv, 5000); setTimeout(() => ac.abort(), 30); return resumable({ bytes: 5000, sha256: 'x', signal: s, open: () => connection(dump, 0, 0) }); } }, ac.signal), (e) => e.cancelled === true);
  assert.deepEqual(fs.readdirSync(outputDir).sort(), before, 'no partial file and no restored copy is left');
});
