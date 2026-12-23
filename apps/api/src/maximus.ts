// Throw-in forecasts of the five leagues, learned from the current season as its matches are imported. Two models stand side by side:
//   MAXIMUS    what every club takes and concedes
//   Achilles   the same, and the likely course of the match (who is behind and ahead, for how long)
//
//   results    finished matches of the current season with proven counts (stats_verified_matches; a missing count is left out, never read as 0)
//   state      what those results say about every club; recalculated when an import changes the results
//   forecast   one fixture from the state of its league: the same for everybody
//   archive    every forecast of the next days, once per state, in the prediction archive of migration 011 (market 'team_throw_ins')
//
// The archive works as for KAIROS (kairos.ts): a state is its own model row (settings + state + code), so each forecast can be repeated from
// the archive alone, new results give a new snapshot beside the old one, and the database refuses late, changed or duplicate rows.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setImmediate as breathe } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as A from '@fa/analytics/src/achilles.ts';
import * as X from '@fa/analytics/src/maximus.ts';
import { MAXIMUS_MARKET, MAXIMUS_SIDES, type MaximusNumbers, type MaximusResult, type MaximusSide } from '@fa/analytics/src/maximus.ts';
import { scoreForecasts } from '@fa/analytics/src/vortex.ts';
import { getPool, withTransaction } from '@fa/db';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';

export class MaximusError extends Error { constructor(public statusCode: number, message: string) { super(message); } }

/** Forecasts are archived from this many days before kickoff, again whenever new results arrive. */
export const ARCHIVE_DAYS = 10;
/** A club is forecast once it has this many matches this season, or was in the league last season. */
const MIN_MATCHES = 3;
const LEAGUES = Object.entries(KNOWN_COMPETITIONS).map(([key, { name }]) => ({ id: Number(key.split('/')[1]), name }));

// ---------------------------------------------------------------- the models
type EngineKey = 'maximus' | 'achilles';
interface When { season: string; kickoff: Date }
interface Output { sides: Record<MaximusSide, MaximusNumbers>; joint: object; course?: A.AchillesCourse }
/** What the site needs of a model. Its results, state and settings are its own business. */
interface Engine {
  key: EngineKey; modelId: string; code: string; statKey: string;
  file: { version: string; name: string; about: string; history: X.MaximusModelFile['history']; test: Record<string, unknown> };
  /** Everything beside the state that a forecast needs; stored with it. */
  settings: object;
  learn(competition: number, results: any[]): object | null;
  forecast(state: any, f: When & { home: number; away: number }): Output;
  profile(state: any, f: When, club: number): ReturnType<typeof X.profile>;
  /** The clubs of a league with history, and the season each was last seen in. */
  before(competition: number): { season: string; clubs: number[]; lastSeason: string[] } | undefined;
}
const code = (file: string) => fs.readFileSync(fileURLToPath(import.meta.resolve(`@fa/analytics/src/${file}.ts`)), 'utf8').replace(/\r\n/g, '\n');
const ENGINES: Engine[] = [];
for (const make of [
  (): Engine => { const { modelId, file } = X.loadMaximus(); return { key: 'maximus', modelId, file, statKey: file.statKey, code: code('maximus'), settings: file.params,
    learn: (c, rs) => X.learn(file, c, rs), forecast: (s, f) => X.forecast(file.params, s, f), profile: (s, f, club) => X.profile(file.params, s, f, club), before: (c) => file.leagues[String(c)] }; },
  (): Engine => { const { modelId, file } = A.loadAchilles(), { params, goals, effect, clock, pace } = file, settings = { params, goals, effect, clock, pace }; return { key: 'achilles', modelId, file, statKey: file.statKey, code: code('achilles'), settings,
    learn: (c, rs) => A.learn(file, c, rs), forecast: (s, f) => A.forecast(settings, s, f), profile: (s, f, club) => A.profile(settings, s, f, club), before: (c) => file.leagues[String(c)]?.throws }; },
]) try { ENGINES.push(make()); } catch (e) { console.error('[throw-ins] a model is not available:', (e as Error).message); }

// ---------------------------------------------------------------- results and states
interface Known { matches: Map<number, MaximusResult[]>; states: Map<number, object | null> }
interface Learned { engines: Map<EngineKey, Known>; byId: Map<number, MaximusResult>; skipped: { id: number; competition: number }[]; cutoff: string; forecasts: Map<string, Output> }
let cache: { key: string; value: Promise<Learned> } | null = null;

