// C5.0 Joint (vortex-joint): one forecast of both teams, every starter and the match total, for two chosen elevens.
// The model is described and fitted in services/ml (fa_ml/vortex_joint, exported by fa_ml/vortex_joint_site). A run is two immutable files in
// packages/analytics/vortex-joint/runs; the run ID is the SHA-256 of the .json, which holds the SHA-256 of the .f64 next to it.
// test/vortex-joint.test.ts checks that this file gives the same distributions as the Python code, to 1e-9.
//
// This file and formations.ts are part of the identity of every saved C5.0 forecast: a change archives new forecasts as a new model.
// It uses no other model and no code of one, so C4 and P0-P3 cannot change through it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { POSITIONS, type Group, type Position } from './formations.ts';

type Side = 'home' | 'away';
const SIDES: Side[] = ['home', 'away'];
type PlayerParams = [shots: number, exposure: number, usual: Group | null, stay: number | null, starts: number, appearances: number];
interface Points { x: number[]; w: number[] }
export interface JointRunFile {
  engine: 'vortex-joint'; release: string; model: string; version: string; name: string; status: string; about: string; markets: string[]; stat_key: string;
  training: { seasons: string[]; matches: number; matches_by_competition: Record<string, number>; players: number; first_kickoff: string; trained_until: string; snapshot: string };
  settings: { prior_matches: number; half_life_days: number | null; position_weight: number; team_member: string; prior_e: string; prior_rho: string };
  /** Posterior mean and standard deviation; phi only its mean. */
  summary: { e: [number, number]; sigma: [number, number]; rho: [number, number]; phi: number };
  provenance: { created_at: string; fit_sha256: string; code_sha256: string; [k: string]: unknown };
  numbers: { sha256: string; bytes: number; pairs: number; points: number; order: string[] };
  /** By WhoScored tournament id. Pairs of a league follow each other: every host with every guest, both in the order of `teams`. */
  leagues: Record<string, { first: number; teams: number[] }>;
  posterior: { w: number[]; e: number[]; sigma: number[]; rho: number[] }; phi: Points; normal: Points;
  line_up: {
    level: number; position_rate: Record<Group, number>; position_stay: Record<Group, number>; substitutes_share: Record<string, number>; substitutes_share_mean: number;
    usual_strength: Record<string, number>; players: Record<string, PlayerParams>;
  };
}
export interface JointRun { runId: string; text: string; run: JointRunFile; numbers: Buffer }

/** Every run that can forecast. A damaged or incomplete pair of files is reported, never used and never replaced by another run. */
export function loadJointRuns(dir: URL = new URL('../vortex-joint/runs/', import.meta.url)): { runs: JointRun[]; broken: { file: string; error: string }[] } {
  const runs: JointRun[] = [], broken: { file: string; error: string }[] = [], sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []) {
    try {
      const text = fs.readFileSync(new URL(file, dir), 'utf8'), runId = sha(text), run = JSON.parse(text) as JointRunFile;
      if (file !== `${run.version}-${runId.slice(0, 12)}.json`) throw new Error('the content does not match the run ID in the file name');
      if (run.engine !== 'vortex-joint') throw new Error('not a vortex-joint run');
      const numbers = fs.readFileSync(new URL(file.replace(/json$/, 'f64'), dir));
      if (sha(numbers) !== run.numbers.sha256 || numbers.length !== run.numbers.pairs * run.numbers.points * 40) throw new Error('the numbers file is not the one of this run');
      runs.push({ runId, text, run, numbers });
    } catch (e) { broken.push({ file, error: (e as Error).message }); }
  }
  return { runs, broken };
}

// ---------------------------------------------------------------- distributions
const COUNTS = 320, SHOTS = 48, TOTAL = 640;            // as in Python: team 0-319, starter 0-47, match 0-639
const LOG_FACTORIAL = new Float64Array(TOTAL + 1);
for (let i = 2; i <= TOTAL; i++) LOG_FACTORIAL[i] = LOG_FACTORIAL[i - 1] + Math.log(i);
/** log of a (a + 1) ... (a + n - 1) for n = 0 ... size - 1 */
const rising = (a: number, size: number) => { const r = new Float64Array(size); for (let i = 1; i < size; i++) r[i] = r[i - 1] + Math.log(a + i - 1); return r; };

