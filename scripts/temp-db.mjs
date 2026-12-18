// Create or drop a throw-away UTF8 test database on the LOCAL Postgres named in .env (never production).
//   node --env-file=.env scripts/temp-db.mjs create <prefix> <urlOutFile>
//   node --env-file=.env scripts/temp-db.mjs drop <name>
// Only names starting with "fa_" and containing "test" are accepted, so it cannot touch a real database.
import fs from 'node:fs';
import pg from 'pg';

const [cmd, arg, out] = process.argv.slice(2);
const base = new URL(process.env.DATABASE_URL ?? '');
if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) throw new Error('temp-db only runs against a local Postgres');
const admin = new URL(base); admin.pathname = '/postgres';
const c = new pg.Client({ connectionString: admin.toString() });
await c.connect();
try {
  if (cmd === 'create') {
    const name = `${arg}_${Date.now()}`;
    if (!/^fa_[a-z0-9_]*test[a-z0-9_]*$/.test(name)) throw new Error('bad name');
    await c.query(`CREATE DATABASE ${name} ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
    const u = new URL(base); u.pathname = '/' + name;
    fs.writeFileSync(out, u.toString());
    console.log(`created ${name}`);
  } else if (cmd === 'drop') {
    if (!/^fa_[a-z0-9_]*test[a-z0-9_]*$/.test(arg)) throw new Error('bad name');
    await c.query(`DROP DATABASE IF EXISTS ${arg} WITH (FORCE)`);
    console.log(`dropped ${arg}`);
  } else throw new Error('usage: create <prefix> <outFile> | drop <name>');
} finally { await c.end(); }
