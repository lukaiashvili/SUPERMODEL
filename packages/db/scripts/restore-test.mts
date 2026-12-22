// Recovery test: node --env-file=.env --import tsx packages/db/scripts/restore-test.mts <backupDir> [sourceMatchIdToAudit]
// Never touches existing databases: creates a brand-new database on the same server, restores the backup
// into it, compares every table (rows + content checksums), runs the match audit on the restored copy,
// checks that a damaged backup is detected and that a non-empty target is refused, then drops only that new database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { restore, verify, checkFiles, connect, exportRowsSql, insertJsonRows, tableColumns } from '../src/backup.ts';

const src = process.env.DATABASE_URL!;
const [dir, auditId] = process.argv.slice(2);
let failed = 0;
const report = (ok: boolean, msg: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed++; };

const name = `fa_restore_test_${Date.now()}`;
const admin = new pg.Client({ connectionString: src }); await admin.connect();
await admin.query(`CREATE DATABASE ${name} ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
const u = new URL(src); u.pathname = '/' + name; const target = u.toString();
console.log(`created empty database ${name}`);
try {
  const errs = await restore(dir, target);
  report(!errs.length, `restore: every table matches the backup${errs.length ? ': ' + errs.join('; ') : ''}`);

  // Views hold no rows, so a backup does not list them: they come back with the migrations and must show the same content.
  // Only comparable while the source database still equals the backup.
  if ((await verify(dir, src)).length) console.log('SKIP  views: DATABASE_URL is not the database in the backup');
  else {
    const views = async (url: string) => {
      const c = await connect(url), out: Record<string, string> = {};
      try {
        for (const v of (await c.query(`SELECT viewname, definition FROM pg_views WHERE schemaname='public' ORDER BY 1`)).rows)
          out[v.viewname] = v.definition + (await c.query(`SELECT count(*) || coalesce(md5(string_agg(h, ',' ORDER BY h)), '') AS h FROM (SELECT md5(x::text) AS h FROM "${v.viewname}" x) y`)).rows[0].h;
      } finally { await c.end(); }
      return out;
    };
    const [a, b] = await Promise.all([views(src), views(target)]);
    const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((v) => a[v] !== b[v]);
    report(!differ.length, `all ${Object.keys(a).length} views restored with the same definition and content${differ.length ? ', except ' + differ.join(', ') : ''}`);
  }

  if (auditId) {
    const a = spawnSync(process.execPath, ['--import', 'tsx', 'packages/importer/src/cli/audit.ts', auditId], { env: { ...process.env, DATABASE_URL: target }, encoding: 'utf8' });
    report(a.status === 0, `match audit on the restored copy (exit ${a.status})`);
  }

  // Type fidelity: edge values of every relevant type survive the exact export/import path of the backup.
  {
    const c = await connect(target);
    c.on('error', () => undefined);
    try {
    await c.query(`CREATE TABLE fidelity_a (id BIGSERIAL PRIMARY KEY, t TEXT, n NUMERIC, n2 NUMERIC(12,4), f FLOAT8, r REAL, i INT, b BIGINT,
      bo BOOLEAN, ts TIMESTAMPTZ, tsl TIMESTAMP, d DATE, j JSONB, arr TEXT[], ia INT[], by BYTEA, iv INTERVAL)`);
    await c.query(`CREATE TABLE fidelity_b (LIKE fidelity_a INCLUDING ALL)`);
    await c.query(`INSERT INTO fidelity_a (t,n,n2,f,r,i,b,bo,ts,tsl,d,j,arr,ia,by,iv) VALUES
      (NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
      ('', 0, 0, 0, 0, 0, 0, false, '1970-01-01T00:00:00Z', '1970-01-01 00:00', '1970-01-01', 'null', '{}', '{}', '', '0'),
      (E'quote" back\\\\ nl\\n tab\\t ქართული 🏟', 123456789012345678901234567890.123456789012345678901234567890, 12345678.1234,
        0.1, 3.4028235e38, -2147483648, 9223372036854775807, true, '2026-08-15T14:00:00.123456+01:00', '2026-08-15 14:00:00.000001', '2026-02-28',
        '{"a":null,"b":[1,2.50,{"c":"x"}],"n":1e-30,"big":123456789012345678901234567890,"s":"\\u00e9 ✓"}', '{"a",NULL,"c,d"}', '{1,NULL,3}', '\\xdeadbeef00', '1 day 02:03:04.5'),
      ('x', 'NaN', -0.0001, 'NaN', '-Infinity', 1, -1, true, 'infinity', '-infinity', '2000-02-29', '[]', '{""}', '{}', '\\x00', '-3 months'),
      ('y', 1e-40, 0.5, 5e-324, 1.17549435e-38, 2, 2, false, '2026-12-31T23:59:59.999999Z', '0001-01-01 00:00', '9999-12-31', '{"k":{"deep":[[[]]]}}', NULL, NULL, NULL, NULL)`);
    const cols = await tableColumns(c, 'fidelity_a');
    const rows = (await c.query(exportRowsSql('fidelity_a', cols))).rows.map((r) => r.j as string);
    await insertJsonRows(c, 'fidelity_b', cols, rows);
    const fp = async (tbl: string) => (await c.query(`SELECT count(*) AS n, md5(string_agg(md5(x::text), ',' ORDER BY md5(x::text))) AS h FROM ${tbl} x`)).rows[0];
    const [a, b] = [await fp('fidelity_a'), await fp('fidelity_b')];
    const nullsA = (await c.query(`SELECT count(*) FILTER (WHERE t IS NULL) + count(*) FILTER (WHERE j IS NULL) + count(*) FILTER (WHERE n IS NULL) AS n FROM fidelity_a`)).rows[0].n;
    const nullsB = (await c.query(`SELECT count(*) FILTER (WHERE t IS NULL) + count(*) FILTER (WHERE j IS NULL) + count(*) FILTER (WHERE n IS NULL) AS n FROM fidelity_b`)).rows[0].n;
    const jsonNull = (await c.query(`SELECT count(*) AS n FROM fidelity_b WHERE j = 'null'::jsonb`)).rows[0].n;
    report(a.n === b.n && a.h === b.h, `type fidelity: ${a.n} edge-value rows identical after export/import (NULL, JSONB, numeric, float NaN/±Infinity, timestamps, arrays, bytea, interval)`);
    report(nullsA === nullsB && Number(jsonNull) === 1, `SQL NULL stays NULL and JSON null stays JSON null (${nullsB} SQL NULLs, ${jsonNull} JSON null)`);
    await c.query('DROP TABLE fidelity_a, fidelity_b');
    } catch (e) { report(false, `type fidelity test error: ${(e as Error).message}`); }
    await c.end();
  }

  try { await restore(dir, target); report(false, 'non-empty target was accepted'); }
  catch (e) { report(/already has/.test((e as Error).message), 'restore refuses a non-empty target'); }

  // A damaged copy must be detected.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-backup-damaged-'));
  fs.cpSync(dir, copy, { recursive: true });
  const victim = path.join(copy, 'data', 'match_events.ndjson.gz');
  const buf = fs.readFileSync(victim); buf[buf.length >> 1] ^= 0xff; fs.writeFileSync(victim, buf);
  report(checkFiles(copy).some((e) => e.includes('match_events')), 'damaged backup file detected by SHA-256');
  fs.rmSync(copy, { recursive: true, force: true });
} finally {
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
  console.log(`dropped test database ${name}`);
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
