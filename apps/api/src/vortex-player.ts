// VORTEX Player: squads for the line-up builder, forecasts for two chosen elevens, and their archive (migrations 014 and 015).
//
// The user chooses both models: the vortex-player run that divides shots among players and the vortex-team run that supplies the team's
// expected shots. No run is a default, a champion or a fallback. A selected player is never replaced: what cannot be forecast is an error.
// VORTEX Team's own code, runs and saved predictions are only read here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkLineup, forecastSide, LineupError, loadPlayerRuns, PLAYER_MARKET, type Lineup, type PlayerRun, type SideForecast } from '@fa/analytics/src/vortex-player.ts';
import { forecastJoint, JointNotCovered, type JointForecast } from '@fa/analytics/src/vortex-joint.ts';
import { loadVortexRuns, NotCovered, predictVortex, scoreForecasts, type VortexRun } from '@fa/analytics/src/vortex.ts';
import { getPool, withTransaction } from '@fa/db';
import { availableRuns, VortexError } from './vortex.ts';
import { availableJointRuns, JOINT_CODE, JOINT_RUNS, jointIdentity } from './vortex-joint.ts';

const source = (files: string[]) => files.map((f) => fs.readFileSync(fileURLToPath(import.meta.resolve(`@fa/analytics/src/${f}`)), 'utf8').replace(/\r\n/g, '\n')).join('\n');
const PLAYER_CODE = source(['vortex-player.ts', 'formations.ts']);
const TEAM_CODE = source(['vortex.ts', 'matchup.ts', 'index.ts']); // as in vortex.ts, so a team run has one identity in the archive
const identity = (text: string, code: string) => crypto.createHash('sha256').update(`${text}\n${code}`).digest('hex');

const { runs: RUNS, broken } = loadPlayerRuns(), TEAM_RUNS = loadVortexRuns().runs;
for (const b of broken) console.error(`[vortex-player] run file ${b.file} is not offered: ${b.error}`);

type Side = 'home' | 'away';
const SIDES: Side[] = ['home', 'away'];
export type Lineups = Record<Side, Lineup>;
export interface Request { sourceMatchId: number; runId: string; teamRunId: string; lineups: Lineups }
/** Chosen when saving, fixed afterwards. Once the match has started only a TEST prediction can be deleted. */
export type Kind = 'REAL' | 'TEST';

export const availablePlayerRuns = () => ({
  market: PLAYER_MARKET, competitions: availableRuns().competitions,
  runs: RUNS.map(({ runId, run: r }) => ({ runId, model: r.model, version: r.version, name: r.name, about: r.about, mode: r.mode, settings: r.settings, training: r.training, test: r.evaluation, createdAt: r.provenance.created_at })),
  teamRuns: availableRuns().runs.map((r) => ({ runId: r.runId, model: r.model, version: r.version, name: r.name, type: r.type })),
  joint: availableJointRuns(),
});

// ---------------------------------------------------------------- squads
// Players are WhoScored ids; two ids are never treated as one person. The team of a player is the one that last listed him for a match.
const PLAYER = `
  SELECT p.id AS pid, p.source_id AS id, p.name, l.team_source_id AS last_team_id, l.team AS last_team, l.kickoff_at AS last_listed_at
  FROM picked k JOIN players p ON p.id = k.player_id
  LEFT JOIN LATERAL (SELECT t.source_id AS team_source_id, t.name AS team, m.kickoff_at FROM match_lineups x JOIN matches m ON m.id = x.match_id JOIN teams t ON t.id = x.team_id
    WHERE x.player_id = p.id AND m.status = 'finished' ORDER BY m.kickoff_at DESC, m.id DESC LIMIT 1) l ON true`;
