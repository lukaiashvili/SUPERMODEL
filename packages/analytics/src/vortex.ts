// VORTEX Team: forecasts of team_shots_total from a chosen model run, and the scores of finished ones.
// Runs are trained in services/ml (fa_ml/vortex/train.py) and stored in packages/analytics/vortex/runs, one immutable file per run.
// The run ID is the SHA-256 of the file. test/vortex.test.ts checks that this file gives the same numbers as the Python code.
//
// Together with matchup.ts and index.ts this file is part of the identity of every archived forecast: a change here archives new
// forecasts as a new model (see the hash in test/vortex.test.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { countPmf, jointTotal } from './matchup.ts';

export const VORTEX_MARKET = 'team_shots_total';
export const LEVELS = [50, 80, 90, 95] as const;
export type Side = 'home' | 'away' | 'total';
export const SIDES: readonly Side[] = ['home', 'away', 'total'];

interface TestScores { crps: number; nll: number; mae: number; rmse: number; bias: number; pit_p: number; coverage: Record<string, { observed: number; promised: number; z: number; width: number }> }
interface League { teams: number[]; spread: number; rho: number; home: (number | null)[][]; away: (number | null)[][] }
export interface VortexRunFile {
  engine: 'vortex-team'; release: string; model: string; version: string; name: string; type: string; role: string; about: string; market: string; stat_key: string;
  training: { seasons: string[]; matches: number; matches_by_competition: Record<string, number>; first_kickoff: string; trained_until: string; as_of: string; snapshot: string };
  settings: Record<string, unknown>;
  evaluation: {
    test: string; matches: number; team: TestScores; total: TestScores; proven_better_than_B2: boolean;
    vs_B2: { pct: number; ci: [number, number]; p: number; p_holm?: number } | null; crps_by_competition: Record<string, { matches: number; crps: number }>;
  };
  provenance: Record<string, string>; coefficients: unknown;
  /** By WhoScored tournament id. home[i][j] and away[i][j]: expected shots of either side when teams[i] hosts teams[j]. */
  leagues: Record<string, League>;
}
export interface VortexRun { runId: string; text: string; run: VortexRunFile }

const RUNS = new URL('../vortex/runs/', import.meta.url);

/** Every run that can forecast. A damaged or misnamed file is reported, never used and never replaced by another run. */
export function loadVortexRuns(dir: URL = RUNS): { runs: VortexRun[]; broken: { file: string; error: string }[] } {
  const runs: VortexRun[] = [], broken: { file: string; error: string }[] = [];
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []) {
    try {
      const text = fs.readFileSync(new URL(file, dir), 'utf8');
      const runId = crypto.createHash('sha256').update(text).digest('hex');
      const run = JSON.parse(text) as VortexRunFile;
      if (file !== `${run.version}-${runId.slice(0, 12)}.json`) throw new Error('the content does not match the run ID in the file name');
      if (run.engine !== 'vortex-team' || run.market !== VORTEX_MARKET) throw new Error('not a vortex-team run');
      runs.push({ runId, text, run });
    } catch (e) { broken.push({ file, error: (e as Error).message }); }
  }
  return { runs, broken };
}

const quantile = (pmf: number[], q: number) => {
  let c = 0;
  for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; }
  return pmf.length - 1;
};
const interval = (pmf: number[], level: number): [number, number] => [quantile(pmf, (1 - level / 100) / 2), quantile(pmf, 1 - (1 - level / 100) / 2)];

export interface VortexForecast { expected: number; forecast: { interval80: [number, number]; interval95: [number, number]; pmf: number[] } }
export class NotCovered extends Error {}

/** Home, away and match total of one fixture. Teams and competition are WhoScored ids. */
export function predictVortex(run: VortexRunFile, competition: number, home: number, away: number): Record<Side, VortexForecast> {
  const g = run.leagues[String(competition)];
  if (!g) throw new NotCovered(`${run.version} was not trained on this competition`);
  const i = g.teams.indexOf(home), j = g.teams.indexOf(away);
  if (i < 0 || j < 0) throw new NotCovered(`${run.version} was trained without matches of ${i < 0 ? 'the home team' : 'the away team'}`);
  if (i === j) throw new NotCovered('Home and away must be different teams');
  const h = g.home[i][j]!, a = g.away[i][j]!;
  const ph = countPmf(h, g.spread), pa = countPmf(a, g.spread);
  const one = (expected: number, pmf: number[]): VortexForecast => ({ expected, forecast: { interval80: interval(pmf, 80), interval95: interval(pmf, 95), pmf } });
  return { home: one(h, ph), away: one(a, pa), total: one(h + a, jointTotal(ph, pa, g.rho)) };
}

// ---------------------------------------------------------------- scores
export function crps(pmf: number[], y: number): number {
  let c = 0, s = 0;
  for (let k = 0; k < Math.max(pmf.length, y + 1); k++) { c += pmf[k] ?? 0; s += (c - (k >= y ? 1 : 0)) ** 2; }
  return s;
}
/** -log P(y), with the floor of the Python tests so that an "impossible" result costs much but not infinitely much. */
export const nll = (pmf: number[], y: number) => -Math.log(Math.max(pmf[y] ?? 0, 1e-12));

export interface Scored { expected: number; pmf: number[]; actual: number }
/** Average scores of one model's finished forecasts. Coverage: share of results inside each interval, and the share the forecasts promised. */
export function scoreForecasts(rows: Scored[]) {
  const n = rows.length;
  if (!n) return null;
  const mean = (f: (r: Scored) => number) => rows.reduce((s, r) => s + f(r), 0) / n;
  // Share of results in each fifth of their own forecast distribution: 0.2 everywhere when calibrated.
  const pit = [0, 0, 0, 0, 0];
  for (const r of rows) {
    const lo = r.pmf.slice(0, r.actual).reduce((s, x) => s + x, 0), p = r.pmf[r.actual] ?? 0;
    for (let b = 0; b < 5; b++) pit[b] += (p > 0 ? Math.max(0, Math.min(lo + p, (b + 1) / 5) - Math.max(lo, b / 5)) / p : Math.min(4, Math.floor(lo * 5)) === b ? 1 : 0) / n;
  }
  return {
    n, crps: mean((r) => crps(r.pmf, r.actual)), nll: mean((r) => nll(r.pmf, r.actual)), mae: mean((r) => Math.abs(r.actual - r.expected)),
    rmse: Math.sqrt(mean((r) => (r.actual - r.expected) ** 2)), bias: mean((r) => r.expected - r.actual), pit,
    coverage: Object.fromEntries(LEVELS.map((level) => [level, {
      observed: mean((r) => { const [a, b] = interval(r.pmf, level); return a <= r.actual && r.actual <= b ? 1 : 0; }),
      promised: mean((r) => { const [a, b] = interval(r.pmf, level); return r.pmf.slice(a, b + 1).reduce((s, x) => s + x, 0); }),
    }])),
  };
}