/** Adds weight * P(y) for y = 0, 1, ... when the log intensity is N(c, s^2), with the nodes around the peak of each count's own integrand. */
function addLognormalPoisson(out: Float64Array, weight: number, c: number, s: number, { x: z, w }: Points): void {
  const v = s * s;
  for (let y = 0; y < out.length; y++) {
    let x = y > 0 ? Math.min(Math.log(y), c + v * y) : c;
    for (let i = 0; i < 60; i++) {
      const lam = Math.exp(x), step = Math.max(-1, Math.min(1, (y - lam - (x - c) / v) / (lam + 1 / v)));
      x += step;
      if (Math.abs(step) < 1e-9) break;
    }
    const d = 1 / Math.sqrt(Math.exp(x) + 1 / v), top = y * x - Math.exp(x) - (x - c) ** 2 / (2 * v);
    // Far in the tail: the peak alone shows that nothing visible is left, here and for every higher count.
    if (y > Math.exp(c) && top - LOG_FACTORIAL[y] < -60) break;
    let sum = 0;
    for (let i = 0; i < z.length; i++) { const t = x + d * z[i]; sum += w[i] * Math.exp(y * t - Math.exp(t) - (t - c) ** 2 / (2 * v) + (z[i] * z[i]) / 2 - top); }
    out[y] += weight * sum * Math.exp(top + Math.log(d / s) - LOG_FACTORIAL[y]);
  }
}

/** Shots of one category with share p of a total that has distribution `total`: Beta-Binomial, averaged over phi. */
function shareOf(total: Float64Array, p: number, phi: Points, all: Float64Array[]): Float64Array {
  const out = new Float64Array(SHOTS);
  for (const [j, f] of phi.x.entries()) {
    const own = rising(f * p, SHOTS), rest = rising(f * (1 - p), COUNTS);
    for (let t = 0; t < COUNTS; t++) {
      if (total[t] < 1e-22) continue;
      const c = LOG_FACTORIAL[t] - all[j][t], q = phi.w[j] * total[t];
      for (let y = 0; y <= Math.min(t, SHOTS - 1); y++) out[y] += q * Math.exp(c - LOG_FACTORIAL[y] - LOG_FACTORIAL[t - y] + own[y] + rest[t - y]);
    }
  }
  return out;
}

/** Without the tail that holds less than 1e-12 in total. */
const trimmed = (p: Float64Array) => { let n = p.length, tail = 0; while (n > 1 && tail + p[n - 1] < 1e-12) tail += p[--n]; return Array.from(p.subarray(0, n)); };
const quantile = (pmf: number[], q: number) => {
  let c = 0;
  for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; }
  return pmf.length - 1;
};
export interface Shots { expected: number; interval80: [number, number]; interval95: [number, number]; pmf: number[] }
const shots = (expected: number, p: Float64Array): Shots => {
  const pmf = trimmed(p);
  return { expected, interval80: [quantile(pmf, 0.1), quantile(pmf, 0.9)], interval95: [quantile(pmf, 0.025), quantile(pmf, 0.975)], pmf };
};

// ---------------------------------------------------------------- forecast
export interface JointStarter { playerId: number; slot: number; position: Position; role: string | null }
export interface JointPlayer extends JointStarter, Shots {
  /** The same facts about a starter as in the forecasts of vortex-player. */
  minutes: number; history: 'none' | 'few' | 'enough'; starts: number; appearances: number; usual: Group | null; outOfPosition: boolean; positionUsed: boolean;
  /** His share of the team's shots. */
  share: number;
}
export interface JointSide {
  players: JointPlayer[]; starters: number; substitutes: number; total: number;
  /** Strength of this eleven (1 = the team's normal level), the usual strength of the team's elevens, and their ratio R, which moves the team's shots. */
  strength: number; usualStrength: number; ratio: number;
  team: Shots;
}
/** What the forecast was calculated from besides the run and the line-ups, so that it can be repeated from the archive alone. */
export interface JointInputs { points: { home: number[]; away: number[]; vHome: number[]; vAway: number[]; vBetween: number[] } }
export interface JointForecast { home: JointSide; away: JointSide; total: Shots; inputs: JointInputs }
type Elevens = Record<Side, { starters: JointStarter[] }>;
export class JointNotCovered extends Error {}

/** Location effects of one pair of teams at every posterior point. */
export function jointInputs({ run, numbers }: Pick<JointRun, 'run' | 'numbers'>, competition: number, home: number, away: number): JointInputs {
  const g = run.leagues[String(competition)];
  if (!g) throw new JointNotCovered(`${run.version} was not trained on this competition`);
  const i = g.teams.indexOf(home), j = g.teams.indexOf(away);
  if (i < 0 || j < 0) throw new JointNotCovered(`${run.version} was trained without matches of ${i < 0 ? 'the home team' : 'the away team'}`);
  if (i === j) throw new JointNotCovered('Home and away must be different teams');
  const K = run.numbers.points, at = (g.first + i * (g.teams.length - 1) + (j > i ? j - 1 : j)) * K;
  const column = (c: number) => Array.from({ length: K }, (_, k) => numbers.readDoubleLE(((at + k) * 5 + c) * 8));
  return { points: { home: column(0), away: column(1), vHome: column(2), vAway: column(3), vBetween: column(4) } };
}

