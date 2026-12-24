// NEMESIS: cards of the home side, the away side and both together, from one joint table.
//
// Cards = first yellows + 2 x (straight reds + sendings-off for a second yellow): a yellow is 1, a straight red 2, a yellow and a second yellow
// 3 together. Only cards of players who are on the pitch count: not those of coaches, of substitutes on the bench or of players already taken off.
//
//   first yellows    log mean = level + home advantage + what the team gets + what its opponent induces + derby + gap x |strength gap|
//   strength gap     difference of the log means of a second state of the same kind, learned from the goals of earlier matches
//   reds             a second yellow for a share q of the first ones, straight reds at a rate d; both of the league, held close to all leagues
//
// The model file (nemesis/models, written by services/ml/fa_ml/nemesis/release.py) holds tested settings, the list of derbies and what was known
// about every club at the end of the last finished season. Settings never change here: only the state follows the results, week by week.
// The Python code (services/ml/fa_ml/nemesis) is the reference; test/nemesis.test.ts compares both.
//
// This file is stored with every archived forecast. A change here makes new forecasts a new model (see the hash in the test).
import crypto from 'node:crypto';
import fs from 'node:fs';

export const NEMESIS_MARKET = 'team_cards';
export type NemesisSide = 'home' | 'away' | 'total';
export const NEMESIS_SIDES: readonly NemesisSide[] = ['home', 'away', 'total'];
const YMAX = 20, EXTRA = 3, CMAX = YMAX + 4 * EXTRA, WEEK = 7 * 86_400_000, TUESDAY = Date.UTC(2024, 0, 2);
const LINES: Record<NemesisSide, number[]> = { home: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5], away: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5], total: [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5] };

interface StateParams { sd_att: number; sd_def: number; carry_att: number; carry_def: number; drift: number; level: number; sd_level: number; carry_level: number; home: number; sd_home: number; new_att: number; new_def: number; size: number }
export interface NemesisParams { yellow: StateParams; goals: StateParams; derby: number; gap: number; kq: number; kd: number }
/** m and P: level, home advantage, then "gets" and "induces" (goals: attack and defence) of clubs[0], clubs[1], ... P is the lower triangle, row by row. */
interface Gaussian { season: string; seasons: number; week?: number | null; clubs: number[]; lastSeason: string[]; m: number[]; P: number[] }
/** reds: second yellows, first yellows, straight reds and sides (two a match) of the league so far. */
export interface NemesisState { yellow: Gaussian; goals: Gaussian; reds: [number, number, number, number] }
export interface NemesisModelFile {
  engine: 'nemesis'; version: string; name: string; about: string; market: string; params: NemesisParams; pool: { q: number; d: number };
  /** competition and two clubs, WhoScored ids */ derbies: [number, number, number][];
  history: { seasons: string[]; until: string; matches: Record<string, number> }; leagues: Record<string, NemesisState>; test: Record<string, unknown>;
}
export interface NemesisModel { modelId: string; file: NemesisModelFile }
type Pair = [number, number];
/** A finished match with proven cards; every pair is home, away. yellow: players with a first yellow; second and straight: players sent off that way. */
export interface NemesisResult { id: number; season: string; kickoff: string; home: number; away: number; yellow: Pair; second: Pair; straight: Pair; goals: Pair }
export interface NemesisFixture { competition: number; season: string; kickoff: string | Date; home: number; away: number }

/** The model of this version of the site. A damaged or misnamed file is an error, never replaced by another. */
export function loadNemesis(dir: URL = new URL('../nemesis/models/', import.meta.url)): NemesisModel {
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (names.length !== 1) throw new Error(`Nemesis: one model file expected, found ${names.length}`);
  const text = fs.readFileSync(new URL(names[0], dir), 'utf8'), modelId = crypto.createHash('sha256').update(text).digest('hex'), file = JSON.parse(text) as NemesisModelFile;
  if (names[0] !== `${file.version}-${modelId.slice(0, 12)}.json`) throw new Error('Nemesis: the content does not match the model ID in the file name');
  if (file.engine !== 'nemesis' || file.market !== NEMESIS_MARKET) throw new Error('not a Nemesis model');
  return { modelId, file };
}

