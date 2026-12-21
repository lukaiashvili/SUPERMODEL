// Match-specific forecasts for a chosen home and away team.
// The model is fitted and tested in services/ml (fa_ml/matchup.py), which writes matchup-model.json. This file only
// evaluates those parameters; test/matchup.test.ts checks that it gives the same numbers as the Python code.
import fs from 'node:fs';
import { negBinPmf, poissonPmf } from './index.ts';

export type ForecastStatus = 'validated' | 'preliminary' | 'unavailable';
type ByTeam = Record<string, number>;
interface Evidence {
  status: ForecastStatus; reasons: string[]; mae: number; rmse: number; crpsGainPct: number; pHolm: number; baseline: string; baselineMae: number;
  coverage80: { observed: number; expected: number }; coverage95: { observed: number; expected: number };
}
export interface MatchupMetric {
  key: string; statKey: string; label: string; kind: 'count' | 'share'; method: string;
  intercept: number; home: number; attack: ByTeam; defence: ByTeam; venueAttack: ByTeam; venueDefence: ByTeam;
  form: { last: number; weight: number; made: ByTeam; allowed: ByTeam } | null;
  shrinkage: number; spread: number; rho: number; league: { home: number; away: number };
  averages: Record<string, Record<string, number>>; team: Evidence; total: Evidence | null;
}
export interface MatchupModel {
  version: string; season: string; competition: string; matches: number; trainedUntil: string; testMatches: number;
  /** WhoScored match id -> SHA-256 of the raw payload the training data came from. For audits; forecasts do not use it. */
  trainingMatches: Record<string, string>;
  teams: { id: number; name: string; matches: number }[]; metrics: MatchupMetric[];
}

export const loadMatchupModel = (): MatchupModel => JSON.parse(fs.readFileSync(new URL('./matchup-model.json', import.meta.url), 'utf8'));

// ---------------------------------------------------------------- normal distribution
/** Standard normal CDF (Hart's algorithm as given by West, 2005), accurate to about 1e-15. */
export function normCdf(x: number): number {
  const z = Math.abs(x);
  if (z > 37) return x > 0 ? 1 : 0;
  const e = Math.exp((-z * z) / 2);
  let c: number;
  if (z < 7.07106781186547) {
    const n = (((((3.52624965998911e-2 * z + 0.700383064443688) * z + 6.37396220353165) * z + 33.912866078383) * z + 112.079291497871) * z + 221.213596169931) * z + 220.206867912376;
    const d = ((((((8.83883476483184e-2 * z + 1.75566716318264) * z + 16.064177579207) * z + 86.7807322029461) * z + 296.564248779674) * z + 637.333633378831) * z + 793.826512519948) * z + 440.413735824752;
    c = (e * n) / d;
  } else c = e / (z + 1 / (z + 2 / (z + 3 / (z + 4 / (z + 0.65))))) / 2.506628274631;
  return x > 0 ? 1 - c : c;
}

