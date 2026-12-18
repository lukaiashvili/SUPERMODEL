// Integration test of calendar ingest + round derivation against a THROW-AWAY database.
//   DATABASE_URL=<temp db> node --import tsx packages/importer/scripts/calendar-test.mts [match-capture.json]
// Refuses to run unless the database name contains "test". Uses a synthetic 20-team calendar split into
// months the way WhoScored serves it; the optional capture file (a real WhoScored match payload) is used
// to check that an imported match takes its round from the calendar.
import fs from 'node:fs';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '../src/calendar.ts';
import { ingestRaw, claimJob, processJob } from '../src/pipeline.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const pool = getPool();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + JSON.stringify(detail)}`); if (!ok) failures++; };

// Synthetic double round robin, 20 teams, rounds a week apart from 2026-08-15 (circle method).
const STAGE = 99001, captureFile = process.argv[2];
const capture = captureFile ? JSON.parse(fs.readFileSync(captureFile, 'utf8')) : null;
const realId = capture ? Number((capture.payload ?? capture).matchId) : null;
const realHome = capture ? Number((capture.payload ?? capture).matchCentreData.home.teamId) : null;
const realAway = capture ? Number((capture.payload ?? capture).matchCentreData.away.teamId) : null;
const teams = Array.from({ length: 20 }, (_, i) => 500 + i);
if (realHome && realAway) { teams[0] = realHome; teams[19] = realAway; }
const fixtures: { id: number; stageId: number; status: number; startTimeUtc: string; elapsed: string; homeTeamId: number; awayTeamId: number }[] = [];
const rot = teams.slice(1);
let id = 7_000_000;
let realRound: number | null = null;
for (let r = 0; r < 38; r++) {
  const ring = [teams[0], ...rot];
  for (let i = 0; i < 10; i++) {
    let h = ring[i], a = ring[19 - i];
    if (r >= 19) [h, a] = [a, h];
    const when = new Date(Date.UTC(2026, 7, 15 + r * 7 + (i % 3), 14));
    const played = when.getTime() < Date.now();
    const isReal = !!realId && r < 19 && ((h === realHome && a === realAway) || (h === realAway && a === realHome));
    if (isReal) { realRound = r + 1; [h, a] = [realHome!, realAway!]; }
    fixtures.push({ id: isReal ? realId! : id++, stageId: STAGE, status: played ? 6 : 1, startTimeUtc: when.toISOString(), elapsed: played ? 'FT' : '', homeTeamId: h, awayTeamId: a });
  }
  if (r !== 18) rot.unshift(rot.pop()!);
}
const byMonth = new Map<string, typeof fixtures>();
for (const f of fixtures) { const m = f.startTimeUtc.slice(0, 7).replace('-', ''); byMonth.set(m, [...(byMonth.get(m) ?? []), f]); }
const payload = (ms: typeof fixtures, region = 252, tournament = 2) => ({ tournaments: [{ tournamentId: tournament, regionId: region, stageId: STAGE, seasonId: 1, seasonName: '2026/2027', matches: ms }] });

const months = [...byMonth.keys()].sort();
let last: Awaited<ReturnType<typeof ingestCalendar>> | null = null;
for (const [i, m] of months.entries()) {
  last = await ingestCalendar({ stageId: STAGE, month: m, payload: payload(byMonth.get(m)!) as never, captureMethod: 'test' });
  if (i === 0) check('partial calendar: every round NULL (calendar_incomplete)', Object.keys(last.roundsByReason).join() === 'calendar_incomplete', last.roundsByReason);
}
check('full calendar complete (20 teams, 380 fixtures)', last!.calendar.complete && last!.calendar.fixtures === 380, last!.calendar);
check('every fixture derived', last!.roundsByReason.derived === 380, last!.roundsByReason);
const perRound = (await pool.query(`SELECT round, count(*)::int n FROM season_fixtures WHERE stage_source_id=$1 GROUP BY 1 ORDER BY 1`, [STAGE])).rows;
check('38 rounds x 10 matches', perRound.length === 38 && perRound.every((r) => r.n === 10));

const again = await ingestCalendar({ stageId: STAGE, month: months[3], payload: payload(byMonth.get(months[3])!) as never, captureMethod: 'test' });
const rawCount = (await pool.query(`SELECT count(*)::int n FROM raw_calendar_data WHERE stage_source_id=$1`, [STAGE])).rows[0].n;
check('re-capturing a month is idempotent (no new raw row)', again.duplicatePayload && rawCount === months.length, { rawCount });

let rejected = false;
try { await ingestCalendar({ stageId: STAGE, month: months[0], payload: payload(byMonth.get(months[0])!, 155, 13) as never, captureMethod: 'test' }); } catch { rejected = true; }
check('calendar of a non-target league is rejected', rejected);

let appendOnly = false;
try { await pool.query(`DELETE FROM raw_calendar_data WHERE stage_source_id=$1`, [STAGE]); } catch (e) { appendOnly = /append-only/.test((e as Error).message); }
check('raw calendar data is append-only', appendOnly);

// Postpone a round-10 match: it and later matches of both teams become NULL; others keep their round.
const r10 = fixtures.find((f) => f.startTimeUtc.startsWith('2026-10-17'))!;
r10.elapsed = 'Post';
const m10 = r10.startTimeUtc.slice(0, 7).replace('-', '');
const post = await ingestCalendar({ stageId: STAGE, month: m10, payload: payload(byMonth.get(m10)!) as never, captureMethod: 'test' });
const pr = (await pool.query(`SELECT round, round_reason FROM season_fixtures WHERE source_match_id=$1`, [r10.id])).rows[0];
check('postponed match: round NULL with reason', pr.round === null && pr.round_reason === 'postponed_or_cancelled', pr);
check('others keep derived rounds', (post.roundsByReason.derived ?? 0) > 300, post.roundsByReason);

if (capture && realId) {
  const { jobId } = await ingestRaw({ payload: capture.payload ?? capture, meta: capture.meta ?? null, captureMethod: 'file', requestedBy: 'calendar-test' });
  await claimJob(jobId, 'test');
  const res = await processJob(jobId);
  const m = (await pool.query(`SELECT round, round_reason FROM matches WHERE source_id=$1`, [realId])).rows[0];
  const chk = 'checks' in res ? (res.checks as { check_key: string; message: string }[]).find((c) => c.check_key === 'round') : undefined;
  check('imported match takes its round from the calendar', m.round === String(realRound) && m.round_reason === 'derived', { ...m, check: chk?.message });
}
await closePool();
console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
