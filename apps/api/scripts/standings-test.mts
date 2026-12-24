// The standings page's API on a THROW-AWAY, migrated, otherwise empty database. Clubs and results are made up.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/standings-test.mts
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.STANDINGS_TEST_PORT ?? 4066);
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: 'standings-test-only-token', LOG_LEVEL: 'silent' });
await import('../src/server.ts');

const db = getPool();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 600)}`); if (!ok) failures++; };
const get = async (query: string) => { const r = await fetch(`http://127.0.0.1:${PORT}/api/standings${query}`); return { status: r.status, body: (await r.json()) as any }; };
const points = (b: any) => Object.fromEntries(b.rows.map((r: any) => [r.team, r.points]));

check('no calendar yet: 404', (await get('?league=4')).status === 404);
check('unknown league: 404', (await get('?league=9')).status === 404);
check('bad moment: 400', (await get('?league=4&at=yesterday')).status === 400);

const HOUR = 3_600_000, now = Date.now(), iso = (h: number) => new Date(now + h * HOUR).toISOString();
const fx = (id: number, home: number, away: number, h: number, score: [number, number] | null, elapsed = score ? 'FT' : '') => ({ id, stageId: 9, status: score ? 6 : 1, startTimeUtc: iso(h), elapsed,
  homeTeamId: home, homeTeamName: `Calendar ${home}`, awayTeamId: away, awayTeamName: `Calendar ${away}`, homeScore: score?.[0] ?? null, awayScore: score?.[1] ?? null });
const publish = (matches: unknown[], seasonId = 77, stageId = 9) => ingestCalendar({ stageId, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: 4, regionId: 206, stageId, seasonId, seasonName: `season ${seasonId}`, matches }] } as never });
const comp = (await db.query(`INSERT INTO competitions (source_id, region_source_id, name) VALUES (4, 206, 'LaLiga') RETURNING id`)).rows[0].id;
const team = async (n: number) => (await db.query('INSERT INTO teams (source_id, name) VALUES ($1, $2) RETURNING id', [n, `Club ${n}`])).rows[0].id;
const t1 = await team(1), t2 = await team(2);
const imported = (id: number, h: number, hg: number, ag: number) => db.query(`INSERT INTO matches (source_id, competition_id, home_team_id, away_team_id, kickoff_at, home_score, away_score, status) VALUES ($1,$2,$3,$4,$5,$6,$7,'finished')`, [id, comp, t1, t2, iso(h), hg, ag]);

await publish([fx(1, 1, 2, -200, [2, 0]), fx(2, 3, 1, -100, [1, 1]), fx(3, 2, 3, -50, null), fx(4, 3, 2, -1, null, '55'), fx(5, 2, 1, 48, null), fx(6, 1, 3, -30, null, 'Post')]);
let r = (await get('?league=4')).body;
check('points from the calendar', r.rows[0].team === 'Club 1' && r.rows[0].points === 4 && points(r)['Calendar 3'] === 1 && points(r)['Club 2'] === 0, points(r));
check('a match without a result is reported, never guessed', !r.complete && r.gaps.length === 2 && r.gaps.some((g: any) => g.sourceMatchId === 3 && g.why === 'no_result') && r.gaps.some((g: any) => g.sourceMatchId === 6 && g.why === 'postponed'), r.gaps);
check('a match being played and a future one are not gaps', !r.gaps.some((g: any) => [4, 5].includes(g.sourceMatchId)));

r = (await get(`?league=4&at=${iso(-150)}`)).body;
check('the table of an earlier moment', r.results === 1 && points(r)['Club 1'] === 3 && r.complete, r);
r = (await get('?beforeMatch=2')).body;
check('before a match: without the match itself', r.results === 1 && points(r)['Club 1'] === 3 && r.at === iso(-100), r.at);
check('before an unknown match: 404', (await get('?beforeMatch=999')).status === 404);

await imported(3, -50, 0, 4);
r = (await get('?league=4')).body;
check('an imported match fills in an older calendar', r.complete && points(r)['Calendar 3'] === 4, [points(r), r.gaps]);
await imported(1, -200, 2, 1);
r = (await get('?league=4')).body;
check('two different results: neither counts, and it is said', !r.complete && r.gaps.some((g: any) => g.sourceMatchId === 1 && g.why === 'sources_differ') && points(r)['Club 1'] === 1, [points(r), r.gaps]);

await publish([{ ...fx(11, 1, 2, -9000, [0, 1]), stageId: 8 }], 70, 8);
await publish([{ ...fx(12, 1, 2, 5000, null), stageId: 10 }], 80, 10);
check('seasons: the one under way', (await get('?league=4')).body.season.id === 77);
check('seasons: an earlier moment', (await get(`?league=4&at=${iso(-8000)}`)).body.season.id === 70);
check('seasons: a match keeps its own', (await get('?beforeMatch=12')).body.season.id === 80);

await closePool();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
