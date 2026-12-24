// League tables, calculated on request from stored WhoScored results. Nothing is written and there is no table to keep up to date.
// A result comes from the season calendar (one small file per league and month) or, if the calendar is older, from the imported match.
import { getPool } from '@fa/db';
import { leagueTable, POINTS_ADJUSTMENTS, resultKnown, TABLE_RULES, type TableFixture, type TableRow } from '@fa/analytics/src/standings.ts';

export const TABLE_LEAGUES = [{ id: 2, name: 'Premier League' }, { id: 4, name: 'LaLiga' }, { id: 5, name: 'Serie A' }, { id: 3, name: 'Bundesliga' }, { id: 22, name: 'Ligue 1' }];

const OFF = new Set(['post', 'can', 'abd', 'susp']);

interface Fx { id: number; season_id: number; season_name: string | null; kickoff: Date; elapsed: string | null; home: number; away: number; home_team: string; away_team: string;
  home_team_id: number | null; away_team_id: number | null; ch: number | null; ca: number | null; mh: number | null; ma: number | null; updated_at: Date }

export interface Gap { sourceMatchId: number; kickoffAt: string; home: string; away: string; why: 'no_result' | 'sources_differ' | 'postponed' }

/**
 * The table of one league at a moment. Only results of matches that were over by then are used.
 * A match that should have been over but has no usable result is never guessed: it is in `gaps`, and `complete` is false.
 */
export async function standingsAt(tournamentId: number, at: Date, seasonId?: number) {
  if (!TABLE_RULES[tournamentId]) throw Object.assign(new Error('Unknown league'), { statusCode: 404 });
  // The season under way at that moment: the last one that had started, or the first one there is.
  const season = seasonId ?? (await getPool().query(`SELECT season_source_id AS id FROM season_fixtures WHERE source = 'whoscored' AND tournament_source_id = $1
    GROUP BY 1 ORDER BY min(start_time_utc) <= $2 DESC, CASE WHEN min(start_time_utc) <= $2 THEN min(start_time_utc) END DESC, min(start_time_utc) LIMIT 1`, [tournamentId, at])).rows[0]?.id;
  if (season === undefined) return null;
  const fx = (await getPool().query(`SELECT f.source_match_id AS id, f.season_source_id AS season_id, f.season_name, f.start_time_utc AS kickoff, f.elapsed, f.updated_at,
      f.home_team_source_id AS home, f.away_team_source_id AS away, COALESCE(h.name, f.home_team_name) AS home_team, COALESCE(a.name, f.away_team_name) AS away_team,
      h.id AS home_team_id, a.id AS away_team_id, CASE WHEN f.elapsed = 'FT' THEN f.home_score END AS ch, CASE WHEN f.elapsed = 'FT' THEN f.away_score END AS ca, m.home_score AS mh, m.away_score AS ma
    FROM season_fixtures f LEFT JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id LEFT JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id
    LEFT JOIN matches m ON m.source = f.source AND m.source_id = f.source_match_id AND m.status = 'finished'
    WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND f.season_source_id = $2 ORDER BY f.start_time_utc, f.source_match_id`, [tournamentId, season])).rows as Fx[];
  if (!fx.length) return null;

  const gaps: Gap[] = [], fixtures: TableFixture[] = [], teams = new Map<number, { id: number | null; name: string }>();
  for (const f of fx) {
    teams.set(f.home, { id: f.home_team_id, name: f.home_team }); teams.set(f.away, { id: f.away_team_id, name: f.away_team });
    const cal = f.ch !== null && f.ca !== null ? [f.ch, f.ca] as [number, number] : null, imp = f.mh !== null && f.ma !== null ? [f.mh, f.ma] as [number, number] : null;
    const differ = !!cal && !!imp && (cal[0] !== imp[0] || cal[1] !== imp[1]);
    const kickoff = f.kickoff.toISOString(), score = differ ? null : cal ?? imp;
    fixtures.push({ id: f.id, kickoff, home: f.home, away: f.away, score });
    if (!score && resultKnown(kickoff, at)) gaps.push({ sourceMatchId: f.id, kickoffAt: kickoff, home: f.home_team, away: f.away_team, why: differ ? 'sources_differ' : OFF.has((f.elapsed ?? '').toLowerCase()) ? 'postponed' : 'no_result' });
  }
  const rows = leagueTable(tournamentId, fixtures, at, POINTS_ADJUSTMENTS.filter((a) => a.seasonId === season));
  const counted = fixtures.filter((f) => f.score && resultKnown(f.kickoff, at));
  return {
    league: { id: tournamentId, name: TABLE_LEAGUES.find((l) => l.id === tournamentId)!.name }, season: { id: season as number, name: fx[0].season_name }, at: at.toISOString(),
    complete: gaps.every((g) => g.why === 'postponed'), gaps, results: counted.length, fixtures: fx.length, lastResultAt: counted.at(-1)?.kickoff ?? null,
    calendarUpdatedAt: new Date(Math.max(...fx.map((f) => f.updated_at.getTime()))).toISOString(),
    rules: TABLE_RULES[tournamentId],
    rows: rows.map((r): TableRow & { team: string; teamDbId: number | null } => ({ ...r, team: teams.get(r.teamId)!.name, teamDbId: teams.get(r.teamId)!.id })).sort((a, b) => a.position - b.position || a.team.localeCompare(b.team)),
  };
}

/** The table as it stood when this match kicked off, without the match itself. For models: nothing in it was unknown at kick-off. */
export async function standingsBefore(sourceMatchId: number) {
  const f = (await getPool().query(`SELECT tournament_source_id AS t, season_source_id AS s, start_time_utc AS k FROM season_fixtures WHERE source = 'whoscored' AND source_match_id = $1`, [sourceMatchId])).rows[0];
  return f ? standingsAt(f.t, f.k, f.s) : null;
}
