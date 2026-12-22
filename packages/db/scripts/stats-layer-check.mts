// Checks the statistics layer (migration 012) on real data, league by league. Read-only: it only runs one SELECT.
//   DATABASE_URL=<db> npm run stats:check     needs migration 012; exit code 1 when a check fails
//   npm run --silent stats:check -- --sql     prints the same check for psql, READ ONLY + ROLLBACK, with the views written inline from
//                                             the migration file: it also runs on a database that does not have 012 yet
// Compared: stored values against the layer, every event rule against the stored values, both card rules against WhoScored's calendar.
// A new league is confirmed here before its cards are switched on in a migration: the "rule" lines do not depend on that switch.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const migration = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/012_unified_statistics.sql');

/** The views of the migration as CTEs of the same names. */
function inlineViews(): string {
  const sql = fs.readFileSync(migration, 'utf8').replace(/--[^\n]*/g, '');
  return [...sql.matchAll(/CREATE OR REPLACE VIEW (\w+) AS\s([\s\S]*?);/g)].map((m) => `${m[1]} AS NOT MATERIALIZED (${m[2].trim()}),\n`).join('');
}

const query = (views: string) => `WITH ${views}
lg AS MATERIALIZED (SELECT m.id AS match_id, m.source_id, m.home_team_id, m.away_team_id, coalesce(c.name, '?') AS league FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id WHERE m.status = 'finished'),
v AS MATERIALIZED (SELECT * FROM stats_verified_matches),
t AS MATERIALIZED (SELECT lg.league, lg.source_id, u.team_id = lg.home_team_id AS home, u.* FROM canonical_team_stats u JOIN lg USING (match_id)),
p AS MATERIALIZED (SELECT lg.league, u.* FROM canonical_player_stats u JOIN lg USING (match_id)),
te AS MATERIALIZED (SELECT match_id, team_id, stat_key, count(*) AS n FROM team_stat_evidence GROUP BY 1, 2, 3),
pe AS MATERIALIZED (SELECT match_id, player_id, stat_key, count(*) AS n FROM player_stat_evidence GROUP BY 1, 2, 3),
ce AS MATERIALIZED (SELECT match_id, team_id, stat_key, count(*) AS n FROM card_stat_evidence GROUP BY 1, 2, 3),
-- the newest calendar capture of every finished match
cal AS MATERIALIZED (SELECT DISTINCT ON ((g->>'id')::int) (g->>'id')::int AS source_id, (g->>'homeYellowCards')::numeric AS hy, (g->>'awayYellowCards')::numeric AS ay,
    (g->>'homeRedCards')::numeric AS hr, (g->>'awayRedCards')::numeric AS ar
  FROM raw_calendar_data r, jsonb_array_elements(r.payload->'tournaments') x, jsonb_array_elements(x->'matches') g
  WHERE g->>'elapsed' = 'FT' ORDER BY (g->>'id')::int, r.captured_at DESC, r.id DESC),
cards AS MATERIALIZED (SELECT t.league, t.stat_key, t.value, t.source_value, coalesce(ce.n, 0) AS rule,
    CASE t.stat_key WHEN 'derived:yellowCards' THEN CASE WHEN t.home THEN cal.hy ELSE cal.ay END ELSE CASE WHEN t.home THEN cal.hr ELSE cal.ar END END AS calendar
  FROM t LEFT JOIN cal USING (source_id) LEFT JOIN ce ON ce.match_id = t.match_id AND ce.team_id = t.team_id AND ce.stat_key = t.stat_key
  WHERE t.stat_key IN ('derived:yellowCards', 'derived:redCards')),
res(ord, league, name, total, ok, must) AS (
  SELECT 1, league, 'matches with a complete event stream', count(*), count(v.match_id), false FROM lg LEFT JOIN v USING (match_id) GROUP BY league
  UNION ALL SELECT 2, lg.league, 'Total Shots: both teams have the stored value, unchanged', 2 * count(DISTINCT lg.match_id), count(*) FILTER (WHERE t.value = r.value AND t.source_value = r.value AND t.value_status = 'source'), true
    FROM lg LEFT JOIN team_match_stats r ON r.match_id = lg.match_id AND r.stat_key = 'shotsTotal' LEFT JOIN t ON t.match_id = r.match_id AND t.team_id = r.team_id AND t.stat_key = r.stat_key GROUP BY 2
  UNION ALL SELECT 3, lg.league, 'stored team values unchanged (cards: as source_value)', count(*),
    count(*) FILTER (WHERE t.match_id IS NOT NULL AND t.source_value IS NOT DISTINCT FROM r.value AND (t.value IS NOT DISTINCT FROM r.value OR r.stat_key IN ('derived:yellowCards', 'derived:redCards'))), true
    FROM team_match_stats r JOIN lg USING (match_id) LEFT JOIN t ON t.match_id = r.match_id AND t.team_id = r.team_id AND t.stat_key = r.stat_key GROUP BY 2
  UNION ALL SELECT 4, lg.league, 'stored player values unchanged (cards: as source_value)', count(*),
    count(*) FILTER (WHERE p.match_id IS NOT NULL AND p.source_value IS NOT DISTINCT FROM r.value AND (p.value IS NOT DISTINCT FROM r.value OR r.stat_key IN ('derived:yellowCards', 'derived:redCards'))), true
    FROM player_match_stats r JOIN lg USING (match_id) LEFT JOIN p ON p.match_id = r.match_id AND p.player_id = r.player_id AND p.stat_key = r.stat_key GROUP BY 2
  UNION ALL SELECT 5, league, 'one row per match, team, stat', count(*), count(DISTINCT (match_id, team_id, stat_key)), true FROM t GROUP BY 2
  UNION ALL SELECT 6, league, 'one row per match, player, stat', count(*), count(DISTINCT (match_id, player_id, stat_key)), true FROM p GROUP BY 2
  UNION ALL SELECT 10, t.league, 'team rule = stored value: ' || t.stat_key, count(*), count(*) FILTER (WHERE t.source_value = coalesce(te.n, 0)), true
    FROM t LEFT JOIN te USING (match_id, team_id, stat_key) WHERE t.source_value IS NOT NULL AND t.stat_key IN (SELECT DISTINCT stat_key FROM te) GROUP BY t.league, t.stat_key
  UNION ALL SELECT 11, p.league, 'player rule = stored value: ' || p.stat_key, count(*), count(*) FILTER (WHERE p.source_value = coalesce(pe.n, 0)), true
    FROM p LEFT JOIN pe USING (match_id, player_id, stat_key) WHERE p.source_value IS NOT NULL AND p.stat_key IN (SELECT DISTINCT stat_key FROM pe) GROUP BY p.league, p.stat_key
  UNION ALL SELECT 20, league, 'left out by WhoScored, proven 0 (team): ' || stat_key, count(*), count(*) FILTER (WHERE value = 0 AND value_status = 'verified_zero'), false
    FROM t WHERE source_value IS NULL GROUP BY league, stat_key
  UNION ALL SELECT 21, league, 'left out by WhoScored, proven 0 (player): ' || stat_key, count(*), count(*) FILTER (WHERE value = 0 AND value_status = 'verified_zero'), false
    FROM p WHERE source_value IS NULL GROUP BY league, stat_key
  UNION ALL SELECT 30, league, 'card rule = calendar: ' || stat_key, count(*), count(*) FILTER (WHERE rule = calendar), true FROM cards WHERE calendar IS NOT NULL GROUP BY league, stat_key
  UNION ALL SELECT 31, league, 'card value = calendar: ' || stat_key, count(*), count(*) FILTER (WHERE value = calendar), true FROM cards WHERE calendar IS NOT NULL AND value IS NOT NULL GROUP BY league, stat_key
  UNION ALL SELECT 32, league, 'old stored count = calendar: ' || stat_key, count(*), count(*) FILTER (WHERE source_value = calendar), false FROM cards WHERE calendar IS NOT NULL GROUP BY league, stat_key
  UNION ALL SELECT 33, league, 'card value known and in the calendar: ' || stat_key, count(*), count(*) FILTER (WHERE value IS NOT NULL AND calendar IS NOT NULL), false FROM cards GROUP BY league, stat_key
)
SELECT CASE WHEN NOT must THEN 'info' WHEN ok = total THEN 'PASS' ELSE 'FAIL' END AS result, league, name AS "check", total::int, ok::int FROM res ORDER BY ord, name, league`;

