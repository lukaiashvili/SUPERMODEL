import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { forecast, jointTable, KAIROS_SIDES, KairosUnavailable, learn, loadKairosModels, profile, sameManager, weekOf, type KairosResult } from '../src/kairos.ts';

const { models, broken } = loadKairosModels();
const byGen = (g: string) => models.find((m) => m.file.generation === g)!.file, I = byGen('I'), II = byGen('II');
const parity: any[] = JSON.parse(fs.readFileSync(new URL('../kairos/parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, what: string, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const sum = (v: number[]) => v.reduce((s, x) => s + x, 0);

// Every model ever released. Models are only added; a changed line means history was changed.
const RELEASED = ['I f5540fc8218f', 'II dd25183d2c4b'];
const clubs = I.leagues['2'].clubs;
const mgr = (c: number) => { const s = I.leagues['2']; return s.managers[s.clubs.indexOf(c)]; };
const game = (id: number, day: string, home: number, away: number, yh: number, ya: number, more: Partial<KairosResult> = {}): KairosResult =>
  ({ id, season: '2026/2027', kickoff: `${day}T15:00:00Z`, home, away, homeManager: mgr(home) ?? null, awayManager: mgr(away) ?? null, yh, ya, ...more });
const fx = (home: number, away: number, day = '2026-10-10', season = '2026/2027') => ({ season, kickoff: `${day}T15:00:00Z`, home, away });
const after = (file: typeof I, ms: KairosResult[]) => learn(file, new Map([[2, ms]])).get(2)!;

test('both generations are released, unchanged and told apart; one is the champion', () => {
  assert.deepEqual(broken, []);
  assert.deepEqual(models.map((m) => `${m.file.generation} ${m.modelId.slice(0, 12)}`).sort(), RELEASED);
  assert.deepEqual(models.filter((m) => m.file.role === 'champion').map((m) => m.file.generation), ['I']);
});

test('the code behind archived forecasts is unchanged', () => {
  // As in apps/api/src/kairos.ts. A change archives new forecasts under a new identity; update the hash only if that is intended.
  const code = fs.readFileSync(new URL('../src/kairos.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(crypto.createHash('sha256').update(code).digest('hex'), '3d8193fcb7381fae71ad4092ab7d4f4b2a772f5c0c9b59ac240f4fdcb5f57a53');
});

test('same numbers as the Python engine: new clubs, new and moving managers, a skipped week, the next season', () => {
  for (const c of parity) {
    const file = models.find((m) => m.file.name === c.model)!.file, state = learn(file, new Map([[c.competition, c.results as KairosResult[]]])).get(c.competition)!;
    for (const w of c.forecasts) {
      const f = forecast(file.params, state, { season: c.season, kickoff: c.kickoff, home: w.home, away: w.away }), what = `${c.model} ${c.competition} ${w.home}-${w.away}`;
      f.joint.eta.forEach((x, i) => near(x, w.eta[i], `${what} eta`)); f.joint.V.forEach((x, i) => near(x, w.V[i], `${what} V`));
      for (const s of KAIROS_SIDES) f.sides[s].pmf.forEach((p, k) => near(p, w[`p_${s}`][k], `${what} ${s} ${k}`));
      w.corner.forEach((r: number[], h: number) => r.forEach((p, a) => near(f.table[h][a], p, `${what} joint ${h}-${a}`)));
    }
  }
});

test('home, away and total come from one joint table and agree', () => {
  for (const { file } of models) for (const [h, a] of [[0, 1], [5, 9], [12, 3]]) {
    const { sides: s, table } = forecast(file.params, file.leagues['2'], fx(clubs[h], clubs[a]));
    near(sum(table.flat()), 1, 'table', 1e-12);
    for (const k of KAIROS_SIDES) {
      near(sum(s[k].pmf), 1, k, 1e-12); assert.ok(s[k].pmf.every((p) => p >= 0));
      near(s[k].expected, sum(s[k].pmf.map((p, i) => p * i)), `${k} mean`, 1e-12);
      s[k].over.forEach((o, i) => {
        near(o.over + o.under, 1, `${k} ${o.line}`, 1e-12);
        near(o.over, sum(s[k].pmf.slice(Math.ceil(o.line))), `${k} over ${o.line}`, 1e-9);
        if (i) assert.ok(o.over < s[k].over[i - 1].over);
      });
      assert.deepEqual(s[k].over.slice(0, 5).map((o) => o.line), [0.5, 1.5, 2.5, 3.5, 4.5]);
    }
    near(s.total.expected, s.home.expected + s.away.expected, 'E(total) = E(home) + E(away)', 1e-12);
    s.total.pmf.forEach((p, n) => near(p, sum(table.flatMap((r, i) => (r[n - i] === undefined ? [] : [r[n - i]]))), `total ${n}`, 1e-12));
  }
});

test('home and away are not swapped: attack belongs to the team caught, defence to the opponent', () => {
  // clubs[0] is caught a lot at home and away; clubs[1] catches its opponents a lot.
  const ms = Array.from({ length: 8 }, (_, w) => [game(10 * w, `2026-09-${String(5 + 7 * (w % 3)).padStart(2, '0')}`, clubs[0], clubs[2 + w], 7, 1), game(10 * w + 1, `2026-09-${String(6 + 7 * (w % 3)).padStart(2, '0')}`, clubs[1], clubs[10 + w], 1, 7)]).flat();
  const s = after(I, ms), before = learn(I, new Map([[2, [game(1, '2026-09-05', clubs[18], clubs[19], 2, 2)]]])).get(2)!;
  assert.ok(profile(s, clubs[0])!.attack > profile(before, clubs[0])!.attack && profile(s, clubs[1])!.defence > profile(before, clubs[1])!.defence);
  const f = forecast(I.params, s, fx(clubs[0], clubs[1])).sides, r = forecast(I.params, s, fx(clubs[1], clubs[0])).sides;
  assert.ok(f.home.expected > f.away.expected && r.away.expected > r.home.expected);
  const same = jointTable([0.5, 0.5], [0.04, 0.01, 0.04], 20);
  same.forEach((row, h) => row.forEach((p, a) => near(p, same[a][h], 'symmetric', 1e-10)));
  near(forecast(I.params, s, fx(clubs[3], clubs[4])).joint.eta[0] - s.m[0] - s.m[2 + 2 * s.clubs.indexOf(clubs[3])] - s.m[3 + 2 * s.clubs.indexOf(clubs[4])], s.m[1], 'home advantage goes to the home side');
});

test('last season is a starting point that new results override', () => {
  const { carry_def: keep, sd_def: sd } = I.params, old = I.leagues['2'], i = 3 + 2 * 4, start = after(I, []);
  assert.deepEqual(start, old);                                     // no result yet: exactly the state after 2025/26
  const strong = old.clubs.map((c, k) => ({ c, d: old.m[3 + 2 * k] })).sort((x, y) => y.d - x.d)[0].c, others = clubs.filter((c) => c !== strong), exp = (s: typeof old, day: string) => forecast(I.params, s, fx(others[0], strong, day)).joint;
  const first = exp(old, '2026-08-22');
  assert.ok(keep > 0 && keep < 1 && sd > 0 && old.P[(i * (i + 1)) / 2 + i] > 0);
  // The club that used to catch opponents most now never does.
  const quiet = Array.from({ length: 14 }, (_, w) => game(w, new Date(Date.UTC(2026, 7, 22 + 7 * w)).toISOString().slice(0, 10), others[1 + w], strong, 0, 2));
  const d = [0, 3, 7, 14].map((n) => profile(n ? after(I, quiet.slice(0, n)) : { ...old }, strong)!);
  assert.ok(d[1].defence < d[0].defence && d[2].defence < d[1].defence && d[3].defence < d[2].defence && d[3].defence < 1);
  assert.ok(exp(after(I, quiet), '2026-12-05').V[0] < first.V[0], 'more matches, less uncertainty');
});

test('leagues without history start unknown, never with another league’s clubs', () => {
  assert.deepEqual(Object.keys(I.leagues).sort(), ['2', '4', '5']);
  assert.throws(() => forecast(I.params, learn(I, new Map([[3, []]])).get(3)!, fx(1, 2)), KairosUnavailable);
  const s = learn(I, new Map([[3, [game(1, '2026-08-29', 36, 37, 2, 1, { homeManager: 'A B', awayManager: 'C D' })]]])).get(3)!;
  assert.deepEqual(s.clubs, [36, 37]); assert.equal(s.seasons, 1);
});

test('a new manager resets part of what was known in KAIROS II, not in KAIROS I; a shortened name is not a change', () => {
  const c = clubs[3], k = 2 + 2 * 3, opp = clubs[7], row = (x: number) => (x * (x + 1)) / 2 + x;
  const pair = (file: typeof I, name: string | null) => after(file, [game(1, '2026-09-05', c, opp, 2, 2, { homeManager: name })]);
  for (const x of [k, k + 1]) {
    assert.ok(pair(II, 'Brand New Coach').P[row(x)] > pair(II, mgr(c)!).P[row(x)], 'more uncertainty after a change');
    assert.equal(pair(I, 'Brand New Coach').P[row(x)], pair(I, mgr(c)!).P[row(x)]);
  }
  assert.deepEqual(pair(II, null).m, pair(II, mgr(c)!).m, 'an unknown manager is not a change');
  const [mover, brought] = Object.entries(II.bench).find(([n, v]) => n !== mgr(c) && Math.abs(v[1]) > 0.2)!;
  assert.equal(Math.sign(pair(II, mover).m[k + 1] - pair(II, 'Brand New Coach').m[k + 1]), Math.sign(brought[1]), 'a manager brings part of his last club’s profile');
  assert.ok(sameManager('Álvaro Arbeloa Coca', 'Álvaro Arbeloa') && !sameManager('Paolo Vanoli', 'Paolo Zanetti') && !sameManager('Luis', 'Luis García') && sameManager(null, 'X Y'));
});

test('no leakage: a forecast cannot use a later week, and unknown counts are refused, never read as 0', () => {
  const ms = [game(1, '2026-09-05', clubs[0], clubs[1], 1, 1), game(2, '2026-10-24', clubs[0], clubs[1], 9, 9)];
  assert.throws(() => forecast(I.params, after(I, ms), fx(clubs[0], clubs[1])), /later weeks/);
  assert.deepEqual(after(I, ms.slice(0, 1)), after(I, [ms[0]]));
  for (const bad of [null, undefined, NaN, -1, 1.5]) assert.throws(() => after(I, [game(1, '2026-09-05', clubs[0], clubs[1], bad as number, 1)]), /no proven offsides/);
  assert.throws(() => after(I, [game(1, '2025-09-05', clubs[0], clubs[1], 1, 1, { season: '2024/2025' })]), /already part of the model/);
  assert.equal(weekOf('2026-11-03T00:00:00Z') - weekOf('2026-11-02T23:59:59Z'), 1);
});

test('the same results in any order give the same state, and a stored state repeats the forecast', () => {
  const ms = Array.from({ length: 10 }, (_, i) => game(i, i < 5 ? '2026-09-05' : '2026-09-12', clubs[i], clubs[19 - i], i % 4, (i * 3) % 5)), s = after(II, ms);
  assert.deepEqual(after(II, [...ms].reverse()), s);
  assert.deepEqual(forecast(II.params, JSON.parse(JSON.stringify(s)), fx(clubs[0], clubs[1])), forecast(II.params, s, fx(clubs[0], clubs[1])));
});
