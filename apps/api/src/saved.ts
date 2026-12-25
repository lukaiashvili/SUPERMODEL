// Forecasts saved by hand, the same way in every market, and what became of them.
//
// Saving stores no new numbers. It marks a forecast of the prediction archive (migration 011), optionally with a line and Over or Under for each
// side. A mark is a row of the same archive under a market name of its own, so the database's rules hold for it too: it sets the time, refuses a
// match that has started, and nothing can be changed, doubled or deleted later.
//   saved/<archive market>/<REAL|TEST>          the forecast itself, one row a side
//   saved/<archive market>/<REAL|TEST>/<line>   one pick; the unique key allows one of Over and Under for each side, line and forecast
// Every other reader of the archive asks for its own market, so marks never reach a model, the automatic archive, its Record or a comparison.
//
// Player forecasts belong to line-ups and are saved by vortex-player.ts; here they are only read, so that all results stand in one list.
import type { PoolClient } from 'pg';
import { getPool, withTransaction } from '@fa/db';
import { archiveCorners, cornersActuals, cornersForecast } from './corners.ts';
import { archiveHector, hectorActuals, hectorForecast } from './hector.ts';
import { archiveKairos, ARCHIVE_DAYS, kairosActuals, kairosForecast } from './kairos.ts';
import { archiveMaximus, maximusActuals, maximusForecast } from './maximus.ts';
import { archiveNemesis, nemesisActuals, nemesisForecast } from './nemesis.ts';
import { createPrediction, runIdentity, savedTeams, type Status } from './vortex.ts';
import { savedPlayerForecasts } from './vortex-player.ts';

export const MARKETS = { shots: 'team_shots_total', offsides: 'team_offsides', throwins: 'team_throw_ins', fouls: 'team_fouls', cards: 'team_cards', corners: 'team_corners' } as const;
export type Market = keyof typeof MARKETS;
export type Kind = 'REAL' | 'TEST';
type Side = 'home' | 'away' | 'total';
type Bet = 'over' | 'under';
const SIDES: Side[] = ['home', 'away', 'total'];
export interface PickInput { line: number; bet: Bet }
export interface SaveRequest { market: Market; matchId: number; snapshot: string; kind: Kind; picks: Partial<Record<Side, PickInput>> }

export class SaveError extends Error { constructor(public statusCode: number, message: string) { super(message); } }

/** Chance of more, or of not more, than an x.5 line. */
const chance = (pmf: number[], { line, bet }: PickInput) => { const under = Math.min(1, pmf.reduce((s, p, k) => (k < line ? s + p : s), 0)); return bet === 'under' ? under : 1 - under; };

// ---------------------------------------------------------------- saving
interface Row { id: string; side: Side; pmf: number[] }
const archivedRows = async (market: Market, matchId: number, sha: string): Promise<Row[]> => (await getPool().query(`SELECT id, side, forecast->'pmf' AS pmf FROM matchup_predictions
  WHERE source = 'whoscored' AND source_match_id = $1 AND market = $2 AND model_sha256 = $3`, [matchId, MARKETS[market], sha])).rows;

/** Markets whose model learns from every import: a forecast is named by the state it was made from. */
export const LEARNING = {
  offsides: { forecast: kairosForecast, archive: archiveKairos, actuals: kairosActuals },
  throwins: { forecast: maximusForecast, archive: archiveMaximus, actuals: maximusActuals },
  fouls: { forecast: hectorForecast, archive: archiveHector, actuals: hectorActuals },
  cards: { forecast: nemesisForecast, archive: archiveNemesis, actuals: nemesisActuals },
  corners: { forecast: cornersForecast, archive: archiveCorners, actuals: cornersActuals },
};

/** The archived forecasts of all three sides, by state, of what the user looked at. Shots are named by their model run, whose forecast never changes. What is not archived yet is archived now, in the way its market
 *  always does it. A state that could not be archived is missing in the answer. */
