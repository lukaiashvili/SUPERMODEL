// VORTEX Team predictions: made by exactly the model run that was asked for and kept in the prediction archive. The runs in AUTOMATIC are also
// archived for every match, so that they can be compared on the same matches; that makes none of them a default.
//
// The archive is the one of migration 011 (matchup_models, matchup_predictions). Its triggers set the time, refuse a match that has
// started and every later change, so nothing here can bend those rules. VORTEX rows have market 'team_shots_total'; the rows of matchup-1
// have 'shots' and are never read or written here. Actual results are not copied: they are read from the imported match by the definition
// the models were trained on (shotsTotal of a match in stats_verified_matches), so a prediction gets its result once the match is imported.
//
// A row that no person asked for says so (forecast.by = 'archive').
// No run is a default, a champion or a fallback.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadVortexRuns, NotCovered, predictVortex, scoreForecasts, SIDES, VORTEX_MARKET, type Side, type VortexRun } from '@fa/analytics/src/vortex.ts';
import { getPool, withTransaction } from '@fa/db';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';
import { availableJointRuns, JOINT_MATCHES, JOINT_RUNS, jointTeamRows } from './vortex-joint.ts';

export class VortexError extends Error { constructor(public statusCode: number, message: string) { super(message); } }

const CODE = ['vortex.ts', 'matchup.ts', 'index.ts'].map((f) => fs.readFileSync(fileURLToPath(import.meta.resolve(`@fa/analytics/src/${f}`)), 'utf8').replace(/\r\n/g, '\n')).join('\n');
const { runs: RUNS, broken } = loadVortexRuns();
for (const b of broken) console.error(`[vortex] run file ${b.file} is not offered: ${b.error}`);
const LEAGUES = Object.entries(KNOWN_COMPETITIONS).map(([key, { name }]) => ({ id: Number(key.split('/')[1]), name }));
const leagueName = (id: number) => LEAGUES.find((l) => l.id === id)?.name ?? `Competition ${id}`;

/** What the site shows about a run: everything except the forecasts themselves. */
const describe = ({ runId, run: r }: VortexRun) => ({
  runId, model: r.model, version: r.version, name: r.name, type: r.type, role: r.role, about: r.about,
  training: {
    seasons: r.training.seasons, matches: r.training.matches, trainedUntil: r.training.trained_until, snapshot: r.training.snapshot,
    competitions: Object.keys(r.leagues).map((c) => ({ id: Number(c), name: leagueName(Number(c)),
      matches: Object.entries(r.training.matches_by_competition).filter(([k]) => k.endsWith(`/ ${c}`)).reduce((s, [, n]) => s + n, 0) })),
  },
  createdAt: r.provenance.created_at, settings: r.settings, test: r.evaluation,
});

/** Trained runs this server can forecast with, in the order of their codes, which says nothing about quality. */
export const availableRuns = () => ({ market: VORTEX_MARKET, competitions: LEAGUES, runs: RUNS.map(describe), joint: availableJointRuns() });

// Same conditions as the trigger of migration 011, so that only matches it would accept are offered.
const OPEN = `f.start_time_utc > now() AND coalesce(f.elapsed, '') = '' AND f.home_score IS NULL AND f.away_score IS NULL
  AND NOT EXISTS (SELECT 1 FROM matches x WHERE x.source = f.source AND x.source_id = f.source_match_id AND (x.status IS DISTINCT FROM 'scheduled' OR x.kickoff_at <= now()))`;
const FIXTURE = `f.source_match_id AS id, f.tournament_source_id AS competition_id, f.start_time_utc AS kickoff_at, f.updated_at AS checked_at, f.round,
  f.home_team_source_id AS home_id, f.away_team_source_id AS away_id,
  coalesce(h.name, f.home_team_name, 'Team ' || f.home_team_source_id) AS home, coalesce(a.name, f.away_team_name, 'Team ' || f.away_team_source_id) AS away`;
const TEAMS = `LEFT JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id LEFT JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id`;

export async function openFixtures(competition: number) {
  const rows = (await getPool().query(`SELECT ${FIXTURE} FROM season_fixtures f ${TEAMS}
    WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND ${OPEN} ORDER BY f.start_time_utc, f.source_match_id LIMIT 60`, [competition])).rows;
  return { competition: leagueName(competition), fixtures: rows };
}