function eleven(run: JointRunFile, team: number, starters: JointStarter[]) {
  const p = run.line_up, w = run.settings.prior_matches * p.level;
  const parts = starters.map((x) => {
    const g = POSITIONS[x.position], [n, exposure, usual, stay, starts, appearances] = p.players[String(x.playerId)] ?? [0, 0, null, null, 0, 0];
    const moved = usual !== null && usual !== g, used = moved && g !== 'GK' && usual !== 'GK' && run.settings.position_weight > 0;
    const rate = ((w * p.position_rate[usual ?? g] + n) / (w + exposure)) * (used ? (p.position_rate[g] / p.position_rate[usual]) ** run.settings.position_weight : 1);
    const m = stay ?? p.position_stay[g], history: JointPlayer['history'] = !appearances ? 'none' : starts < 5 ? 'few' : 'enough';
    return { raw: rate * m, about: { ...x, minutes: 90 * m, history, starts, appearances, usual, outOfPosition: moved, positionUsed: used } };
  });
  const subs = p.substitutes_share[String(team)] ?? p.substitutes_share_mean, strength = parts.reduce((s, x) => s + x.raw, 0) + subs, usual = p.usual_strength[String(team)];
  if (!usual) throw new JointNotCovered(`${run.version} knows no earlier line-up of team ${team}`);
  const share = [...parts.map((x) => x.raw), subs].map((x) => Math.max(x / strength, 1e-9)), sum = share.reduce((a, b) => a + b, 0);
  return { parts, strength, usual, ratio: strength / usual, share: share.map((x) => x / sum) };
}

/** Everything from the run's small file, the stored inputs and the line-ups: used for new forecasts and to repeat an archived one. */
export function forecastFrom(run: JointRunFile, inputs: JointInputs, teams: Record<Side, number>, lineups: Elevens): JointForecast {
  const { posterior: P, normal: z, phi } = run, { points: q } = inputs, n = z.x.length;
  const el = { home: eleven(run, teams.home, lineups.home.starters), away: eleven(run, teams.away, lineups.away.starters) };
  const pmf = { home: new Float64Array(COUNTS), away: new Float64Array(COUNTS) }, mean = { home: 0, away: 0 }, total = new Float64Array(TOTAL);
  for (let k = 0; k < P.w.length; k++) {
    const s2 = P.sigma[k] ** 2, v = { home: q.vHome[k], away: q.vAway[k] }, s = { home: Math.sqrt(v.home + s2), away: Math.sqrt(v.away + s2) }, m = { home: 0, away: 0 };
    for (const h of SIDES) {
      m[h] = Math.exp(q[h][k] + P.e[k] * Math.log(el[h].ratio) + v[h] / 2);
      mean[h] += P.w[k] * m[h];
      addLognormalPoisson(pmf[h], P.w[k], Math.log(m[h]) - s[h] ** 2 / 2, s[h], z);
    }
    // Match total: given both intensities the sum of the two counts is Poisson, so only the two linked normals are integrated.
    const r = (q.vBetween[k] + P.rho[k] * s2) / (s.home * s.away), rest = Math.sqrt(1 - r * r);
    for (let i = 0; i < n; i++) {
      const a = m.home * Math.exp(s.home * z.x[i] - s.home ** 2 / 2);
      for (let j = 0; j < n; j++) {
        const w = P.w[k] * z.w[i] * z.w[j];
        if (w < 1e-20) continue;
        const lam = a + m.away * Math.exp(s.away * (r * z.x[i] + rest * z.x[j]) - s.away ** 2 / 2);
        // P(t) from P(t - 1), upward and downward from the most likely count, until nothing is left to add.
        const top = Math.min(TOTAL - 1, Math.floor(lam)), peak = w * Math.exp(top * Math.log(lam) - lam - LOG_FACTORIAL[top]);
        for (let t = top, p = peak; t < TOTAL && p > 1e-20; t++, p *= lam / t) total[t] += p;
        for (let t = top - 1, p = (peak * top) / lam; t >= 0 && p > 1e-20; p *= t / lam, t--) total[t] += p;
      }
    }
  }
  const all = phi.x.map((f) => rising(f, COUNTS));
  const side = (h: Side): JointSide => {
    const e = el[h], substitutes = mean[h] * e.share[11];
    return {
      starters: mean[h] - substitutes, substitutes, total: mean[h], strength: e.strength, usualStrength: e.usual, ratio: e.ratio, team: shots(mean[h], pmf[h]),
      players: e.parts.map((x, i) => ({ ...x.about, share: e.share[i], ...shots(mean[h] * e.share[i], shareOf(pmf[h], e.share[i], phi, all)) })),
    };
  };
  return { home: side('home'), away: side('away'), total: shots(mean.home + mean.away, total), inputs };
}

/** Teams, competition and players are WhoScored ids. Line-ups must have been checked (checkLineup of vortex-player). */
export const forecastJoint = (r: Pick<JointRun, 'run' | 'numbers'>, competition: number, teams: Record<Side, number>, lineups: Elevens): JointForecast =>
  forecastFrom(r.run, jointInputs(r, competition, teams.home, teams.away), teams, lineups);