/** Cards of both sides and the match by the rule above. */
export const cards = (x: Pick<NemesisResult, 'yellow' | 'second' | 'straight'>) => {
  const [home, away] = [0, 1].map((i) => x.yellow[i] + 2 * (x.second[i] + x.straight[i]));
  return { home, away, total: home + away };
};
export const isDerby = (derbies: NemesisModelFile['derbies'], f: { competition: number; home: number; away: number }) =>
  derbies.some(([c, a, b]) => c === f.competition && ((a === f.home && b === f.away) || (a === f.away && b === f.home)));

/** Weeks run from Tuesday to Monday (UTC), so that a round and its Monday match are learned together. */
const weekOf = (kickoff: string | Date) => Math.floor((new Date(kickoff).getTime() - TUESDAY) / WEEK);
const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);

/** Solves A x = b for every column of b; A is symmetric and positive definite. */
function solve(A: number[][], b: number[][]): number[][] {
  const n = A.length, L = A.map((r) => r.slice());
  for (let j = 0; j < n; j++) {
    for (let k = 0; k < j; k++) L[j][j] -= L[j][k] ** 2;
    if (!(L[j][j] > 0)) throw new Error('Nemesis: the state is not positive definite');
    L[j][j] = Math.sqrt(L[j][j]);
    for (let i = j + 1; i < n; i++) { for (let k = 0; k < j; k++) L[i][j] -= L[i][k] * L[j][k]; L[i][j] /= L[j][j]; }
  }
  const x = b.map((r) => r.slice());
  for (let c = 0; c < x[0].length; c++) {
    for (let i = 0; i < n; i++) { for (let k = 0; k < i; k++) x[i][c] -= L[i][k] * x[k][c]; x[i][c] /= L[i][i]; }
    for (let i = n - 1; i >= 0; i--) { for (let k = i + 1; k < n; k++) x[i][c] -= L[k][i] * x[k][c]; x[i][c] /= L[i][i]; }
  }
  return x;
}

// Rounded once, when a state is written: the forecast is made from these numbers, so an archived state repeats it exactly.
const round = (x: number) => Number(x.toPrecision(12));

