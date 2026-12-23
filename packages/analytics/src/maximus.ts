// MAXIMUS: throw-ins taken by the home side, the away side and both together, from one joint table.
//
// A model file (maximus/models, written by services/ml/fa_ml/maximus/release.py) holds tested settings and what was known about every club at
// the end of the last finished season. learn() goes through the finished matches of the current season week by week; forecast() turns the state
// of a league and a fixture into distributions. Settings never change here: only the state follows the results.
// The Python code (services/ml/fa_ml/maximus) is the reference; test/maximus.test.ts compares both.
//
// This file is stored with every archived forecast. A change here makes new forecasts a new model (see the hash in the test).
import crypto from 'node:crypto';
import fs from 'node:fs';

export const MAXIMUS_MARKET = 'team_throw_ins';
export type MaximusSide = 'home' | 'away' | 'total';
export const MAXIMUS_SIDES: readonly MaximusSide[] = ['home', 'away', 'total'];
const KMAX = 80, LINES_AROUND = 5, WEEK = 7 * 86_400_000, TUESDAY = Date.UTC(2024, 0, 2);

export interface MaximusParams {
  sd_att: number; sd_def: number; carry_att: number; carry_def: number; drift: number; level: number; sd_level: number; carry_level: number;
  home: number; sd_home: number; new_att: number; new_def: number; size: number; latent_cov: number;
}
/** m and P: level, home advantage, then "takes" and "concedes" of clubs[0], clubs[1], ... P is the lower triangle, row by row. */
export interface MaximusState { season: string; seasons: number; week?: number | null; clubs: number[]; lastSeason: string[]; m: number[]; P: number[] }
export interface MaximusModelFile {
  engine: 'maximus'; version: string; name: string; about: string; market: string; statKey: string; params: MaximusParams;
  history: { seasons: string[]; until: string; matches: Record<string, number> }; leagues: Record<string, MaximusState>; test: Record<string, unknown>;
}
export interface MaximusModel { modelId: string; file: MaximusModelFile }
/** A finished match with proven counts. Clubs are WhoScored ids. */
export interface MaximusResult { id: number; season: string; kickoff: string; home: number; away: number; yh: number; ya: number }

/** The model of this version of the site. A damaged or misnamed file is an error, never replaced by another. */
export function loadMaximus(dir: URL = new URL('../maximus/models/', import.meta.url)): MaximusModel {
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (names.length !== 1) throw new Error(`MAXIMUS: one model file expected, found ${names.length}`);
  const text = fs.readFileSync(new URL(names[0], dir), 'utf8'), modelId = crypto.createHash('sha256').update(text).digest('hex'), file = JSON.parse(text) as MaximusModelFile;
  if (names[0] !== `${file.version}-${modelId.slice(0, 12)}.json`) throw new Error('MAXIMUS: the content does not match the model ID in the file name');
  if (file.engine !== 'maximus' || file.market !== MAXIMUS_MARKET) throw new Error('not a MAXIMUS model');
  return { modelId, file };
}

/** Weeks run from Tuesday to Monday (UTC), so that a round and its Monday match are learned together. */
const weekOf = (kickoff: string | Date) => Math.floor((new Date(kickoff).getTime() - TUESDAY) / WEEK);

