import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadMatchupModel, sideMean } from '../src/matchup.ts';
import { crps, loadVortexRuns, nll, NotCovered, predictVortex, scoreForecasts, SIDES } from '../src/vortex.ts';

const { runs, broken } = loadVortexRuns();
const parity: any[] = JSON.parse(fs.readFileSync(new URL('../vortex/parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);

// Every run ever released. Runs are only added: a line that has to be removed or changed here means history was changed.
const RELEASED: string[] = [
  'B0 e4e630eac4d69560d4bdd5cafca0e9c8c439e4b9704db7e5413e2be4cd09210c',
  'B1 c3e7f630abfbcba5be194600f025abe407ac3b7a42bfab20bf08442d889799e3',
  'B2 be252d4bcc9513d97db53a0e889bb6a80347f2bcfa1729f4483acd35286693c1',
  'C1 209c38bcc7daf06caee8fd47f0b64ea724012e5defa33d27538b39384e3d816c',
  'C2 af9bddff4006072e1f4310dacd329d36d1b6974879a4d7cc4a1a43b3acfa1592',
  'C3 31eb3a51cdce41a948c4ec2a7137e9788775b3fb469d2add74ea611b338a76e8',
  'C4 14cdcb2a14759ce90df6c4c43bb4469e3fa14be33c32ace7b1429deac19dd6f1',
  'C5 8c2f4cb0c20b8cdb6002bbebe4b61b7e606a9fad96f6cb1b4776e08245ca8d45',
  'C6 141aa010458c43413ffb19b4957e4ed7801fd1b52bbe57d22e6046951c7ffdff',
  'C7 57bbee2ee9e032a2fed48377e8b8f47fa72f035859f242b8899af6908b8ec7f1',
];

test('every released run is present, unchanged and usable', () => {
  assert.deepEqual(broken, []);
  const have = runs.map((r) => `${r.run.model} ${r.runId}`);
  for (const id of RELEASED) assert.ok(have.includes(id), `missing run ${id}`);
  assert.equal(have.length, RELEASED.length, 'a new run must be added to the list');
});

test('the code that turns runs into forecasts is unchanged', () => {
  // As in apps/api/src/vortex.ts. A change archives new forecasts of the same run under a new identity; update the hash only if that is intended.
  const code = ['vortex.ts', 'matchup.ts', 'index.ts'].map((f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')).join('\n');
  assert.equal(crypto.createHash('sha256').update(code).digest('hex'), '39b85f8f039bd26d23fc1447c6157acbc7c78c054a60d1f787bf94b16bb66067');
});

test('same forecasts and scores as the Python code', () => {
  assert.ok(new Set(parity.map((p) => p.run)).size >= 10);
  for (const x of parity) {
    const run = runs.find((r) => r.runId === x.run)!.run, got = predictVortex(run, x.competition, x.home_id, x.away_id);
    for (const side of SIDES) {
      const { expected, forecast: { pmf, interval80, interval95 } } = got[side], what = `${run.version} ${side}`;
      near(expected, x[side].mean, 1e-6, `${what} mean`);
      const q = x[side].q;
      assert.deepEqual([interval95[0], interval80[0], interval80[1], interval95[1]], [q[0], q[2], q[5], q[7]], `${what} intervals`);
      near(crps(pmf, x[side].y), x[side].crps, 1e-7, `${what} CRPS`);
      near(nll(pmf, x[side].y), x[side].nll, 1e-6, `${what} NLL`);
    }
  }
});

test('B2 on the Premier League is matchup-1', () => {
  const shots = loadMatchupModel().metrics.find((m) => m.key === 'shots')!, ids = loadMatchupModel().teams.map((t) => t.id);
  const theirs = ids.flatMap((h) => ids.filter((a) => a !== h).map((a) => sideMean(shots, h, a, true).mean)).sort((a, b) => a - b);
  const same = runs.filter((r) => r.run.model === 'B2' && r.run.training.matches === 714); // later runs see more matches than matchup-1 did
  assert.equal(same.length, 1);
  const ours = same[0].run.leagues['2'].home.flat().filter((x): x is number => x !== null).sort((a, b) => a - b);
  assert.equal(ours.length, 380);
  ours.forEach((x, i) => near(x, theirs[i], 1e-9, 'mean'));
});

test('no run is a champion, and each says what it was trained on', () => {
  for (const { run } of runs) {
    assert.ok(['baseline', 'challenger', 'research'].includes(run.role));
    assert.ok(run.training.matches > 0 && /^[0-9a-f]{64}$/.test(run.training.snapshot) && !Number.isNaN(Date.parse(run.training.trained_until)));
    assert.equal(run.evaluation.proven_better_than_B2, false);
  }
});

test('every pair of every run gives a proper distribution', () => {
  let n = 0;
  for (const { run } of runs) for (const [c, g] of Object.entries(run.leagues)) for (const h of g.teams) for (const a of g.teams) {
    if (h === a) continue;
    const p = predictVortex(run, Number(c), h, a);
    n++;
    for (const s of SIDES) {
      const sum = p[s].forecast.pmf.reduce((x, y) => x + y, 0), mean = p[s].forecast.pmf.reduce((x, y, k) => x + y * k, 0);
      assert.ok(p[s].forecast.pmf.every((x) => x >= 0 && Number.isFinite(x)));
      near(sum, 1, 1e-6, 'sum');
      near(mean, p[s].expected, 1e-3, `${run.version} mean of ${s}`);
    }
    near(p.total.expected, p.home.expected + p.away.expected, 1e-12, 'total');
  }
  assert.equal(n, 10 * 1752);
});

test('what a run cannot forecast is refused, not guessed', () => {
  const { run } = runs[0], [c, g] = Object.entries(run.leagues)[0];
  assert.throws(() => predictVortex(run, 999, g.teams[0], g.teams[1]), NotCovered);
  assert.throws(() => predictVortex(run, Number(c), g.teams[0], 999999), NotCovered);
  assert.throws(() => predictVortex(run, Number(c), g.teams[0], g.teams[0]), NotCovered);
});

test('a changed run file is reported and not offered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-'));
  const { run, runId, text } = runs[0];
  fs.writeFileSync(path.join(dir, `${run.version}-${runId.slice(0, 12)}.json`), text.replace('"role":"', '"role":" '));
  const r = loadVortexRuns(pathToFileURL(dir + path.sep));
  assert.equal(r.runs.length, 0);
  assert.equal(r.broken.length, 1);
  fs.rmSync(dir, { recursive: true });
});

test('scores by hand', () => {
  const s = scoreForecasts([{ expected: 1, pmf: [0.25, 0.5, 0.25], actual: 1 }, { expected: 1, pmf: [0.25, 0.5, 0.25], actual: 3 }])!;
  near(s.crps, (0.125 + (0.0625 + 0.5625 + 1)) / 2, 1e-12, 'CRPS');
  near(s.mae, 1, 1e-12, 'MAE');
  near(s.rmse, Math.SQRT2, 1e-12, 'RMSE');
  near(s.bias, -1, 1e-12, 'bias');
  near(s.nll, (Math.log(2) - Math.log(1e-12)) / 2, 1e-9, 'NLL');
  near(s.coverage[80].observed, 0.5, 1e-12, 'coverage');
  near(s.pit.reduce((a, b) => a + b, 0), 1, 1e-12, 'PIT');
  assert.equal(scoreForecasts([]), null);
});
