// Archives the Matchup model's forecast of every match that has not started yet, once per fitted model.
// The model is a fixed file, so a match has exactly one forecast per model: the one the Predictions page shows.
// The database sets the time and refuses matches that have started, duplicates and changes (migration 011).
//
// A model is identified by its fitted parameters and the code that evaluates them; both are stored with the forecasts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadMatchupModel, predictMatchup } from '@fa/analytics';
import type { MatchupModel } from '@fa/analytics/src/matchup.ts';
import { getPool, withTransaction } from '@fa/db';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';

const SIDES = ['home', 'away', 'total'] as const;
const CODE = ['matchup.ts', 'index.ts'].map((f) => fs.readFileSync(fileURLToPath(import.meta.resolve(`@fa/analytics/src/${f}`)), 'utf8').replace(/\r\n/g, '\n')).join('\n');
// Planned leagues the importer does not accept yet, so they cannot have a calendar.
const PLANNED = ['Eredivisie', 'Primeira Liga'];

/** Calendar state of every target league, so that a league without one is named instead of just missing. */
async function leagueCalendars(model: MatchupModel) {
  const rows = (await getPool().query(`SELECT region_source_id || '/' || tournament_source_id AS key, count(*)::int AS fixtures,
      count(*) FILTER (WHERE start_time_utc > now())::int AS upcoming, max(updated_at) AS checked
    FROM season_fixtures WHERE source = 'whoscored' GROUP BY 1`)).rows;
  const leagues = Object.entries(KNOWN_COMPETITIONS).map(([key, { name }]) => {
    const r = rows.find((x) => x.key === key);
    return { league: name, fixtures: r?.fixtures ?? 0, upcoming: r?.upcoming ?? 0, checkedAt: r?.checked?.toISOString() ?? null };
  });
  const names = new Set(leagues.map((l) => l.league));
  return {
    calendars: leagues.filter((l) => l.fixtures),
    withoutCalendar: [...leagues.filter((l) => !l.fixtures).map((l) => l.league), ...PLANNED.filter((n) => !names.has(n))],
    calendarButNoModel: leagues.filter((l) => l.fixtures && l.league !== model.competition).map((l) => l.league),
  };
}

export async function archiveMatchup(model: MatchupModel = loadMatchupModel()) {
  const db = getPool(), leagues = await leagueCalendars(model);
  const params = JSON.stringify(model);
  const sha256 = crypto.createHash('sha256').update(`${params}\n${CODE}`).digest('hex');

  // The model names teams by database id. A different team behind an id would archive forecasts of the wrong match.
  const teams = new Map((await db.query('SELECT id, name FROM teams WHERE id = ANY($1::int[])', [model.teams.map((t) => t.id)])).rows.map((r) => [r.id, r.name]));
  const wrong = model.teams.filter((t) => teams.get(t.id) !== t.name);
  if (wrong.length) throw new Error(`Model teams do not match the database: ${wrong.map((t) => `${t.id} ${t.name}`).join(', ')}`);

  const fixtures = (await db.query(`SELECT f.source_match_id, f.home_team_source_id, f.away_team_source_id, h.id AS home_id, a.id AS away_id,
      (f.start_time_utc > now() AND coalesce(f.elapsed, '') = '' AND f.home_score IS NULL AND f.away_score IS NULL
        AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.source = f.source AND m.source_id = f.source_match_id
                          AND (m.status IS DISTINCT FROM 'scheduled' OR m.kickoff_at <= now()))) AS open,
      (f.start_time_utc > now() AND EXISTS (SELECT 1 FROM matches m WHERE m.source = f.source AND m.source_id = f.source_match_id
                          AND (m.status IS DISTINCT FROM 'scheduled' OR m.kickoff_at <= now()))) AS conflict,
      EXISTS (SELECT 1 FROM matchup_predictions p WHERE p.source = f.source AND p.source_match_id = f.source_match_id AND p.model_sha256 = $1) AS archived
    FROM season_fixtures f
    JOIN seasons s ON s.source_id = f.season_source_id AND s.name = $2
    JOIN competitions c ON c.id = s.competition_id AND c.source = f.source AND c.source_id = f.tournament_source_id AND c.name = $3
    JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id
    JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id
    WHERE f.source = 'whoscored' AND h.id = ANY($4::int[]) AND a.id = ANY($4::int[])
    ORDER BY f.start_time_utc, f.source_match_id`, [sha256, model.season, model.competition, model.teams.map((t) => t.id)])).rows;
  // Archiving nothing because the calendar is missing must not look like a quiet success.
  if (!fixtures.length) throw new Error(`No ${model.competition} ${model.season} fixtures in the season calendar. Leagues without a calendar: ${leagues.withoutCalendar.join(', ') || 'none'}`);

  const open = fixtures.filter((f) => f.open), due = open.filter((f) => !f.archived);
  let predictions = 0;
  const errors: string[] = [];
  if (due.length) await db.query('INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [sha256, model.version, model.trainedUntil, params, CODE]);
  for (const f of due) {
    const rows = predictMatchup(model, f.home_id, f.away_id).metrics.flatMap((m) => SIDES.flatMap((side) => {
      const x = m[side];
      // 'unavailable' means the model gives no number, so there is no forecast to archive.
      return x && x.status !== 'unavailable'
        ? [{ market: m.key, side, status: x.status, expected: x.expected, forecast: { interval80: x.interval80, interval95: x.interval95, distribution: x.distribution, over: x.over } }] : [];
    }));
    try {
      // One transaction per match: a match is archived completely or not at all.
      predictions += await withTransaction(async (c) => {
        // A lock held elsewhere must not hold up the other cron tasks; the next run tries again.
        await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
        return (await c.query(`INSERT INTO matchup_predictions
          (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast)
        SELECT $1, $2, $3, $4, r.market, r.side, r.status, r.expected, r.forecast
        FROM jsonb_to_recordset($5::jsonb) AS r(market text, side text, status text, expected numeric, forecast jsonb)
        ON CONFLICT (source, source_match_id, model_sha256, market, side) DO NOTHING`,
        [f.source_match_id, f.home_team_source_id, f.away_team_source_id, sha256, JSON.stringify(rows)])).rowCount ?? 0;
      });
    } catch (e) {
      errors.push(`match ${f.source_match_id}: ${(e as Error).message}`);
      if (['55P03', '57014'].includes((e as { code?: string }).code ?? '')) break; // timed out: do not wait again for every match
    }
  }
  if (errors.length) throw new Error(`${errors.length} of ${due.length} matches not archived (${predictions} forecasts were): ${errors.slice(0, 5).join('; ')}`);
  return { model: model.version, sha256, openFixtures: open.length, newFixtures: due.length, predictions,
    // Still to come in the calendar, but the imported match says it has started: refused until one of the two is refreshed.
    kickoffConflicts: fixtures.filter((f) => f.conflict).map((f) => f.source_match_id), ...leagues };
}
