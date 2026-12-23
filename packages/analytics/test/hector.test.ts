import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { forecast, HECTOR_SIDES, learn, loadHector, profile, type HectorResult } from '../src/hector.ts';

const { modelId, file } = loadHector(), P = file.params, clubs = file.leagues['2'].clubs;
const parity: any[] = JSON.parse(fs.readFileSync(new URL('../hector/parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, what: string, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const sum = (v: number[]) => v.reduce((s, x) => s + x, 0);
const game = (id: number, day: string, home: number, away: number, yh: number, ya: number, season = '2026/2027'): HectorResult => ({ id, season, kickoff: `${day}T15:00:00Z`, home, away, yh, ya });
const fx = (home: number, away: number, day = '2026-10-10', season = '2026/2027') => ({ season, kickoff: `${day}T15:00:00Z`, home, away });
const after = (ms: HectorResult[]) => learn(file, 2, ms)!;

test('the released model and the code behind archived forecasts are unchanged', () => {
  // As in apps/api/src/hector.ts, which archives both files. A change makes new forecasts a new model; update a hash only if that is intended.
  assert.equal(modelId.slice(0, 12), '6117e04b8622');
  const hash = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(new URL(`../src/${f}.ts`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
  assert.equal(hash('hector'), '255171c7dc43f3a610cd92498c80f6c797d5b68baef2b867e68dbcd2cc1bf93b');
  assert.equal(hash('maximus'), 'a3717b60a7eb6e0eb34e7b908e1ffd1b67e1dc905c2a9891cca7d7390a838b1d');
});

test('same numbers as the Python engine: new clubs, a skipped week, the next season, a league without history', () => {
  for (const c of parity) {
    const state = learn(file, c.competition, c.results)!;
    for (const w of c.forecasts) {
      const f = forecast(P, state, { season: c.season, kickoff: c.kickoff, home: w.home, away: w.away }), what = `${c.competition} ${w.home}-${w.away}`;
      f.joint.eta.forEach((x, i) => near(x, w.eta[i], `${what} eta`)); f.joint.V.forEach((x, i) => near(x, w.V[i], `${what} V`));
      for (const s of HECTOR_SIDES) f.sides[s].pmf.forEach((p, k) => near(p, w[`p_${s}`][k], `${what} ${s} ${k}`));
    }
  }
});

test('home, away and total come from one joint table and agree', () => {
  for (const [h, a] of [[0, 1], [5, 9], [12, 3]]) {
    const { sides: s, table } = forecast(P, file.leagues['2'], fx(clubs[h], clubs[a]));
    near(sum(table.flat()), 1, 'table', 1e-12);
    for (const k of HECTOR_SIDES) {
      near(sum(s[k].pmf), 1, k, 1e-12); assert.ok(s[k].pmf.every((p) => p >= 0));
      near(s[k].expected, sum(s[k].pmf.map((p, i) => p * i)), `${k} mean`, 1e-12);
      assert.equal(s[k].over.length, 10); assert.ok(s[k].over[0].over > 0.5 && s[k].over[9].over < 0.5, 'the lines surround the median');
      s[k].over.forEach((o, i) => { near(o.over + o.under, 1, `${k} ${o.line}`, 1e-12); near(o.over, sum(s[k].pmf.slice(Math.ceil(o.line))), `${k} over ${o.line}`, 1e-9); if (i) assert.ok(o.over < s[k].over[i - 1].over); });
    }
    near(s.total.expected, s.home.expected + s.away.expected, 'E(total) = E(home) + E(away)', 1e-12);
    s.total.pmf.forEach((p, n) => near(p, sum(table.flatMap((r, i) => (r[n - i] === undefined ? [] : [r[n - i]]))), `total ${n}`, 1e-12));
    assert.ok(s.total.expected > 15 && s.total.expected < 35 && s.home.pmf[80] < 1e-9, 'plausible, and nothing is cut off');
  }
});

test('home and away are not swapped: "commits" belongs to the team, "draws" to its opponent', () => {
  const a = after([game(1, '2026-09-05', clubs[0], clubs[1], 26, 11), game(2, '2026-09-05', clubs[2], clubs[3], 11, 11)]), b = after([game(1, '2026-09-05', clubs[0], clubs[1], 11, 11), game(2, '2026-09-05', clubs[2], clubs[3], 11, 11)]);
  const of = (s: typeof a, c: number) => profile(P, s, fx(clubs[0], clubs[1]), c);
  assert.ok(of(a, clubs[0]).commits > of(b, clubs[0]).commits && of(a, clubs[1]).draws > of(b, clubs[1]).draws);
  assert.ok(forecast(P, a, fx(clubs[0], clubs[5])).sides.home.expected > forecast(P, b, fx(clubs[0], clubs[5])).sides.home.expected);
  assert.ok(forecast(P, a, fx(clubs[5], clubs[1])).sides.home.expected > forecast(P, b, fx(clubs[5], clubs[1])).sides.home.expected);
});

test('last season is only a starting point: part of it is kept, and new results override it', () => {
  const old = file.leagues['2'];
  assert.deepEqual(after([]), old);
  const i = 3 + 2 * old.clubs.map((c, k) => [Math.abs(old.m[3 + 2 * k]), k] as const).filter(([, k]) => old.lastSeason[k] === old.season).sort((x, y) => y[0] - x[0])[0][1], c = old.clubs[(i - 3) / 2];
  near(Math.log(profile(P, old, fx(clubs[0], clubs[1]), c).draws), P.carry_def * old.m[i], 'share of last season');
  assert.ok(P.carry_def > 0 && P.carry_def < 1);
  const others = clubs.filter((x) => x !== c), up = old.m[i] > 0, ms = Array.from({ length: 14 }, (_, w) => game(w, new Date(Date.UTC(2026, 7, 22 + 7 * w)).toISOString().slice(0, 10), others[1 + w], c, up ? 4 : 22, 11));
  const now = Math.log(profile(P, after(ms), fx(c, others[0], '2026-12-05'), c).draws);
  assert.ok(up ? now < 0 : now > 0);
});

test('no leakage: a forecast cannot use a later week, and unknown counts are refused, never read as 0', () => {
  const ms = [game(1, '2026-09-05', clubs[0], clubs[1], 15, 20), game(2, '2026-10-24', clubs[0], clubs[1], 30, 30)];
  assert.throws(() => forecast(P, after(ms), fx(clubs[0], clubs[1])), /later weeks/);
  for (const bad of [null, undefined, NaN, -1, 1.5]) assert.throws(() => after([game(1, '2026-09-05', clubs[0], clubs[1], bad as number, 1)]), /no proven fouls/);
  assert.throws(() => after([game(1, '2025-09-05', clubs[0], clubs[1], 1, 1, '2024/2025')]), /already part of the model/);
});

test('the same results in any order give the same state, and a stored state repeats the forecast', () => {
  const ms = Array.from({ length: 10 }, (_, i) => game(i, i < 5 ? '2026-09-05' : '2026-09-12', clubs[i], clubs[19 - i], 6 + i, 17 - i)), s = after(ms);
  assert.deepEqual(after([...ms].reverse()), s);
  assert.deepEqual(forecast(P, JSON.parse(JSON.stringify(s)), fx(clubs[0], clubs[1])), forecast(P, s, fx(clubs[0], clubs[1])));
});

test('leagues without history start unknown; every league with history holds its clubs of last season', () => {
  assert.deepEqual(Object.keys(file.leagues).sort(), ['2', '4', '5']);
  assert.equal(learn(file, 3, []), null);
  assert.deepEqual(learn(file, 3, [game(1, '2026-08-29', 36, 37, 20, 15)])!.clubs, [36, 37]);
  for (const s of Object.values(file.leagues)) assert.equal(s.lastSeason.filter((x) => x === '2025/2026').length, 20);
});