const detail = (picked: string, order: string) => `
WITH picked AS (${picked}), who AS (${PLAYER}),
apps AS (SELECT x.player_id, x.match_id, x.is_starter, x.played, x.minutes_played, x.position, m.kickoff_at, x.team_id FROM match_lineups x JOIN matches m ON m.id = x.match_id
  WHERE x.player_id IN (SELECT pid FROM who) AND m.status = 'finished'),
s AS (SELECT a.player_id, count(*) FILTER (WHERE a.played)::int AS appearances, count(*) FILTER (WHERE a.is_starter)::int AS starts, coalesce(sum(a.minutes_played) FILTER (WHERE a.played), 0)::int AS minutes,
    max(a.kickoff_at) FILTER (WHERE a.played) AS last_played_at, mode() WITHIN GROUP (ORDER BY a.position) FILTER (WHERE a.is_starter) AS position FROM apps a GROUP BY a.player_id),
-- A stored count, or a zero the statistics layer proves. An unknown count is counted as unknown, never as zero.
sh AS (SELECT a.player_id, sum(coalesce(v.value, 0))::int AS shots, count(*) FILTER (WHERE v.value IS NULL AND NOT EXISTS (SELECT 1 FROM stats_verified_matches q WHERE q.match_id = a.match_id))::int AS shots_unknown
  FROM apps a LEFT JOIN player_match_stats v ON v.match_id = a.match_id AND v.player_id = a.player_id AND v.stat_key = 'shotsTotal' WHERE a.played GROUP BY a.player_id)
SELECT w.id, w.name, w.last_team_id, w.last_team, w.last_listed_at, coalesce(s.appearances, 0) AS appearances, coalesce(s.starts, 0) AS starts, coalesce(s.minutes, 0) AS minutes, s.last_played_at, s.position,
  coalesce(sh.shots, 0) AS shots, coalesce(sh.shots_unknown, 0) AS shots_unknown
FROM who w LEFT JOIN s ON s.player_id = w.pid LEFT JOIN sh ON sh.player_id = w.pid ORDER BY ${order}`;

/** Everyone the team has listed for a match this season. moved: another team has listed him since. */
export async function squad(teamSourceId: number) {
  const rows = (await getPool().query(detail(`SELECT DISTINCT x.player_id FROM match_lineups x JOIN teams t ON t.id = x.team_id WHERE t.source = 'whoscored' AND t.source_id = $1`,
    'coalesce(s.starts, 0) DESC, coalesce(s.minutes, 0) DESC, w.name'), [teamSourceId])).rows;
  return { teamId: teamSourceId, players: rows.map((r) => ({ ...r, moved: r.last_team_id !== teamSourceId })) };
}

/** Any player of the database by name: for a transfer that has not played for his new team yet. */
export async function searchPlayers(text: string) {
  const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  return { players: (await getPool().query(detail(`SELECT p.id AS player_id FROM players p WHERE p.source = 'whoscored' AND p.name ILIKE $1 ORDER BY p.name, p.id LIMIT 25`, 'coalesce(s.minutes, 0) DESC, w.name'), [like])).rows };
}

// ---------------------------------------------------------------- forecast
const OPEN = `f.start_time_utc > now() AND coalesce(f.elapsed, '') = '' AND f.home_score IS NULL AND f.away_score IS NULL
  AND NOT EXISTS (SELECT 1 FROM matches x WHERE x.source = f.source AND x.source_id = f.source_match_id AND (x.status IS DISTINCT FROM 'scheduled' OR x.kickoff_at <= now()))`;
const FIXTURE = `f.source_match_id AS id, f.tournament_source_id AS competition_id, f.start_time_utc AS kickoff_at, f.updated_at AS checked_at, f.home_team_source_id AS home_id, f.away_team_source_id AS away_id,
  coalesce(h.name, f.home_team_name, 'Team ' || f.home_team_source_id) AS home, coalesce(a.name, f.away_team_name, 'Team ' || f.away_team_source_id) AS away`;
const TEAMS = `LEFT JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id LEFT JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id`;

/** Matches that have not started, with the WhoScored ids of both teams for the line-up builder. */
export const playerFixtures = async (competition: number) => ({ fixtures: (await getPool().query(`SELECT ${FIXTURE} FROM season_fixtures f ${TEAMS} WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND ${OPEN}
  ORDER BY f.start_time_utc, f.source_match_id LIMIT 60`, [competition])).rows });

type Named = SideForecast['players'][number] & { name: string; lastTeamId: number | null; lastTeam: string | null; lastPlayedAt: Date | null };
export interface TeamPart { expected: number; interval80: [number, number]; interval95: [number, number]; pmf: number[] }
export type SideResult = Omit<SideForecast, 'players'> & { players: Named[]; team: TeamPart; difference: number };