async function load(): Promise<Learned> {
  const end = ENGINES[0].file.history.seasons.at(-1), db = getPool(), leagues = LEAGUES.map((l) => l.id);
  // The kickoff is the later of the two known ones, so a match can only be learned later than it was played, never earlier.
  const rows = (await db.query(`SELECT m.source_id AS id, l.source_id AS competition, s.name AS season, greatest(m.kickoff_at, f.start_time_utc) AS kickoff,
      ht.source_id AS home, at.source_id AS away, hs.value::float8 AS yh, aw.value::float8 AS ya, m.home_score, m.away_score, now() AS cutoff,
      (v.match_id IS NOT NULL AND greatest(m.kickoff_at, f.start_time_utc) < now()) AS verified
    FROM matches m JOIN competitions l ON l.id = m.competition_id JOIN seasons s ON s.id = m.season_id
    JOIN teams ht ON ht.id = m.home_team_id JOIN teams at ON at.id = m.away_team_id
    LEFT JOIN season_fixtures f ON f.source = m.source AND f.source_match_id = m.source_id
    LEFT JOIN stats_verified_matches v ON v.match_id = m.id
    LEFT JOIN team_match_stats hs ON hs.match_id = m.id AND hs.team_id = m.home_team_id AND hs.stat_key = $3
    LEFT JOIN team_match_stats aw ON aw.match_id = m.id AND aw.team_id = m.away_team_id AND aw.stat_key = $3
    WHERE m.source = 'whoscored' AND m.status = 'finished' AND l.source_id = ANY($1::int[]) AND s.name > $2 ORDER BY m.kickoff_at, m.source_id`, [leagues, end, ENGINES[0].statKey])).rows;
  const matches = new Map<number, MaximusResult[]>(LEAGUES.map((l) => [l.id, []])), byId = new Map<number, MaximusResult>(), skipped: Learned['skipped'] = [], score = new Map<number, [number, number]>();
  for (const r of rows) {
    if (!r.verified || r.yh === null || r.ya === null) { skipped.push({ id: r.id, competition: r.competition }); continue; }
    const x: MaximusResult = { id: r.id, season: r.season, kickoff: r.kickoff.toISOString(), home: r.home, away: r.away, yh: r.yh, ya: r.ya };
    matches.get(r.competition)!.push(x); byId.set(r.id, x); score.set(r.id, [r.home_score, r.away_score]);
  }
  const L: Learned = { engines: new Map(), byId, skipped, cutoff: (rows[0]?.cutoff ?? new Date()).toISOString(), forecasts: new Map() };
  for (const e of ENGINES) {
    try {
      const mine: Map<number, MaximusResult[]> = e.key === 'achilles' ? await withGoals(matches, score, leagues, end!) : matches;
      L.engines.set(e.key, { matches: mine, states: new Map([...mine].map(([c, ms]) => [c, e.learn(c, ms)])) });
    } catch (x) {
      // One model must not take the other one down.
      if (e === ENGINES[0]) throw x;
      console.error(`[throw-ins] ${e.file.name} could not learn:`, (x as Error).message);
    }
  }
  return L;
}

/** The same matches with their goals. A match whose goals do not add up to its score is left out: its course is not known. */
async function withGoals(matches: Map<number, MaximusResult[]>, score: Map<number, [number, number]>, leagues: number[], end: string) {
  const goals = new Map<number, A.Goal[]>();
  // An own goal counts for the other side.
  for (const r of (await getPool().query(`SELECT m.source_id AS id, e.period, e.minute * 60 + e.second AS t, ((e.team_id = m.home_team_id) <> coalesce(e.is_own_goal, false))::int AS home
    FROM matches m JOIN competitions l ON l.id = m.competition_id JOIN seasons s ON s.id = m.season_id JOIN match_events e ON e.match_id = m.id
    WHERE e.is_goal AND m.source = 'whoscored' AND m.status = 'finished' AND l.source_id = ANY($1::int[]) AND s.name > $2 ORDER BY m.source_id, e.period, t, e.source_event_id`, [leagues, end])).rows) goals.set(r.id, [...(goals.get(r.id) ?? []), [r.period, r.t, r.home]]);
  return new Map([...matches].map(([c, ms]) => [c, ms.flatMap((x) => {
    const g = goals.get(x.id) ?? [], [h, a] = score.get(x.id)!, home = g.filter((y) => y[2] === 1).length;
    return g.every(([p, t, s]) => (p === 1 || p === 2) && t !== null && s !== null) && home === h && g.length - home === a ? [{ ...x, goals: g }] : [];
  })]));
}