interface Numbers { expected: number; interval80: [number, number]; interval95: [number, number]; pmf: number[] }
interface Row {
  source_match_id: number; side: Side; expected: number; forecast: Omit<Numbers, 'expected'>; model_sha256: string;
  predicted_at: Date; kickoff_at: Date; pre_match: boolean | null;
}
interface Archived { runId: string; model: string; version: string; name: string; type: string; available: boolean }

/** Archived identity (parameters + code) -> run. Read from the archive, so old predictions keep their model even if its file is gone. */
async function archivedModels(): Promise<Map<string, Archived>> {
  const rows = (await getPool().query(`SELECT sha256, encode(sha256(convert_to(params::text, 'UTF8')), 'hex') AS run_id, version,
      params->>'model' AS model, params->>'name' AS name, params->>'type' AS type
    FROM matchup_models WHERE params->>'engine' = 'vortex-team'`)).rows;
  return new Map(rows.map((r) => [r.sha256, { runId: r.run_id, model: r.model, version: r.version, name: r.name, type: r.type, available: RUNS.some((x) => x.runId === r.run_id) }]));
}

/** waiting: not played or not imported. unverified: imported, but its shots failed the completeness check. kickoff_unclear: not provably made before kickoff. */
export type Status = 'waiting' | 'scored' | 'unverified' | 'kickoff_unclear';
interface Stored extends Archived {
  predictedAt: Date; kickoffAt: Date; status: Status; sides: Record<Side, Numbers>;
  /** Made for the archive, not saved by a person. */
  automatic: boolean;
  /** Only for C5.0 Joint, whose forecasts belong to two line-ups and are saved with VORTEX Player: number, type, and whether it counts in the comparison. */
  joint?: { id: number; kind: 'REAL' | 'TEST'; counts: boolean };
  /** Identity in the archive; not set for C5.0 Joint. */
  sha256?: string;
}
interface Fixture {
  id: number; competition_id: number; kickoff_at: Date; home: string; away: string; home_id: number; away_id: number; round: number | null;
  finished: boolean; actual: Record<Side, number> | null; predictions: Stored[];
}

