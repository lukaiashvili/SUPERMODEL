// Bookmaker prices entered by hand (migration 017), for the markets listed here. Offsides have their own section (kairos-value.ts).
//
// A price is typed once and compared with every model of its market. Saving stores the price and the ids of the archived forecasts; every comparison
// is calculated when it is read, from the archived distributions. No model, archive run or record reads prices.
import { compare, isLine, isOdds, returned, settleOver, type Bet, type Comparison } from '@fa/analytics/src/odds.ts';
import { getPool, withTransaction } from '@fa/db';
import { actualsOf, archivedStates, MARKETS, SaveError, type Kind } from './saved.ts';

/** To add a market of saved.ts, name it here and show OddsPanel and OddsRecord on its page. */
export const ODDS_MARKETS = ['throwins', 'fouls', 'shots', 'corners'] as const;
export type OddsMarket = (typeof ODDS_MARKETS)[number];
type Side = 'home' | 'away' | 'total';
export interface PriceInput { side: Side; line: number; over: number; under: number }
export interface OddsRequest { market: OddsMarket; matchId: number; kind: Kind; bookmaker: string; snapshots: string[]; prices: PriceInput[] }

/** Suggestions for the input field. A bookmaker gets a row in the database with its first saved price. */
const GEORGIAN = ['Adjarabet', 'Betlive', 'Crocobet', 'Crystalbet', 'Europebet', 'Lider-Bet'];
const refusal = (e: unknown) => ((e as { code?: string }).code === 'P0001' ? new SaveError(409, `Not saved: ${(e as Error).message}`) : e);   // the database has the last word on time

/** Saves all given prices or none. `snapshots` are the forecasts on the user's screen, one for each model. */
export async function saveOdds(q: OddsRequest) {
  const seen = new Set<string>();
  for (const p of q.prices) {
    const name = `${p.side} ${p.line}`;
    if (!isLine(p.line)) throw new SaveError(400, `Not saved: ${name}. A line is above 0, at most 200, in steps of 0.25.`);
    if (!isOdds(p.over) || !isOdds(p.under)) throw new SaveError(400, `Not saved: ${name}. Odds are decimal, above 1 and at most 1000.`);
    if (seen.has(name)) throw new SaveError(400, `Not saved: the line ${name} is entered twice.`);
    seen.add(name);
  }
  const states = [...(await archivedStates(q.market, q.matchId, [...new Set(q.snapshots)])).values()];
  if (!states.length) throw new SaveError(409, 'Not saved: the forecast could not be archived. Try again in a minute.');
  try {
    const ids = await withTransaction(async (c) => {
      await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
      // The same name in another case is the same bookmaker.
      const find = async () => (await c.query('SELECT id FROM bookmakers WHERE lower(name) = lower($1) ORDER BY id LIMIT 1', [q.bookmaker])).rows[0]?.id as number | undefined;
      const bookmaker = await find() ?? (await c.query('INSERT INTO bookmakers (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', [q.bookmaker])).rows[0]?.id ?? await find();
      const out: string[] = [];
      for (const p of q.prices) out.push((await c.query(`INSERT INTO market_odds (kind, source_match_id, home_team_source_id, away_team_source_id, market, side, bookmaker_id, line, over_odds, under_odds, prediction_ids)
        SELECT $1, source_match_id, home_team_source_id, away_team_source_id, $2, $3, $4, $5, $6, $7, $8::bigint[] FROM season_fixtures WHERE source = 'whoscored' AND source_match_id = $9 RETURNING id`,
        [q.kind, MARKETS[q.market], p.side, bookmaker, p.line, p.over, p.under, states.map((rows) => rows.find((r) => r.side === p.side)!.id), q.matchId])).rows[0].id);
      return out;
    });
    return { saved: (await readOdds({ market: q.market, matchId: q.matchId })).prices.filter((p) => ids.map(String).includes(String(p.id))) };
  } catch (e) { throw refusal(e); }
}

