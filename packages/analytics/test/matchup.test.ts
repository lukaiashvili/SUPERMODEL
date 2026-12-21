import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { countPmf, jointTotal, loadMatchupModel, normCdf, normInv, predictMatchup, sideMean } from '../src/matchup.ts';

const model = loadMatchupModel();
const parity: any[] = JSON.parse(fs.readFileSync(new URL('./matchup-parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const describe = (p: number[]) => {
  const s = p.reduce((x, y) => x + y, 0), mean = p.reduce((x, y, k) => x + y * k, 0) / s;
  const q = [0.025, 0.1, 0.5, 0.9, 0.975].map((t) => { let c = 0; const i = p.findIndex((v) => (c += v) >= t - 1e-12); return i < 0 ? p.length - 1 : i; });
  return { q, mean, sd: Math.sqrt(p.reduce((x, y, k) => x + y * k * k, 0) / s - mean * mean) };
};

test('normal distribution functions', () => {
  near(normCdf(1.959963984540054), 0.975, 1e-14, 'cdf');
  assert.ok(Math.abs(normCdf(-6) / 9.865876450377e-10 - 1) < 1e-9);
  for (const p of [1e-12, 0.001, 0.02425, 0.3, 0.5, 0.9, 0.999999]) near(normCdf(normInv(p)), p, 1e-13, `inverse ${p}`);
});

test('same numbers as the Python model', () => {
  assert.ok(parity.length > 60);
  for (const x of parity) {
    const m = model.metrics.find((v) => v.key === x.key)!;
    const h = sideMean(m, x.home_id, x.away_id, true).mean, a = sideMean(m, x.away_id, x.home_id, false).mean;
    near(h, x.means[0], 1e-10, `${x.key} home`); near(a, x.means[1], 1e-10, `${x.key} away`);
    if (m.kind === 'share') continue;
    const ph = countPmf(h, m.spread), pa = countPmf(a, m.spread);
    for (const [side, p] of [['home', ph], ['away', pa], ['total', jointTotal(ph, pa, m.rho)]] as const) {
      const got = describe(p);
      assert.deepEqual(got.q, x[side].q, `${x.key} ${side}`);
      near(got.mean, x[side].mean, 1e-6, `${x.key} ${side} mean`); near(got.sd, x[side].sd, 1e-6, `${x.key} ${side} sd`);
    }
  }
});

test('every fixture gives coherent forecasts, and no numbers for unavailable ones', () => {
  let fixtures = 0;
  for (const h of model.teams) for (const a of model.teams) {
    if (h.id === a.id) continue;
    fixtures++;
    for (const m of predictMatchup(model, h.id, a.id).metrics) {
      for (const f of [m.home, m.away, m.total]) {
        if (!f) continue;
        if (f.status === 'unavailable') {
          assert.ok(f.reasons.length);
          assert.deepEqual([f.expected, f.interval80, f.interval95, f.distribution, f.over], [null, null, null, null, null]);
          continue;
        }
        near(f.distribution!.p.reduce((s, x) => s + x, 0), 1, 2e-3, `${m.key} sums to 1`);
        const [a95, a80, b80, b95] = [f.interval95![0], f.interval80![0], f.interval80![1], f.interval95![1]];
        assert.ok(a95 <= a80 && a80 <= f.expected! && f.expected! <= b80 && b80 <= b95, `${m.key} intervals`);
        f.over!.forEach((o, i) => assert.ok(o.p >= 0 && o.p <= 1 && (i === 0 || (o.line > f.over![i - 1].line && o.p <= f.over![i - 1].p))));
      }
      if (m.home.expected !== null && m.total && m.total.expected !== null) near(m.total.expected, m.home.expected + m.away.expected!, 5e-3, `${m.key} total`);
      if (m.key === 'possession') near(m.home.expected! + m.away.expected!, 100, 2e-4, 'possession');
    }
  }
  assert.equal(fixtures, 380);
});

test('the model names every match it was trained on', () => {
  const t = Object.entries(model.trainingMatches);
  assert.equal(t.length, model.matches);
  assert.ok(t.every(([id, sha]) => /^\d+$/.test(id) && /^[0-9a-f]{64}$/.test(sha)));
});

test('the same team twice, or an unknown team, is refused', () => {
  const id = model.teams[0].id;
  assert.throws(() => predictMatchup(model, id, id), /different/);
  assert.throws(() => predictMatchup(model, id, 999999), /fitted/);
});
