// Bookmaker prices against a KAIROS forecast: one market, one line, both sides.
//
// Everything here is arithmetic on a finished distribution. Nothing is fitted, nothing is read from or written to KAIROS, and no price ever
// reaches it. The three markets (home, away, match total) are worked out separately, each from its own distribution; the total's is the one
// KAIROS sums from its joint home-away table.
//
//   W, L   share of the stake that wins and loses, over all possible counts; the rest is refunded
//   EV     W x (odds - 1) - L, per unit staked        q = W / (W + L)        fair odds = 1 / q
//   EVlow  the same with every probability moved against the bet by a band around KAIROS's calibration (kairos-value/band-*.json, made by
//          services/ml/fa_ml/kairos_value/band.py). It bounds the average error of KAIROS, not that of one match: see the notes in that file.
//
// This file and the band are stored with every saved price (matchup_models), so any saved result can be repeated from the archive alone.
import fs from 'node:fs';

export const VALUE_VERSION = 'kairos-value-1.0';
export type ValueSide = 'home' | 'away' | 'total';
export const VALUE_SIDES: readonly ValueSide[] = ['home', 'away', 'total'];
export type Bet = 'over' | 'under';
const BETS: readonly Bet[] = ['over', 'under'];

/** Judgements, not findings: none of them was measured, and TRUST is experimental (change it here; the page shows this value). MARGIN catches typing errors. TRUST: a candidate may not need more trust in KAIROS than in the bookmaker. */
export const MARGIN = [0.03, 0.15] as const, TRUST = 0.5, FAR_APART = 0.15, DEVIG_GAP = 0.02;
export const MAX_LINE = 30, MAX_ODDS = 1000;
const EPS = 1e-9;

type Cov = [number, number, number];
export interface Band {
  version: string; modelId: string; method: string; evidence: { matches: number; from: string; until: string; leagueWeeks: number; leagueMonths: number; draws: number };
  range: [number, number]; critical: number;
  markets: Record<ValueSide, { a: number; b: number; cov: { leagueWeek: Cov; leagueMonth: Cov } }>;
  leagues: Record<string, { name: string; matches: number; logScoreVsTeamAverage: number; upper95: number; demonstrated: boolean }>;
}
export const loadBand = (file: URL = new URL('../kairos-value/band-1.1.json', import.meta.url)): Band => JSON.parse(fs.readFileSync(file, 'utf8'));

// ---------------------------------------------------------------- settlement
const halves = (line: number) => (Number.isInteger(line * 2) ? [line] : [line - 0.25, line + 0.25]);
/** The half lines a line settles on. A whole line wins above line + 0.5 and loses below line - 0.5; a quarter line is two equal bets on its neighbours. */
const parts = (line: number) => halves(line).map((x) => (Number.isInteger(x) ? { win: x + 0.5, lose: x - 0.5 } : { win: x, lose: x }));
export const isLine = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x * 4) && x > 0 && x <= MAX_LINE;
export const isOdds = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 1 && x <= MAX_ODDS;

/** Shares of an Over or Under stake that win and lose, given P(count > t) for half lines t. */
function stake(line: number, bet: Bet, above: (t: number) => number) {
  const p = parts(line), mean = (f: (x: { win: number; lose: number }) => number) => p.reduce((s, x) => s + f(x), 0) / p.length;
  const up = mean((x) => above(x.win)), down = mean((x) => 1 - above(x.lose));
  return bet === 'over' ? { win: up, lose: down } : { win: down, lose: up };
}

/** What one unit returns, net, when the count is known. Written count by count, so it also checks the formulas above. */
export function settle(count: number, line: number, bet: Bet, odds: number): number {
  const h = halves(line);
  return h.reduce((s, x) => { const d = bet === 'over' ? count - x : x - count; return s + (d > 0 ? odds - 1 : d < 0 ? -1 : 0); }, 0) / h.length;
}

