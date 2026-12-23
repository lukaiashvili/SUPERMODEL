// ACHILLES: throw-ins taken by the home side, the away side and both together, with the likely course of the match.
//
// A side that is behind takes more throw-ins than at level score, a side that is ahead fewer (`effect`). Two states a league: goals, and throw-ins
// at level score, for which every result is learned with the effect of its real score path taken out. A forecast weighs every course of the match,
// by the steps the home side is behind and ahead; the probabilities of the courses are calculated exactly from the goal means, nothing is drawn.
//
// A model file (achilles/models, written by services/ml/fa_ml/achilles/release.py) holds tested settings and what was known about every club at the
// end of the last finished season. Settings never change here: only the state follows the results.
// The Python code (services/ml/fa_ml/achilles) is the reference; test/achilles.test.ts compares both.
//
// This file is stored with every archived forecast, so it needs no other file. A change here makes new forecasts a new model (see the hash in the test).
import crypto from 'node:crypto';
import fs from 'node:fs';

export const ACHILLES_MARKET = 'team_throw_ins';
export type AchillesSide = 'home' | 'away' | 'total';
export const ACHILLES_SIDES: readonly AchillesSide[] = ['home', 'away', 'total'];
const KMAX = 80, LINES_AROUND = 5, WEEK = 7 * 86_400_000, TUESDAY = Date.UTC(2024, 0, 2);
/** Equal steps of throw-in intensity in a match; the goal difference and the goals of one side in a step are cut here. */
const STEPS = 15, DIFF = 8, JUMP = 3;
/** Seconds of a segment of the match clock; the last one of each half includes its usual stoppage time. */
const SEGMENT = 300, LAST = [468, 648];

export interface AchillesParams {
  sd_att: number; sd_def: number; carry_att: number; carry_def: number; drift: number; level: number; sd_level: number; carry_level: number;
  home: number; sd_home: number; new_att: number; new_def: number; size: number; latent_cov: number;
}
/** m and P: level, home advantage, then two numbers for clubs[0], clubs[1], ... P is the lower triangle, row by row. */
export interface ClubState { season: string; seasons: number; clubs: number[]; lastSeason: string[]; m: number[]; P: number[] }
export interface AchillesState { season: string; week?: number | null; goals: ClubState; throws: ClubState }
/** clock: share of the throw-in intensity passed at the borders of the 18 segments; pace: share of the goals in each step. */
export interface AchillesSettings { params: AchillesParams; goals: AchillesParams & { sharpen: number }; effect: { behind: number; ahead: number }; clock: number[]; pace: number[] }
export interface AchillesModelFile extends AchillesSettings {
  engine: 'achilles'; version: string; name: string; about: string; market: string; statKey: string;
  history: { seasons: string[]; until: string; matches: Record<string, number> }; leagues: Record<string, { goals: ClubState; throws: ClubState }>; test: Record<string, unknown>;
}
export interface AchillesModel { modelId: string; file: AchillesModelFile }
/** Period, second of the match clock (the second half starts at 2700), 1 if it counts for the home side. */
export type Goal = [period: number, second: number, home: number];
/** A finished match with proven counts and every goal of its score. Clubs are WhoScored ids. */
export interface AchillesResult { id: number; season: string; kickoff: string; home: number; away: number; yh: number; ya: number; goals: Goal[] }

/** The model of this version of the site. A damaged or misnamed file is an error, never replaced by another. */
export function loadAchilles(dir: URL = new URL('../achilles/models/', import.meta.url)): AchillesModel {
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (names.length !== 1) throw new Error(`Achilles: one model file expected, found ${names.length}`);
  const text = fs.readFileSync(new URL(names[0], dir), 'utf8'), modelId = crypto.createHash('sha256').update(text).digest('hex'), file = JSON.parse(text) as AchillesModelFile;
  if (names[0] !== `${file.version}-${modelId.slice(0, 12)}.json`) throw new Error('Achilles: the content does not match the model ID in the file name');
  if (file.engine !== 'achilles' || file.market !== ACHILLES_MARKET) throw new Error('not an Achilles model');
  return { modelId, file };
}

