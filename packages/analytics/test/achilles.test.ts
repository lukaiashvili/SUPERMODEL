import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ACHILLES_SIDES, forecast, learn, loadAchilles, profile, seen, type AchillesResult, type Goal } from '../src/achilles.ts';

const { modelId, file } = loadAchilles(), clubs = file.leagues['2'].throws.clubs, E = file.effect;
const parity: any[] = JSON.parse(fs.readFileSync(new URL('../achilles/parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, what: string, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const sum = (v: number[]) => v.reduce((s, x) => s + x, 0);
const game = (id: number, day: string, home: number, away: number, yh: number, ya: number, goals: Goal[] = [], season = '2026/2027'): AchillesResult => ({ id, season, kickoff: `${day}T15:00:00Z`, home, away, yh, ya, goals });
const fx = (home: number, away: number, day = '2026-10-10', season = '2026/2027') => ({ season, kickoff: `${day}T15:00:00Z`, home, away });
const after = (ms: AchillesResult[]) => learn(file, 2, ms)!;

test('the released model and the code behind archived forecasts are unchanged', () => {
  // As in apps/api/src/maximus.ts. A change archives new forecasts under a new identity; update a hash only if that is intended.
  assert.equal(modelId.slice(0, 12), 'e15d17d0f636');
  const code = fs.readFileSync(new URL('../src/achilles.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(crypto.createHash('sha256').update(code).digest('hex'), 'c31ff01d4318949cd22dcfd1cbe6b86f009a21f9e451347a64ee35cd8012cc34');
  assert.doesNotMatch(code, /from '\.\.?\//, 'the archive stores this one file, so it must not need another');
});

test('same numbers as the Python engine: new clubs, a skipped week, the next season, a league without history', () => {
  for (const c of parity) {
    const state = learn(file, c.competition, c.results)!;
    for (const w of c.forecasts) {
      const f = forecast(file, state, { season: c.season, kickoff: c.kickoff, home: w.home, away: w.away }), what = `${c.competition} ${w.home}-${w.away}`;
      f.joint.eta.forEach((x, i) => near(x, w.eta[i], `${what} eta`)); f.joint.V.forEach((x, i) => near(x, w.V[i], `${what} V`)); f.joint.goals.eta.forEach((x, i) => near(x, w.goals_eta[i], `${what} goals`));
      near(f.course.awayAhead, w.behind, `${what} behind`); near(f.course.homeAhead, w.ahead, `${what} ahead`);
      for (const s of ACHILLES_SIDES) f.sides[s].pmf.forEach((p, k) => near(p, w[`p_${s}`][k], `${what} ${s} ${k}`));
    }
  }
});

test('home, away and total come from one joint table and agree', () => {
  for (const [h, a] of [[0, 1], [5, 9], [12, 3]]) {
    const { sides: s, table, course } = forecast(file, after([]), fx(clubs[h], clubs[a]));
    near(sum(table.flat()), 1, 'table', 1e-12); near(course.level + course.homeAhead + course.awayAhead, 1, 'course');
    assert.ok(course.level > 0.2 && course.level < 0.7 && course.goals.every((g) => g > 0.3 && g < 4), JSON.stringify(course));
    for (const k of ACHILLES_SIDES) {
      near(sum(s[k].pmf), 1, k, 1e-12); assert.ok(s[k].pmf.every((p) => p >= 0));
      assert.equal(s[k].over.length, 10); assert.ok(s[k].over[0].over > 0.5 && s[k].over[9].over < 0.5, 'the lines surround the median');
      s[k].over.forEach((o) => { near(o.over + o.under, 1, `${k} ${o.line}`, 1e-12); near(o.over, sum(s[k].pmf.slice(Math.ceil(o.line))), `${k} over ${o.line}`); });
    }
    near(s.total.expected, s.home.expected + s.away.expected, 'E(total) = E(home) + E(away)', 1e-12);
    assert.ok(s.total.expected > 25 && s.total.expected < 50 && s.home.pmf[80] < 1e-9, 'plausible, and nothing is cut off');
  }
});

test('the course of a finished match: who was behind, for how long, own order of goals', () => {
  assert.deepEqual(seen(file.clock, []), { behind: 0, ahead: 0 });
  const early = seen(file.clock, [[1, 0, 1]]), late = seen(file.clock, [[2, 5400, 1]]), stoppage = seen(file.clock, [[1, 2800, 0]]), half = file.clock[9];
  near(early.ahead, 1, 'ahead from the first second'); assert.equal(early.behind, 0); assert.ok(late.ahead > 0 && late.ahead < 0.08);
  assert.ok(stoppage.behind > 1 - half && stoppage.behind < 1 - half + 0.02, 'a goal in stoppage time of the first half is not one of the second');
  const both = seen(file.clock, [[2, 2700, 0], [1, 1200, 1], [2, 4000, 0]]), swapped = seen(file.clock, [[1, 1200, 0], [2, 2700, 1], [2, 4000, 1]]);
  assert.ok(both.ahead > 0.2 && both.behind > 0.2); near(both.ahead, swapped.behind, 'mirror'); near(both.behind, swapped.ahead, 'mirror');
});

test('behind means more throw-ins, ahead fewer; ratings are learned with that taken out', () => {
  assert.ok(E.behind > 0.1 && E.ahead < -0.1);
  const [h, a] = clubs, lead: Goal[] = [[1, 60, 1]], same = (goals: Goal[]) => after([game(1, '2026-09-05', h, a, 18, 18, goals)]), of = (s: ReturnType<typeof same>) => profile(file, s, fx(h, a), h).takes;
  // The same 18 throw-ins say more about a club that led all match than about one that was behind.
  assert.ok(of(same(lead)) > of(same([])) && of(same([])) > of(same([[1, 60, 0]])));
  // A club that keeps winning is expected to be ahead more, and its opponent to be behind more.
  const wins = after(Array.from({ length: 6 }, (_, i) => game(i, `2026-09-0${i % 2 ? 5 : 6}`, h, clubs[2 + i], 18, 18, [[1, 600, 1], [1, 1500, 1], [2, 3000, 1], [2, 4000, 1]])));
  const x = forecast(file, wins, fx(h, a)).course, y = forecast(file, after([]), fx(h, a)).course;
  assert.ok(x.homeAhead > y.homeAhead && x.awayAhead < y.awayAhead && x.goals[0] > y.goals[0]);
});

test('without a state effect the forecast does not depend on the goals', () => {
  const flat = { ...file, effect: { behind: 0, ahead: 0 } }, s = after([]), f = forecast(flat, s, fx(clubs[0], clubs[1])), g = forecast({ ...flat, goals: { ...file.goals, sharpen: 3 } }, s, fx(clubs[0], clubs[1]));
  f.sides.total.pmf.forEach((p, k) => near(p, g.sides.total.pmf[k], `total ${k}`, 1e-12));
});

test('no leakage: a forecast cannot use a later week, and unknown counts or goals are refused, never read as 0', () => {
  const ms = [game(1, '2026-09-05', clubs[0], clubs[1], 15, 20), game(2, '2026-10-24', clubs[0], clubs[1], 30, 30)];
  assert.throws(() => forecast(file, after(ms), fx(clubs[0], clubs[1])), /later weeks/);
  for (const bad of [null, undefined, NaN, -1, 1.5]) assert.throws(() => after([game(1, '2026-09-05', clubs[0], clubs[1], bad as number, 1)]), /no proven throw-ins/);
  for (const bad of [null, [[3, 100, 1]], [[1, NaN, 1]], [[1, 100, null]]]) assert.throws(() => after([{ ...ms[0], goals: bad as any }]), /no proven goals/);
  assert.throws(() => after([game(1, '2025-09-05', clubs[0], clubs[1], 1, 1, [], '2024/2025')]), /already part of the model/);
});

test('the same results in any order give the same state, and a stored state repeats the forecast', () => {
  const ms = Array.from({ length: 10 }, (_, i) => game(i, i < 5 ? '2026-09-05' : '2026-09-12', clubs[i], clubs[19 - i], 12 + i, 25 - i, i % 3 ? [[1, 100 * i, i % 2]] : [])), s = after(ms);
  assert.deepEqual(after([...ms].reverse()), s);
  assert.deepEqual(forecast(JSON.parse(JSON.stringify(file)), JSON.parse(JSON.stringify(s)), fx(clubs[0], clubs[1])), forecast(file, s, fx(clubs[0], clubs[1])));
});

test('leagues without history start unknown; every league with history holds its clubs of last season', () => {
  assert.deepEqual(Object.keys(file.leagues).sort(), ['2', '4', '5']);
  assert.equal(learn(file, 3, []), null);
  assert.deepEqual(learn(file, 3, [game(1, '2026-08-29', 36, 37, 20, 15)])!.throws.clubs, [36, 37]);
  for (const { goals, throws } of Object.values(file.leagues)) { assert.deepEqual(goals.clubs, throws.clubs); assert.equal(throws.lastSeason.filter((x) => x === '2025/2026').length, 20); }
});