/** Saved predictions grouped by match, each with its own model, and the result once there is one. */
async function stored(where: string, params: unknown[]): Promise<Fixture[]> {
  const db = getPool(), models = await archivedModels();
  const rows = (await db.query(`SELECT p.source_match_id, p.side, p.expected, p.forecast, p.model_sha256, p.predicted_at, p.kickoff_at, p.pre_match
    FROM matchup_predictions_checked p JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
    WHERE p.source = 'whoscored' AND p.market = '${VORTEX_MARKET}' AND ${where} ORDER BY p.id`, params)).rows as Row[];
  const joint = await jointTeamRows(where, params), ids = [...new Set([...rows, ...joint].map((r) => r.source_match_id))];
  if (!ids.length) return [];
  const fixtures = (await db.query(`SELECT ${FIXTURE} FROM season_fixtures f ${TEAMS} WHERE f.source = 'whoscored' AND f.source_match_id = ANY($1::int[])`, [ids])).rows;
  // The count per match is a scalar subquery so that the view is worked out for these matches only.
  const results = new Map((await db.query(`SELECT m.source_id, h.value AS home, a.value AS away,
      (ht.source_id = f.home_team_source_id AND at.source_id = f.away_team_source_id AND (SELECT count(*) FROM stats_verified_matches v WHERE v.match_id = m.id) = 1) AS verified
    FROM matches m JOIN season_fixtures f ON f.source = m.source AND f.source_match_id = m.source_id
    LEFT JOIN teams ht ON ht.id = m.home_team_id LEFT JOIN teams at ON at.id = m.away_team_id
    LEFT JOIN team_match_stats h ON h.match_id = m.id AND h.team_id = m.home_team_id AND h.stat_key = 'shotsTotal'
    LEFT JOIN team_match_stats a ON a.match_id = m.id AND a.team_id = m.away_team_id AND a.stat_key = 'shotsTotal'
    WHERE m.source = 'whoscored' AND m.status = 'finished' AND m.source_id = ANY($1::int[])`, [ids])).rows.map((r) => [r.source_id, r]));
  const by = new Map<number, Fixture>(fixtures.map((f) => {
    const r = results.get(f.id), ok = r?.verified === true && r.home !== null && r.away !== null;
    return [f.id, { ...f, finished: !!r, actual: ok ? { home: r.home, away: r.away, total: r.home + r.away } : null, predictions: [] }];
  }));
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${r.source_match_id}/${r.model_sha256}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  for (const g of groups.values()) {
    const m = models.get(g[0].model_sha256), f = by.get(g[0].source_match_id)!;
    // The first prediction of a run for a match is the one that counts.
    if (!m || g.length !== SIDES.length || f.predictions.some((p) => p.runId === m.runId)) continue;
    const status: Status = !f.finished ? 'waiting' : !g.every((r) => r.pre_match === true) ? 'kickoff_unclear' : f.actual ? 'scored' : 'unverified';
    f.predictions.push({ ...m, sha256: g[0].model_sha256, automatic: (g[0].forecast as { by?: string }).by === 'archive', predictedAt: g[0].predicted_at, kickoffAt: g[0].kickoff_at, status,
      sides: Object.fromEntries(g.map((r) => [r.side, { expected: r.expected, ...r.forecast }])) as Record<Side, Numbers> });
  }
  for (const r of joint) {
    const f = by.get(r.source_match_id)!, status: Status = !f.finished ? 'waiting' : r.pre_match !== true ? 'kickoff_unclear' : f.actual ? 'scored' : 'unverified';
    f.predictions.push({ runId: r.run_id, model: r.model, version: r.version, name: r.name, type: 'Joint model with line-ups', available: r.available, automatic: false, predictedAt: r.predicted_at, kickoffAt: r.kickoff_at, status,
      sides: { home: r.home, away: r.away, total: r.total }, joint: { id: r.id as unknown as number, kind: r.kind, counts: r.counts } });
  }
  for (const f of by.values()) f.predictions.sort((a, b) => a.version.localeCompare(b.version) || +a.predictedAt - +b.predictedAt);
  return [...by.values()].filter((f) => f.predictions.length).sort((a, b) => +b.kickoff_at - +a.kickoff_at || a.id - b.id);
}

/** For the common list of saved forecasts. `where` uses p (the forecast) and f (season_fixtures). */
export const savedTeams = stored;

export async function savedPredictions(q: { matchId?: number; competitionId?: number; page: number }) {
  if (q.matchId) {
    const fixtures = await stored('p.source_match_id = $1', [q.matchId]);
    return { total: fixtures.length, page: 1, pageSize: 1, fixtures };
  }
  const size = 20;
  const ids = (await getPool().query(`SELECT p.source_match_id AS id, count(*) OVER ()::int AS total
    FROM (SELECT source, source_match_id FROM matchup_predictions WHERE source = 'whoscored' AND market = '${VORTEX_MARKET}' UNION ${JOINT_MATCHES}) p JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
    WHERE ($1::int IS NULL OR f.tournament_source_id = $1)
    GROUP BY p.source_match_id, f.start_time_utc ORDER BY f.start_time_utc DESC, p.source_match_id LIMIT ${size} OFFSET $2`, [q.competitionId ?? null, (q.page - 1) * size])).rows;
  return { total: ids[0]?.total ?? 0, page: q.page, pageSize: size, fixtures: ids.length ? await stored('p.source_match_id = ANY($1::int[])', [ids.map((r) => r.id)]) : [] };
}

const identity = (text: string) => crypto.createHash('sha256').update(`${text}\n${CODE}`).digest('hex');
/** Identity of a run in the archive: its parameters and the code that evaluates them. */
export const runIdentity = (runId: string) => { const r = RUNS.find((x) => x.runId === runId); return r ? identity(r.text) : null; };

