import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { POSITIONS, type Position } from '../src/formations.ts';
import { forecastFrom, forecastJoint, jointInputs, JointNotCovered, loadJointRuns, type JointStarter } from '../src/vortex-joint.ts';

const { runs, broken } = loadJointRuns(), run = runs[0];
const parity = JSON.parse(fs.readFileSync(new URL('../vortex-joint/parity.json', import.meta.url), 'utf8')) as {
  run: string; competition: number; teams: [number, number]; lineups: { id: number; group: string }[][]; strength: number[]; mean: number[]; shares: number[][]; minutes: number[][]; pmf: number[][]; total: number[]; players: number[][][];
}[];
const POSITION = Object.fromEntries(Object.entries(POSITIONS).map(([p, g]) => [g, p])) as Record<string, Position>;
const lineup = (xi: { id: number; group: string }[]) => ({ starters: xi.map((p, slot): JointStarter => ({ playerId: p.id, slot, position: POSITION[p.group], role: null })) });
const of = (c: (typeof parity)[number]) => ({ teams: { home: c.teams[0], away: c.teams[1] }, lineups: { home: lineup(c.lineups[0]), away: lineup(c.lineups[1]) } });
const LIMIT = 1e-9;     // specification: Python and TypeScript may differ by this much
const gap = (a: number[], b: number[]) => { let m = 0; for (let i = 0; i < Math.max(a.length, b.length); i++) m = Math.max(m, Math.abs((a[i] ?? 0) - (b[i] ?? 0))); return m; };
const sum = (p: number[]) => p.reduce((a, b) => a + b, 0), mean = (p: number[]) => p.reduce((a, b, k) => a + b * k, 0);

test('the one C5.0 run is complete and experimental', () => {
  assert.deepEqual(broken, []);
  assert.equal(runs.length, 1);
  assert.equal(run.run.version, 'vortex-joint-1.0-C5.0');
  assert.equal(run.run.status, 'Experimental');
  assert.equal(run.run.provenance.fit_sha256, '8fc28a0df87e60db66f051a0ae3cf159c41dcdc580c1a9dcabb84424ead294be');
});

test('teams, starters and match total equal the Python model: whole distributions', () => {
  const worst = { mean: 0, team: 0, players: 0, total: 0, share: 0 };
  assert.ok(parity.length >= 12 && new Set(parity.map((c) => c.competition)).size === Object.keys(run.run.leagues).length);
  for (const c of parity) {
    assert.equal(c.run, run.runId);
    const { teams, lineups } = of(c), f = forecastJoint(run, c.competition, teams, lineups);
    for (const [h, s] of [f.home, f.away].entries()) {
      worst.mean = Math.max(worst.mean, Math.abs(s.total - c.mean[h]), Math.abs(s.team.expected - c.mean[h]));
      worst.team = Math.max(worst.team, gap(s.team.pmf, c.pmf[h]));
      worst.share = Math.max(worst.share, Math.abs(s.strength - c.strength[h]), ...s.players.map((p, i) => Math.max(Math.abs(p.share - c.shares[h][i]), Math.abs(p.minutes - c.minutes[h][i]))));
      worst.players = Math.max(worst.players, ...s.players.map((p, i) => Math.max(gap(p.pmf, c.players[h][i]), Math.abs(p.expected - c.mean[h] * c.shares[h][i]))));
    }
    worst.total = Math.max(worst.total, gap(f.total.pmf, c.total), Math.abs(f.total.expected - c.mean[0] - c.mean[1]));
  }
  console.log('largest difference from Python:', JSON.stringify(worst));
  for (const [k, v] of Object.entries(worst)) assert.ok(v <= LIMIT, `${k}: ${v}`);
});

test('distributions are complete and agree with their means; players add up to the team', () => {
  const c = parity[0], { teams, lineups } = of(c), f = forecastJoint(run, c.competition, teams, lineups);
  for (const x of [f.home.team, f.away.team, f.total, ...f.home.players, ...f.away.players]) {
    assert.ok(Math.abs(sum(x.pmf) - 1) < 1e-9 && Math.abs(mean(x.pmf) - x.expected) < 1e-7, `${sum(x.pmf)} ${mean(x.pmf)} ${x.expected}`);
    assert.ok(x.pmf.every((p) => p >= 0) && x.interval95[0] <= x.interval80[0] && x.interval80[1] <= x.interval95[1]);
  }
  for (const s of [f.home, f.away]) assert.ok(Math.abs(s.players.reduce((a, p) => a + p.expected, 0) + s.substitutes - s.team.expected) < 1e-9);
});

test('another eleven moves its own team and the match total, never the opponent', () => {
  const c = parity[0], { teams, lineups } = of(c), base = forecastJoint(run, c.competition, teams, lineups);
  const xi = structuredClone(lineups); xi.home.starters[10].playerId = 999_999_999;
  const other = forecastJoint(run, c.competition, teams, xi);
  assert.notEqual(other.home.total, base.home.total);
  assert.deepEqual(other.away, base.away);
  assert.ok(Math.abs(other.total.expected - other.home.total - other.away.total) < 1e-12);
});

test('a forecast is repeated exactly from the small file and the stored inputs, also after a trip through JSON', () => {
  const c = parity[1], { teams, lineups } = of(c), kept = JSON.parse(JSON.stringify(forecastJoint(run, c.competition, teams, lineups)));
  assert.deepEqual(JSON.parse(JSON.stringify(forecastFrom(JSON.parse(run.text), kept.inputs, teams, lineups))), kept);
});

test('teams and leagues outside the training are refused', () => {
  const [league, g] = Object.entries(run.run.leagues)[0], a = g.teams[0], b = g.teams[1];
  for (const q of [[999, a, b], [Number(league), a, 999_999], [Number(league), 999_999, b], [Number(league), a, a]]) assert.throws(() => jointInputs(run, q[0], q[1], q[2]), JointNotCovered);
});

test('a damaged file is reported and not offered', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'joint-')), name = `${run.run.version}-${run.runId.slice(0, 12)}`;
  try {
    const bad = Buffer.from(run.numbers); bad[1000] ^= 1;
    fs.writeFileSync(path.join(tmp, `${name}.json`), run.text); fs.writeFileSync(path.join(tmp, `${name}.f64`), bad);
    assert.deepEqual(loadJointRuns(pathToFileURL(`${tmp}/`)), { runs: [], broken: [{ file: `${name}.json`, error: 'the numbers file is not the one of this run' }] });
  } finally { fs.rmSync(tmp, { recursive: true }); }
});

// C4 and P0-P3 as they were in main (11d519e) before C5.0 was added: code, runs and control forecasts.
test('C4, P0-P3 and their files are unchanged', () => {
  const root = new URL('../', import.meta.url), files = ['src/vortex.ts', 'src/matchup.ts', 'src/index.ts', 'src/vortex-player.ts', 'src/formations.ts', 'src/matchup-model.json', 'vortex/parity.json', 'vortex-player/parity.json',
    ...['vortex/runs', 'vortex-player/runs'].flatMap((d) => fs.readdirSync(new URL(`${d}/`, root)).sort().map((f) => `${d}/${f}`))];
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(`${f}\n${fs.readFileSync(new URL(f, root), 'utf8').replace(/\r\n/g, '\n')}\n`);
  assert.equal(h.digest('hex'), '397917d5929e6c71cf7d1306d344f2707f3f6b8e00cf350110b02cd346faf7a3');
});
