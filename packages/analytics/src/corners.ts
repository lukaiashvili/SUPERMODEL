// CORNERS: corners of the home side, the away side and both together, and their link with shots.
//
// Two states of MAXIMUS (maximus.ts) with settings of their own follow the same matches: one learns corners, one shots. Log mean of a side =
// level + home advantage + (1 - a) * corner strengths + b * shot strengths; a strength is what the team wins plus what its opponent concedes.
// Home and away keep their own distributions, and the total joins them with a normal correlation of their ranks.
// The link with shots is the same calculation: a finished shots forecast and a finished corners forecast are joined with one correlation for each
// kind of pair (links), so neither forecast changes.
// The Python code (services/ml/fa_ml/corners) is the reference; test/corners.test.ts compares both.
//
// This file, maximus.ts and matchup.ts (normal distribution) are stored with every archived forecast. A change makes new forecasts a new model.
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as M from './maximus.ts';
import { normCdf, normInv } from './matchup.ts';

export const CORNERS_MARKET = 'team_corners';
export type CornersSide = M.MaximusSide;
export const CORNERS_SIDES = M.MAXIMUS_SIDES;
export type CornersNumbers = M.MaximusNumbers;
/** own: a team's shots with its corners; cross: with the corners of its opponent; team_total: a team's shots with all corners; total_team: all shots with a team's corners. */
export type Relation = 'total' | 'own' | 'cross' | 'team_total' | 'total_team';
export interface CornersParams { corners: M.MaximusParams; shots: M.MaximusParams; a: number; b: number; size: number; rho: number; links: Record<Relation, number> }
export interface CornersState { corners: M.MaximusState; shots: M.MaximusState }
/** A finished match with proven corners (yh, ya) and shots (sh, sa). Clubs are WhoScored ids. */
export interface CornersResult extends M.MaximusResult { sh: number; sa: number }
export interface CornersModelFile {
  engine: 'corners'; version: string; name: string; about: string; market: string; params: CornersParams;
  history: { seasons: string[]; until: string; matches: Record<string, number> }; leagues: Record<string, CornersState>; test: Record<string, unknown>;
}
export interface CornersModel { modelId: string; file: CornersModelFile }
export interface CornersForecast { sides: Record<CornersSide, CornersNumbers>; joint: { eta: [number, number]; var: [number, number]; size: number; rho: number } }
type Fixture = { season: string; kickoff: string | Date; home: number; away: number };

/** The model of this version of the site. A damaged or misnamed file is an error, never replaced by another. */
export function loadCorners(dir: URL = new URL('../corners/models/', import.meta.url)): CornersModel {
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (names.length !== 1) throw new Error(`Corners: one model file expected, found ${names.length}`);
  const text = fs.readFileSync(new URL(names[0], dir), 'utf8'), modelId = crypto.createHash('sha256').update(text).digest('hex'), file = JSON.parse(text) as CornersModelFile;
  if (names[0] !== `${file.version}-${modelId.slice(0, 12)}.json`) throw new Error('Corners: the content does not match the model ID in the file name');
  if (file.engine !== 'corners' || file.market !== CORNERS_MARKET) throw new Error('not a corners model');
  return { modelId, file };
}

/** Both states of one league after every given result, in any order. null when nothing at all is known about the league. */
export function learn(file: CornersModelFile, competition: number, results: CornersResult[]): CornersState | null {
  for (const x of results) if (![x.yh, x.ya, x.sh, x.sa].every((v) => Number.isInteger(v) && v >= 0)) throw new Error(`Corners: match ${x.id} has no proven corners and shots`);
  const start = file.leagues[String(competition)];
  const of = (k: keyof CornersState, ms: M.MaximusResult[]) => M.learn({ params: file.params[k], leagues: start ? { [competition]: start[k] } : {} } as unknown as M.MaximusModelFile, competition, ms);
  const corners = of('corners', results), shots = of('shots', results.map((x) => ({ ...x, yh: x.sh, ya: x.sa })));
  return corners && shots && { corners, shots };
}

// ---------------------------------------------------------------- distributions
const KMAX = 80, LINES_AROUND = 5;
const GX = [-3.7504397177257425, -2.3667594107345415, -1.1544053947399682, 0, 1.1544053947399682, 2.3667594107345415, 3.7504397177257425];
const GW = [0.0005482688559722178, 0.030757123967586491, 0.24012317860501272, 0.45714285714285724, 0.24012317860501272, 0.030757123967586491, 0.0005482688559722178];
const Z = Array.from({ length: 129 }, (_, i) => -8 + i / 8), DENSITY = Z.map((z) => Math.exp(-z * z / 2)), ALL = DENSITY.reduce((s, x) => s + x, 0), ZW = DENSITY.map((x) => x / ALL);
const norm = (v: number[]) => { const s = v.reduce((x, y) => x + y, 0); return v.map((x) => x / s); };