/** The run that was asked for, never another one. */
function chosenRun(runId: string): VortexRun {
  if (JOINT_RUNS.some((r) => r.runId === runId)) throw new VortexError(400, 'C5.0 Joint needs both starting line-ups. Nothing was predicted and no other model was used.');
  const chosen = RUNS.find((r) => r.runId === runId);
  if (!chosen) throw new VortexError(404, `Model run ${runId.slice(0, 12)} is not available on this server. Nothing was predicted and no other model was used.`);
  return chosen;
}
async function fixtureOf(sourceMatchId: number) {
  const f = (await getPool().query(`SELECT ${FIXTURE}, (${OPEN}) AS open FROM season_fixtures f ${TEAMS} WHERE f.source = 'whoscored' AND f.source_match_id = $1`, [sourceMatchId])).rows[0];
  if (!f) throw new VortexError(404, 'This match is not in the season calendar.');
  return f;
}
const notOpen = () => new VortexError(409, 'This match has started or is not open for predictions. Predictions are stored only before kickoff.');
function make(chosen: VortexRun, f: { competition_id: number; home_id: number; away_id: number }) {
  try { return predictVortex(chosen.run, f.competition_id, f.home_id, f.away_id); } catch (e) {
    if (e instanceof NotCovered) throw new VortexError(409, `${e.message}. Nothing was predicted and no other model was used.`);
    throw e;
  }
}

/** A forecast that is shown but not saved, with the x.5 lines on which it is not nearly certain. */
export async function previewPrediction(sourceMatchId: number, runId: string) {
  const chosen = chosenRun(runId), f = await fixtureOf(sourceMatchId);
  if (!f.open) throw notOpen();
  const made = make(chosen, f);
  return { fixture: f, runId, model: chosen.run.model, name: chosen.run.name, type: chosen.run.type, version: chosen.run.version,
    sides: Object.fromEntries(SIDES.map((s) => {
      const { expected, forecast } = made[s];
      let under = 0;
      const over = forecast.pmf.map((p, k) => { under = Math.min(1, under + p); return { line: k + 0.5, over: 1 - under, under }; }).filter((x) => x.over > 0.05 && x.under > 0.05);
      return [s, { expected, ...forecast, over }];
    })) as Record<Side, Numbers & { over: { line: number; over: number; under: number }[] }> };
}