export type CheckRow = { result: 'PASS' | 'FAIL' | 'info'; league: string; check: string; total: number; ok: number };
export const checkStatsLayer = async (c: { query: pg.Client['query'] }): Promise<CheckRow[]> => (await c.query(query(''))).rows;
export const inlineCheckSql = () => query(inlineViews());

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  if (process.argv.includes('--sql')) {
    console.log(`\\set ON_ERROR_STOP on\nBEGIN TRANSACTION READ ONLY;\nSET LOCAL statement_timeout = '60s';\n${inlineCheckSql()};\nROLLBACK;`);
  } else {
    const { connect } = await import('../src/backup.ts');
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    const c = await connect(process.env.DATABASE_URL);
    let rows: CheckRow[];
    try {
      await c.query('BEGIN TRANSACTION READ ONLY');
      await c.query(`SET LOCAL statement_timeout = '60s'`);
      rows = await checkStatsLayer(c);
      await c.query('ROLLBACK');
    } finally { await c.end(); }
    for (const r of rows) console.log(`${r.result}  ${r.league.padEnd(15)} ${String(r.ok).padStart(7)} / ${String(r.total).padEnd(7)} ${r.check}`);
    const failed = rows.filter((r) => r.result === 'FAIL').length;
    console.log(!rows.length ? 'NO FINISHED MATCHES' : failed ? `${failed} FAILED` : 'ALL PASS');
    process.exit(failed || !rows.length ? 1 : 0);
  }
}
