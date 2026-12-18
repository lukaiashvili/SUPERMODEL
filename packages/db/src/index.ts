import pg from 'pg';
import { config as loadEnv } from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Load the repo-root .env for local runs. On Railway, variables come from the service.
const here = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.resolve(here, '../../../.env') });

// NUMERIC -> JS number (stat values are small; precision is not at risk). BIGINT ids -> number.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  if (pool) return pool;
  // FA_USE_PUBLIC_DB=1 lets a local CLI reach Railway Postgres through its public proxy
  // (`railway run` injects DATABASE_PUBLIC_URL; the private DATABASE_URL only resolves inside Railway).
  const connectionString = process.env.FA_USE_PUBLIC_DB === '1' && process.env.DATABASE_PUBLIC_URL ? process.env.DATABASE_PUBLIC_URL : process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set (see .env.example)');
  const ssl = process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : undefined;
  pool = new pg.Pool({ connectionString, ssl, max: Number(process.env.PG_POOL_MAX ?? 10) });
  pool.on('error', (err) => console.error('[db] idle client error', err.message));
  return pool;
}

export type Db = pg.Pool | pg.PoolClient;

/** Run fn inside a transaction; rolls back on any error. */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  if (pool) await pool.end();
  pool = undefined;
}

export { pg };