async function store(chosen: VortexRun, f: { id: number; competition_id: number; home_id: number; away_id: number }, by?: 'archive') {
  const made = make(chosen, f), sha256 = identity(chosen.text);
  return withTransaction(async (c) => {
    await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
    await c.query('INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [sha256, chosen.run.version, chosen.run.training.trained_until, chosen.text, CODE]);
    const n = (await c.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast)
      SELECT $1, $2, $3, $4, '${VORTEX_MARKET}', r.side, 'preliminary', r.expected, r.forecast FROM jsonb_to_recordset($5::jsonb) AS r(side text, expected numeric, forecast jsonb)
      ON CONFLICT (source, source_match_id, model_sha256, market, side) DO NOTHING`,
    [f.id, f.home_id, f.away_id, sha256, JSON.stringify(SIDES.map((side) => ({ side, expected: made[side].expected, forecast: { ...made[side].forecast, ...(by && { by }) } })))])).rowCount ?? 0;
    if (n !== 0 && n !== SIDES.length) throw new Error('incomplete prediction');
    return n;
  });
}

/** Archived for every match from this many days before kickoff: the models Luka chose to compare. C5.0 Joint cannot be here, it needs line-ups. */
const AUTOMATIC = ['B2', 'C4', 'C5'];
export const TEAM_ARCHIVE_DAYS = 10;

/** Archives the runs in AUTOMATIC for every open match of the next days. They are fixed, so each match gets one forecast a run. */
export async function archiveTeams() {
  const db = getPool(), runs = RUNS.filter((r) => AUTOMATIC.includes(r.run.model));
  const fixtures = (await db.query(`SELECT ${FIXTURE} FROM season_fixtures f ${TEAMS} WHERE f.source = 'whoscored' AND f.tournament_source_id = ANY($1::int[]) AND ${OPEN}
    AND f.start_time_utc < now() + $2 * interval '1 day' ORDER BY f.start_time_utc, f.source_match_id`, [LEAGUES.map((l) => l.id), TEAM_ARCHIVE_DAYS])).rows as { id: number; competition_id: number; home_id: number; away_id: number }[];
  let predictions = 0;
  const errors: string[] = [], notCovered: string[] = [];
  for (const r of runs) {
    const have = new Set((await db.query(`SELECT DISTINCT source_match_id AS id FROM matchup_predictions WHERE source = 'whoscored' AND market = '${VORTEX_MARKET}' AND model_sha256 = $1 AND source_match_id = ANY($2::int[])`, [identity(r.text), fixtures.map((f) => f.id)])).rows.map((x) => x.id));
    for (const f of fixtures) {
      if (have.has(f.id)) continue;
      try { predictions += await store(r, f, 'archive'); } catch (e) {
        if (e instanceof VortexError) { notCovered.push(`${f.id} ${r.run.model}`); continue; }
        errors.push(`match ${f.id}, ${r.run.model}: ${(e as Error).message}`);
        if (['55P03', '57014'].includes((e as { code?: string }).code ?? '')) break;      // timed out: the next run tries again
      }
    }
  }
  if (errors.length) throw new Error(`${errors.length} VORTEX Team forecasts not archived (${predictions / SIDES.length} were): ${errors.slice(0, 5).join('; ')}`);
  return { models: runs.map((r) => r.run.version), openFixtures: fixtures.length, predictions, notCovered };
}

let timer: NodeJS.Timeout | null = null;
/** After an import, which can also bring new fixtures. The scheduled task is the safety net. */
export function archiveTeamsSoon(ms = 120_000) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; archiveTeams().catch((e) => console.error('[vortex] archive after import failed:', (e as Error).message)); }, ms);
  timer.unref();
}

/** Predicts one match with one run and archives it. The same run asked again returns what is already archived. */
export async function createPrediction(sourceMatchId: number, runId: string, by?: 'archive') {
  const chosen = chosenRun(runId), f = await fixtureOf(sourceMatchId);
  const find = async () => {
    const fixture = (await stored('p.source_match_id = $1', [sourceMatchId]))[0];
    return fixture?.predictions.some((p) => p.runId === runId) ? fixture : null;
  };
  const old = await find();
  if (old) return { created: false, runId, fixture: old };
  if (!f.open) throw notOpen();
  let rows = 0;
  try {
    rows = await store(chosen, f, by);
  } catch (e) {
    // The database has the last word on time: the match may have started between the check above and the insert.
    if ((e as { code?: string }).code === 'P0001') throw new VortexError(409, `Not saved: ${(e as Error).message}`);
    throw e;
  }
  const fixture = await find();
  if (!fixture) throw new Error('the prediction was not found after saving');
  return { created: rows > 0, runId, fixture };
}

/** Scores of the chosen runs on exactly the matches that every one of them predicted before kickoff and that have a verified result. */
export async function compareRuns(runIds: string[] | null, competitionId?: number) {
  const fixtures = await stored('($1::int IS NULL OR f.tournament_source_id = $1)', [competitionId ?? null]);
  const seen = new Map<string, Archived & { saved: number; scored: number }>();
  for (const f of fixtures) for (const p of f.predictions) {
    if (p.joint && !p.joint.counts) continue;      // a TEST forecast, or an earlier line-up of the same match
    const s = seen.get(p.runId) ?? { runId: p.runId, model: p.model, version: p.version, name: p.name, type: p.type, available: p.available, saved: 0, scored: 0 };
    s.saved++;
    if (p.status === 'scored') s.scored++;
    seen.set(p.runId, s);
  }
  const chosen = runIds ?? [];
  const of = (f: Fixture, id: string) => f.predictions.find((p) => p.runId === id && p.status === 'scored' && p.joint?.counts !== false);
  const common = chosen.length ? fixtures.filter((f) => chosen.every((id) => of(f, id))) : [];
  const rows = (id: string, sides: Side[]) => common.flatMap((f) => sides.map((s) => ({ expected: of(f, id)!.sides[s].expected, pmf: of(f, id)!.sides[s].pmf, actual: f.actual![s] })));
  return {
    runs: [...seen.values()].sort((a, b) => a.version.localeCompare(b.version) || a.runId.localeCompare(b.runId)),
    commonMatches: common.length,
    scores: chosen.map((id) => ({ runId: id, team: scoreForecasts(rows(id, ['home', 'away'])), total: scoreForecasts(rows(id, ['total'])) })),
    matches: common.map((f) => ({ id: f.id, competition_id: f.competition_id, kickoff_at: f.kickoff_at, home: f.home, away: f.away, actual: f.actual,
      expected: Object.fromEntries(chosen.map((id) => [id, Object.fromEntries(SIDES.map((s) => [s, of(f, id)!.sides[s].expected]))])) })),
  };
}
