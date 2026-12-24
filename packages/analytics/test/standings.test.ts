import assert from 'node:assert/strict';
import test from 'node:test';
import { leagueTable, RESULT_KNOWN_MS, type TableFixture } from '../src/standings.ts';

const END = new Date('2027-06-01T00:00:00Z');
let id = 1;
const m = (home: number, away: number, score: [number, number] | null, kickoff = '2026-09-01T15:00:00Z'): TableFixture => ({ id: id++, home, away, score, kickoff });
const places = (t: number, fx: TableFixture[], at = END) => leagueTable(t, fx, at).map((r) => [r.teamId, r.position]);

test('counts points, goals and form; clubs without a match are listed', () => {
  const t = leagueTable(2, [m(1, 2, [3, 1]), m(2, 1, [0, 0], '2026-09-08T15:00:00Z'), m(3, 1, null, '2027-01-01T15:00:00Z')], END);
  assert.deepEqual(t[0], { teamId: 1, position: 1, shared: false, played: 2, won: 1, drawn: 1, lost: 0, gf: 3, ga: 1, gd: 2, points: 4, adjustment: 0, form: ['W', 'D'], headToHead: false });
  assert.deepEqual(t.map((r) => [r.teamId, r.played, r.points]), [[1, 2, 4], [2, 2, 1], [3, 0, 0]]);
});

test('a result counts only when its match was over at the cut-off', () => {
  const fx = [m(1, 2, [1, 0])], over = Date.parse(fx[0].kickoff) + RESULT_KNOWN_MS;
  assert.equal(leagueTable(2, fx, new Date(over - 1))[0].played, 0);
  assert.equal(leagueTable(2, fx, new Date(over))[0].played, 1);
  assert.equal(leagueTable(2, fx, new Date(fx[0].kickoff))[0].played, 0, 'never its own result at its own kick-off');
});

test('head-to-head: first in Spain and Italy, only after both matches', () => {
  for (const t of [4, 5]) {
    const both = [m(1, 2, [2, 0]), m(2, 1, [1, 0]), m(2, 3, [5, 0]), m(1, 3, [1, 0])]; // 6 points each; 1 leads the head-to-head 2-1
    assert.deepEqual(places(t, both).slice(0, 2), [[1, 1], [2, 2]]);
    assert.ok(leagueTable(t, both, END)[0].headToHead);
    assert.deepEqual(places(t, [m(1, 2, [2, 0]), m(2, 1, null), m(2, 3, [5, 0])]).slice(0, 2), [[2, 1], [1, 2]], 'one match played: goal difference');
  }
  const both = [m(1, 2, [2, 0]), m(2, 1, [1, 0]), m(2, 3, [5, 0]), m(1, 3, [1, 0])];
  for (const t of [2, 3, 22]) assert.deepEqual(places(t, both).slice(0, 2), [[2, 1], [1, 2]], 'goal difference first elsewhere');
});

test('three clubs level keep one head-to-head table', () => {
  const fx = [m(1, 2, [3, 0]), m(2, 1, [1, 0]), m(1, 3, [1, 0]), m(3, 1, [0, 1]), m(2, 3, [1, 1]), m(3, 2, [1, 1]), m(3, 4, [1, 0]), m(3, 5, [1, 0]), m(3, 6, [1, 0], '2026-10-01T15:00:00Z'), m(2, 4, [9, 0]), m(2, 5, [1, 1]), m(2, 6, [0, 1])];
  const t = leagueTable(4, fx, END), of = (n: number) => t.find((r) => r.teamId === n)!;
  assert.deepEqual([of(1).points, of(2).points, of(3).points], [9, 9, 11]);
  // 1 and 2 are level on 9: head-to-head 3-0 and 0-1, so 1 is ahead although 2 has the better goal difference.
  assert.ok(of(2).gd > of(1).gd && of(1).position < of(2).position);
  const three = [m(1, 2, [2, 0]), m(2, 1, [2, 0]), m(1, 3, [4, 0]), m(3, 1, [1, 0]), m(2, 3, [1, 0]), m(3, 2, [1, 0])]; // all on 6
  assert.deepEqual(places(5, three), [[1, 1], [2, 2], [3, 3]]);
  // 1 falls out on head-to-head points; 2 and 3 are then split by goals in the matches of all three, not only their own.
  const kept = [m(1, 2, [1, 0]), m(2, 1, [0, 1]), m(1, 3, [5, 0]), m(3, 1, [0, 1]), m(2, 3, [1, 0]), m(3, 2, [2, 0]), m(4, 1, [1, 0]), m(1, 4, [0, 1]), m(2, 4, [1, 0]), m(4, 2, [0, 1]), m(2, 5, [1, 0]), m(3, 4, [9, 0]), m(4, 3, [0, 1]), m(3, 5, [1, 0])];
  const k = leagueTable(4, kept, END);
  assert.deepEqual(k.filter((r) => r.points === 12).map((r) => r.teamId), [1, 2, 3]);
});

test('Ligue 1: head-to-head comes before goals scored, and wins after it', () => {
  // Same points and goal difference; 2 scored more, 1 leads the head-to-head.
  const fx = [m(1, 2, [1, 0]), m(2, 1, [0, 0]), m(1, 3, [0, 1]), m(2, 3, [3, 2]), m(2, 4, [2, 2]), m(1, 4, [1, 1])];
  const t = leagueTable(22, fx, END), a = t.find((r) => r.teamId === 1)!, b = t.find((r) => r.teamId === 2)!;
  assert.deepEqual([a.points, a.gd, b.points, b.gd], [5, 0, 5, 0]);
  assert.ok(a.position < b.position && b.gf > a.gf);
  assert.ok(leagueTable(3, fx, END).findIndex((r) => r.teamId === 2) < leagueTable(3, fx, END).findIndex((r) => r.teamId === 1), 'Bundesliga: goals scored first');
});

test('clubs level on everything share a place and the next place is skipped', () => {
  assert.deepEqual(leagueTable(2, [m(1, 2, [1, 1]), m(3, 4, [0, 2])], END).map((r) => [r.teamId, r.position, r.shared]), [[4, 1, false], [1, 2, true], [2, 2, true], [3, 4, false]]);
});

test('Bundesliga: away goals count only once both matches are played, until then a shared place', () => {
  // Level on points, goal difference and goals; 2 scored its other goals away.
  const once = [m(1, 2, [1, 1]), m(1, 3, [2, 0]), m(3, 2, [0, 2])];
  assert.deepEqual(leagueTable(3, once, END).slice(0, 2).map((r) => [r.teamId, r.position, r.shared]), [[1, 1, true], [2, 1, true]]);
  assert.deepEqual(leagueTable(3, [...once, m(2, 1, [1, 1])], END).slice(0, 2).map((r) => [r.teamId, r.position, r.shared]), [[2, 1, false], [1, 2, false]]);
});

test('a points deduction counts from its date', () => {
  const fx = [m(1, 2, [1, 0])], cut = [{ teamId: 1, points: -6, from: '2026-11-01T00:00:00Z' }];
  assert.equal(leagueTable(2, fx, new Date('2026-10-01T00:00:00Z'), cut)[0].points, 3);
  const after = leagueTable(2, fx, END, cut);
  assert.deepEqual(after.map((r) => [r.teamId, r.points, r.adjustment]), [[2, 0, 0], [1, -3, -6]]);
});

test('an unknown league is refused', () => assert.throws(() => leagueTable(9, [], END), /no table rules/));