/** Results and states, worked out once for each version of the imported data. */
async function learned(): Promise<Learned> {
  if (ENGINES[0]?.key !== 'maximus') throw new MaximusError(503, 'The MAXIMUS model is not available on this server.');
  const k = (await getPool().query(`SELECT (SELECT count(*) || '/' || coalesce(max(last_imported_at)::text, '') || '/' || coalesce(max(updated_at)::text, '') FROM matches) || '/' || (SELECT coalesce(max(updated_at)::text, '') FROM season_fixtures) AS key`)).rows[0].key as string;
  if (cache?.key !== k) {
    const entry = { key: k, value: load() };
    cache = entry;
    entry.value.catch(() => { if (cache === entry) cache = null; });
  }
  return cache!.value;
}
const ready = (L: Learned) => ENGINES.filter((e) => L.engines.has(e.key));

/** Identity of a model with the knowledge it has now about one league: this text is what the archive stores. */
function snapshot(L: Learned, e: Engine, competition: number) {
  const f = e.file, known = L.engines.get(e.key)!, ms = known.matches.get(competition) ?? [], state = known.states.get(competition) ?? null;
  const data = crypto.createHash('sha256').update(JSON.stringify([...ms].sort((a, b) => a.id - b.id))).digest('hex');
  const through = ms.length ? new Date(Math.max(...ms.map((x) => Date.parse(x.kickoff)))).toISOString() : f.history.until;
  const text = JSON.stringify({ engine: e.key, version: f.version, name: f.name, modelId: e.modelId, market: MAXIMUS_MARKET, competition, data: { matches: ms.length, through, sha256: data }, params: e.settings, state });
  return { e, text, state, through, matches: ms.length, sha256: crypto.createHash('sha256').update(`${text}\n${e.code}`).digest('hex') };
}
type Snapshot = ReturnType<typeof snapshot>;

// ---------------------------------------------------------------- fixtures
// The conditions of the archive's own trigger, so that only matches it would accept are offered.
const OPEN = `f.start_time_utc > now() AND coalesce(f.elapsed, '') = '' AND f.home_score IS NULL AND f.away_score IS NULL
  AND NOT EXISTS (SELECT 1 FROM matches x WHERE x.source = f.source AND x.source_id = f.source_match_id AND (x.status IS DISTINCT FROM 'scheduled' OR x.kickoff_at <= now()))`;
const FIXTURE = `f.source_match_id AS id, f.tournament_source_id AS competition_id, s.name AS season, f.start_time_utc AS kickoff_at, f.home_team_source_id AS home_id, f.away_team_source_id AS away_id,
  coalesce(h.name, f.home_team_name, 'Team ' || f.home_team_source_id) AS home, coalesce(a.name, f.away_team_name, 'Team ' || f.away_team_source_id) AS away, (${OPEN}) AS open`;
const FROM = `FROM season_fixtures f JOIN competitions c ON c.source = f.source AND c.source_id = f.tournament_source_id JOIN seasons s ON s.competition_id = c.id AND s.source_id = f.season_source_id
  LEFT JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id LEFT JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id`;
interface Fixture { id: number; competition_id: number; season: string; kickoff_at: Date; home_id: number; away_id: number; home: string; away: string; open: boolean }

/** Why a model has no forecast for a fixture; null when it can have one. */
function missing(L: Learned, e: Engine, f: Fixture): string | null {
  const before = e.before(f.competition_id), known = L.engines.get(e.key)!, ms = known.matches.get(f.competition_id) ?? [];
  if (!known.states.get(f.competition_id)) return 'No finished match of this league has been imported yet.';
  for (const [id, name] of [[f.home_id, f.home], [f.away_id, f.away]] as const) {
    const n = ms.filter((x) => x.season === f.season && (x.home === id || x.away === id)).length;
    const i = before ? before.clubs.indexOf(id) : -1, old = i >= 0 && before!.lastSeason[i] === before!.season;
    if (n < MIN_MATCHES && !old) return `Not enough data on ${name}: ${n} of at least ${MIN_MATCHES} matches this season, and no earlier season.`;
  }
  return null;
}