/** One Gaussian state: how much every club gives and takes of one count. The same steps as in MAXIMUS, with a known part (offset) of the log means. */
class State {
  season: string | null = null; seasons = 0; week: number | null = null;
  at = new Map<number, number>(); lastSeason = new Map<number, string>();
  m: number[]; P: number[][];
  constructor(private p: StateParams, s?: Gaussian) {
    this.m = [p.level, p.home]; this.P = [[p.sd_level ** 2, 0], [0, p.sd_home ** 2]];
    if (!s) return;
    this.season = s.season; this.seasons = s.seasons; this.week = s.week ?? null; this.m = s.m.slice();
    this.P = s.m.map(() => new Array<number>(s.m.length).fill(0));
    let k = 0;
    for (let i = 0; i < s.m.length; i++) for (let j = 0; j <= i; j++) this.P[i][j] = this.P[j][i] = s.P[k++];
    s.clubs.forEach((c, i) => { this.at.set(c, 2 + 2 * i); this.lastSeason.set(c, s.lastSeason[i]); });
  }
  add(club: number) {
    if (this.at.has(club)) return;
    const n = this.m.length, known = this.seasons > 1;       // in a league's first season every club is unknown, not promoted
    this.at.set(club, n);
    this.m.push(known ? this.p.new_att : 0, known ? this.p.new_def : 0);
    for (const r of this.P) r.push(0, 0);
    this.P.push(new Array<number>(n + 2).fill(0), new Array<number>(n + 2).fill(0));
    this.P[n][n] = this.p.sd_att ** 2; this.P[n + 1][n + 1] = this.p.sd_def ** 2;
  }
  /** Keep a share of a deviation; what is not kept becomes uncertainty again, up to that of an unknown club. */
  private keep(i: number, share: number, sd: number, mean = 0) {
    this.m[i] = mean + share * (this.m[i] - mean);
    for (let j = 0; j < this.m.length; j++) this.P[i][j] *= share;
    for (let j = 0; j < this.m.length; j++) this.P[j][i] *= share;
    this.P[i][i] += sd ** 2 * (1 - share ** 2);
  }
  /** Moves the state to a week: a new season, or the drift of the weeks between. */
  advance(season: string, week: number) {
    const p = this.p;
    if (season !== this.season) {
      if (this.season !== null) {
        this.keep(0, p.carry_level, p.sd_level, p.level);
        for (const [c, i] of this.at) {
          if (this.lastSeason.get(c) === this.season) { this.keep(i, p.carry_att, p.sd_att); this.keep(i + 1, p.carry_def, p.sd_def); }
          else { this.keep(i, 0, p.sd_att); this.keep(i + 1, 0, p.sd_def); this.m[i] = p.new_att; this.m[i + 1] = p.new_def; }
        }
      }
      this.season = season; this.seasons++;
    } else if (this.week !== null && week > this.week) {
      const q = p.drift ** 2 * (week - this.week);
      for (let i = 2; i < this.m.length; i++) this.P[i][i] += q;
    }
    this.week = week;
  }
  /** Non-zero columns of the row of one side: level, home advantage (home side only), what the team gets, what the opponent induces. */
  private row = (team: number, opp: number, home: boolean) => (home ? [0, 1] : [0]).concat(this.at.get(team)!, this.at.get(opp)! + 1);
  /** y and offset: home and away of every match. */
  learn(ms: NemesisResult[], y: number[], offset: number[]) {
    for (const x of ms) for (const c of [x.home, x.away]) { this.add(c); this.lastSeason.set(c, this.season!); }
    const rows = ms.flatMap((x) => [this.row(x.home, x.away, true), this.row(x.away, x.home, false)]), n = y.length;
    const PX = this.m.map((_, i) => rows.map((r) => r.reduce((s, c) => s + this.P[i][c], 0)));
    const S0 = rows.map((r) => rows.map((_, j) => r.reduce((s, c) => s + PX[c][j], 0))), eta0 = rows.map((r) => r.reduce((s, c) => s + this.m[c], 0));
    let eta = eta0.slice(), S: number[][] = [], g: number[][] = [];
    for (let step = 0; step < 12; step++) {
      const mu = eta.map((e, i) => Math.exp(Math.min(4, Math.max(-5, e + offset[i]))));
      S = S0.map((r, i) => r.map((v, j) => (i === j ? v + (this.p.size + mu[i]) / (mu[i] * this.p.size) : v)));
      g = solve(S, eta.map((e, i) => [e - eta0[i] + (y[i] - mu[i]) / mu[i]]));
      const next = eta0.map((e, i) => { let s = e; for (let j = 0; j < n; j++) s += S0[i][j] * g[j][0]; return s; });
      const moved = Math.max(...next.map((e, i) => Math.abs(e - eta[i])));
      eta = next;
      if (moved < 1e-10) break;
    }
    this.m = this.m.map((v, i) => { let s = v; for (let j = 0; j < n; j++) s += PX[i][j] * g[j][0]; return s; });
    const K = solve(S, rows.map((_, j) => PX.map((r) => r[j])));       // S^-1 (PX)'
    const d = this.m.length, P = this.P;
    for (let i = 0; i < d; i++) for (let j = 0; j <= i; j++) { let s = (P[i][j] + P[j][i]) / 2; for (let k = 0; k < n; k++) s -= (PX[i][k] * K[k][j] + PX[j][k] * K[k][i]) / 2; P[i][j] = P[j][i] = s; }
  }
  logMeans(home: number, away: number) {
    this.add(home); this.add(away);
    const h = this.row(home, away, true), a = this.row(away, home, false), v = (r: number[], c: number[]) => r.reduce((s, i) => s + c.reduce((q, j) => q + this.P[i][j], 0), 0), mean = (r: number[]) => r.reduce((s, i) => s + this.m[i], 0);
    return { eta: [mean(h), mean(a)] as Pair, V: [v(h, h), v(h, a), v(a, a)] as [number, number, number] };
  }
  dump(): Gaussian {
    const clubs = [...this.at.keys()];
    return { season: this.season!, seasons: this.seasons, week: this.week, clubs, lastSeason: clubs.map((c) => this.lastSeason.get(c) ?? ''), m: this.m.map(round), P: this.P.flatMap((row, i) => row.slice(0, i + 1).map(round)) };
  }
}

