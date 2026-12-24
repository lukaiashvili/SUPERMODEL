import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { cards, forecast, isDerby, learn, loadNemesis, NEMESIS_SIDES, profile, type NemesisResult } from '../src/nemesis.ts';

const { modelId, file } = loadNemesis(), P = file.params, clubs = file.leagues['2'].yellow.clubs;
const parity: any[] = JSON.parse(fs.readFileSync(new URL('../nemesis/parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, what: string, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const sum = (v: number[]) => v.reduce((s, x) => s + x, 0);
const game = (id: number, day: string, home: number, away: number, yh: number, ya: number, more: Partial<NemesisResult> = {}): NemesisResult => ({ id, season: '2026/2027', kickoff: `${day}T15:00:00Z`, home, away, yellow: [yh, ya], second: [0, 0], straight: [0, 0], goals: [1, 1], ...more });
const fx = (home: number, away: number, day = '2026-10-10', competition = 2) => ({ competition, season: '2026/2027', kickoff: `${day}T15:00:00Z`, home, away });
const after = (ms: NemesisResult[]) => learn(file, 2, ms)!;
// Two clubs of the league that are no derby with each other.
const plain = clubs.flatMap((a) => clubs.filter((b) => a !== b && !isDerby(file.derbies, { competition: 2, home: a, away: b })).map((b) => [a, b] as const));

test('the released model and the code behind archived forecasts are unchanged', () => {
  // As in apps/api/src/nemesis.ts, which archives the file. A change makes new forecasts a new model; update a hash only if that is intended.
  assert.equal(modelId.slice(0, 12), '4bf5649bdb7c');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(new URL('../src/nemesis.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')).digest('hex'), '727b59b1e8823b40110fe2ef06f3a3ad13d9601a95e9d17ee2341c4f3325465d');
});

test('same numbers as the Python engine: new clubs, derbies, a skipped week, the next season, a league without history', () => {
  assert.ok(parity.some((c) => c.forecasts.some((w: any) => w.derby)));
  for (const c of parity) {
    const state = learn(file, c.competition, c.results)!;
    for (const w of c.forecasts) {
      const f = forecast(file, state, { competition: c.competition, season: c.season, kickoff: c.kickoff, home: w.home, away: w.away }), what = `${c.competition} ${w.home}-${w.away}`;
      f.joint.eta.forEach((x, i) => near(x, w.eta[i], `${what} eta`)); f.joint.V.forEach((x, i) => near(x, w.V[i], `${what} V`)); f.joint.rates.forEach((x, i) => near(x, w.rates[i], `${what} rates`));
      near(f.match.gap, w.gap, `${what} gap`); assert.equal(f.match.derby, w.derby);
      for (const s of NEMESIS_SIDES) f.sides[s].pmf.forEach((p, k) => near(p, w[`p_${s}`][k], `${what} ${s} ${k}`));
    }
  }
});

test('the bookmaker rule: yellow 1, straight red 2, yellow and second yellow 3', () => {
  assert.deepEqual(cards({ yellow: [1, 0], second: [0, 0], straight: [0, 1] }), { home: 1, away: 2, total: 3 });
  assert.deepEqual(cards({ yellow: [1, 2], second: [1, 0], straight: [0, 1] }), { home: 3, away: 4, total: 7 });
});

test('home, away and total come from one joint table and agree', () => {
  for (const [h, a] of [plain[0], plain[50], plain[200]]) {
    const { sides: s, table } = forecast(file, file.leagues['2'], fx(h, a));
    near(sum(table.flat()), 1, 'table', 1e-12);
    for (const k of NEMESIS_SIDES) {
      near(sum(s[k].pmf), 1, k, 1e-12); assert.ok(s[k].pmf.every((p) => p >= 0));
      near(s[k].expected, sum(s[k].pmf.map((p, i) => p * i)), `${k} mean`, 1e-12);
      s[k].over.forEach((o, i) => { near(o.over + o.under, 1, `${k} ${o.line}`, 1e-12); near(o.over, sum(s[k].pmf.slice(Math.ceil(o.line))), `${k} over ${o.line}`, 1e-9); if (i) assert.ok(o.over < s[k].over[i - 1].over); });
    }
    near(s.total.expected, s.home.expected + s.away.expected, 'E(total) = E(home) + E(away)', 1e-12);
    assert.ok(s.total.expected > 2.5 && s.total.expected < 7 && s.home.pmf[32] < 1e-9, 'plausible, and nothing is cut off');
  }
});

test('a derby has more cards, whichever club is at home, and only in its own league; a stronger side means fewer', () => {
  const [c, a, b] = file.derbies.find((d) => d[0] === 2 && clubs.includes(d[1]) && clubs.includes(d[2]))!, s = file.leagues['2'], none = { ...file, derbies: [] };
  for (const [h, w] of [[a, b], [b, a]]) {
    const x = forecast(file, s, fx(h, w)), y = forecast(none, s, fx(h, w));
    assert.ok(x.match.derby && !y.match.derby && x.sides.home.expected > y.sides.home.expected && x.sides.away.expected > y.sides.away.expected);
    near(x.joint.eta[0] - y.joint.eta[0], P.derby, 'derby');
  }
  assert.equal(isDerby(file.derbies, { competition: 4, home: a, away: b }), false); assert.equal(c, 2);
  const [h, w] = plain[0], win = (n: number) => after(Array.from({ length: 6 }, (_, i) => game(i, new Date(Date.UTC(2026, 7, 22 + 7 * i)).toISOString().slice(0, 10), h, plain[10 + i][1], 2, 2, { goals: [n, 0] })));
  const even = forecast(file, win(1), fx(h, w)), strong = forecast(file, win(6), fx(h, w));
  assert.ok(Math.abs(strong.match.gap) > Math.abs(even.match.gap) && strong.match.gapEffect < even.match.gapEffect && strong.match.gapEffect < 1);
});

test('home and away are not swapped: "gets" belongs to the team, "induces" to its opponent', () => {
  const [h, w] = plain[0], others = clubs.filter((x) => x !== h && x !== w), a = after([game(1, '2026-09-05', h, w, 9, 1), game(2, '2026-09-05', others[0], others[1], 2, 2)]), b = after([game(1, '2026-09-05', h, w, 2, 1), game(2, '2026-09-05', others[0], others[1], 2, 2)]);
  const of = (s: typeof a, c: number) => profile(file, s, fx(h, w), c);
  assert.ok(of(a, h).gets > of(b, h).gets && of(a, w).induces > of(b, w).induces);
  assert.ok(forecast(file, a, fx(h, others[5])).sides.home.expected > forecast(file, b, fx(h, others[5])).sides.home.expected);
});

test('reds change the share of reds, not the yellows of the club', () => {
  const [h, w] = plain[0], a = after([game(1, '2026-09-05', h, w, 2, 1, { second: [1, 0], straight: [0, 2] })]), b = after([game(1, '2026-09-05', h, w, 2, 1)]);
  assert.deepEqual(a.yellow, b.yellow);
  const x = forecast(file, a, fx(h, w)), y = forecast(file, b, fx(h, w));
  assert.ok(x.joint.rates[0] > y.joint.rates[0] && x.joint.rates[1] > y.joint.rates[1] && x.sides.total.expected > y.sides.total.expected);
});

test('no leakage: a forecast cannot use a later week, and unknown counts are refused, never read as 0', () => {
  const [h, w] = plain[0];
  assert.throws(() => forecast(file, after([game(1, '2026-10-24', h, w, 3, 3)]), fx(h, w)), /later weeks/);
  for (const bad of [null, undefined, NaN, -1, 1.5]) {
    assert.throws(() => after([game(1, '2026-09-05', h, w, bad as number, 1)]), /no proven cards/);
    assert.throws(() => after([game(1, '2026-09-05', h, w, 1, 1, { goals: [bad as number, 0] })]), /no proven cards/);
  }
  assert.throws(() => after([game(1, '2025-09-05', h, w, 1, 1, { season: '2024/2025' })]), /already part of the model/);
});

test('the same results in any order give the same state, and a stored state repeats the forecast', () => {
  const ms = Array.from({ length: 10 }, (_, i) => game(i, i < 5 ? '2026-09-05' : '2026-09-12', clubs[i], clubs[19 - i], i % 5, (3 * i) % 4)), s = after(ms), [h, w] = plain[0];
  assert.deepEqual(after([...ms].reverse()), s);
  assert.deepEqual(forecast(file, JSON.parse(JSON.stringify(s)), fx(h, w)), forecast(file, s, fx(h, w)));
});

test('leagues without history start unknown; the derby list names real clubs of the league', () => {
  assert.deepEqual(Object.keys(file.leagues).sort(), ['2', '4', '5']);
  assert.equal(learn(file, 3, []), null);
  assert.deepEqual(learn(file, 3, [game(1, '2026-08-29', 36, 37, 2, 3)])!.yellow.clubs, [36, 37]);
  for (const s of Object.values(file.leagues)) assert.equal(s.yellow.lastSeason.filter((x) => x === '2025/2026').length, 20);
  assert.equal(new Set(file.derbies.map(([c, a, b]) => `${c}/${Math.min(a, b)}/${Math.max(a, b)}`)).size, file.derbies.length, 'no pair twice');
  assert.ok(file.derbies.every(([c, a, b]) => [2, 3, 4, 5, 22].includes(c) && a !== b));
});
