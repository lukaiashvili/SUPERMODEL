// Season import report (also used by the API dashboard/import pages).
import { getPool, closePool, type Db } from '@fa/db';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export async function seasonReport(db: Db = getPool(), seasonId?: number) {
  const where = seasonId ? 'WHERE season_id = $1' : '';
  const p = seasonId ? [seasonId] : [];
  const m = (await db.query(`SELECT count(*)::int AS known,
      count(*) FILTER (WHERE import_status='imported')::int AS imported,
      count(*) FILTER (WHERE import_status='partial')::int AS incomplete,
      count(*) FILTER (WHERE import_status='failed')::int AS failed,
      count(*) FILTER (WHERE import_status='pending')::int AS pending,
      round(avg(completeness), 2) AS avg_completeness FROM matches ${where}`, p)).rows[0];
  const expected = seasonId ? (await db.query('SELECT expected_matches FROM seasons WHERE id=$1', [seasonId])).rows[0]?.expected_matches ?? null : null;
  const counts = (await db.query(`SELECT
      (SELECT count(*) FROM players)::int AS players,
      (SELECT count(*) FROM match_lineups WHERE played)::int AS player_performances,
      (SELECT count(*) FROM match_events)::int AS events,
      (SELECT count(*) FROM shot_events)::int AS shots`)).rows[0];
  return { expected, ...m, awaiting: expected !== null ? Math.max(0, expected - m.imported - m.incomplete - m.failed) : m.pending, ...counts };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(JSON.stringify(await seasonReport(), null, 2));
  await closePool();
}