/** Marks a saved price as a typing error. Possible until kickoff; the price itself stays. */
export async function markMistake(id: number) {
  if (!(await getPool().query('SELECT 1 FROM market_odds WHERE id = $1', [id])).rowCount) throw new SaveError(404, 'This price does not exist.');
  try { await getPool().query('INSERT INTO market_odds_mistakes (odds_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]); } catch (e) { throw refusal(e); }
  return { ok: true };
}

// ---------------------------------------------------------------- reading
export interface ModelView extends Comparison { name: string; version: string; predictionId: number }
export interface SavedPrice extends PriceInput {
  id: number; kind: Kind; bookmaker: string; enteredAt: Date; mistake: boolean;
  /** The last price of this bookmaker, side and line before kickoff. Only these are evaluated. */
  counts: boolean;
  fixture: { id: number; competition_id: number; kickoff_at: Date; home: string; away: string };
  models: ModelView[]; actual: number | null; won: Bet | 'refund' | null;
}

/** Saved prices, newest match first, with the comparison and, once the match is imported and proven, the result. */
export async function readOdds(q: { market: OddsMarket; matchId?: number; competitionId?: number }) {
  const rows = (await getPool().query(`SELECT o.id, o.kind, o.side, o.line::float8 AS line, o.over_odds::float8 AS over, o.under_odds::float8 AS under, o.entered_at, b.name AS bookmaker, o.source_match_id AS match_id,
      EXISTS (SELECT 1 FROM market_odds_mistakes x WHERE x.odds_id = o.id) AS mistake, o.entered_at < least(f.start_time_utc, m.kickoff_at) AS pre_match, coalesce(m.status = 'finished', false) AS finished,
      f.tournament_source_id AS competition_id, f.start_time_utc AS kickoff_at, coalesce(h.name, f.home_team_name, 'Team ' || f.home_team_source_id) AS home, coalesce(a.name, f.away_team_name, 'Team ' || f.away_team_source_id) AS away,
      (SELECT json_agg(json_build_object('name', concat_ws(' ', k.params->>'model', k.params->>'name'), 'version', k.version, 'predictionId', p.id, 'pmf', p.forecast->'pmf') ORDER BY array_position(o.prediction_ids, p.id))
        FROM matchup_predictions p JOIN matchup_models k ON k.sha256 = p.model_sha256 WHERE p.id = ANY(o.prediction_ids)) AS models
    FROM market_odds o JOIN bookmakers b ON b.id = o.bookmaker_id JOIN season_fixtures f ON f.source = o.source AND f.source_match_id = o.source_match_id
    LEFT JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id LEFT JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id
    LEFT JOIN matches m ON m.source = o.source AND m.source_id = o.source_match_id
    WHERE o.source = 'whoscored' AND o.market = $1 AND ($2::int IS NULL OR o.source_match_id = $2) AND ($3::int IS NULL OR f.tournament_source_id = $3)
    ORDER BY f.start_time_utc DESC, o.source_match_id, array_position(ARRAY['home', 'away', 'total'], o.side), o.line, o.id`, [MARKETS[q.market], q.matchId ?? null, q.competitionId ?? null])).rows;
  const finished = [...new Set(rows.filter((r) => r.finished).map((r) => r.match_id as number))];
  const actuals: Map<number, Record<Side, number>> = finished.length ? await actualsOf(q.market, finished) : new Map();
  const last = new Map<string, string>();
  for (const r of rows) if (!r.mistake && r.pre_match) last.set([r.match_id, r.kind, r.side, r.line, r.bookmaker].join('/'), r.id);      // rows of one line come in the order they were entered
  const prices = rows.map((r): SavedPrice => {
    const price = { line: r.line, over: r.over, under: r.under }, actual = (r.finished && actuals.get(r.match_id)?.[r.side as Side]) ?? null, s = typeof actual === 'number' ? settleOver(actual, r.line) : null;
    return { id: r.id, kind: r.kind, side: r.side, ...price, bookmaker: r.bookmaker, enteredAt: r.entered_at, mistake: r.mistake, counts: last.get([r.match_id, r.kind, r.side, r.line, r.bookmaker].join('/')) === r.id,
      fixture: { id: r.match_id, competition_id: r.competition_id, kickoff_at: r.kickoff_at, home: r.home, away: r.away },
      models: (r.models as (ModelView & { pmf: number[] })[]).map(({ pmf, ...m }) => ({ ...m, ...compare(pmf, price) })), actual: s === null ? null : actual as number, won: s === null ? null : s > 0 ? 'over' : s < 0 ? 'under' : 'refund' };
  });
  return { prices, evaluation: evaluate(prices) };
}

export async function bookmakers() {
  const known = (await getPool().query('SELECT name FROM bookmakers')).rows.map((r) => r.name as string), have = new Set(known.map((n) => n.toLowerCase()));
  return [...known, ...GEORGIAN.filter((n) => !have.has(n.toLowerCase()))].sort((a, b) => a.localeCompare(b));
}

const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
/** Average difference of two errors, one pair a match, with its 95% range from 10 matches on. */
export function against(own: number[], theirs: number[]) {
  const d = own.map((x, i) => x - theirs[i]), n = d.length, difference = mean(d), half = n >= 10 ? 1.96 * Math.sqrt(d.reduce((s, x) => s + (x - difference) ** 2, 0) / (n - 1) / n) : null;
  return { matches: n, error: mean(own), bookmaker: mean(theirs), difference, range: half === null ? null : [difference - half, difference + half] as [number, number] };
}

/**
 * Model against bookmaker on REAL prices with a result, for each model and side. The error is the squared distance between the probability of Over and
 * what happened (Brier), refunds left out. The lines of one match share one result, so each match counts once, with the average of its prices.
 * range: 95% range of the difference, from 10 matches on. Below 0 throughout = the model was better.
 */
function evaluate(prices: SavedPrice[]) {
  const done = prices.filter((p) => p.kind === 'REAL' && p.counts && p.won !== null), names = [...new Set(done.flatMap((p) => p.models.map((m) => m.name)))];
  return names.flatMap((model) => (['all', 'home', 'away', 'total'] as const).flatMap((side) => {
    const rows = done.flatMap((p) => { const m = p.models.find((x) => x.name === model); return m && (side === 'all' || p.side === side) ? [{ p, m }] : []; }), by = new Map<number, [number, number][]>();
    for (const { p, m } of rows) if (p.won !== 'refund') { const y = p.won === 'over' ? 1 : 0; by.set(p.fixture.id, [...(by.get(p.fixture.id) ?? []), [(m.over.probability - y) ** 2, (m.over.market - y) ** 2]]); }
    if (!by.size) return [];
    const own = [...by.values()].map((v) => mean(v.map((x) => x[0]))), theirs = [...by.values()].map((v) => mean(v.map((x) => x[1])));
    // One unit on every side whose expected value was positive, the same for each: a measure, not advice.
    const back = rows.flatMap(({ p, m }) => (['over', 'under'] as const).filter((b) => m[b].ev > 0).map((b) => returned(p.actual!, p, b)));
    return [{ model, side, prices: rows.length, ...against(own, theirs), positive: back.length, returned: back.length ? mean(back) : null }];
  }));
}
