// Season calendar ingest: the monthly fixtures JSON that WhoScored's own fixtures page loads
// (/tournaments/<stageId>/data/?d=YYYYMM&isAggregate=false). Stored raw (append-only), then flattened into
// season_fixtures, then round numbers are derived for the whole stage (see whoscored/rounds.ts).
import crypto from 'node:crypto';
import { getPool, withTransaction } from '@fa/db';
import type { PoolClient } from 'pg';
import { KNOWN_COMPETITIONS } from './whoscored/normalize.ts';
import { deriveRounds, calendarCompleteness, type CalendarFixture } from './whoscored/rounds.ts';

interface SourceFixture {
  id: number; stageId: number; status?: number | null; startTimeUtc: string; elapsed?: string | null;
  homeTeamId: number; homeTeamName?: string; awayTeamId: number; awayTeamName?: string;
  homeScore?: number | null; awayScore?: number | null;
}
interface SourceTournament {
  tournamentId: number; regionId: number; stageId: number; seasonId: number; seasonName?: string; tournamentName?: string; matches?: SourceFixture[];
}
export interface CalendarPayload { tournaments?: SourceTournament[]; [k: string]: unknown }

export interface CalendarIngestInput {
  stageId: number; month: string; payload: CalendarPayload; captureMethod: string; requestedBy?: string; captureTokenId?: number | null;
}

const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** Stores one month of a stage's calendar and recomputes that stage's rounds. Idempotent. */
export async function ingestCalendar(input: CalendarIngestInput) {
  if (!/^\d{6}$/.test(input.month)) throw new Error('month must be YYYYMM');
  const tours = (input.payload.tournaments ?? []).filter((t) => t.stageId === input.stageId);
  if (tours.length > 1) throw new Error('payload holds more than one block for this stage');
  const t = tours[0];
  if (t && !KNOWN_COMPETITIONS[`${t.regionId}/${t.tournamentId}`]) {
    throw new Error(`stage ${input.stageId} belongs to region ${t.regionId} / tournament ${t.tournamentId}, which is not one of the five target leagues`);
  }
  const text = JSON.stringify(input.payload);
  const sha = crypto.createHash('sha256').update(text).digest('hex');
  const url = `https://www.whoscored.com/tournaments/${input.stageId}/data/?d=${input.month}&isAggregate=false`;
  return withTransaction(async (c) => {
    const ins = await c.query(`INSERT INTO raw_calendar_data (stage_source_id, month, source_url, payload, payload_sha256, capture_method, capture_token_id, requested_by)
      VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8) ON CONFLICT (source, stage_source_id, month, payload_sha256) DO NOTHING RETURNING id`,
      [input.stageId, input.month, url, text, sha, input.captureMethod, input.captureTokenId ?? null, input.requestedBy ?? input.captureMethod]);
    const duplicatePayload = !ins.rows.length;
    const rawId = duplicatePayload
      ? Number((await c.query(`SELECT id FROM raw_calendar_data WHERE source='whoscored' AND stage_source_id=$1 AND month=$2 AND payload_sha256=$3`, [input.stageId, input.month, sha])).rows[0].id)
      : Number(ins.rows[0].id);
    let fixtures = 0;
    for (const m of t?.matches ?? []) {
      if (m.stageId !== input.stageId || !int(m.id) || !int(m.homeTeamId) || !int(m.awayTeamId) || !m.startTimeUtc) throw new Error(`malformed fixture in payload: ${JSON.stringify(m).slice(0, 200)}`);
      await c.query(`INSERT INTO season_fixtures (source_match_id, region_source_id, tournament_source_id, season_source_id, stage_source_id, season_name,
          home_team_source_id, away_team_source_id, home_team_name, away_team_name, start_time_utc, source_status_code, elapsed, home_score, away_score, raw_calendar_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        ON CONFLICT (source, source_match_id) DO UPDATE SET start_time_utc = EXCLUDED.start_time_utc, source_status_code = EXCLUDED.source_status_code,
          elapsed = EXCLUDED.elapsed, home_score = EXCLUDED.home_score, away_score = EXCLUDED.away_score, home_team_source_id = EXCLUDED.home_team_source_id,
          away_team_source_id = EXCLUDED.away_team_source_id, home_team_name = EXCLUDED.home_team_name, away_team_name = EXCLUDED.away_team_name,
          raw_calendar_id = EXCLUDED.raw_calendar_id, updated_at = now()`,
        [m.id, t.regionId, t.tournamentId, t.seasonId, t.stageId, t.seasonName ?? null, m.homeTeamId, m.awayTeamId, m.homeTeamName ?? null, m.awayTeamName ?? null,
          m.startTimeUtc, int(m.status), m.elapsed ?? null, int(m.homeScore), int(m.awayScore), rawId]);
      fixtures++;
    }
    const rounds = await recomputeRounds(c, input.stageId);
    return { rawId, duplicatePayload, fixturesInPayload: fixtures, ...rounds };
  });
}

/** Re-derives the round of every fixture of a stage from the stored calendar. */
export async function recomputeRounds(c: PoolClient, stageId: number) {
  const rows = (await c.query(`SELECT source_match_id, home_team_source_id, away_team_source_id, start_time_utc, elapsed
    FROM season_fixtures WHERE stage_source_id = $1`, [stageId])).rows;
  const fx: CalendarFixture[] = rows.map((r) => ({ sourceMatchId: Number(r.source_match_id), homeTeamId: Number(r.home_team_source_id),
    awayTeamId: Number(r.away_team_source_id), startTimeUtc: new Date(r.start_time_utc).toISOString(), elapsed: r.elapsed }));
  const completeness = calendarCompleteness(fx);
  const res = deriveRounds(fx);
  for (const [id, r] of res) {
    await c.query(`UPDATE season_fixtures SET round=$2, round_reason=$3, home_ordinal=$4, away_ordinal=$5, rounds_computed_at=now() WHERE source='whoscored' AND source_match_id=$1`,
      [id, r.round, r.reason, r.homeOrdinal, r.awayOrdinal]);
  }
  const byReason: Record<string, number> = {};
  for (const r of res.values()) byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;
  return { calendar: completeness, roundsByReason: byReason };
}

/** Calendar round of one match, if its season calendar was captured. */
export async function calendarRound(c: PoolClient, sourceMatchId: number): Promise<{ round: number | null; reason: string | null } | null> {
  const r = (await c.query(`SELECT round, round_reason FROM season_fixtures WHERE source='whoscored' AND source_match_id=$1`, [sourceMatchId])).rows[0];
  return r ? { round: r.round === null ? null : Number(r.round), reason: r.round_reason ?? null } : null;
}

export async function calendarStatus() {
  return (await getPool().query(`WITH r AS (
      SELECT stage_source_id, COALESCE(round_reason, 'not_computed') AS reason, count(*)::int AS n FROM season_fixtures GROUP BY 1, 2)
    SELECT f.stage_source_id, f.region_source_id, f.tournament_source_id, f.season_source_id, f.season_name,
      count(*)::int AS fixtures, count(DISTINCT f.home_team_source_id)::int AS teams,
      count(*) FILTER (WHERE f.round IS NOT NULL)::int AS with_round,
      (SELECT jsonb_object_agg(reason, n) FROM r WHERE r.stage_source_id = f.stage_source_id) AS reasons,
      (SELECT array_agg(DISTINCT month ORDER BY month) FROM raw_calendar_data c WHERE c.stage_source_id = f.stage_source_id) AS months
    FROM season_fixtures f GROUP BY 1, 2, 3, 4, 5 ORDER BY 1`)).rows;
}