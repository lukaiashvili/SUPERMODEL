// Archives the Matchup model's forecast of every match that has not started yet, once per fitted model.
// The model is a fixed file, so a match has exactly one forecast per model: the one the Predictions page shows.
// The database sets the time and refuses matches that have started, duplicates and changes (migration 011).
//
// The archive identifies a model by the hash of matchup-model.json. If the formulas in packages/analytics/src/matchup.ts
// change, change "version" in that file too, so the new forecasts are archived next to the old ones.
import crypto from 'node:crypto';
import { loadMatchupModel, predictMatchup } from '@fa/analytics';
import type { MatchupModel } from '@fa/analytics/src/matchup.ts';
import { getPool, withTransaction } from '@fa/db';

const SIDES = ['home', 'away', 'total'] as const;

export async function archiveMatchup(model: MatchupModel = loadMatchupModel()) {
  const db = getPool();
  const params = JSON.stringify(model);
  const sha256 = crypto.createHash('sha256').update(params).digest('hex');

  // The model names teams by database id. A different team behind an id would archive forecasts of the wrong match.
  const teams = new Map((await db.query('SELECT id, name FROM teams WHERE id = ANY($1::int[])', [model.teams.map((t) => t.id)])).rows.map((r) => [r.id, r.name]));
  const wrong = model.teams.filter((t) => teams.get(t.id) !== t.name);
  if (wrong.length) throw new Error(`Model teams do not match the database: ${wrong.map((t) => `${t.id} ${t.name}`).join(', ')}`);

  const fixtures = (await db.query(`SELECT f.source_match_id, f.home_team_source_id, f.away_team_source_id, h.id AS home_id, a.id AS away_id, f.updated_at,
      (f.start_time_utc > now() AND coalesce(f.elapsed, '') = '' AND f.home_score IS NULL AND f.away_score IS NULL
        AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.source = f.source AND m.source_id = f.source_match_id
                          AND (m.status IS DISTINCT FROM 'scheduled' OR m.kickoff_at <= now()))) AS open,
      EXISTS (SELECT 1 FROM matchup_predictions p WHERE p.source = f.source AND p.source_match_id = f.source_match_id AND p.model_sha256 = $1) AS archived
    FROM season_fixtures f
    JOIN seasons s ON s.stage_source_id = f.stage_source_id AND s.name = $2
    JOIN competitions c ON c.id = s.competition_id AND c.source = f.source AND c.source_id = f.tournament_source_id AND c.name = $3
    JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id
    JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id
    WHERE f.source = 'whoscored' AND h.id = ANY($4::int[]) AND a.id = ANY($4::int[])
    ORDER BY f.start_time_utc, f.source_match_id`, [sha256, model.season, model.competition, model.teams.map((t) => t.id)])).rows;
  // Archiving nothing because the calendar is missing must not look like a quiet success.
  if (!fixtures.length) throw new Error(`No ${model.competition} ${model.season} fixtures in the season calendar`);

  const open = fixtures.filter((f) => f.open), due = open.filter((f) => !f.archived);
  let predictions = 0;
  const errors: string[] = [];
  if (due.length) await db.query('INSERT INTO matchup_models (sha256, version, trained_until, params) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [sha256, model.version, model.trainedUntil, params]);
  for (const f of due) {
    const rows = predictMatchup(model, f.home_id, f.away_id).metrics.flatMap((m) => SIDES.flatMap((side) => {
      const x = m[side];
      // 'unavailable' means the model gives no number, so there is no forecast to archive.
      return x && x.status !== 'unavailable'
        ? [{ market: m.key, side, status: x.status, expected: x.expected, forecast: { interval80: x.interval80, interval95: x.interval95, distribution: x.distribution, over: x.over } }] : [];
    }));
    try {
      // One transaction per match: a match is archived completely or not at all.
      predictions += await withTransaction(async (c) => (await c.query(`INSERT INTO matchup_predictions
          (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast)
        SELECT $1, $2, $3, $4, r.market, r.side, r.status, r.expected, r.forecast
        FROM jsonb_to_recordset($5::jsonb) AS r(market text, side text, status text, expected numeric, forecast jsonb)
        ON CONFLICT (source, source_match_id, model_sha256, market, side) DO NOTHING`,
        [f.source_match_id, f.home_team_source_id, f.away_team_source_id, sha256, JSON.stringify(rows)])).rowCount ?? 0);
    } catch (e) { errors.push(`match ${f.source_match_id}: ${(e as Error).message}`); }
  }
  if (errors.length) throw new Error(`${errors.length} of ${due.length} matches not archived (${predictions} forecasts were): ${errors.slice(0, 5).join('; ')}`);
  return { model: model.version, sha256, openFixtures: open.length, newFixtures: due.length, predictions,
    calendarUpdatedAt: new Date(Math.max(...fixtures.map((f) => +f.updated_at))).toISOString() };
}