/** Kept until the next import; without the joint table, which nobody reads here. */
function predict(L: Learned, s: Snapshot, f: Fixture): Output {
  const key = `${s.sha256}/${f.season}/${+f.kickoff_at}/${f.home_id}/${f.away_id}`;
  let r = L.forecasts.get(key);
  if (!r) { const { sides, joint, course } = s.e.forecast(s.state!, { season: f.season, kickoff: f.kickoff_at, home: f.home_id, away: f.away_id }); r = { sides, joint, ...(course && { course }) }; L.forecasts.set(key, r); }
  return r;
}
const slim = (n: MaximusNumbers): MaximusNumbers => { let k = n.pmf.length; while (k > 1 && n.pmf[k - 1] < 1e-12) k--; return { ...n, pmf: n.pmf.slice(0, k) }; };
/** The rows of the archive: every number the site shows, and with the total everything needed to rebuild the joint table. */
const archiveRows = (L: Learned, s: Snapshot, r: Output) => MAXIMUS_SIDES.map((side) => {
  const { expected, ...rest } = slim(r.sides[side]);
  return { side, status: 'preliminary', expected, forecast: { ...rest, dataCutoff: L.cutoff, learnedMatches: s.matches, ...(side === 'total' && { joint: r.joint, ...(r.course && { course: r.course }) }) } };
});

