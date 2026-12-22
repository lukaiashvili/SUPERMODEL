// VORTEX Player: shots of every starter of two chosen elevens, from a chosen vortex-player run and a chosen vortex-team run.
// The model is described and trained in services/ml (fa_ml/vortex_player/model.py and train.py). Runs are immutable files in
// packages/analytics/vortex-player/runs; the run ID is the SHA-256 of the file. test/vortex-player.test.ts checks that this file gives
// the same numbers as the Python code.
//
// This file and formations.ts are part of the identity of every saved player forecast: a change archives new forecasts as a new model.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { FORMATIONS, POSITIONS, type Group, type Position } from './formations.ts';

export const PLAYER_MARKET = 'player_shots';

type PlayerParams = [shots: number, exposure: number, usual: Group | null, stay: number | null, starts: number, appearances: number];
interface Scores { n: number; crps: number; log_loss: number; mae: number; rmse: number; bias: number; coverage: Record<string, { observed: number; promised: number }> }
export interface PlayerRunFile {
  engine: 'vortex-player'; release: string; model: string; version: string; name: string; about: string; market: string; stat_key: string; mode: 'share' | 'rate';
  training: { seasons: string[]; matches: number; matches_by_competition: Record<string, number>; players: number; first_kickoff: string; trained_until: string; as_of: string; snapshot: string };
  settings: { prior_matches: number; half_life_days: number | null; kappa: number; position_weight: number; alpha: number };
  evaluation: {
    test: string; matches: number; scores: Scores; vs_P1: { crps_pct: number; ci: [number, number]; p_holm: number | null; proven: boolean } | null;
    by_league: Record<string, { n: number; crps: number; mae: number }>; by_position: Record<string, { n: number; crps: number; mae: number }>;
  };
  provenance: Record<string, string>;
  parameters: {
    level: number; position_rate: Record<Group, number>; position_stay: Record<Group, number>; stay_nodes: Record<Group, number[]>; substitute_rate: number;
    substitutes_share: Record<string, number>; substitutes_share_mean: number; players: Record<string, PlayerParams>;
  };
}
export interface PlayerRun { runId: string; text: string; run: PlayerRunFile }

/** Every run that can forecast. A damaged or misnamed file is reported, never used and never replaced by another run. */
export function loadPlayerRuns(dir: URL = new URL('../vortex-player/runs/', import.meta.url)): { runs: PlayerRun[]; broken: { file: string; error: string }[] } {
  const runs: PlayerRun[] = [], broken: { file: string; error: string }[] = [];
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []) {
    try {
      const text = fs.readFileSync(new URL(file, dir), 'utf8');
      const runId = crypto.createHash('sha256').update(text).digest('hex');
      const run = JSON.parse(text) as PlayerRunFile;
      if (file !== `${run.version}-${runId.slice(0, 12)}.json`) throw new Error('the content does not match the run ID in the file name');
      if (run.engine !== 'vortex-player' || run.market !== PLAYER_MARKET) throw new Error('not a vortex-player run');
      runs.push({ runId, text, run });
    } catch (e) { broken.push({ file, error: (e as Error).message }); }
  }
  return { runs, broken };
}

// ---------------------------------------------------------------- line-ups
/** One starter. `role` is the user's note: it is stored and shown, never used by a model. */
export interface Starter { playerId: number; slot: number; position: Position; role: string | null }
export interface Lineup { formation: string; starters: Starter[] }
export class LineupError extends Error {}

/** Exactly eleven different players, each in his own slot, one goalkeeper. */
export function checkLineup(l: Lineup, side: string): void {
  if (!FORMATIONS[l.formation]) throw new LineupError(`${side}: unknown formation ${l.formation}`);
  if (l.starters.length !== 11) throw new LineupError(`${side}: ${l.starters.length} of 11 starters are selected`);
  if (new Set(l.starters.map((s) => s.playerId)).size !== 11) throw new LineupError(`${side}: a player is selected twice`);
  if (l.starters.some((s) => !Number.isInteger(s.slot) || s.slot < 0 || s.slot > 10) || new Set(l.starters.map((s) => s.slot)).size !== 11) throw new LineupError(`${side}: every starter needs his own place`);
  if (l.starters.some((s) => !POSITIONS[s.position])) throw new LineupError(`${side}: unknown position`);
  if (l.starters.filter((s) => s.position === 'GK').length !== 1) throw new LineupError(`${side}: exactly one goalkeeper is needed`);
}