function tail(pmf: number[]) {
  const sum = pmf.reduce((s, p) => s + p, 0);
  if (!pmf.length || pmf.some((p) => !(p >= 0)) || Math.abs(sum - 1) > 1e-6) throw new Error('the KAIROS distribution is not complete');
  return (t: number) => pmf.reduce((s, p, k) => (k > t ? s + p : s), 0) / sum;
}

// ---------------------------------------------------------------- bookmaker
/** P(Over) by the power method: both raw probabilities raised to one power so that they add up to 1. Only a check of the proportional method. */
export function devigPower(over: number, under: number): number {
  let lo = 0, hi = 1;
  while (over ** -hi + under ** -hi > 1) hi *= 2;
  for (let i = 0; i < 100; i++) { const k = (lo + hi) / 2; if (over ** -k + under ** -k > 1) lo = k; else hi = k; }
  return over ** -hi;
}

// ---------------------------------------------------------------- uncertainty of KAIROS
const logit = (p: number) => Math.log(p / (1 - p)), expit = (x: number) => 1 / (1 + Math.exp(-x));

/** The lowest and highest P(over a half line) that KAIROS's record allows, or null outside the range the record covers. */
export function bounds(band: Band, side: ValueSide, p: number): { low: number; high: number } | null {
  if (!(p >= band.range[0] && p <= band.range[1])) return null;
  const { a, b, cov } = band.markets[side], x = logit(p), cal = expit(a + b * x);
  const sd = (c: Cov) => Math.sqrt(c[0] + 2 * x * c[1] + x * x * c[2]), h = band.critical * cal * (1 - cal) * Math.max(sd(cov.leagueWeek), sd(cov.leagueMonth));
  // A measured lean of KAIROS counts only where it speaks against the bet, never for it.
  return { low: Math.max(0, Math.min(p, cal) - h), high: Math.min(1, Math.max(p, cal) + h) };
}

// ---------------------------------------------------------------- one market
export type Status = 'missing_odds' | 'invalid_input' | 'no_forecast' | 'check_odds' | 'no_value' | 'within_error' | 'unreliable_data' | 'model_not_proven' | 'candidate';
export type Warning = 'margin' | 'devig' | 'far_apart' | 'missing_matches' | 'league' | 'range' | 'band_model' | 'confidence' | 'moved';
export interface Price { line: number | null; over: number | null; under: number | null }
/** What is known about the forecast besides its distribution. missingMatches: earlier matches of the two clubs that KAIROS has not learned. */
export interface Context { competition: number; modelId: string; missingMatches: number; moved?: boolean }
/** probability, market and edge leave refunds out: they compare what the bet wins when it is not refunded. */
export interface SideValue {
  odds: number; win: number; lose: number; refund: number; probability: number; fairOdds: number | null; raw: number; market: number; marketPower: number;
  edge: number; relativeEdge: number; ev: number; evLow: number | null; requiredConfidence: number | null;
}
export interface MarketValue {
  side: ValueSide; status: Status; line: number | null; overround: number | null; over: SideValue | null; under: SideValue | null;
  best: Bet | null; warnings: Warning[]; problems: string[];
}

