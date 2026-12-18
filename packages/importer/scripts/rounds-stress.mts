// Stress test of round derivation: random reschedules of synthetic double round robins; counts wrong rounds.
//   node --import tsx packages/importer/scripts/rounds-stress.mts
import { deriveRounds } from '../src/whoscored/rounds.ts';
import type { CalendarFixture } from '../src/whoscored/rounds.ts';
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

let seed = 99; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
for (const maxMoves of [3, 8, 15]) {
  let wrong = 0, derived = 0, total = 0, trials = 4000;
  for (let trial = 0; trial < trials; trial++) {
    const n = rnd() < 0.5 ? 18 : 20, s = season(n);
    const tr = (id: number) => Math.floor((id - 1000) / (n / 2)) + 1;
    const moves = 1 + Math.floor(rnd() * maxMoves);
    for (let k = 0; k < moves; k++) { const f = s[Math.floor(rnd() * s.length)]; f.startTimeUtc = new Date(Date.parse(f.startTimeUtc) + (rnd() < 0.8 ? 1 : -1) * Math.floor(1 + rnd() * 60) * 86400000).toISOString(); }
    const r = deriveRounds(s, Date.UTC(2026, 0, 1));
    for (const [id, x] of r) { total++; if (x.round !== null) { derived++; if (x.round !== tr(id)) wrong++; } }
  }
  console.log(`moves 1..${maxMoves}: trials ${trials}, wrong rounds ${wrong}, derived ${(100 * derived / total).toFixed(1)}% of fixtures`);
}