// ---------------------------------------------------------------- distribution
const LG = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  let a = 0.99999999999980993;
  for (let i = 0; i < 8; i++) a += LG[i] / (x + i);
  const t = x + 6.5;
  return 0.5 * Math.log(2 * Math.PI) + (x - 0.5) * Math.log(t) - t + Math.log(a);
}

/** Negative binomial with this mean and dispersion, averaged over the equally likely lengths of stay. */
export function playerPmf(mean: number, dispersion: number, nodes: number[]): number[] {
  const m = Math.max(mean, 1e-9), r = 1 / dispersion, out: number[] = [];
  let sum = 0;
  for (let k = 0; k < 512 && (k < 6 || 1 - sum >= 1e-9); k++) {
    // log of r (r + 1) ... (r + k - 1) / k!, exact for every size of r
    let c = 0;
    if (k <= 64) for (let i = 0; i < k; i++) c += Math.log((r + i) / (i + 1)); else c = logGamma(k + r) - logGamma(r) - logGamma(k + 1);
    let p = 0;
    for (const n of nodes) { const mu = m * n; p += Math.exp(c + r * Math.log(r / (r + mu)) + k * Math.log(mu / (r + mu))); }
    out.push(p / nodes.length);
    sum += p / nodes.length;
  }
  return out;
}
const quantile = (pmf: number[], q: number) => {
  let c = 0;
  for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; }
  return pmf.length - 1;
};
/** P(more than line) for a half line. */
export const over = (pmf: number[], line: number) => Math.max(0, 1 - pmf.slice(0, Math.floor(line) + 1).reduce((s, x) => s + x, 0));

// ---------------------------------------------------------------- forecast
export interface PlayerForecast extends Starter {
  expected: number; interval80: [number, number]; interval95: [number, number]; pmf: number[];
  /** Minutes out of 90 that he is expected to play as a starter: his own average when starting, pulled toward his position's. */
  minutes: number;
  /** What the forecast rests on. none: no appearance in the training data, only the position average. few: fewer than 5 starts. */
  history: 'none' | 'few' | 'enough'; starts: number; appearances: number; usual: Group | null;
  /** The given position differs from the usual one, and whether this run uses that. */
  outOfPosition: boolean; positionUsed: boolean;
}
export interface SideForecast {
  players: PlayerForecast[];
  /** Expected shots: the eleven, all substitutes together, and both. */
  starters: number; substitutes: number; total: number;
  /** Usual share of the team's shots of this eleven plus substitutes: 1 = the team's normal level. null for runs without team shares. */
  strength: number | null;
}

/** teamExpected: expected shots of the team from the chosen vortex-team run. Runs of mode "rate" do not use it. */
export function forecastSide(run: PlayerRunFile, team: number, teamExpected: number, lineup: Lineup): SideForecast {
  const { parameters: p, settings: s } = run, w = s.prior_matches * p.level;
  const parts = lineup.starters.map((x) => {
    const g = POSITIONS[x.position], own = p.players[String(x.playerId)] ?? [0, 0, null, null, 0, 0];
    const [shots, exposure, usual, stay, starts, appearances] = own;
    const shape = w * p.position_rate[usual ?? g] + shots, moved = usual !== null && usual !== g, used = moved && g !== 'GK' && usual !== 'GK' && s.position_weight > 0;
    const rate = (shape / (w + exposure)) * (used ? (p.position_rate[g] / p.position_rate[usual]) ** s.position_weight : 1);
    const m = stay ?? p.position_stay[g];
    return { x, g, raw: rate * m, m, shape, starts, appearances, usual, moved, used };
  });
  const sum = parts.reduce((a, b) => a + b.raw, 0), subs = p.substitutes_share[String(team)] ?? p.substitutes_share_mean;
  const strength = sum + subs, share = run.mode === 'share', f = share ? teamExpected * strength ** -s.kappa : 1;
  const starters = f * sum, substitutes = share ? f * subs : (sum * subs) / (1 - subs);
  return {
    starters, substitutes, total: starters + substitutes, strength: share ? strength : null,
    players: parts.map(({ x, g, raw, m, shape, starts, appearances, usual, moved, used }) => {
      const expected = f * raw, pmf = playerPmf(expected, (1 + s.alpha) * (1 + 1 / shape) - 1, p.stay_nodes[g]);
      return {
        ...x, expected, pmf, interval80: [quantile(pmf, 0.1), quantile(pmf, 0.9)], interval95: [quantile(pmf, 0.025), quantile(pmf, 0.975)],
        minutes: 90 * m, history: !appearances ? 'none' : starts < 5 ? 'few' : 'enough', starts, appearances, usual, outOfPosition: moved, positionUsed: used,
      };
    }),
  };
}