/** Solves A x = b for every column of b; A is symmetric and positive definite. */
function solve(A: number[][], b: number[][]): number[][] {
  const n = A.length, L = A.map((r) => r.slice());
  for (let j = 0; j < n; j++) {
    for (let k = 0; k < j; k++) L[j][j] -= L[j][k] ** 2;
    if (!(L[j][j] > 0)) throw new Error('MAXIMUS: the state is not positive definite');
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

class League {
  season: string | null = null; seasons = 0; week: number | null = null;
  at = new Map<number, number>(); lastSeason = new Map<number, string>();
  m: number[]; P: number[][];
  constructor(private p: MaximusParams, s?: MaximusState) {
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
  /** Non-zero columns of the row of one side: level, home advantage (home side only), what the team takes, what the opponent concedes. */
  private row = (team: number, opp: number, home: boolean) => (home ? [0, 1] : [0]).concat(this.at.get(team)!, this.at.get(opp)! + 1);
  learn(ms: MaximusResult[]) {
    for (const x of ms) for (const c of [x.home, x.away]) { this.add(c); this.lastSeason.set(c, this.season!); }
    const rows = ms.flatMap((x) => [this.row(x.home, x.away, true), this.row(x.away, x.home, false)]), y = ms.flatMap((x) => [x.yh, x.ya]), n = y.length;
    const PX = this.m.map((_, i) => rows.map((r) => r.reduce((s, c) => s + this.P[i][c], 0)));
    const S0 = rows.map((r) => rows.map((_, j) => r.reduce((s, c) => s + PX[c][j], 0))), eta0 = rows.map((r) => r.reduce((s, c) => s + this.m[c], 0));
    let eta = eta0.slice(), S: number[][] = [], g: number[][] = [];
    for (let step = 0; step < 12; step++) {
      const mu = eta.map((e) => Math.exp(Math.min(4, Math.max(-5, e))));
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
    const h = this.row(home, away, true), a = this.row(away, home, false), v = (r: number[], c: number[]) => r.reduce((s, i) => s + c.reduce((q, j) => q + this.P[i][j], 0), 0);
    const c = this.p.latent_cov, mean = (r: number[]) => r.reduce((s, i) => s + this.m[i], 0);
    return { eta: [mean(h), mean(a)] as [number, number], V: [v(h, h) + Math.abs(c), v(h, a) + c, v(a, a) + Math.abs(c)] as [number, number, number] };
  }
  dump(): MaximusState {
    const clubs = [...this.at.keys()];
    return { season: this.season!, seasons: this.seasons, week: this.week, clubs, lastSeason: clubs.map((c) => this.lastSeason.get(c) ?? ''), m: this.m.map(round), P: this.P.flatMap((row, i) => row.slice(0, i + 1).map(round)) };
  }
}

/** State of one league after every given result, in any order. null when nothing at all is known about the league. */
export function learn(file: MaximusModelFile, competition: number, results: MaximusResult[]): MaximusState | null {
  const start = file.leagues[String(competition)];
  if (!results.length) return start ?? null;
  const all = results.map((x) => ({ x, week: weekOf(x.kickoff) })).sort((a, b) => a.week - b.week || a.x.season.localeCompare(b.x.season) || Date.parse(a.x.kickoff) - Date.parse(b.x.kickoff) || a.x.id - b.x.id);
  const g = new League(file.params, start);
  for (let i = 0; i < all.length;) {
    const { week, x: { season, id } } = all[i], ms: MaximusResult[] = [];
    while (i < all.length && all[i].week === week && all[i].x.season === season) ms.push(all[i++].x);
    for (const x of ms) {
      if (![x.yh, x.ya].every((v) => Number.isInteger(v) && v >= 0)) throw new Error(`MAXIMUS: match ${x.id} has no proven throw-ins`);
    }
    if (g.season !== null && season < g.season) throw new Error(`MAXIMUS: match ${id} belongs to a season that is already part of the model`);
    g.advance(season, week);
    g.learn(ms);
  }
  return g.dump();
}

// ---------------------------------------------------------------- distributions
// Seven-point Gauss-Hermite rule for the standard normal distribution.
const GX = [-3.7504397177257425, -2.3667594107345415, -1.1544053947399682, 0, 1.1544053947399682, 2.3667594107345415, 3.7504397177257425];
const GW = [0.0005482688559722178, 0.030757123967586491, 0.24012317860501272, 0.45714285714285724, 0.24012317860501272, 0.030757123967586491, 0.0005482688559722178];

function negBin(mu: number, size: number): number[] {
  const out = [Math.exp(size * Math.log(size / (size + mu)))], q = mu / (size + mu);
  for (let k = 1; k <= KMAX; k++) out.push((out[k - 1] * (k - 1 + size) * q) / k);
  return out;
}

/** P(home = i, away = j), averaged over the uncertainty of both log means. */
function jointTable(eta: [number, number], V: [number, number, number], size: number): number[][] {
  const a = Math.sqrt(V[0]), b = V[1] / a, c = Math.sqrt(Math.max(V[2] - b * b, 0));
  const t = Array.from({ length: KMAX + 1 }, () => new Array<number>(KMAX + 1).fill(0));
  GX.forEach((u, i) => {
    const ph = negBin(Math.exp(eta[0] + a * u), size), pa = new Array<number>(KMAX + 1).fill(0);
    GX.forEach((v, j) => negBin(Math.exp(eta[1] + b * u + c * v), size).forEach((x, k) => { pa[k] += GW[j] * x; }));
    for (let h = 0; h <= KMAX; h++) for (let k = 0; k <= KMAX; k++) t[h][k] += GW[i] * ph[h] * pa[k];
  });
  const s = t.reduce((x, r) => x + r.reduce((y, v) => y + v, 0), 0);
  return t.map((r) => r.map((v) => v / s));
}

const quantile = (pmf: number[], q: number) => { let c = 0; for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; } return pmf.length - 1; };

export interface MaximusNumbers { expected: number; interval80: [number, number]; interval95: [number, number]; pmf: number[]; over: { line: number; over: number; under: number }[] }
export interface MaximusForecast { sides: Record<MaximusSide, MaximusNumbers>; joint: { eta: [number, number]; V: [number, number, number]; size: number }; table: number[][] }

/** Over a line means more throw-ins than the line. The lines shown are the x.5 ones around the median; pmf gives any other. */
function numbers(pmf: number[]): MaximusNumbers {
  const mid = Math.max(quantile(pmf, 0.5), LINES_AROUND);
  const over = Array.from({ length: 2 * LINES_AROUND }, (_, i) => mid - LINES_AROUND + i + 0.5).map((line) => { const under = Math.min(1, pmf.reduce((s, p, k) => (k < line ? s + p : s), 0)); return { line, over: 1 - under, under }; });
  return { expected: pmf.reduce((s, p, k) => s + k * p, 0), interval80: [quantile(pmf, 0.1), quantile(pmf, 0.9)], interval95: [quantile(pmf, 0.025), quantile(pmf, 0.975)], pmf, over };
}

/** Forecast of one fixture from the state of its league. */
export function forecast(params: MaximusParams, state: MaximusState, fixture: { season: string; kickoff: string | Date; home: number; away: number }): MaximusForecast {
  if (fixture.home === fixture.away) throw new Error('MAXIMUS: home and away must be different teams');
  const week = weekOf(fixture.kickoff);
  if (state.week != null && week < state.week) throw new Error('MAXIMUS: the state already contains later weeks than this match');
  const g = new League(params, state);
  g.advance(fixture.season, week);
  const { eta, V } = g.logMeans(fixture.home, fixture.away), table = jointTable(eta, V, params.size);
  const home = table.map((r) => r.reduce((s, v) => s + v, 0)), away = table[0].map((_, k) => table.reduce((s, r) => s + r[k], 0)), total = new Array<number>(2 * KMAX + 1).fill(0);
  table.forEach((r, h) => r.forEach((v, k) => { total[h + k] += v; }));
  return { sides: { home: numbers(home), away: numbers(away), total: numbers(total) }, joint: { eta, V, size: params.size }, table };
}

/** What is known about a club before a match of the given season, relative to an average club of its league (1 = average). */
export function profile(params: MaximusParams, state: MaximusState, fixture: { season: string; kickoff: string | Date }, club: number) {
  const g = new League(params, state);
  g.advance(fixture.season, weekOf(fixture.kickoff)); g.add(club);
  const i = g.at.get(club)!;
  return { takes: Math.exp(g.m[i]), concedes: Math.exp(g.m[i + 1]), takesSd: Math.sqrt(g.P[i][i]), concedesSd: Math.sqrt(g.P[i + 1][i + 1]) };
}