export async function archivedStates(market: Market, matchId: number, snapshots: string[]): Promise<Map<string, Row[]>> {
  if (market === 'shots') {
    const out = new Map<string, Row[]>();
    for (const run of snapshots) { await createPrediction(matchId, run, 'archive'); out.set(run, await archivedRows(market, matchId, runIdentity(run)!)); }      // asked again it returns what is there
    return out;
  }
  const engine = LEARNING[market], f = await engine.forecast(matchId);
  if (f.status !== 'available') throw new SaveError(409, `Not saved: ${f.reason}`);
  if (!snapshots.every((s) => f.models.some((m: { snapshot: string }) => m.snapshot === s))) throw new SaveError(409, 'Not saved: new results have been imported since you opened this page. Reload it and check the new numbers first.');
  const read = async () => new Map((await Promise.all(snapshots.map(async (s) => [s, await archivedRows(market, matchId, s)] as const))).filter(([, rows]) => rows.length === SIDES.length));
  const have = await read();
  if (have.size === snapshots.length) return have;
  if (+f.fixture.kickoff_at > Date.now() + ARCHIVE_DAYS * 86_400_000) throw new SaveError(409, `Not saved: this forecast still changes with every round. It can be saved from ${ARCHIVE_DAYS} days before kickoff.`);
  // The whole archive run, not this match alone: the Record must not consist of the matches somebody picked.
  await engine.archive().catch((e: Error) => console.error('[saved] archive before saving failed:', e.message));
  return read();
}

/** Proven results of the given matches, as the forecasts of the market are scored. */
export const actualsOf = async (market: Market, ids: number[]): Promise<Map<number, Record<Side, number>>> => (market === 'shots'
  ? new Map((await savedTeams('p.source_match_id = ANY($1::int[])', [ids])).flatMap((f) => (f.actual ? [[f.id, f.actual] as const] : []))) : LEARNING[market].actuals(ids));

/** The archived forecast the user looked at. */
async function archivedForecast(q: SaveRequest): Promise<{ sha: string; rows: Row[] }> {
  const rows = (await archivedStates(q.market, q.matchId, [q.snapshot])).get(q.snapshot);
  if (!rows) throw new SaveError(409, 'Not saved: the forecast could not be archived. Try again in a minute.');
  return { sha: q.market === 'shots' ? runIdentity(q.snapshot)! : q.snapshot, rows };
}

