import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveRounds, calendarCompleteness, type CalendarFixture } from '../src/whoscored/rounds.ts';

/** Circle-method double round robin for n teams, one round per week, matches of a round on consecutive days. */
function season(n: number): CalendarFixture[] {
  const teams = Array.from({ length: n }, (_, i) => i + 1);
  const out: CalendarFixture[] = [];
  let id = 1000;
  const rot = teams.slice(1);
  for (let r = 0; r < 2 * (n - 1); r++) {
    const ring = [teams[0], ...rot];
    for (let i = 0; i < n / 2; i++) {
      let h = ring[i], a = ring[n - 1 - i];
      if (r >= n - 1) [h, a] = [a, h];
      const day = new Date(Date.UTC(2026, 7, 1 + r * 7 + (i % 3), 15));
      out.push({ sourceMatchId: id++, homeTeamId: h, awayTeamId: a, startTimeUtc: day.toISOString(), elapsed: 'FT' });
    }
    if (r !== n - 2) rot.unshift(rot.pop()!);
  }
  return out;
}

test('complete calendar: every match gets its round', () => {
  const s = season(20);
  assert.equal(calendarCompleteness(s).complete, true);
  const r = deriveRounds(s);
  const rounds = [...r.values()];
  assert.ok(rounds.every((x) => x.reason === 'derived'));
  for (let k = 1; k <= 38; k++) assert.equal(rounds.filter((x) => x.round === k).length, 10);
  assert.equal(r.get(1000)!.round, 1);
});

test('missing months: calendar incomplete, every round NULL', () => {
  const s = season(20).slice(0, 150);
  const r = deriveRounds(s);
  assert.ok([...r.values()].every((x) => x.round === null && x.reason === 'calendar_incomplete'));
});

test('postponed match: NULL, and both teams stop getting rounds; others unaffected', () => {
  const s = season(20);
  const target = s.find((f) => Date.parse(f.startTimeUtc) > Date.UTC(2026, 7, 15) && Date.parse(f.startTimeUtc) < Date.UTC(2026, 7, 22))!; // a round-3 match
  target.elapsed = 'Post';
  const r = deriveRounds(s);
  assert.equal(r.get(target.sourceMatchId)!.round, null);
  assert.equal(r.get(target.sourceMatchId)!.reason, 'postponed_or_cancelled');
  const later = s.filter((f) => f.sourceMatchId !== target.sourceMatchId && Date.parse(f.startTimeUtc) > Date.parse(target.startTimeUtc));
  for (const f of later) {
    const x = r.get(f.sourceMatchId)!;
    const touches = [f.homeTeamId, f.awayTeamId].some((t) => t === target.homeTeamId || t === target.awayTeamId);
    if (touches) assert.equal(x.round, null);
  }
  const untouched = later.filter((f) => ![f.homeTeamId, f.awayTeamId].some((t) => t === target.homeTeamId || t === target.awayTeamId));
  assert.ok(untouched.length > 0 && untouched.every((f) => r.get(f.sourceMatchId)!.round !== null));
});

test('rescheduled match played weeks later: never gets a wrong round', () => {
  const s = season(20);
  const target = s.find((f) => f.homeTeamId !== 1 && Date.parse(f.startTimeUtc) > Date.UTC(2026, 7, 15) && Date.parse(f.startTimeUtc) < Date.UTC(2026, 7, 22))!; // real round 3
  target.startTimeUtc = new Date(Date.UTC(2026, 8, 9, 19)).toISOString(); // moved to a midweek after round 6
  const r = deriveRounds(s);
  const x = r.get(target.sourceMatchId)!;
  assert.notEqual(x.round, 6);
  assert.equal(x.round, null);
  // Rounds 1 and 2 of those teams are still correct.
  const early = s.filter((f) => Date.parse(f.startTimeUtc) < Date.UTC(2026, 7, 15));
  assert.ok(early.every((f) => r.get(f.sourceMatchId)!.round !== null));
});

test('round never holds a team twice', () => {
  const r = deriveRounds(season(18));
  const byRound = new Map<number, number[]>();
  for (const [, v] of r) if (v.round !== null) byRound.set(v.round, [...(byRound.get(v.round) ?? []), 1]);
  for (const [, v] of byRound) assert.ok(v.length <= 9);
});