/** Both states of a league at a given week, and what is known about a match before it. */
class League {
  yellow: State; goals: State; reds: [number, number, number, number];
  constructor(private p: NemesisParams, private derbies: NemesisModelFile['derbies'], s?: NemesisState) {
    this.yellow = new State(p.yellow, s?.yellow); this.goals = new State(p.goals, s?.goals); this.reds = s ? [...s.reds] : [0, 0, 0, 0];
  }
  advance(season: string, week: number) { this.yellow.advance(season, week); this.goals.advance(season, week); }
  factors(competition: number, home: number, away: number) {
    const { eta } = this.goals.logMeans(home, away), gap = eta[0] - eta[1], derby = isDerby(this.derbies, { competition, home, away });
    return { derby, gap, offset: (derby ? this.p.derby : 0) + this.p.gap * Math.abs(gap) };
  }
  learn(competition: number, ms: NemesisResult[]) {
    // Clubs enter in the order of the matches, before anything is calculated, as in the Python code.
    for (const x of ms) for (const c of [x.home, x.away]) { this.yellow.add(c); this.goals.add(c); }
    const offset = ms.flatMap((x) => { const o = this.factors(competition, x.home, x.away).offset; return [o, o]; });
    this.yellow.learn(ms, ms.flatMap((x) => x.yellow), offset);
    this.goals.learn(ms, ms.flatMap((x) => x.goals), offset.map(() => 0));
    for (const x of ms) { this.reds[0] += sum(x.second); this.reds[1] += sum(x.yellow); this.reds[2] += sum(x.straight); this.reds[3] += 2; }
  }
  dump = (): NemesisState => ({ yellow: this.yellow.dump(), goals: this.goals.dump(), reds: [...this.reds] });
}

/** State of one league after every given result, in any order. null when nothing at all is known about the league. */
export function learn(file: NemesisModelFile, competition: number, results: NemesisResult[]): NemesisState | null {
  const start = file.leagues[String(competition)];
  if (!results.length) return start ?? null;
  const all = results.map((x) => ({ x, week: weekOf(x.kickoff) })).sort((a, b) => a.week - b.week || a.x.season.localeCompare(b.x.season) || Date.parse(a.x.kickoff) - Date.parse(b.x.kickoff) || a.x.id - b.x.id);
  const g = new League(file.params, file.derbies, start);
  for (let i = 0; i < all.length;) {
    const { week, x: { season, id } } = all[i], ms: NemesisResult[] = [];
    while (i < all.length && all[i].week === week && all[i].x.season === season) ms.push(all[i++].x);
    for (const x of ms) if (![x.yellow, x.second, x.straight, x.goals].every((p) => p?.length === 2 && p.every((v) => Number.isInteger(v) && v >= 0))) throw new Error(`Nemesis: match ${x.id} has no proven cards`);
    if (g.yellow.season !== null && season < g.yellow.season) throw new Error(`Nemesis: match ${id} belongs to a season that is already part of the model`);
    g.advance(season, week);
    g.learn(competition, ms);
  }
  return g.dump();
}

// ---------------------------------------------------------------- distributions
// Seven-point Gauss-Hermite rule for the standard normal distribution.
const GX = [-3.7504397177257425, -2.3667594107345415, -1.1544053947399682, 0, 1.1544053947399682, 2.3667594107345415, 3.7504397177257425];
const GW = [0.0005482688559722178, 0.030757123967586491, 0.24012317860501272, 0.45714285714285724, 0.24012317860501272, 0.030757123967586491, 0.0005482688559722178];

function poisson(mu: number, max: number): number[] {
  const out = [Math.exp(-mu)];
  for (let k = 1; k <= max; k++) out.push((out[k - 1] * mu) / k);
  return out;
}
/** Chance of s = 0 ... EXTRA second yellows among y players with a first one. */
const seconds = (y: number, q: number) => Array.from({ length: EXTRA + 1 }, (_, s) => { let c = s > y ? 0 : 1; for (let i = 0; i < s; i++) c *= (y - i) / (i + 1); return c * q ** s * (1 - q) ** Math.max(y - s, 0); });

