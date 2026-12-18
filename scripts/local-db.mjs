// Local development PostgreSQL (real Postgres binaries via the embedded-postgres package).
// Data lives in ./.local-pg (git-ignored). This is ONLY for local testing; production uses Railway PostgreSQL.
// Usage: npm run db:local   (keeps running; Ctrl+C to stop)
import EmbeddedPostgres from 'embedded-postgres';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
// LOCAL_PG_DIR lets the data live outside a synced folder (e.g. OneDrive). Default: ./.local-pg
const pgDir = process.env.LOCAL_PG_DIR ? path.resolve(process.env.LOCAL_PG_DIR) : path.join(root, '.local-pg');
const dataDir = path.join(pgDir, 'data');
const secretFile = path.join(pgDir, 'password');
const port = Number(process.env.LOCAL_PG_PORT ?? 5433);

fs.mkdirSync(path.dirname(secretFile), { recursive: true });
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(18).toString('hex'));
const password = fs.readFileSync(secretFile, 'utf8').trim();

const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'fa_local', password, port, persistent: true });
if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) await pg.initialise();
await pg.start();
try { await pg.createDatabase('football_analytics'); } catch { /* exists */ }

const url = `postgres://fa_local:${password}@127.0.0.1:${port}/football_analytics`;
const envFile = path.join(root, '.env');
let env = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : fs.readFileSync(path.join(root, '.env.example'), 'utf8');
if (/^DATABASE_URL=.*$/m.test(env)) env = env.replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${url}`);
else env += `\nDATABASE_URL=${url}\n`;
if (/^ADMIN_TOKEN=change-me.*$/m.test(env)) env = env.replace(/^ADMIN_TOKEN=.*$/m, `ADMIN_TOKEN=${crypto.randomBytes(24).toString('hex')}`);
fs.writeFileSync(envFile, env);
console.log(`[local-db] PostgreSQL running on 127.0.0.1:${port} (database football_analytics). .env updated.`);

const stop = async () => { await pg.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