/** Every open match of a league with the three expected values of each model. */
export async function maximusFixtures(competition: number) {
  const L = await learned(), snaps = ready(L).map((e) => snapshot(L, e, competition));
  const rows = (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND ${OPEN} ORDER BY f.start_time_utc, f.source_match_id LIMIT 40`, [competition])).rows as Fixture[];
  const fixtures = [];
  for (const f of rows) {
    const models: Partial<Record<EngineKey, { expected: Record<MaximusSide, number>; interval80: [number, number] }>> = {};
    for (const s of snaps) if (!missing(L, s.e, f)) { const { sides } = predict(L, s, f); models[s.e.key] = { expected: Object.fromEntries(MAXIMUS_SIDES.map((k) => [k, sides[k].expected])) as Record<MaximusSide, number>, interval80: sides.total.interval80 }; }
    fixtures.push({ ...f, models });
    await breathe();                                                       // a long list must not hold up other requests
  }
  return { competition: LEAGUES.find((l) => l.id === competition)?.name ?? null, fixtures };
}

// ---------------------------------------------------------------- archive
/** Archives every model, each for itself: what goes wrong with one does not stop the other. */
export async function archiveMaximus() {
  const L = await learned(), db = getPool();
  const fixtures = (await db.query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.tournament_source_id = ANY($1::int[]) AND ${OPEN} AND f.start_time_utc < now() + $2 * interval '1 day' ORDER BY f.start_time_utc, f.source_match_id`, [LEAGUES.map((l) => l.id), ARCHIVE_DAYS])).rows as Fixture[];
  let predictions = 0, fresh = 0;
  const errors: string[] = ENGINES.filter((e) => !L.engines.has(e.key)).map((e) => `${e.file.name} could not learn`), insufficientData = new Set<number>();
  for (const e of ready(L)) for (const { id: competition } of LEAGUES) {
    try {
      const open = fixtures.filter((f) => { if (f.competition_id !== competition) return false; const no = missing(L, e, f); if (no) insufficientData.add(f.id); return !no; });
      if (!open.length) continue;
      const s = snapshot(L, e, competition);
      const have = new Set((await db.query(`SELECT DISTINCT source_match_id AS id FROM matchup_predictions WHERE source = 'whoscored' AND market = '${MAXIMUS_MARKET}' AND model_sha256 = $1 AND source_match_id = ANY($2::int[])`, [s.sha256, open.map((f) => f.id)])).rows.map((r) => r.id));
      const due = open.filter((f) => !have.has(f.id));
      if (due.length) await db.query('INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [s.sha256, e.file.version, s.through, s.text, e.code]);
      for (const f of due) {
        try {
          const rows = archiveRows(L, s, predict(L, s, f));
          // One transaction per match: a forecast is archived completely or not at all.
          predictions += await withTransaction(async (c) => {
            await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
            return (await c.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast)
              SELECT $1, $2, $3, $4, '${MAXIMUS_MARKET}', r.side, r.status, r.expected, r.forecast FROM jsonb_to_recordset($5::jsonb) AS r(side text, status text, expected numeric, forecast jsonb)
              ON CONFLICT (source, source_match_id, model_sha256, market, side) DO NOTHING`, [f.id, f.home_id, f.away_id, s.sha256, JSON.stringify(rows)])).rowCount ?? 0;
          });
          fresh++;
        } catch (x) {
          errors.push(`${e.file.name}, match ${f.id}: ${(x as Error).message}`);
          if (['55P03', '57014'].includes((x as { code?: string }).code ?? '')) break;      // timed out: the next run tries again
        }
      }
    } catch (x) { errors.push(`${e.file.name}, league ${competition}: ${(x as Error).message}`); }
  }
  if (errors.length) throw new Error(`${errors.length} throw-in forecasts not archived (${fresh} were): ${errors.slice(0, 5).join('; ')}`);
  return { openFixtures: fixtures.length, newForecasts: fresh, predictions, learnedMatches: L.byId.size, notProven: L.skipped.map((x) => x.id).slice(0, 50), insufficientData: [...insufficientData] };
}

let timer: NodeJS.Timeout | null = null;
/** After an import: archive forecasts with the new results once no other import has followed for a while. The scheduled task is the safety net. */
export function archiveMaximusSoon(ms = 90_000) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; archiveMaximus().catch((e) => console.error('[throw-ins] archive after import failed:', (e as Error).message)); }, ms);
  timer.unref();
}

// ---------------------------------------------------------------- reading
interface Saved { engine: EngineKey; name: string; version: string; sha256: string; predictedAt: Date; dataCutoff: string; learnedMatches: number; preMatch: boolean | null; sides: Record<MaximusSide, MaximusNumbers> }

async function saved(ids: number[]): Promise<Map<number, Saved[]>> {
  const rows = (await getPool().query(`SELECT p.source_match_id, p.side, p.expected::float8 AS expected, p.forecast, p.model_sha256, p.predicted_at, p.pre_match, m.version, m.params->>'engine' AS engine, m.params->>'name' AS name
    FROM matchup_predictions_checked p JOIN matchup_models m ON m.sha256 = p.model_sha256
    WHERE p.source = 'whoscored' AND p.market = '${MAXIMUS_MARKET}' AND p.source_match_id = ANY($1::int[]) ORDER BY p.id`, [ids])).rows;
  const by = new Map<string, any[]>(), out = new Map<number, Saved[]>();
  for (const r of rows) { const k = `${r.source_match_id}/${r.model_sha256}`; by.set(k, [...(by.get(k) ?? []), r]); }
  for (const g of by.values()) {
    if (g.length !== MAXIMUS_SIDES.length) continue;
    const { dataCutoff, learnedMatches } = g[0].forecast;
    out.set(g[0].source_match_id, [...(out.get(g[0].source_match_id) ?? []), { engine: g[0].engine, name: g[0].name, version: g[0].version, sha256: g[0].model_sha256, predictedAt: g[0].predicted_at, dataCutoff, learnedMatches, preMatch: g[0].pre_match,
      sides: Object.fromEntries(g.map((r) => [r.side, { expected: r.expected, interval80: r.forecast.interval80, interval95: r.forecast.interval95, pmf: r.forecast.pmf, over: r.forecast.over }])) as Saved['sides'] }]);
  }
  return out;
}

const result = (L: Learned, id: number) => { const r = L.byId.get(id); return r ? { home: r.yh, away: r.ya, total: r.yh + r.ya } : null; };
/** Proven results of the given matches, by the same rule the models learn by. */
export async function maximusActuals(ids: number[]) { const L = await learned(); return new Map(ids.flatMap((id) => { const r = result(L, id); return r ? [[id, r] as const] : []; })); }

export async function maximusInfo() {
  const L = await learned();
  return { market: MAXIMUS_MARKET, archiveDays: ARCHIVE_DAYS, models: ready(L).map((e) => ({ engine: e.key, modelId: e.modelId, name: e.file.name, version: e.file.version, about: e.file.about, history: e.file.history, test: e.file.test,
    learned: Object.fromEntries(LEAGUES.map((l) => [l.id, L.engines.get(e.key)!.matches.get(l.id)!.length])) })),
    competitions: LEAGUES.map((l) => ({ ...l, proven: L.engines.get('maximus')!.matches.get(l.id)!.length, notProven: L.skipped.filter((x) => x.competition === l.id).length })) };
}

/** One fixture: the forecasts from today's knowledge, or, once it is not open any more, what was archived before kickoff. */
export async function maximusForecast(sourceMatchId: number) {
  const f = (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.source_match_id = $1`, [sourceMatchId])).rows[0] as Fixture | undefined;
  if (!f) throw new MaximusError(404, 'This match is not in the season calendar.');
  const L = await learned(), archived = (await saved([f.id])).get(f.id) ?? [], base = { fixture: f, actual: result(L, f.id), archived, archiveDays: ARCHIVE_DAYS, models: [], notImported: 0 };
  if (!f.open) return { ...base, status: 'closed' as const, reason: 'This match has started, is over or is postponed. Forecasts are made only before kickoff.' };
  const able = ready(L).filter((e) => !missing(L, e, f));
  if (!able.length) return { ...base, status: 'unavailable' as const, reason: missing(L, ENGINES[0], f) };
  // Matches of either club that should be over but are not learned yet: the forecasts do not know them.
  const past = (await getPool().query(`SELECT f.source_match_id AS id FROM season_fixtures f WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND f.start_time_utc < now() - interval '3 hours'
    AND coalesce(f.elapsed, '') !~* '^(post|can|abd|susp)' AND (f.home_team_source_id = ANY($2::int[]) OR f.away_team_source_id = ANY($2::int[]))`, [f.competition_id, [f.home_id, f.away_id]])).rows as { id: number }[];
  return { ...base, status: 'available' as const, reason: null, notImported: past.filter((x) => !L.byId.has(x.id)).length, models: able.map((e) => {
    const s = snapshot(L, e, f.competition_id), r = predict(L, s, f), club = (id: number) => e.profile(s.state!, { season: f.season, kickoff: f.kickoff_at }, id);
    return { engine: e.key, name: e.file.name, version: e.file.version, learnedMatches: s.matches, learnedThrough: s.through, snapshot: s.sha256, sides: Object.fromEntries(MAXIMUS_SIDES.map((k) => [k, slim(r.sides[k])])) as Record<MaximusSide, MaximusNumbers>,
      clubs: { home: club(f.home_id), away: club(f.away_id) }, course: r.course ?? null, archivedAt: archived.find((x) => x.sha256 === s.sha256)?.predictedAt ?? null };
  }) };
}

/** Archived forecasts against results: for every match and model the last snapshot before kickoff. */
export async function maximusRecord(competition?: number) {
  const L = await learned();
  const ids = (await getPool().query(`SELECT DISTINCT p.source_match_id AS id FROM matchup_predictions p JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
    WHERE p.source = 'whoscored' AND p.market = '${MAXIMUS_MARKET}' AND ($1::int IS NULL OR f.tournament_source_id = $1)`, [competition ?? null])).rows.map((r) => r.id as number);
  const all = ids.length ? await saved(ids) : new Map<number, Saved[]>(), fixtures = ids.length ? (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.source_match_id = ANY($1::int[]) ORDER BY f.start_time_utc DESC, f.source_match_id`, [ids])).rows as Fixture[] : [];
  type Row = { f: Fixture; actual: Record<MaximusSide, number> | null; last: Saved | null; snapshots: number };
  const scores = (rows: Row[]) => (rows.length ? Object.fromEntries(MAXIMUS_SIDES.map((s) => [s, scoreForecasts(rows.map((r) => ({ ...r.last!.sides[s], actual: r.actual![s] })))])) : null);
  const models = ENGINES.map((e) => {
    // preMatch is true only if the forecast came before every kickoff known for the match.
    const rows: Row[] = fixtures.flatMap((f) => { const mine = (all.get(f.id) ?? []).filter((x) => x.engine === e.key); return mine.length ? [{ f, actual: result(L, f.id), last: mine.filter((x) => x.preMatch === true).at(-1) ?? null, snapshots: mine.length }] : []; });
    return { e, rows, scored: rows.filter((r) => r.actual && r.last) };
  });
  // Fair only on the same matches: those every model forecast before kickoff.
  const common = models.map((m) => new Set(m.scored.map((r) => r.f.id))).reduce((a, b) => new Set([...a].filter((id) => b.has(id))));
  return { models: models.map(({ e, rows, scored }) => ({ engine: e.key, name: e.file.name, version: e.file.version, archivedMatches: rows.length, scored: scored.length, scores: scores(scored),
    matches: rows.slice(0, 100).map((r) => ({ ...r.f, actual: r.actual, snapshots: r.snapshots, expected: r.last ? Object.fromEntries(MAXIMUS_SIDES.map((s) => [s, r.last!.sides[s].expected])) : null, interval80: r.last?.sides.total.interval80 ?? null })) })),
    common: { matches: common.size, scores: models.map(({ e, scored }) => ({ engine: e.key, name: e.file.name, scores: scores(scored.filter((r) => common.has(r.f.id))) })) } };
}