/** P(home = i, away = j) in cards, averaged over the uncertainty of both log means. */
function jointTable(eta: Pair, V: [number, number, number], [q, d]: Pair): number[][] {
  const straight = poisson(d, EXTRA);
  // Cards of a side given its first yellows.
  const given = Array.from({ length: YMAX + 1 }, (_, y) => {
    const r = new Array<number>(CMAX + 1).fill(0);
    seconds(y, q).forEach((ps, s) => straight.forEach((pd, k) => { r[y + 2 * (s + k)] += ps * pd; }));
    const all = sum(r);
    return r.map((v) => v / all);
  });
  const toCards = (yellows: number[]) => { const r = new Array<number>(CMAX + 1).fill(0); yellows.forEach((p, y) => given[y].forEach((v, c) => { r[c] += p * v; })); return r; };
  const a = Math.sqrt(V[0]), b = V[1] / a, c = Math.sqrt(Math.max(V[2] - b * b, 0));
  const t = Array.from({ length: CMAX + 1 }, () => new Array<number>(CMAX + 1).fill(0));
  GX.forEach((u, i) => {
    const ph = toCards(poisson(Math.exp(eta[0] + a * u), YMAX)), pa = new Array<number>(YMAX + 1).fill(0);
    GX.forEach((v, j) => poisson(Math.exp(eta[1] + b * u + c * v), YMAX).forEach((x, k) => { pa[k] += GW[j] * x; }));
    const ca = toCards(pa);
    for (let h = 0; h <= CMAX; h++) for (let k = 0; k <= CMAX; k++) t[h][k] += GW[i] * ph[h] * ca[k];
  });
  const s = sum(t.map(sum));
  return t.map((r) => r.map((v) => v / s));
}

const quantile = (pmf: number[], q: number) => { let c = 0; for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; } return pmf.length - 1; };

export interface NemesisNumbers { expected: number; interval80: Pair; interval95: Pair; pmf: number[]; over: { line: number; over: number; under: number }[] }
export interface NemesisForecast {
  sides: Record<NemesisSide, NemesisNumbers>; table: number[][];
  /** everything needed to rebuild the table */ joint: { eta: Pair; V: [number, number, number]; rates: Pair };
  /** the match itself: gap above 0 means the home side is stronger; the effects multiply the expected yellows of both sides */
  match: { derby: boolean; derbyEffect: number; gap: number; gapEffect: number };
}

/** Over a line means more cards than the line. */
function numbers(pmf: number[], lines: number[]): NemesisNumbers {
  const over = lines.map((line) => { const under = Math.min(1, pmf.reduce((s, p, k) => (k < line ? s + p : s), 0)); return { line, over: 1 - under, under }; });
  return { expected: pmf.reduce((s, p, k) => s + k * p, 0), interval80: [quantile(pmf, 0.1), quantile(pmf, 0.9)], interval95: [quantile(pmf, 0.025), quantile(pmf, 0.975)], pmf, over };
}

type Knowledge = Pick<NemesisModelFile, 'params' | 'pool' | 'derbies'>;

/** Forecast of one fixture from the state of its league. */
export function forecast({ params, pool, derbies }: Knowledge, state: NemesisState, fixture: NemesisFixture): NemesisForecast {
  if (fixture.home === fixture.away) throw new Error('Nemesis: home and away must be different teams');
  const week = weekOf(fixture.kickoff), [s, y, d, n] = state.reds;
  if (state.yellow.week != null && week < state.yellow.week) throw new Error('Nemesis: the state already contains later weeks than this match');
  const g = new League(params, derbies, state);
  g.advance(fixture.season, week);
  const { derby, gap, offset } = g.factors(fixture.competition, fixture.home, fixture.away), { eta: base, V } = g.yellow.logMeans(fixture.home, fixture.away);
  const eta = base.map((e) => e + offset) as Pair, rates: Pair = [(s + params.kq * pool.q) / (y + params.kq), (d + params.kd * pool.d) / (n + params.kd)], table = jointTable(eta, V, rates);
  const home = table.map(sum), away = table[0].map((_, k) => sum(table.map((r) => r[k]))), total = new Array<number>(2 * CMAX + 1).fill(0);
  table.forEach((r, h) => r.forEach((v, k) => { total[h + k] += v; }));
  return { sides: { home: numbers(home, LINES.home), away: numbers(away, LINES.away), total: numbers(total, LINES.total) }, table, joint: { eta, V, rates },
    match: { derby, derbyEffect: derby ? Math.exp(params.derby) : 1, gap, gapEffect: Math.exp(params.gap * Math.abs(gap)) } };
}

/** What is known about a club's yellow cards before a match of the given season, relative to an average club of its league (1 = average). */
export function profile({ params, derbies }: Knowledge, state: NemesisState, fixture: { season: string; kickoff: string | Date }, club: number) {
  const g = new League(params, derbies, state);
  g.advance(fixture.season, weekOf(fixture.kickoff)); g.yellow.add(club);
  const { m, P, at } = g.yellow, i = at.get(club)!;
  return { gets: Math.exp(m[i]), induces: Math.exp(m[i + 1]), getsSd: Math.sqrt(P[i][i]), inducesSd: Math.sqrt(P[i + 1][i + 1]) };
}
