import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { CORNERS_SIDES, forecast, learn, loadCorners, pair, profile, type CornersResult } from '../src/corners.ts';
import { BETS, combine, relationOf, returnedBoth } from '../src/combo.ts';
import { compare } from '../src/odds.ts';

const { modelId, file } = loadCorners(), P = file.params, start = file.leagues['2'], clubs = start.corners.clubs;
const { cases, link }: any = JSON.parse(fs.readFileSync(new URL('../corners/parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, what: string, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const sum = (v: number[]) => v.reduce((s, x) => s + x, 0);
const game = (id: number, day: string, home: number, away: number, yh: number, ya: number, sh = 12, sa = 12, season = '2026/2027'): CornersResult => ({ id, season, kickoff: `${day}T15:00:00Z`, home, away, yh, ya, sh, sa });
const fx = (home: number, away: number, day = '2026-10-10', season = '2026/2027') => ({ season, kickoff: `${day}T15:00:00Z`, home, away });
const after = (ms: CornersResult[]) => learn(file, 2, ms)!;

test('the released model and the code behind archived forecasts are unchanged', () => {
  // As in apps/api/src/corners.ts, which archives these files. A change makes new forecasts a new model; update a hash only if that is intended.
  assert.equal(modelId.slice(0, 12), '6ced5fce26c2');
  const hash = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(new URL(`../src/${f}.ts`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
  assert.equal(hash('corners'), '664450b8ea3a045cfd3b448625dc62dd1750f190becd3e6ae0caeb834aa16ff6');
  assert.equal(hash('maximus'), 'a3717b60a7eb6e0eb34e7b908e1ffd1b67e1dc905c2a9891cca7d7390a838b1d');
  assert.equal(hash('matchup'), 'bb27dab0b0aca5eb4ab32e7f570f43f9a5f75315fa50fe70e75086701115a727');
});

test('same numbers as the Python engine: new clubs, a skipped week, the next season, a league without history', () => {
  for (const c of cases) {
    const state = learn(file, c.competition, c.results)!;
    for (const w of c.forecasts) {
      const f = forecast(P, state, { season: c.season, kickoff: c.kickoff, home: w.home, away: w.away }), what = `${c.competition} ${w.home}-${w.away}`;
      f.joint.eta.forEach((x, i) => near(x, w.eta[i], `${what} eta`)); f.joint.var.forEach((x, i) => near(x, w.var[i], `${what} var`));
      for (const s of CORNERS_SIDES) f.sides[s].pmf.forEach((p, k) => near(p, w[`p_${s}`][k], `${what} ${s} ${k}`));
    }
  }
  for (const t of link.tables) { const mine = pair(link.shots, link.corners, t.r); t.p.forEach((r: number[], i: number) => r.forEach((p, j) => near(mine[i][j], p, `link ${t.r} ${i} ${j}`))); }
});

test('complete distributions, and the total follows both sides', () => {
  for (const [h, a] of [[0, 1], [5, 9], [12, 3]]) {
    const { sides: s } = forecast(P, start, fx(clubs[h], clubs[a]));
    for (const k of CORNERS_SIDES) {
      near(sum(s[k].pmf), 1, k, 1e-12); assert.ok(s[k].pmf.every((p) => p >= 0)); assert.equal(s[k].over.length, 10);
      s[k].over.forEach((o, i) => { near(o.over, sum(s[k].pmf.slice(Math.ceil(o.line))), `${k} over ${o.line}`, 1e-9); if (i) assert.ok(o.over < s[k].over[i - 1].over); });
    }
    near(s.total.expected, s.home.expected + s.away.expected, 'E(total) = E(home) + E(away)', 1e-6);
    assert.ok(s.total.expected > 6 && s.total.expected < 15 && s.home.pmf[80] < 1e-9, 'plausible, and nothing is cut off');
    const variance = (p: number[]) => { const m = sum(p.map((x, i) => x * i)); return sum(p.map((x, i) => x * (i - m) ** 2)); };
    assert.ok(variance(s.total.pmf) < variance(s.home.pmf) + variance(s.away.pmf), 'corners of one side go with fewer of the other');
  }
});

test('the link leaves both forecasts as they are and pulls in the direction of its sign', () => {
  assert.ok(P.links.own > P.links.total && P.links.total > 0 && P.links.cross < 0);
  const { sides: s } = forecast(P, start, fx(clubs[0], clubs[1])), shots = s.total.pmf, corners = s.home.pmf;       // any two distributions will do
  for (const r of Object.values(P.links)) {
    const t = pair(shots, corners, r);
    t.forEach((x, i) => near(sum(x), shots[i], `row ${i}`)); corners.forEach((p, j) => near(sum(t.map((x) => x[j])), p, `column ${j}`));
    assert.ok((sum(t.slice(11).flatMap((x) => x.slice(6))) - sum(shots.slice(11)) * sum(corners.slice(6))) * r > 0);
  }
  assert.deepEqual((['home', 'away', 'total'] as const).flatMap((a) => (['home', 'away', 'total'] as const).map((b) => relationOf(a, b))), ['own', 'cross', 'team_total', 'cross', 'own', 'team_total', 'total_team', 'total_team', 'total']);
});

test('home and away are not swapped, and more shots alone mean more corners later', () => {
  const [a, b, c, d] = clubs, base = after([game(1, '2026-09-05', a, b, 5, 5)]), won = after([game(1, '2026-09-05', a, b, 14, 5)]), shot = after([game(1, '2026-09-05', a, b, 5, 5, 30, 12)]), of = (s: typeof base, h: number, w: number) => forecast(P, s, fx(h, w)).sides;
  assert.ok(profile(P, won, fx(a, b), a).wins > profile(P, base, fx(a, b), a).wins && profile(P, won, fx(a, b), b).concedes > profile(P, base, fx(a, b), b).concedes);
  for (const s of [won, shot]) { assert.ok(of(s, a, c).home.expected > of(base, a, c).home.expected); assert.ok(of(s, d, b).home.expected > of(base, d, b).home.expected); assert.ok(of(s, c, a).away.expected > of(base, c, a).away.expected); }
});

test('no leakage, unknown counts are refused, any order gives the same state, and a stored state repeats the forecast', () => {
  assert.throws(() => forecast(P, after([game(2, '2026-10-24', clubs[0], clubs[1], 3, 3)]), fx(clubs[0], clubs[1])), /later weeks/);
  for (const bad of [null, NaN, -1, 1.5]) for (const i of [0, 2]) { const v = [4, 4, 9, 9] as number[]; v[i] = bad as number; assert.throws(() => after([game(1, '2026-09-05', clubs[0], clubs[1], ...(v as [number, number, number, number]))]), /no proven corners and shots/); }
  assert.throws(() => after([game(1, '2025-09-05', clubs[0], clubs[1], 1, 1, 9, 9, '2024/2025')]), /already part of the model/);
  const ms = Array.from({ length: 10 }, (_, i) => game(i, i < 5 ? '2026-09-05' : '2026-09-12', clubs[i], clubs[19 - i], i, 9 - i, 8 + i, 20 - i)), s = after(ms);
  assert.deepEqual(after([...ms].reverse()), s); assert.deepEqual(after([]), start); assert.equal(learn(file, 3, []), null);
  assert.deepEqual(forecast(P, JSON.parse(JSON.stringify(s)), fx(clubs[0], clubs[1])), forecast(P, s, fx(clubs[0], clubs[1])));
});

// ---------------------------------------------------------------- combinations
const s = forecast(P, start, fx(clubs[0], clubs[1])).sides, shots = s.total.pmf, corners = s.home.pmf, table = pair(shots, corners, 0.3), price = (line: number, over = 1.9, under = 1.9) => ({ line, over, under });

test('half lines: chance, fair price and expected return by hand', () => {
  const [a, b] = [price(9.5, 1.85, 1.95), price(5.5, 2.1, 1.7)], all = combine(table, a, b);
  assert.deepEqual(all.map((x) => [x.shots, x.corners]), BETS.map((x) => [...x]));
  near(sum(all.map((x) => x.probability)), 1, 'the four together', 1e-9);
  const both = sum(table.slice(10).flatMap((r) => r.slice(6)));
  near(all[0].probability, both, 'both over'); near(all[0].price, 1.85 * 2.1, 'odds multiplied'); near(all[0].fair, 1 / both, 'fair'); near(all[0].ev, both * 1.85 * 2.1 - 1, 'ev');
  near(all[0].apart, sum(shots.slice(10)) * sum(corners.slice(6)), 'without the link', 1e-8);
  assert.ok(all[0].probability > all[0].apart && all[3].probability > all[3].apart && all[1].probability < all[1].apart && all[2].probability < all[2].apart);
  near(sum(all.map((x) => x.market)), 1, 'chances in the prices', 1e-9);
});

test('without a link the return is that of both bets multiplied, on every kind of line', () => {
  const flat = pair(shots, corners, 1e-13);
  for (const [x, y] of [[9.5, 5.5], [10, 5], [9.75, 5.25], [10.25, 4.75]]) {
    const a = price(x, 1.8, 2.05), b = price(y, 2.2, 1.65), one = compare(shots, a), two = compare(corners, b);
    for (const c of combine(flat, a, b)) near(1 + c.ev, (1 + one[c.shots].ev) * (1 + two[c.corners].ev), `${x} ${y} ${c.shots} ${c.corners}`, 1e-5);
  }
});

test('settling: lost, both won, a returned leg, a half win', () => {
  const a = price(10, 2, 1.8), b = price(5.25, 2, 1.8);
  assert.equal(returnedBoth(11, 6, a, b, ['over', 'over']), 3); assert.equal(returnedBoth(9, 6, a, b, ['over', 'over']), -1);
  assert.equal(returnedBoth(10, 6, a, b, ['over', 'over']), 1); near(returnedBoth(11, 5, a, b, ['over', 'under']), 2 * 1.4 - 1, 'half win'); assert.equal(returnedBoth(11, 5, a, b, ['over', 'over']), 0);
  assert.throws(() => combine([[0.5]], a, b), /not complete/);
});
