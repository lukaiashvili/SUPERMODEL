import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { FORMATIONS, POSITIONS, type Position } from '../src/formations.ts';
import { checkLineup, forecastSide, LineupError, loadPlayerRuns, over, playerPmf, type Lineup } from '../src/vortex-player.ts';

const { runs, broken } = loadPlayerRuns();
const parity: any[] = JSON.parse(fs.readFileSync(new URL('../vortex-player/parity.json', import.meta.url), 'utf8'));
const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const byModel = (m: string) => runs.find((r) => r.run.model === m)!.run;
const FIRST = Object.fromEntries(Object.entries(POSITIONS).reverse().map(([p, g]) => [g, p])) as Record<string, Position>;

// Every run ever released. Runs are only added: a line that has to be removed or changed here means history was changed.
const RELEASED = [
  'P0 137a3f0b34dd15939d8c93bd578bc6da89733c916663930080e90f377b77b2cd',
  'P1 549f1bd2ba5b452683f93cbd24e0e0f4ee0c1dd9c71f60aaccf0245395ef92f9',
  'P2 407ec01adf9febdf23c151e4a3b24a8dc7cb76706e3b69e08ba2c2f5db32420d',
  'P3 a864bb54f8d8ed44b35f011dac969255ec51e32b2c61c382b10816dbb3f02652',
];
test('every released player run is present and unchanged', () => {
  assert.deepEqual(broken, []);
  assert.deepEqual(runs.map((r) => `${r.run.model} ${r.runId}`), RELEASED);
});

test('same player forecasts as the Python code', () => {
  assert.ok(parity.length >= 20);
  for (const x of parity) {
    const run = runs.find((r) => r.runId === x.run)!.run;
    const f = forecastSide(run, x.team, x.team_expected, { formation: '4-3-3', starters: x.players.map((p: any, i: number) => ({ playerId: p.id, slot: i, position: FIRST[p.group], role: null })) });
    near(f.substitutes, x.substitutes, 1e-9, 'substitutes');
    if (x.strength !== null) near(f.strength!, x.strength, 1e-9, 'strength');
    f.players.forEach((p, i) => {
      const y = x.players[i], what = `${run.version} team ${x.team} player ${p.playerId}`;
      near(p.expected, y.mean, 1e-9, `${what} mean`);
      near(p.minutes, y.minutes, 1e-9, `${what} minutes`);
      near(p.pmf[0], y.p0, 1e-7, `${what} P(0)`);
      near(over(p.pmf, 1.5), y.over15, 1e-7, `${what} P(over 1.5)`);
      assert.deepEqual([p.interval95[0], p.interval80[0], p.interval80[1], p.interval95[1]], y.q, `${what} intervals`);
    });
  }
});

/** The eleven of a team with the most starts per place, from the run itself. */
const eleven = (run = byModel('P3'), skip = 0): Lineup => {
  const left = Object.entries(run.parameters.players).filter(([, p]) => p[2]).sort((a, b) => b[1][4] - a[1][4] || Number(a[0]) - Number(b[0])).slice(skip);
  return { formation: '4-3-3', starters: FORMATIONS['4-3-3'].map(([position], slot) => {
    const at = left.findIndex(([, p]) => p[2] === POSITIONS[position]);
    return { playerId: Number(left.splice(at, 1)[0][0]), slot, position, role: null };
  }) };
};
const swap = (l: Lineup, slot: number, playerId: number): Lineup => ({ ...l, starters: l.starters.map((s) => (s.slot === slot ? { ...s, playerId } : s)) });

test('another player changes his place, his team-mates and, where the run allows it, the total', () => {
  const l = eleven(), strikers = Object.entries(byModel('P3').parameters.players).filter(([id, p]) => p[2] === 'FW' && p[4] >= 8 && !l.starters.some((s) => String(s.playerId) === id));
  const best = Number(strikers.sort((a, b) => b[1][0] / b[1][1] - a[1][0] / a[1][1])[0][0]);
  for (const m of ['P2', 'P3']) {
    const a = forecastSide(byModel(m), 13, 14, l), b = forecastSide(byModel(m), 13, 14, swap(l, 9, best));
    assert.notEqual(a.players[9].expected, b.players[9].expected);
    const up = Math.sign(b.strength! - a.strength!);
    a.players.forEach((p, i) => { if (i !== 9) assert.equal(Math.sign(p.expected - b.players[i].expected), up, `${m}: the others give or take`); });
    if (m === 'P2') { near(a.total, 14, 1e-12, 'fixed total'); near(b.total, 14, 1e-12, 'fixed total'); } else assert.equal(Math.sign(b.total - a.total), up);
  }
  const a = forecastSide(byModel('P1'), 13, 14, l), b = forecastSide(byModel('P1'), 13, 14, swap(l, 9, best));
  assert.deepEqual(a.players.filter((_, i) => i !== 9), b.players.filter((_, i) => i !== 9), 'P1 knows no team-mates');
});