export function evaluate(band: Band, side: ValueSide, price: Price, pmf: number[] | null, ctx: Context | null): MarketValue {
  const out: MarketValue = { side, status: 'missing_odds', line: price.line, overround: null, over: null, under: null, best: null, warnings: [], problems: [] };
  if (price.line !== null && !isLine(price.line)) out.problems.push(`The line must be above 0, at most ${MAX_LINE}, in steps of 0.25.`);
  for (const b of BETS) if (price[b] !== null && !isOdds(price[b])) out.problems.push(`${b === 'over' ? 'Over' : 'Under'} odds must be decimal odds above 1 and at most ${MAX_ODDS}.`);
  if (out.problems.length) return { ...out, status: 'invalid_input' };
  if (price.line === null || price.over === null || price.under === null) return out;
  const line = price.line, odds: Record<Bet, number> = { over: price.over, under: price.under };
  const overround = 1 / odds.over + 1 / odds.under - 1;
  out.overround = overround;
  if (!pmf || !ctx) return { ...out, status: 'no_forecast' };

  const above = tail(pmf), used = [...new Set(parts(line).flatMap((x) => [x.win, x.lose]))].filter((t) => t > 0);
  const limits = new Map(used.map((t) => [t, bounds(band, side, above(t))])), known = [...limits.values()].every((x) => x !== null);
  const over = 1 / odds.over / (1 + overround), power = devigPower(odds.over, odds.under);
  const value = (bet: Bet): SideValue => {
    const o = odds[bet], s = stake(line, bet, above), q = s.win / (s.win + s.lose), market = bet === 'over' ? over : 1 - over;
    const worst = known ? stake(line, bet, (t) => (t < 0 ? 1 : limits.get(t)![bet === 'over' ? 'low' : 'high'])) : null;
    return { odds: o, win: s.win, lose: s.lose, refund: Math.max(0, 1 - s.win - s.lose), probability: q, fairOdds: q > 0 ? 1 / q : null, raw: 1 / o, market, marketPower: bet === 'over' ? power : 1 - power,
      edge: q - market, relativeEdge: q / market - 1, ev: s.win * (o - 1) - s.lose, evLow: worst && worst.win * (o - 1) - worst.lose, requiredConfidence: q > market + EPS ? (1 / o - market) / (q - market) : null };
  };
  const v = { over: value('over'), under: value('under') }, w: Warning[] = [];
  if (overround > EPS && (overround < MARGIN[0] || overround > MARGIN[1])) w.push('margin');
  if (Math.abs(over - power) >= DEVIG_GAP || v.over.edge * (v.over.probability - power) < 0) w.push('devig');
  if (Math.abs(v.over.edge) >= FAR_APART) w.push('far_apart');
  if (ctx.missingMatches > 0) w.push('missing_matches');
  if (!band.leagues[String(ctx.competition)]?.demonstrated) w.push('league');
  if (!known) w.push('range');
  if (ctx.modelId !== band.modelId) w.push('band_model');
  if (ctx.moved) w.push('moved');
  const done = (status: Status, best: Bet | null = null): MarketValue => ({ ...out, ...v, status, best, warnings: w });

  // Without a margin both sides can look good at once: that says something about the prices as entered, not about value.
  if (overround <= EPS) return done('check_odds');
  const bet = BETS.find((b) => v[b].ev > EPS);           // with a margin only one side can be positive
  if (!bet) return done('no_value');
  const { evLow, requiredConfidence } = v[bet];
  if (requiredConfidence !== null && requiredConfidence > TRUST) w.push('confidence');
  if (evLow !== null && evLow <= EPS) return done('within_error');
  if (w.includes('missing_matches')) return done('unreliable_data');
  if ((['league', 'range', 'band_model', 'confidence', 'moved'] as Warning[]).some((k) => w.includes(k))) return done('model_not_proven');
  return done('candidate', bet);
}

/** Conservative EV of a market's better side; null when it could not be calculated. */
export function conservative(m: MarketValue): number | null {
  const x = [m.over?.evLow, m.under?.evLow].filter((e): e is number => typeof e === 'number');
  return x.length ? Math.max(...x) : null;
}

/** Candidates first, then by conservative EV. The markets of one match overlap, so their EVs are compared and never added. */
export function rank(markets: MarketValue[]): { order: ValueSide[]; best: ValueSide | null; candidates: number } {
  const key = (m: MarketValue) => conservative(m) ?? -1e9, first = (m: MarketValue) => (m.status === 'candidate' ? 1 : 0);
  const sorted = [...markets].sort((a, b) => first(b) - first(a) || key(b) - key(a) || VALUE_SIDES.indexOf(a.side) - VALUE_SIDES.indexOf(b.side));
  const candidates = markets.filter((m) => m.status === 'candidate').length;
  return { order: sorted.map((m) => m.side), best: candidates ? sorted[0].side : null, candidates };
}