test('kickoff long past but not finished: treated as postponed', () => {
  const s = season(20);
  for (const f of s) if (Date.parse(f.startTimeUtc) > Date.UTC(2026, 9, 1)) f.elapsed = ''; // not played yet
  const stale = s.find((f) => Date.parse(f.startTimeUtc) < Date.UTC(2026, 7, 10))!;
  stale.elapsed = '';
  const r = deriveRounds(s, Date.UTC(2026, 8, 20));
  assert.equal(r.get(stale.sourceMatchId)!.reason, 'postponed_or_cancelled');
  // Future fixtures (not yet due) still get their calendar round when nothing disturbed their teams.
  const fut = s.find((f) => Date.parse(f.startTimeUtc) > Date.UTC(2026, 9, 1) && ![f.homeTeamId, f.awayTeamId].some((t) => t === stale.homeTeamId || t === stale.awayTeamId))!;
  assert.notEqual(r.get(fut.sourceMatchId)!.round, null);
});

/** True round of a generated fixture (ids are handed out round by round, n/2 per round). */
const trueRound = (id: number, n: number) => Math.floor((id - 1000) / (n / 2)) + 1;
const wrongRounds = (r: Map<number, { round: number | null }>, n: number) => [...r].filter(([id, x]) => x.round !== null && x.round !== trueRound(id, n));

test('rescheduled match: teams are back in sequence after the make-up game', () => {
  const s = season(20);
  const target = s.find((f) => trueRound(f.sourceMatchId, 20) === 3 && f.homeTeamId !== 1)!;
  target.startTimeUtc = new Date(Date.UTC(2026, 8, 23, 19)).toISOString(); // midweek between rounds 6 and 7
  const r = deriveRounds(s);
  assert.deepEqual(wrongRounds(r, 20), []);
  assert.equal(r.get(target.sourceMatchId)!.round, null);
  const later = s.filter((f) => trueRound(f.sourceMatchId, 20) >= 10 && [f.homeTeamId, f.awayTeamId].includes(target.homeTeamId));
  assert.ok(later.every((f) => r.get(f.sourceMatchId)!.round === trueRound(f.sourceMatchId, 20)));
});

test('two matches of one round moved later, shifted teams meet next round: no wrong round', () => {
  const n = 20, s = season(n);
  // Find a round-4 match C-D whose two teams' round-3 matches can both be moved (they are different matches).
  const r3 = s.filter((f) => trueRound(f.sourceMatchId, n) === 3);
  const r4 = s.filter((f) => trueRound(f.sourceMatchId, n) === 4);
  const cd = r4.find((m) => { const a = r3.find((x) => [x.homeTeamId, x.awayTeamId].includes(m.homeTeamId))!; const b = r3.find((x) => [x.homeTeamId, x.awayTeamId].includes(m.awayTeamId))!; return a !== b; })!;
  for (const t of [cd.homeTeamId, cd.awayTeamId]) {
    const m = r3.find((x) => [x.homeTeamId, x.awayTeamId].includes(t))!;
    m.startTimeUtc = new Date(Date.UTC(2026, 10, 25, 19)).toISOString(); // moved two months later, not flagged as postponed
  }
  const r = deriveRounds(s);
  assert.deepEqual(wrongRounds(r, n), []);
  assert.equal(r.get(cd.sourceMatchId)!.round, null);
  const derived = [...r.values()].filter((x) => x.round !== null).length;
  assert.ok(derived >= 200, `only ${derived} derived`);
});

test('no wrong round under many random reschedules', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let trial = 0; trial < Number(process.env.TRIALS ?? 200); trial++) {
    const n = rnd() < 0.5 ? 18 : 20, s = season(n);
    const moves = 1 + Math.floor(rnd() * 6);
    for (let k = 0; k < moves; k++) {
      const f = s[Math.floor(rnd() * s.length)];
      f.startTimeUtc = new Date(Date.parse(f.startTimeUtc) + (rnd() < 0.8 ? 1 : -1) * Math.floor(1 + rnd() * 60) * 86400000).toISOString();
    }
    const r = deriveRounds(s, Date.UTC(2026, 0, 1));
    assert.deepEqual(wrongRounds(r, n), [], `trial ${trial}`);
  }
});