/** Inverse of normCdf (Acklam's approximation plus one Halley step). */
export function normInv(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const tail = (q: number) => (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  let x: number;
  if (p < 0.02425) x = tail(Math.sqrt(-2 * Math.log(p)));
  else if (p > 0.97575) x = -tail(Math.sqrt(-2 * Math.log(1 - p)));
  else {
    const q = p - 0.5, r = q * q;
    x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const u = (normCdf(x) - p) * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

// ---------------------------------------------------------------- distributions
export function countPmf(mean: number, alpha: number): number[] {
  const mu = Math.max(mean, 0.02);
  const maxK = Math.trunc(Math.max(10, Math.ceil(mu + 12 * Math.sqrt(mu + alpha * mu * mu) + 5)));
  return alpha < 1e-6 ? poissonPmf(mu, maxK) : negBinPmf(mu, 1 / alpha, maxK);
}

const NODES = [-0.906179845938664, -0.5384693101056831, 0, 0.5384693101056831, 0.906179845938664];
const WEIGHTS = [0.2369268850561891, 0.4786286704993665, 0.5688888888888889, 0.4786286704993665, 0.2369268850561891];
const WIDE = 200;

/** Distribution of home + away when their ranks have normal correlation rho. Both sides keep their own distributions. */
export function jointTotal(p0: number[], q0: number[], rho: number): number[] {
  const norm = (v: number[]) => { const s = v.reduce((x, y) => x + y, 0); return v.map((x) => x / s); };
  const p = norm(p0), q = norm(q0);
  const out = new Array<number>(p.length + q.length - 1).fill(0);
  const correlated = Math.abs(rho) >= 1e-9;
  let c = 0;
  const zy = q.map((v) => normInv(Math.min(1, (c += v))));
  zy[zy.length - 1] = Infinity;
  const [nodes, weights] = p.length <= WIDE ? [NODES, WEIGHTS] : [[0], [2]];
  const root = Math.sqrt(1 - rho * rho);
  let before = 0;
  for (let x = 0; x < p.length; x++) {
    if (!correlated) for (let y = 0; y < q.length; y++) out[x + y] += p[x] * q[y];
    else if (p[x] > 1e-10) nodes.forEach((node, i) => {
      const zx = normInv(Math.min(1 - 1e-15, Math.max(1e-15, before + (p[x] * (node + 1)) / 2)));
      let last = 0;
      for (let y = 0; y < q.length; y++) {
        const f = normCdf((zy[y] - rho * zx) / root);
        out[x + y] += ((p[x] * weights[i]) / 2) * (f - last);
        last = f;
      }
    });
    before += p[x];
  }
  return norm(out);
}

const quantile = (pmf: number[], q: number) => {
  let c = 0;
  for (let k = 0; k < pmf.length; k++) { c += pmf[k]; if (c >= q - 1e-12) return k; }
  return pmf.length - 1;
};

// ---------------------------------------------------------------- forecasts
export interface Forecast {
  status: ForecastStatus; reasons: string[];
  /** Everything below is null when the status is 'unavailable'. */
  expected: number | null; interval80: [number, number] | null; interval95: [number, number] | null;
  /** P(k) for k = from, from + 1, ...; percentages are grouped into whole points. */
  distribution: { from: number; p: number[] } | null;
  /** P(more than line) for half lines around the middle of the distribution. */
  over: { line: number; p: number }[] | null;
  evidence: Omit<Evidence, 'status' | 'reasons'>;
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

function forecast(e: Evidence, mean: number, pmf: number[], intervals?: [[number, number], [number, number]]): Forecast {
  const { status, reasons, ...evidence } = e;
  if (status === 'unavailable') return { status, reasons, expected: null, interval80: null, interval95: null, distribution: null, over: null, evidence };
  const from = quantile(pmf, 1e-4), to = quantile(pmf, 1 - 1e-4);
  const lines = [...new Set([0.15, 0.3, 0.5, 0.7, 0.85].map((q) => Math.max(0, quantile(pmf, q) - (q > 0.5 ? 0 : 1)) + 0.5))];
  return {
    status, reasons, evidence, expected: round(mean, 2),
    interval80: intervals?.[0] ?? [quantile(pmf, 0.1), quantile(pmf, 0.9)], interval95: intervals?.[1] ?? [quantile(pmf, 0.025), quantile(pmf, 0.975)],
    distribution: { from, p: pmf.slice(from, to + 1).map((x) => round(x, 6)) },
    over: lines.map((line) => ({ line, p: round(pmf.slice(Math.ceil(line)).reduce((s, x) => s + x, 0), 4) })),
  };
}

/** Expected value for one side, and the terms it is made of (factors for counts, points for percentages). */
export function sideMean(m: MatchupMetric, team: number, opponent: number, isHome: boolean) {
  const s = isHome ? 0.5 : -0.5, t = String(team), o = String(opponent);
  const level = m.intercept + (isHome ? m.home : 0);
  const attack = m.attack[t] + s * m.venueAttack[t], defence = m.defence[o] + s * m.venueDefence[o];
  const form = m.form ? m.form.weight * (m.form.made[t] + m.form.allowed[o]) : 0;
  const link = (x: number) => (m.kind === 'share' ? x : Math.exp(x));
  return { mean: link(level + attack + defence + form), level: link(level), attack: link(attack), opponent: link(defence), form: m.form ? link(form) : null };
}

export function predictMatchup(model: MatchupModel, homeId: number, awayId: number) {
  const home = model.teams.find((t) => t.id === homeId), away = model.teams.find((t) => t.id === awayId);
  if (!home || !away) throw new Error('Both teams must be in the fitted competition');
  if (home.id === away.id) throw new Error('Home and away must be different teams');
  const metrics = model.metrics.map((m) => {
    const h = sideMean(m, home.id, away.id, true), a = sideMean(m, away.id, home.id, false);
    const base = {
      key: m.key, label: m.label, kind: m.kind,
      calculation: m.team.status === 'unavailable' ? null : { home: h, away: a },
      inputs: { home: m.averages[String(home.id)], away: m.averages[String(away.id)], league: m.league },
    };
    if (m.kind === 'share') {
      const side = (mu: number) => {
        const F = (x: number) => normCdf((x - mu) / m.spread);
        const pmf = Array.from({ length: 101 }, (_, k) => (k === 100 ? 1 : F(k + 0.5)) - (k === 0 ? 0 : F(k - 0.5)));
        const band = (z: number): [number, number] => [round(Math.max(0, mu - z * m.spread), 1), round(Math.min(100, mu + z * m.spread), 1)];
        return forecast(m.team, mu, pmf, [band(1.2815515655446004), band(1.959963984540054)]);
      };
      return { ...base, home: side(h.mean), away: side(a.mean), total: null };
    }
    const ph = countPmf(h.mean, m.spread), pa = countPmf(a.mean, m.spread);
    const total = m.total!.status === 'unavailable' ? [1] : jointTotal(ph, pa, m.rho);
    return { ...base, home: forecast(m.team, h.mean, ph), away: forecast(m.team, a.mean, pa), total: forecast(m.total!, h.mean + a.mean, total) };
  });
  return {
    home, away, metrics,
    model: { version: model.version, competition: model.competition, season: model.season, matches: model.matches, testMatches: model.testMatches, trainedUntil: model.trainedUntil },
  };
}