test('a player without history gets the position average with a wide distribution, and is marked', () => {
  const l = eleven(), f = forecastSide(byModel('P3'), 13, 14, swap(l, 9, 999_999_999)), g = forecastSide(byModel('P3'), 13, 14, l);
  assert.equal(f.players[9].history, 'none');
  assert.equal(g.players[9].history, 'enough');
  const cv = (p: (typeof f.players)[number]) => (p.pmf.reduce((s, x, k) => s + x * (k - p.expected) ** 2, 0) - p.expected) / p.expected ** 2;
  assert.ok(cv(f.players[9]) > cv(g.players[9]), 'more uncertain than a known player');
});

test('the given position counts only where the run says so, and a role never', () => {
  const l = eleven(), moved: Lineup = { ...l, starters: l.starters.map((s) => (s.slot === 6 ? { ...s, position: 'AMC' } : s)) };
  const p2 = [l, moved].map((x) => forecastSide(byModel('P2'), 13, 14, x)), p3 = [l, moved].map((x) => forecastSide(byModel('P3'), 13, 14, x));
  near(p2[0].players[6].expected, p2[1].players[6].expected, 1e-12, 'P2');
  assert.deepEqual([p2[1].players[6].outOfPosition, p2[1].players[6].positionUsed], [true, false]);
  assert.notEqual(p3[0].players[6].expected, p3[1].players[6].expected);
  assert.equal(p3[1].players[6].positionUsed, true);
  const role = forecastSide(byModel('P3'), 13, 14, { ...l, starters: l.starters.map((s) => ({ ...s, role: 'Penalty taker' })) });
  assert.deepEqual(role.players.map((p) => p.pmf), p3[0].players.map((p) => p.pmf));
});

test('line-ups that are not eleven different players are refused', () => {
  const l = eleven();
  checkLineup(l, 'x');
  const bad = (f: (s: Lineup['starters']) => Lineup['starters'], why: RegExp) => assert.throws(() => checkLineup({ ...l, starters: f(l.starters) }, 'x'), (e) => e instanceof LineupError && why.test(e.message));
  bad((s) => s.slice(1), /10 of 11/);
  bad((s) => s.map((x, i) => (i === 1 ? { ...x, playerId: s[2].playerId } : x)), /twice/);
  bad((s) => s.map((x, i) => (i === 1 ? { ...x, slot: 2 } : x)), /own place/);
  bad((s) => s.map((x, i) => (i === 1 ? { ...x, position: 'GK' } : x)), /one goalkeeper/);
  assert.throws(() => checkLineup({ ...l, formation: '9-0-1' }, 'x'), LineupError);
});

test('formations have eleven places on the pitch, one of them in goal', () => {
  for (const f of ['4-3-3', '4-2-3-1', '4-4-2', '3-5-2']) assert.ok(FORMATIONS[f]);
  for (const [name, s] of Object.entries(FORMATIONS)) {
    assert.equal(s.length, 11, name);
    assert.equal(s.filter(([p]) => p === 'GK').length, 1, name);
    assert.equal(new Set(s.map(([, x, y]) => `${x}/${y}`)).size, 11, name);
    assert.ok(s.every(([, x, y]) => x > 0 && x < 100 && y > 0 && y < 100), name);
  }
});

test('distributions are proper', () => {
  for (const [m, d] of [[0.004, 90], [0.4, 0.8], [3.2, 0.2], [9, 1.5], [2, 1e-6]]) {
    const p = playerPmf(m, d, [0.8, 1, 1.2]);
    near(p.reduce((a, b) => a + b, 0), 1, 1e-6, 'sum');
    near(p.reduce((a, b, k) => a + b * k, 0), m, 1e-4, `mean ${m}`);
  }
});

test('the code that turns player runs into forecasts is unchanged', () => {
  // As in apps/api/src/vortex-player.ts. A change saves new forecasts under a new identity; update the hash only if that is intended.
  const code = ['vortex-player.ts', 'formations.ts'].map((f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')).join('\n');
  assert.equal(crypto.createHash('sha256').update(code).digest('hex'), 'c5cbe1d3e95e4cb93742c55eeede18e6229c3d0e1e96a504c5370a45a1737b4c');
});