const mark = async (c: PoolClient, market: string, predictionId: string, extra: object) => (await c.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast)
  SELECT source_match_id, home_team_source_id, away_team_source_id, model_sha256, $1, side, model_status, expected, jsonb_build_object('predictionId', id) || $3::jsonb FROM matchup_predictions WHERE id = $2
  ON CONFLICT (source, source_match_id, model_sha256, market, side) DO NOTHING`, [market, predictionId, JSON.stringify(extra)])).rowCount ?? 0;

/** Saves the forecast of all three sides and the given picks, all or nothing. The same request again stores nothing new. */
export async function saveForecast(q: SaveRequest) {
  const { sha, rows } = await archivedForecast(q), base = `saved/${MARKETS[q.market]}/${q.kind}`;
  if (rows.length !== SIDES.length) throw new Error('the archived forecast is not complete');
  const picks = SIDES.flatMap((side) => {
    const p = q.picks[side], row = rows.find((r) => r.side === side)!;
    if (!p) return [];
    const probability = chance(row.pmf, p);
    if (!(probability > 0.001 && probability < 0.999)) throw new SaveError(400, `Not saved: the line ${p.line} is too far from the forecast to say anything (${side}).`);
    return [{ side, id: row.id, ...p, probability }];
  });
  try {
    const created = await withTransaction(async (c) => {
      await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
      let n = 0;
      for (const r of rows) n += await mark(c, base, r.id, {});
      for (const { id, side, line, bet, probability } of picks) {
        const made = await mark(c, `${base}/${line}`, id, { line, bet, probability });
        n += made;
        if (made) continue;
        const old = (await c.query(`SELECT forecast->>'bet' AS bet FROM matchup_predictions WHERE source_match_id = $1 AND model_sha256 = $2 AND market = $3 AND side = $4`, [q.matchId, sha, `${base}/${line}`, side])).rows[0]?.bet;
        if (old !== bet) throw new SaveError(409, `Not saved: ${old === 'over' ? 'Over' : 'Under'} ${line} is already saved for this side (${side}), and a saved pick cannot be changed.`);
      }
      return n;
    });
    const item = (await savedForecasts({ matchId: q.matchId })).items.find((x) => x.market === q.market && x.kind === q.kind && x.sha256 === sha);
    if (!item) throw new Error('the forecast was not found after saving');
    return { created: created > 0, item };
  } catch (e) {
    // The database has the last word on time: the match may have started since the check above.
    if ((e as { code?: string }).code === 'P0001') throw new SaveError(409, `Not saved: ${(e as Error).message}`);
    throw e;
  }
}

// ---------------------------------------------------------------- reading
export interface AutomaticSide { expected: number; interval80: [number, number]; actual: number | null }
export interface SavedSide extends AutomaticSide { promised: number }
export interface SavedPick extends PickInput { side: Side; probability: number; savedAt: Date; won: boolean | null; counts: boolean }
export interface Item {
  market: Market | 'players'; kind: Kind; sha256: string; id: number | null; model: string; version: string; savedAt: Date; status: Status;
  /** Of several saves of one model for a match only the last one before kickoff counts in the summary. */
  counts: boolean;
  fixture: { id: number; competition_id: number; kickoff_at: Date; home: string; away: string };
  sides: Partial<Record<Side, SavedSide>>; picks: SavedPick[]; players: { n: number; inside: number; promised: number } | null;
}
interface Numbers { expected: number; interval80: [number, number]; pmf: number[] }
const promised = (x: { interval80: [number, number]; pmf: number[] }) => x.pmf.slice(x.interval80[0], x.interval80[1] + 1).reduce((s, p) => s + p, 0);
const side = (x: Numbers, actual: number | null | undefined): SavedSide => ({ expected: x.expected, interval80: x.interval80, promised: promised(x), actual: actual ?? null });
const inside = (x: SavedSide) => x.actual !== null && x.interval80[0] <= x.actual && x.actual <= x.interval80[1];

/** A forecast the site archived by itself. It is shown beside the saves of a person and never enters their summary. */
export type Automatic = Omit<Item, 'kind' | 'id' | 'counts' | 'picks' | 'players' | 'sides'> & { sides: Partial<Record<Side, AutomaticSide>> };
/** Played matches stay in the list this long; after that the Record of the market has them. */
const AUTOMATIC_DAYS = 7;

const TEAMS = `LEFT JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id LEFT JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id`;
const FIXTURE = `f.tournament_source_id AS competition_id, f.start_time_utc AS kickoff_at, coalesce(h.name, f.home_team_name, 'Team ' || f.home_team_source_id) AS home, coalesce(a.name, f.away_team_name, 'Team ' || f.away_team_source_id) AS away`;

export async function savedForecasts(q: { matchId?: number; competitionId?: number }) {
  const where = '($1::int IS NULL OR p.source_match_id = $1) AND ($2::int IS NULL OR f.tournament_source_id = $2)', params = [q.matchId ?? null, q.competitionId ?? null];
  const marks = (await getPool().query(`SELECT p.source_match_id AS id, p.market, p.side, p.model_sha256, p.predicted_at, p.pre_match, p.match_finished, p.forecast, x.expected::float8 AS expected, x.forecast->'interval80' AS interval80, x.forecast->'pmf' AS pmf,
      m.version, concat_ws(' ', m.params->>'model', m.params->>'name') AS model, ${FIXTURE}
    FROM matchup_predictions_checked p JOIN matchup_predictions x ON x.id = (p.forecast->>'predictionId')::bigint JOIN matchup_models m ON m.sha256 = p.model_sha256
    JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id ${TEAMS}
    WHERE p.source = 'whoscored' AND p.market LIKE 'saved/%' AND ${where} ORDER BY p.id`, params)).rows;
  const teams = await savedTeams(where, params), players = await savedPlayerForecasts(where, params);
  const of = (m: Market) => [...new Set(marks.filter((r) => r.market.startsWith(`saved/${MARKETS[m]}/`)).map((r) => r.id as number))];
  const [offsides, throwins, fouls, cards, corners] = await Promise.all((['offsides', 'throwins', 'fouls', 'cards', 'corners'] as const).map((m) => { const ids = of(m); return ids.length ? LEARNING[m].actuals(ids) : new Map(); }));
  const actuals: Record<Market, Map<number, Record<Side, number>>> = { shots: new Map(teams.flatMap((f) => (f.actual ? [[f.id, f.actual] as const] : []))), offsides, throwins, fouls, cards, corners };

  const items: Item[] = [], by = new Map<string, any[]>();
  for (const r of marks) { const [, name, kind] = r.market.split('/'), k = `${r.id}/${name}/${kind}/${r.model_sha256}`; by.set(k, [...(by.get(k) ?? []), r]); }
  for (const g of by.values()) {
    const [, name, kind] = g[0].market.split('/'), market = (Object.keys(MARKETS) as Market[]).find((m) => MARKETS[m] === name)!, r = g[0], actual = actuals[market].get(r.id);
    const status: Status = !r.match_finished ? 'waiting' : g.some((x) => x.pre_match !== true) ? 'kickoff_unclear' : actual ? 'scored' : 'unverified';
    const known = status === 'scored' ? actual! : null;
    items.push({ market, kind, sha256: r.model_sha256, id: null, model: r.model, version: r.version, savedAt: r.predicted_at, status, counts: false, players: null,
      fixture: { id: r.id, competition_id: r.competition_id, kickoff_at: r.kickoff_at, home: r.home, away: r.away },
      sides: Object.fromEntries(g.filter((x) => x.market.split('/').length === 3).map((x) => [x.side, side(x, known?.[x.side as Side])])),
      picks: g.filter((x) => x.market.split('/').length === 4).map((x) => ({ side: x.side, line: x.forecast.line, bet: x.forecast.bet, probability: x.forecast.probability, savedAt: x.predicted_at, counts: false,
        won: known ? (known[x.side as Side] > x.forecast.line) === (x.forecast.bet === 'over') : null })) });
  }
  // Team shots saved before marks existed: made by hand, by the button that generated and saved at once.
  // Rows of the automatic archive say so and are not somebody's saves.
  const marked = new Set(items.filter((x) => x.market === 'shots').map((x) => `${x.fixture.id}/${x.sha256}`));
  for (const f of teams) for (const p of f.predictions) {
    if (p.joint || p.automatic || marked.has(`${f.id}/${p.sha256}`)) continue;
    const known = p.status === 'scored' ? f.actual! : null;
    items.push({ market: 'shots', kind: 'REAL', sha256: p.sha256!, id: null, model: `${p.model} ${p.name}`, version: p.version, savedAt: p.predictedAt, status: p.status, counts: false, players: null, picks: [],
      fixture: { id: f.id, competition_id: f.competition_id, kickoff_at: f.kickoff_at, home: f.home, away: f.away }, sides: Object.fromEntries(SIDES.map((s) => [s, side(p.sides[s], known?.[s])])) });
  }
  for (const p of players) {
    const known = p.actualTeam && p.actualTeam.home !== null && p.actualTeam.away !== null ? p.actualTeam as { home: number; away: number } : null, all = [...p.forecast.home.players, ...p.forecast.away.players];
    // As in the comparison of VORTEX Player: a selected player who did not start is not scored.
    const started = p.actual ? all.filter((x) => p.actual![x.playerId].started && p.actual![x.playerId].shots !== null) : [];
    const total = p.forecast.joint?.total;
    items.push({ market: 'players', kind: p.kind, sha256: p.lineupsSha256, id: p.id, model: p.model.runId === p.teamModel.runId ? `${p.model.model} ${p.model.name}` : `${p.model.model} ${p.model.name} + ${p.teamModel.model} ${p.teamModel.name}`, version: p.model.version,
      savedAt: p.predictedAt, status: p.status, counts: false, picks: [], fixture: { id: p.matchId, competition_id: p.competitionId, kickoff_at: p.kickoffAt, home: p.home, away: p.away },
      sides: { home: side(p.forecast.home.team, known?.home), away: side(p.forecast.away.team, known?.away), ...(total && { total: side(total, known && known.home + known.away) }) },
      players: p.actual ? { n: started.length, promised: started.reduce((s, x) => s + promised(x), 0), inside: started.filter((x) => { const y = p.actual![x.playerId].shots!; return x.interval80[0] <= y && y <= x.interval80[1]; }).length } : null });
  }

  // The last save before kickoff counts, for the forecast and for each pick on its own.
  const last = new Map<string, { counts: boolean }>(), key = (x: Item) => `${x.fixture.id}/${x.market}/${x.kind}/${x.model}`;
  for (const x of [...items].sort((a, b) => +a.savedAt - +b.savedAt)) if (x.status !== 'kickoff_unclear') last.set(key(x), x);
  for (const { x, p } of items.flatMap((x) => x.picks.map((p) => ({ x, p }))).sort((a, b) => +a.p.savedAt - +b.p.savedAt)) if (x.status !== 'kickoff_unclear') last.set(`${key(x)}/${p.side}/${p.line}`, p);
  for (const x of last.values()) x.counts = true;

  items.sort((a, b) => +b.fixture.kickoff_at - +a.fixture.kickoff_at || a.fixture.id - b.fixture.id || a.market.localeCompare(b.market) || +a.savedAt - +b.savedAt);
  return { items, automatic: await automaticForecasts(where, params, teams, items), summary: summarize(items) };
}

/**
 * What the site archived by itself for coming and just played matches: of every model the last forecast before kickoff. A forecast that is also saved
 * as REAL is left out, because `items` has it.
 */
async function automaticForecasts(where: string, params: unknown[], teams: Awaited<ReturnType<typeof savedTeams>>, items: Item[]): Promise<Automatic[]> {
  const real = new Set(items.filter((x) => x.kind === 'REAL').map((x) => `${x.fixture.id}/${x.market}/${x.sha256}`)), since = Date.now() - AUTOMATIC_DAYS * 86_400_000;
  const learning = Object.keys(LEARNING) as (keyof typeof LEARNING)[];
  const rows = (await getPool().query(`SELECT p.source_match_id AS id, p.market, p.side, p.model_sha256, p.predicted_at, p.pre_match, p.match_finished, p.expected::float8 AS expected, p.forecast->'interval80' AS interval80,
      m.version, concat_ws(' ', m.params->>'model', m.params->>'name') AS model, ${FIXTURE}
    FROM matchup_predictions_checked p JOIN matchup_models m ON m.sha256 = p.model_sha256 JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id ${TEAMS}
    WHERE p.source = 'whoscored' AND p.market = ANY($3::text[]) AND f.start_time_utc > $4 AND ${where} ORDER BY p.id`, [...params, learning.map((m) => MARKETS[m]), new Date(since)])).rows;
  const last = new Map<string, any[]>();
  for (const r of rows) {
    const k = `${r.id}/${r.market}/${r.model}`, g = last.get(k);
    if (g?.[0].model_sha256 === r.model_sha256) g!.push(r);
    else if (!g || r.pre_match === true) last.set(k, [r]);                     // rows come in the order they were archived
  }
  const groups = [...last.values()].filter((g) => g.length === SIDES.length), out: Automatic[] = [];
  for (const market of learning) {
    const mine = groups.filter((g) => g[0].market === MARKETS[market]), done = [...new Set(mine.filter((g) => g[0].match_finished).map((g) => g[0].id as number))];
    const actuals: Map<number, Record<Side, number>> = done.length ? await LEARNING[market].actuals(done) : new Map();
    for (const g of mine) {
      const r = g[0], actual = actuals.get(r.id), status: Status = !r.match_finished ? 'waiting' : r.pre_match !== true ? 'kickoff_unclear' : actual ? 'scored' : 'unverified';
      out.push({ market, sha256: r.model_sha256, model: r.model, version: r.version, savedAt: r.predicted_at, status, fixture: { id: r.id, competition_id: r.competition_id, kickoff_at: r.kickoff_at, home: r.home, away: r.away },
        sides: Object.fromEntries(g.map((x) => [x.side, { expected: x.expected, interval80: x.interval80, actual: status === 'scored' ? actual![x.side as Side] : null }])) });
    }
  }
  for (const f of teams) if (+f.kickoff_at > since) for (const p of f.predictions) {
    if (!p.automatic) continue;
    out.push({ market: 'shots', sha256: p.sha256!, model: `${p.model} ${p.name}`, version: p.version, savedAt: p.predictedAt, status: p.status, fixture: { id: f.id, competition_id: f.competition_id, kickoff_at: f.kickoff_at, home: f.home, away: f.away },
      sides: Object.fromEntries(SIDES.map((s) => [s, { expected: p.sides[s].expected, interval80: p.sides[s].interval80, actual: p.status === 'scored' ? f.actual![s] : null }])) });
  }
  return out.filter((x) => !real.has(`${x.fixture.id}/${x.market}/${x.sha256}`));
}

/** One line for each market, model and type. REAL and TEST are never added together. */
function summarize(items: Item[]) {
  const groups = new Map<string, Item[]>();
  for (const x of items) { const k = `${x.kind}/${x.market}/${x.model}`; groups.set(k, [...(groups.get(k) ?? []), x]); }
  return [...groups.values()].map((g) => {
    const mine = g.filter((x) => x.counts), done = mine.filter((x) => x.status === 'scored'), picks = g.flatMap((x) => x.picks).filter((p) => p.counts), decided = picks.filter((p) => p.won !== null);
    const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
    return { kind: g[0].kind, market: g[0].market, model: g[0].model, matches: mine.length, scored: done.length,
      sides: Object.fromEntries(SIDES.map((s) => { const xs = done.flatMap((x) => (x.sides[s] && x.sides[s]!.actual !== null ? [x.sides[s]!] : [])); return [s, xs.length ? { n: xs.length, inside: xs.filter(inside).length, promised: sum(xs.map((x) => x.promised)), mae: sum(xs.map((x) => Math.abs(x.expected - x.actual!))) / xs.length } : null]; })),
      players: g[0].market === 'players' && done.length ? { n: sum(done.map((x) => x.players!.n)), inside: sum(done.map((x) => x.players!.inside)), promised: sum(done.map((x) => x.players!.promised)) } : null,
      picks: { saved: picks.length, decided: decided.length, won: decided.filter((p) => p.won).length, expected: sum(decided.map((p) => p.probability)) } };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || a.market.localeCompare(b.market) || a.model.localeCompare(b.model));
}