const pick = <T extends { runId: string }>(runs: T[], id: string, what: string): T => {
  const r = runs.find((x) => x.runId === id);
  if (!r) throw new VortexError(404, `${what} ${id.slice(0, 12)} is not available on this server. Nothing was predicted and no other model was used.`);
  return r;
};

/** joint: only in forecasts of C5.0, which is the player model and the team model at once. inputs stay in the archive and are not sent to the page. */
export type Forecast = Record<Side, SideResult> & { joint?: { total: JointForecast['total']; inputs?: JointForecast['inputs'] } };
const shown = ({ joint, ...sides }: Forecast): Forecast => (joint ? { ...sides, joint: { total: joint.total } } : sides) as Forecast;
/** A model as the archive keeps it. */
interface Archived { sha: string; version: string; trainedUntil: string; text: string; code: string }
const archived = (r: PlayerRun | VortexRun, code: string): Archived => ({ sha: identity(r.text, code), version: r.run.version, trainedUntil: r.run.training.trained_until, text: r.text, code });

async function compute(q: Request): Promise<{ models: [player: Archived, team: Archived]; fixture: any; lineups: Lineups; forecast: Forecast }> {
  const joint = JOINT_RUNS.find((r) => r.runId === q.runId), db = getPool();
  if (q.runId !== q.teamRunId && JOINT_RUNS.some((r) => r.runId === q.runId || r.runId === q.teamRunId)) throw new VortexError(400, 'C5.0 Joint forecasts teams and players together and is not combined with another model. Nothing was predicted.');
  const run = joint ? null : pick(RUNS, q.runId, 'Player model run'), team = joint ? null : pick(TEAM_RUNS, q.teamRunId, 'Team model run');
  const fixture = (await db.query(`SELECT ${FIXTURE}, (${OPEN}) AS open FROM season_fixtures f ${TEAMS} WHERE f.source = 'whoscored' AND f.source_match_id = $1`, [q.sourceMatchId])).rows[0];
  if (!fixture) throw new VortexError(404, 'This match is not in the season calendar.');
  if (!fixture.open) throw new VortexError(409, 'This match has started or is not open for predictions. Predictions are made only before kickoff.');
  try {
    // Slots in order: the same eleven in the same places is the same line-up, however it was clicked together.
    const lineups = Object.fromEntries(SIDES.map((s) => {
      checkLineup(q.lineups[s], s === 'home' ? fixture.home : fixture.away);
      return [s, { formation: q.lineups[s].formation, starters: q.lineups[s].starters.map(({ playerId, slot, position, role }) => ({ playerId, slot, position, role })).sort((a, b) => a.slot - b.slot) }];
    })) as Lineups;
    const ids = SIDES.flatMap((s) => lineups[s].starters.map((x) => x.playerId));
    if (new Set(ids).size !== 22) throw new LineupError('The same player is selected for both teams');
    const people = new Map<number, any>((await db.query(detail(`SELECT p.id AS player_id FROM players p WHERE p.source = 'whoscored' AND p.source_id = ANY($1::int[])`, 'w.id'), [ids])).rows.map((r) => [r.id, r]));
    const unknown = ids.filter((id) => !people.has(id));
    if (unknown.length) throw new LineupError(`Unknown player ${unknown.join(', ')}`);
    const named = <T extends { playerId: number }>(p: T) => { const w = people.get(p.playerId); return { ...p, name: w.name as string, lastTeamId: w.last_team_id as number | null, lastTeam: w.last_team as string | null, lastPlayedAt: w.last_played_at as Date | null }; };
    if (joint) {
      const { home, away, total, inputs } = forecastJoint(joint, fixture.competition_id, { home: fixture.home_id, away: fixture.away_id }, lineups), side = (s: typeof home) => ({ ...s, difference: 0, players: s.players.map(named) });
      const m: Archived = { sha: jointIdentity(joint), version: joint.run.version, trainedUntil: joint.run.training.trained_until, text: joint.text, code: JOINT_CODE };
      return { models: [m, m], fixture, lineups, forecast: { home: side(home), away: side(away), joint: { total, inputs } } };
    }
    if (!run || !team) throw new Error('no model');
    const teams = predictVortex(team.run, fixture.competition_id, fixture.home_id, fixture.away_id);
    const forecast = Object.fromEntries(SIDES.map((s) => {
      const t = teams[s], f = forecastSide(run.run, s === 'home' ? fixture.home_id : fixture.away_id, t.expected, lineups[s]);
      return [s, { ...f, team: { expected: t.expected, ...t.forecast }, difference: f.total - t.expected,
        players: f.players.map(named) }];
    })) as Record<Side, SideResult>;
    return { models: [archived(run, PLAYER_CODE), archived(team, TEAM_CODE)], fixture, lineups, forecast };
  } catch (e) {
    if (e instanceof LineupError) throw new VortexError(400, `${e.message}.`);
    if (e instanceof NotCovered || e instanceof JointNotCovered) throw new VortexError(409, `${e.message}. Nothing was predicted and no other model was used.`);
    throw e;
  }
}

