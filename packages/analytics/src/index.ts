// Statistical modelling framework for count markets (shots, corners, fouls, saves, ...).
// v1 ships transparent baselines (Poisson / Negative Binomial by method of moments, with
// shrinkage toward a league mean) and a chronological walk-forward evaluator. More models
// (GLMs with opponent strength, hierarchical, boosting) plug into the same CountModel interface.

export { loadMatchupModel, predictMatchup } from './matchup.ts';

export interface Obs { date: string; value: number; isHome?: boolean; opponentId?: number | null }

export interface Prediction { mean: number; pmf: number[]; }

export interface CountModel {
  key: string;
  /** Fit on observations strictly before the prediction date (caller guarantees ordering). */
  predict(history: Obs[], ctx: { leagueMean?: number; leagueVar?: number }): Prediction | null;
}

const MAX_K = 60;

export function poissonPmf(lambda: number, maxK = MAX_K): number[] {
  const out: number[] = [];
  let p = Math.exp(-lambda);
  for (let k = 0; k <= maxK; k++) { out.push(p); p = (p * lambda) / (k + 1); }
  return out;
}

/** NB parameterised by mean mu and size r (var = mu + mu^2/r). */
export function negBinPmf(mu: number, r: number, maxK = MAX_K): number[] {
  const p = r / (r + mu);
  const out: number[] = [];
  let pk = Math.pow(p, r);
  for (let k = 0; k <= maxK; k++) { out.push(pk); pk = (pk * (k + r) * (1 - p)) / (k + 1); }
  return out;
}

export function moments(xs: number[]) {
  const n = xs.length;
  if (!n) return { n, mean: null as number | null, variance: null as number | null, dispersion: null as number | null };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const variance = n > 1 ? xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1) : null;
  return { n, mean, variance, dispersion: variance !== null && mean > 0 ? variance / mean : null };
}

/** Shrink a small-sample mean toward a prior mean with weight k (pseudo-observations). */
const shrink = (mean: number, n: number, prior: number | undefined, k = 5) => (prior === undefined ? mean : (mean * n + prior * k) / (n + k));

export const poissonBaseline: CountModel = {
  key: 'poisson_baseline',
  predict(history, ctx) {
    if (history.length < 3) return null;
    const m = moments(history.map((h) => h.value));
    const mu = Math.max(0.01, shrink(m.mean!, m.n, ctx.leagueMean));
    return { mean: mu, pmf: poissonPmf(mu) };
  },
};

export const negBinBaseline: CountModel = {
  key: 'negbin_baseline',
  predict(history, ctx) {
    if (history.length < 3) return null;
    const m = moments(history.map((h) => h.value));
    const mu = Math.max(0.01, shrink(m.mean!, m.n, ctx.leagueMean));
    const v = m.variance ?? ctx.leagueVar ?? mu;
    if (v <= mu * 1.02) return { mean: mu, pmf: poissonPmf(mu) }; // no over-dispersion -> Poisson limit
    const r = (mu * mu) / (v - mu);
    return { mean: mu, pmf: negBinPmf(mu, r) };
  },
};

export const MODELS: CountModel[] = [poissonBaseline, negBinBaseline];

export const probOver = (pmf: number[], line: number) => pmf.reduce((s, p, k) => (k > line ? s + p : s), 0);

function quantile(pmf: number[], q: number) {
  let c = 0;
  for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q) return k; }
  return pmf.length - 1;
}

/**
 * Walk-forward (chronological) evaluation: for every observation i, the model only sees
 * observations dated strictly before it. Returns MAE, RMSE, Brier and LogLoss for an
 * over/under line, mean log score of the exact count, and 80% interval coverage.
 */
export function walkForward(obs: Obs[], model: CountModel, line: number, ctx: { leagueMean?: number; leagueVar?: number } = {}) {
  const sorted = [...obs].sort((a, b) => a.date.localeCompare(b.date));
  let n = 0, ae = 0, se = 0, brier = 0, logloss = 0, covered = 0;
  const calib: { p: number; y: number }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const hist = sorted.filter((o) => o.date < sorted[i].date);
    const pred = model.predict(hist, ctx);
    if (!pred) continue;
    const y = sorted[i].value;
    const pOver = Math.min(1 - 1e-9, Math.max(1e-9, probOver(pred.pmf, line)));
    const yo = y > line ? 1 : 0;
    n++; ae += Math.abs(y - pred.mean); se += (y - pred.mean) ** 2;
    brier += (pOver - yo) ** 2; logloss += -(yo * Math.log(pOver) + (1 - yo) * Math.log(1 - pOver));
    if (y >= quantile(pred.pmf, 0.1) && y <= quantile(pred.pmf, 0.9)) covered++;
    calib.push({ p: pOver, y: yo });
  }
  if (!n) return { model: model.key, n: 0, note: 'Not enough chronological history to evaluate (needs at least 4 dated observations).' };
  return {
    model: model.key, n, line,
    mae: ae / n, rmse: Math.sqrt(se / n), brier: brier / n, logLoss: logloss / n,
    interval80Coverage: covered / n,
    calibration: calib,
    note: 'Out-of-sample walk-forward on historical data. This is NOT evidence of profitability.',
  };
}