/** Negative Binomial, averaged over the uncertainty of the log mean. */
function count(eta: number, variance: number, size: number): number[] {
  const out = new Array<number>(KMAX + 1).fill(0);
  GX.forEach((x, i) => {
    const mu = Math.exp(eta + Math.sqrt(variance) * x), q = mu / (size + mu);
    let p = Math.exp(size * Math.log(size / (size + mu)));
    for (let k = 0; k <= KMAX; k++) { out[k] += GW[i] * p; p *= ((k + size) * q) / (k + 1); }
  });
  return norm(out);
}

/** P(count = k | z) for every k, when the rank of the count has the loading `root` on z. */
function given(pmf: number[], root: number, r: number): number[][] {
  const rest = Math.sqrt(1 - Math.abs(r));
  let c = 0, last = new Array<number>(Z.length).fill(0);
  return norm(pmf).map((p, k, all) => {
    c += p;
    const edge = k === all.length - 1 ? Infinity : normInv(Math.min(1, c)), now = Z.map((z) => (edge === Infinity ? 1 : edge === -Infinity ? 0 : normCdf((edge - root * z) / rest))), row = now.map((x, i) => x - last[i]);
    last = now;
    return row;
  });
}

/** P(first = i, second = j) of two finished distributions whose ranks have normal correlation r. Neither distribution changes. */
export function pair(first: number[], second: number[], r: number): number[][] {
  const s = Math.sqrt(Math.abs(r)), a = given(first, s, r), b = given(second, Math.sign(r) * s, r);
  return a.map((x) => { const w = x.map((v, i) => v * ZW[i]); return b.map((y) => { let t = 0; for (let i = 0; i < w.length; i++) t += w[i] * y[i]; return t; }); });
}

const quantile = (pmf: number[], q: number) => { let c = 0; for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; } return pmf.length - 1; };
/** Over a line means more corners than the line. The lines shown are the x.5 ones around the median; pmf gives any other. */
function numbers(pmf: number[]): CornersNumbers {
  const mid = Math.max(quantile(pmf, 0.5), LINES_AROUND);
  const over = Array.from({ length: 2 * LINES_AROUND }, (_, i) => mid - LINES_AROUND + i + 0.5).map((line) => { const under = Math.min(1, pmf.reduce((s, p, k) => (k < line ? s + p : s), 0)); return { line, over: 1 - under, under }; });
  return { expected: pmf.reduce((s, p, k) => s + k * p, 0), interval80: [quantile(pmf, 0.1), quantile(pmf, 0.9)], interval95: [quantile(pmf, 0.025), quantile(pmf, 0.975)], pmf, over };
}

/** Forecast of one fixture from the states of its league. */
export function forecast(params: CornersParams, state: CornersState, fixture: Fixture): CornersForecast {
  const { joint } = M.forecast(params.corners, state.corners, fixture);
  const strengths = (k: keyof CornersState) => {
    const [h, a] = [fixture.home, fixture.away].map((c) => M.profile(params[k], state[k], fixture, c));
    return [Math.log(h.takes) + Math.log(a.concedes), Math.log(a.takes) + Math.log(h.concedes)];
  };
  const c = strengths('corners'), s = strengths('shots'), eta = joint.eta.map((x, i) => x - params.a * c[i] + params.b * s[i]) as [number, number], variance: [number, number] = [joint.V[0], joint.V[2]];
  const home = count(eta[0], variance[0], params.size), away = count(eta[1], variance[1], params.size), total = new Array<number>(2 * KMAX + 1).fill(0);
  pair(home, away, params.rho).forEach((r, h) => r.forEach((v, k) => { total[h + k] += v; }));
  return { sides: { home: numbers(home), away: numbers(away), total: numbers(norm(total)) }, joint: { eta, var: variance, size: params.size, rho: params.rho } };
}

/** What is known about a club before a match of the given season, relative to an average club of its league (1 = average). */
export function profile(params: CornersParams, state: CornersState, fixture: { season: string; kickoff: string | Date }, club: number) {
  const c = M.profile(params.corners, state.corners, fixture, club), s = M.profile(params.shots, state.shots, fixture, club);
  return { wins: c.takes, concedes: c.concedes, winsSd: c.takesSd, concedesSd: c.concedesSd, shots: s.takes, shotsAgainst: s.concedes };
}