/** A forecast that is shown but not saved. */
export async function previewPlayers(q: Request) {
  const { fixture, lineups, forecast } = await compute(q);
  return { fixture, lineups, forecast: shown(forecast), runId: q.runId, teamRunId: q.teamRunId };
}

export async function savePlayers(q: Request & { kind: Kind }) {
  const { models, fixture, lineups, forecast } = await compute(q), [{ sha }, { sha: teamSha }] = models;
  try {
    const r = await withTransaction(async (c) => {
      await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
      for (const m of models)
        await c.query('INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [m.sha, m.version, m.trainedUntil, m.text, m.code]);
      const made = await c.query(`INSERT INTO vortex_player_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, team_model_sha256, lineups, forecast, kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (source, source_match_id, model_sha256, team_model_sha256, lineups_sha256) DO NOTHING RETURNING id`, [fixture.id, fixture.home_id, fixture.away_id, sha, teamSha, JSON.stringify(lineups), JSON.stringify(forecast), q.kind]);
      const id = made.rows[0]?.id ?? (await c.query(`SELECT id FROM vortex_player_predictions WHERE source_match_id = $1 AND model_sha256 = $2 AND team_model_sha256 = $3 AND lineups = $4::jsonb`, [fixture.id, sha, teamSha, JSON.stringify(lineups)])).rows[0]?.id;
      return { created: made.rowCount === 1, id: id as number };
    });
    const saved = (await stored('p.id = $1', [r.id]))[0];
    if (!saved) throw new Error('the prediction was not found after saving');
    return { ...r, prediction: saved };
  } catch (e) {
    // The database has the last word on time: the match may have started since the check above.
    if ((e as { code?: string }).code === 'P0001') throw new VortexError(409, `Not saved: ${(e as Error).message}`);
    throw e;
  }
}

/** Deletes exactly one saved prediction. The database (migration 015) decides whether that is allowed and logs it; its refusal is passed on as it is. */
export async function deletePlayers(id: number) {
  try {
    const n = await withTransaction(async (c) => {
      await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
      await c.query("SELECT set_config('argus.delete_vortex_player_prediction', $1, true)", [String(id)]);
      return (await c.query('DELETE FROM vortex_player_predictions WHERE id = $1', [id])).rowCount;
    });
    if (!n) throw new VortexError(404, `Prediction ${id} does not exist. It may already have been deleted.`);
    return { deleted: id };
  } catch (e) {
    if ((e as { code?: string }).code === 'P0001') throw new VortexError(409, `Not deleted: ${(e as Error).message}`);
    throw e;
  }
}

// ---------------------------------------------------------------- archive
/** waiting: not played or not imported. unverified: its shot data failed the completeness check. kickoff_unclear: not provably before kickoff. */
type Status = 'waiting' | 'scored' | 'unverified' | 'kickoff_unclear';
interface Actual { shots: number | null; started: boolean; played: boolean; minutes: number | null }

async function stored(where: string, params: unknown[]) {
  const db = getPool();
  const rows = (await db.query(`SELECT p.id, p.source_match_id, p.lineups, p.forecast, p.lineups_sha256, p.predicted_at, p.pre_match, p.match_finished, p.kind, (${OPEN}) AS open, ${FIXTURE.replace('f.source_match_id AS id, ', '')},
      encode(sha256(convert_to(pm.params::text, 'UTF8')), 'hex') AS run_id, pm.version, pm.params->>'model' AS model, pm.params->>'name' AS model_name,
      encode(sha256(convert_to(tm.params::text, 'UTF8')), 'hex') AS team_run_id, tm.version AS team_version, tm.params->>'model' AS team_model, tm.params->>'name' AS team_model_name
    FROM vortex_player_predictions_checked p JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id ${TEAMS}
    JOIN matchup_models pm ON pm.sha256 = p.model_sha256 JOIN matchup_models tm ON tm.sha256 = p.team_model_sha256
    WHERE ${where} ORDER BY f.start_time_utc DESC, p.source_match_id, p.id`, params)).rows;
  const ids = [...new Set(rows.filter((r) => r.match_finished).map((r) => r.source_match_id))];
  const actual = new Map<number, { ok: boolean; players: Map<number, Actual>; team: Record<Side, number | null> }>();
  if (ids.length) {
    const ms = (await db.query(`SELECT m.id, m.source_id, h.value AS home, a.value AS away, (ht.source_id = f.home_team_source_id AND at.source_id = f.away_team_source_id AND (SELECT count(*) FROM stats_verified_matches v WHERE v.match_id = m.id) = 1) AS ok
      FROM matches m JOIN season_fixtures f ON f.source = m.source AND f.source_match_id = m.source_id JOIN teams ht ON ht.id = m.home_team_id JOIN teams at ON at.id = m.away_team_id
      LEFT JOIN team_match_stats h ON h.match_id = m.id AND h.team_id = m.home_team_id AND h.stat_key = 'shotsTotal' LEFT JOIN team_match_stats a ON a.match_id = m.id AND a.team_id = m.away_team_id AND a.stat_key = 'shotsTotal'
      WHERE m.source = 'whoscored' AND m.source_id = ANY($1::int[])`, [ids])).rows;
    // The matches are verified as a whole, so a player who played and has no count and no shot event had no shot (rule of migration 012).
    const ps = (await db.query(`SELECT x.match_id, p.source_id AS id, x.is_starter, x.played, x.minutes_played,
        CASE WHEN x.played THEN coalesce(s.value, CASE WHEN NOT EXISTS (SELECT 1 FROM shot_events e WHERE e.match_id = x.match_id AND e.player_id = x.player_id AND e.is_own_goal IS NOT TRUE) THEN 0 END) END AS shots
      FROM match_lineups x JOIN players p ON p.id = x.player_id LEFT JOIN player_match_stats s ON s.match_id = x.match_id AND s.player_id = x.player_id AND s.stat_key = 'shotsTotal' WHERE x.match_id = ANY($1::int[])`, [ms.map((m) => m.id)])).rows;
    for (const m of ms) actual.set(m.source_id, { ok: m.ok, team: { home: m.home, away: m.away }, players: new Map(ps.filter((p) => p.match_id === m.id).map((p) => [p.id, { shots: m.ok ? p.shots : null, started: p.is_starter, played: p.played, minutes: p.minutes_played }])) });
  }
  return rows.map((r) => {
    const a = actual.get(r.source_match_id);
    const status: Status = !a ? 'waiting' : r.pre_match !== true ? 'kickoff_unclear' : a.ok ? 'scored' : 'unverified';
    const sides = shown(r.forecast as Forecast);
    return {
      id: r.id as number, matchId: r.source_match_id as number, competitionId: r.competition_id as number, kickoffAt: r.kickoff_at as Date, home: r.home as string, away: r.away as string, predictedAt: r.predicted_at as Date, status,
      kind: r.kind as Kind, deletable: r.kind === 'TEST' || r.open === true,    // for the button only; the database checks again
      lineupsSha256: r.lineups_sha256 as string, lineups: r.lineups as Lineups, forecast: sides, actualTeam: status === 'scored' ? a!.team : null,
      // Only for a finished match. A selected player who did not start is marked and never scored: the forecast was for a starter.
      actual: status === 'scored' ? Object.fromEntries(SIDES.flatMap((s) => sides[s].players.map((p) => [p.playerId, a!.players.get(p.playerId) ?? { shots: null, started: false, played: false, minutes: null }]))) as Record<string, Actual> : null,
      model: { runId: r.run_id as string, model: r.model as string, version: r.version as string, name: r.model_name as string, available: [...RUNS, ...JOINT_RUNS].some((x) => x.runId === r.run_id) },
      teamModel: { runId: r.team_run_id as string, model: r.team_model as string, version: r.team_version as string, name: r.team_model_name as string },
    };
  });
}

/** Every saved player forecast that matches, for the common list of saved forecasts. `where` uses p (the forecast) and f (season_fixtures). */
export const savedPlayerForecasts = stored;

export async function savedPlayers(q: { id?: number; matchId?: number; competitionId?: number; page: number }) {
  if (q.id || q.matchId) { const p = await stored(q.id ? 'p.id = $1' : 'p.source_match_id = $1', [q.id ?? q.matchId]); return { total: p.length, page: 1, pageSize: Math.max(1, p.length), predictions: p }; }
  const size = 20;
  const ids = (await getPool().query(`SELECT p.id, count(*) OVER ()::int AS total FROM vortex_player_predictions p JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
    WHERE ($1::int IS NULL OR f.tournament_source_id = $1) ORDER BY f.start_time_utc DESC, p.source_match_id, p.id LIMIT ${size} OFFSET $2`, [q.competitionId ?? null, (q.page - 1) * size])).rows;
  return { total: ids[0]?.total ?? 0, page: q.page, pageSize: size, predictions: ids.length ? await stored('p.id = ANY($1::bigint[])', [ids.map((r) => r.id)]) : [] };
}

/** Scores of the chosen pairs (player run : team run) on exactly the same starters. Of several line-ups of a pair for one match the last saved one counts.
 * REAL or TEST, never both: the other type is left out before anything is counted. */
export async function comparePlayers(keys: string[], kind: Kind, competitionId?: number) {
  const all = await stored('($1::int IS NULL OR f.tournament_source_id = $1) AND p.kind = $2', [competitionId ?? null, kind]);
  const key = (p: (typeof all)[number]) => `${p.model.runId}:${p.teamModel.runId}`;
  const pairs = new Map<string, { key: string; model: (typeof all)[number]['model']; teamModel: (typeof all)[number]['teamModel']; matches: Set<number>; scored: Set<number> }>();
  const last = new Map<string, (typeof all)[number]>();
  for (const p of all) {
    const k = key(p), x = pairs.get(k) ?? { key: k, model: p.model, teamModel: p.teamModel, matches: new Set<number>(), scored: new Set<number>() };
    x.matches.add(p.matchId);
    if (p.status === 'scored') { x.scored.add(p.matchId); last.set(`${k}/${p.matchId}`, p); }     // rows come in the order they were saved
    pairs.set(k, x);
  }
  const rowsOf = (k: string) => new Map([...last].filter(([id]) => id.startsWith(`${k}/`)).flatMap(([, p]) => SIDES.flatMap((s) => p.forecast[s].players.flatMap((x) => {
    const a = p.actual![x.playerId];
    return a.started && a.shots !== null ? [[`${p.matchId}/${x.playerId}`, { expected: x.expected, pmf: x.pmf, actual: a.shots }] as const] : [];
  }))));
  const rows = keys.map(rowsOf), common = rows.length ? [...rows[0].keys()].filter((id) => rows.every((r) => r.has(id))) : [];
  return {
    kind, pairs: [...pairs.values()].map((p) => ({ ...p, matches: p.matches.size, scored: p.scored.size })).sort((a, b) => `${a.model.version}${a.teamModel.version}`.localeCompare(`${b.model.version}${b.teamModel.version}`)),
    commonPlayers: common.length, commonMatches: new Set(common.map((c) => c.split('/')[0])).size,
    scores: keys.map((k, i) => ({ key: k, players: scoreForecasts(common.map((id) => rows[i].get(id)!)) })),
  };
}