/** Weeks run from Tuesday to Monday (UTC), so that a round and its Monday match are learned together. */
const weekOf = (kickoff: string | Date) => Math.floor((new Date(kickoff).getTime() - TUESDAY) / WEEK);

/** Solves A x = b for every column of b; A is symmetric and positive definite. */
function solve(A: number[][], b: number[][]): number[][] {
  const n = A.length, L = A.map((r) => r.slice());
  for (let j = 0; j < n; j++) {
    for (let k = 0; k < j; k++) L[j][j] -= L[j][k] ** 2;
    if (!(L[j][j] > 0)) throw new Error('Achilles: the state is not positive definite');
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

/** One count (goals or throw-ins) in one league: what every club makes and what it allows. */
class League {
  season: string | null = null; seasons = 0;
  at = new Map<number, number>(); lastSeason = new Map<number, string>();
  m: number[]; P: number[][];
  constructor(private p: AchillesParams, s?: ClubState) {
    this.m = [p.level, p.home]; this.P = [[p.sd_level ** 2, 0], [0, p.sd_home ** 2]];
    if (!s) return;
    this.season = s.season; this.seasons = s.seasons; this.m = s.m.slice();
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
  /** A new season, or the drift of the weeks since the last one. */
  advance(season: string, weeks: number) {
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
    } else if (weeks > 0) for (let i = 2; i < this.m.length; i++) this.P[i][i] += p.drift ** 2 * weeks;
  }
  /** Non-zero columns of the row of one side: level, home advantage (home side only), what the team makes, what the opponent allows. */
  private row = (team: number, opp: number, home: boolean) => (home ? [0, 1] : [0]).concat(this.at.get(team)!, this.at.get(opp)! + 1);
  /** One update with the counts y (home, away, home, away, ...) of a week; offset: known part of each log mean. */
  learn(ms: AchillesResult[], y: number[], offset: number[]) {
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
  logMeans(home: number, away: number): Normal {
    this.add(home); this.add(away);
    const h = this.row(home, away, true), a = this.row(away, home, false), v = (r: number[], c: number[]) => r.reduce((s, i) => s + c.reduce((q, j) => q + this.P[i][j], 0), 0);
    const c = this.p.latent_cov, mean = (r: number[]) => r.reduce((s, i) => s + this.m[i], 0);
    return { eta: [mean(h), mean(a)], V: [v(h, h) + Math.abs(c), v(h, a) + c, v(a, a) + Math.abs(c)] };
  }
  dump(): ClubState {
    const clubs = [...this.at.keys()];
    return { season: this.season!, seasons: this.seasons, clubs, lastSeason: clubs.map((c) => this.lastSeason.get(c) ?? ''), m: this.m.map(round), P: this.P.flatMap((row, i) => row.slice(0, i + 1).map(round)) };
  }
}
/** Two correlated log means, home and away. */
interface Normal { eta: [number, number]; V: [number, number, number] }

// ---------------------------------------------------------------- the course of a match
/** Shares of a finished match in which the home side was behind and ahead, in throw-in intensity. */
export function seen(clock: number[], goals: Goal[]): { behind: number; ahead: number } {
  const at = goals.map(([period, t, home]) => {
    const half = period === 2 ? 1 : 0, s = t - 2700 * half, b = Math.min(8, Math.max(0, Math.floor(s / SEGMENT))), i = b + 9 * half;
    return { x: clock[i] + (clock[i + 1] - clock[i]) * Math.min(1, Math.max(0, (s - SEGMENT * b) / (b === 8 ? LAST[half] : SEGMENT))), home };
  }).sort((a, b) => a.x - b.x || a.home - b.home);
  let behind = 0, ahead = 0, last = 0, d = 0;
  for (const { x, home } of [...at, { x: 1, home: 0 }]) { if (d < 0) behind += x - last; if (d > 0) ahead += x - last; d += home ? 1 : -1; last = x; }
  return { behind, ahead };
}

/** Throw-ins of both sides relative to a match that stays level. */
const multipliers = (e: AchillesSettings['effect'], behind: number, ahead: number): [number, number] => {
  const b = Math.exp(e.behind) - 1, a = Math.exp(e.ahead) - 1;
  return [1 + behind * b + ahead * a, 1 + ahead * b + behind * a];
};

/** Distribution of the change of the goal difference when both sides score l and m goals on average. */
function jumps(l: number, m: number): number[] {
  const p = (x: number) => [1, 1, 2, 6].map((f, k) => (Math.exp(-x) * x ** k) / f), h = p(l), a = p(m), out = new Array<number>(2 * JUMP + 1).fill(0);
  for (let i = 0; i <= JUMP; i++) for (let j = 0; j <= JUMP; j++) out[JUMP + i - j] += h[i] * a[j];
  const s = out.reduce((x, y) => x + y, 0);
  return out.map((x) => x / s);
}

const W = STEPS + 1, D = 2 * DIFF + 1;
/** Adds `weight` times P(steps behind = b, steps ahead = a) for given goal means to out[b * W + a]. */
function addCourses(out: Float64Array, weight: number, home: number, away: number, pace: number[]) {
  let p = new Float64Array(D * W * W);
  p[DIFF * W * W] = 1;
  for (let s = 0; s < STEPS; s++) {
    // Goals between the middles of two steps, then one step at the goal difference reached.
    const g = ((s ? pace[s - 1] : 0) + pace[s]) / 2, w = jumps(home * g, away * g), q = new Float64Array(D * W * W);
    for (let d = 0; d < D; d++) for (let j = -JUMP; j <= JUMP; j++) {
      const to = Math.min(D - 1, Math.max(0, d + j)), shift = to < DIFF ? W : to > DIFF ? 1 : 0;
      for (let b = 0; b <= s; b++) for (let a = 0; a + b <= s; a++) { const v = p[(d * W + b) * W + a]; if (v) q[(to * W + b) * W + a + shift] += w[JUMP + j] * v; }
    }
    p = q;
  }
  for (let d = 0; d < D; d++) for (let k = 0; k < W * W; k++) out[k] += weight * p[d * W * W + k];
}

interface Course { behind: number; ahead: number; p: number }
/** Every course of the match with its probability, over the uncertainty of the goal means (three-point rule for each). */
function courses(n: Normal, pace: number[]): Course[] {
  const x = [-Math.sqrt(3), 0, Math.sqrt(3)], w = [1 / 6, 4 / 6, 1 / 6], a = Math.sqrt(n.V[0]), b = n.V[1] / a, c = Math.sqrt(Math.max(n.V[2] - b * b, 0)), out = new Float64Array(W * W);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) addCourses(out, w[i] * w[j], Math.exp(n.eta[0] + a * x[i]), Math.exp(n.eta[1] + b * x[i] + c * x[j]), pace);
  return Array.from(out, (p, k) => ({ behind: Math.floor(k / W) / STEPS, ahead: (k % W) / STEPS, p })).filter((q, k) => Math.floor(k / W) + (k % W) <= STEPS);
}

// ---------------------------------------------------------------- learning
class Pair {
  week: number | null = null; goals: League; throws: League;
  constructor(private f: AchillesSettings, s?: { goals: ClubState; throws: ClubState; week?: number | null }) { this.goals = new League(f.goals, s?.goals); this.throws = new League(f.params, s?.throws); this.week = s?.week ?? null; }
  advance(season: string, week: number) {
    for (const g of [this.goals, this.throws]) g.advance(season, this.week === null ? 0 : week - this.week);
    this.week = week;
  }
  learn(ms: AchillesResult[]) {
    const score = ms.map((x) => { const h = x.goals.filter((g) => g[2] === 1).length; return [h, x.goals.length - h]; });
    this.goals.learn(ms, score.flat(), ms.flatMap(() => [0, 0]));
    this.throws.learn(ms, ms.flatMap((x) => [x.yh, x.ya]), ms.flatMap((x) => { const s = seen(this.f.clock, x.goals); return multipliers(this.f.effect, s.behind, s.ahead).map(Math.log); }));
  }
  /** Log goal means. Attack and defence are learned separately, which is too cautious about good and bad teams: `sharpen` widens their difference. */
  goalMeans(home: number, away: number): Normal {
    const { eta, V } = this.goals.logMeans(home, away), d = ((this.f.goals.sharpen - 1) * (eta[0] - eta[1] - this.goals.m[1])) / 2;
    return { eta: [eta[0] + d, eta[1] - d], V };
  }
}

/** State of one league after every given result, in any order. null when nothing at all is known about the league. */
export function learn(file: AchillesModelFile, competition: number, results: AchillesResult[]): AchillesState | null {
  const start = file.leagues[String(competition)];
  if (!results.length) return start ? { season: start.throws.season, week: null, ...start } : null;
  const all = results.map((x) => ({ x, week: weekOf(x.kickoff) })).sort((a, b) => a.week - b.week || a.x.season.localeCompare(b.x.season) || Date.parse(a.x.kickoff) - Date.parse(b.x.kickoff) || a.x.id - b.x.id);
  const g = new Pair(file, start);
  for (let i = 0; i < all.length;) {
    const { week, x: { season, id } } = all[i], ms: AchillesResult[] = [];
    while (i < all.length && all[i].week === week && all[i].x.season === season) ms.push(all[i++].x);
    for (const x of ms) {
      if (![x.yh, x.ya].every((v) => Number.isInteger(v) && v >= 0)) throw new Error(`Achilles: match ${x.id} has no proven throw-ins`);
      if (!Array.isArray(x.goals) || !x.goals.every(([p, t, h]) => (p === 1 || p === 2) && Number.isFinite(t) && (h === 0 || h === 1))) throw new Error(`Achilles: match ${x.id} has no proven goals`);
    }
    if (g.throws.season !== null && season < g.throws.season) throw new Error(`Achilles: match ${id} belongs to a season that is already part of the model`);
    g.advance(season, week);
    g.learn(ms);
  }
  return { season: g.throws.season!, week: g.week, goals: g.goals.dump(), throws: g.throws.dump() };
}

// ---------------------------------------------------------------- distributions
// Seven-point Gauss-Hermite rule for the standard normal distribution.
const GX = [-3.7504397177257425, -2.3667594107345415, -1.1544053947399682, 0, 1.1544053947399682, 2.3667594107345415, 3.7504397177257425];
const GW = [0.0005482688559722178, 0.030757123967586491, 0.24012317860501272, 0.45714285714285724, 0.24012317860501272, 0.030757123967586491, 0.0005482688559722178];

function negBin(mu: number, size: number): Float64Array {
  const out = new Float64Array(KMAX + 1), q = mu / (size + mu);
  out[0] = Math.exp(size * Math.log(size / (size + mu)));
  for (let k = 1; k <= KMAX; k++) out[k] = (out[k - 1] * (k - 1 + size) * q) / k;
  return out;
}

/** P(home = i, away = j), averaged over the courses and over the uncertainty of both log means. */
function jointTable({ eta, V }: Normal, size: number, ways: Course[], effect: AchillesSettings['effect']): number[][] {
  const a = Math.sqrt(V[0]), b = V[1] / a, c = Math.sqrt(Math.max(V[2] - b * b, 0));
  const t = Array.from({ length: KMAX + 1 }, () => new Float64Array(KMAX + 1));
  for (const w of ways) {
    const [mh, ma] = multipliers(effect, w.behind, w.ahead);
    GX.forEach((u, i) => {
      const ph = negBin(Math.exp(eta[0] + a * u) * mh, size), pa = new Float64Array(KMAX + 1);
      GX.forEach((v, j) => { const x = negBin(Math.exp(eta[1] + b * u + c * v) * ma, size); for (let k = 0; k <= KMAX; k++) pa[k] += GW[j] * x[k]; });
      for (let h = 0; h <= KMAX; h++) { const s = w.p * GW[i] * ph[h], row = t[h]; for (let k = 0; k <= KMAX; k++) row[k] += s * pa[k]; }
    });
  }
  const s = t.reduce((x, r) => x + r.reduce((y, v) => y + v, 0), 0);
  return t.map((r) => Array.from(r, (v) => v / s));
}

const quantile = (pmf: number[], q: number) => { let c = 0; for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; } return pmf.length - 1; };

export interface AchillesNumbers { expected: number; interval80: [number, number]; interval95: [number, number]; pmf: number[]; over: { line: number; over: number; under: number }[] }
/** goals: expected goals of both sides; level, homeAhead, awayAhead: expected shares of the match. */
export interface AchillesCourse { goals: [number, number]; level: number; homeAhead: number; awayAhead: number }
export interface AchillesForecast { sides: Record<AchillesSide, AchillesNumbers>; course: AchillesCourse; joint: Normal & { size: number; goals: Normal }; table: number[][] }

/** Over a line means more throw-ins than the line. The lines shown are the x.5 ones around the median; pmf gives any other. */
function numbers(pmf: number[]): AchillesNumbers {
  const mid = Math.max(quantile(pmf, 0.5), LINES_AROUND);
  const over = Array.from({ length: 2 * LINES_AROUND }, (_, i) => mid - LINES_AROUND + i + 0.5).map((line) => { const under = Math.min(1, pmf.reduce((s, p, k) => (k < line ? s + p : s), 0)); return { line, over: 1 - under, under }; });
  return { expected: pmf.reduce((s, p, k) => s + k * p, 0), interval80: [quantile(pmf, 0.1), quantile(pmf, 0.9)], interval95: [quantile(pmf, 0.025), quantile(pmf, 0.975)], pmf, over };
}

/** Forecast of one fixture from the state of its league. */
export function forecast(f: AchillesSettings, state: AchillesState, fixture: { season: string; kickoff: string | Date; home: number; away: number }): AchillesForecast {
  if (fixture.home === fixture.away) throw new Error('Achilles: home and away must be different teams');
  const week = weekOf(fixture.kickoff);
  if (state.week != null && week < state.week) throw new Error('Achilles: the state already contains later weeks than this match');
  const g = new Pair(f, state);
  g.advance(fixture.season, week);
  const goals = g.goalMeans(fixture.home, fixture.away), throws = g.throws.logMeans(fixture.home, fixture.away), ways = courses(goals, f.pace), table = jointTable(throws, f.params.size, ways, f.effect);
  const home = table.map((r) => r.reduce((s, v) => s + v, 0)), away = table[0].map((_, k) => table.reduce((s, r) => s + r[k], 0)), total = new Array<number>(2 * KMAX + 1).fill(0);
  table.forEach((r, h) => r.forEach((v, k) => { total[h + k] += v; }));
  const awayAhead = ways.reduce((s, w) => s + w.p * w.behind, 0), homeAhead = ways.reduce((s, w) => s + w.p * w.ahead, 0);
  return { sides: { home: numbers(home), away: numbers(away), total: numbers(total) }, joint: { ...throws, size: f.params.size, goals }, table,
    course: { goals: [Math.exp(goals.eta[0] + goals.V[0] / 2), Math.exp(goals.eta[1] + goals.V[2] / 2)], level: 1 - homeAhead - awayAhead, homeAhead, awayAhead } };
}

/** What is known about a club before a match of the given season, at level score, relative to an average club of its league (1 = average). */
export function profile(f: AchillesSettings, state: AchillesState, fixture: { season: string; kickoff: string | Date }, club: number) {
  const p = new Pair(f, state);
  p.advance(fixture.season, weekOf(fixture.kickoff));
  const g = p.throws; g.add(club);
  const i = g.at.get(club)!;
  return { takes: Math.exp(g.m[i]), concedes: Math.exp(g.m[i + 1]), takesSd: Math.sqrt(g.P[i][i]), concedesSd: Math.sqrt(g.P[i + 1][i + 1]) };
}
