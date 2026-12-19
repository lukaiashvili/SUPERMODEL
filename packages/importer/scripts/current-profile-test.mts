// Current profile vs history: importing a past season must not turn a player's current club, age or name back.
//   DATABASE_URL=<temp db> node --import tsx packages/importer/scripts/current-profile-test.mts
// Uses made-up minimal matches only. Refuses to run unless the database name contains "test".
import { getPool, closePool } from '@fa/db';
import { ingestRaw, queueReprocess, claimJob, processJob } from '../src/pipeline.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const pool = getPool();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + JSON.stringify(detail)}`); if (!ok) failures++; };

type P = { id: number; name: string; age: number; height?: number };
type T = { id: number; name: string; star: P };
const ARSENAL = 13, BRENTFORD = 189, CITY = 167, SPURS = 30, EVERTON = 31, FOREST = 174;
const RAYA = 276366, MARMOUSH = 394749, OLDTIMER = 700001, NEWCOMER = 700002;
const SEASON: Record<string, number> = { '2024/2025': 10316, '2025/2026': 10743, '2026/2027': 11141 };

function match(id: number, start: string, season: string, home: T, away: T) {
  const side = (t: T) => ({
    teamId: t.id, name: t.name, countryName: 'England', averageAge: 27,
    stats: { passesTotal: { '1': 5 }, passesAccurate: { '1': 4 } }, formations: [],
    players: [t.star, ...Array.from({ length: 10 }, (_, i) => ({ id: t.id * 1000 + i, name: `Squad ${t.id}-${i}`, age: 25 } as P))].map((p, i) => ({
      playerId: p.id, name: p.name, age: p.age, height: p.height ?? 185, weight: 80, shirtNo: i + 1, position: i ? 'DC' : 'GK', isFirstEleven: true, stats: { passesTotal: { '1': 1 } } })),
  });
  const [a, b] = season.split('/');
  return {
    payload: { matchId: id, matchCentreData: { startTime: start, elapsed: 'FT', ftScore: '0 : 0', htScore: '0 : 0', score: '0 : 0', maxMinute: 90, expandedMaxMinute: 94, events: [], home: side(home), away: side(away) } },
    meta: { url: `https://www.whoscored.com/matches/${id}/live`, breadcrumb: [{ text: `Premier League - ${a}/${b}`, href: `/Regions/252/Tournaments/2/Seasons/${SEASON[season]}/england-premier-league` }] },
  };
}
async function run(jobId: number) { await claimJob(jobId, 'test'); const r = await processJob(jobId); if (!('checks' in r)) throw new Error(`not stored: ${'error' in r ? r.error : r.status}`); return r; }
const store = async (m: ReturnType<typeof match>) => run((await ingestRaw({ payload: m.payload as never, meta: m.meta as never, captureMethod: 'test' })).jobId);
const profile = async (id: number) => (await pool.query(`SELECT p.name, p.last_known_age AS age, p.height_cm AS height, t.name AS club FROM players p LEFT JOIN teams t ON t.id = p.last_team_id WHERE p.source_id = $1`, [id])).rows[0];
const history = async (id: number) => (await pool.query(`SELECT s.name AS season, t.source_id AS club, l.age, (SELECT count(*) FROM player_match_stats x WHERE x.match_id = l.match_id AND x.player_id = l.player_id AND x.team_id = l.team_id)::int AS stats
  FROM match_lineups l JOIN matches m ON m.id = l.match_id JOIN seasons s ON s.id = m.season_id JOIN teams t ON t.id = l.team_id JOIN players p ON p.id = l.player_id WHERE p.source_id = $1 ORDER BY m.kickoff_at`, [id])).rows;
const snapshot = async (season: string) => (await pool.query(`SELECT md5(string_agg(h, ',' ORDER BY h)) AS h FROM (
    SELECT md5(l::text) AS h FROM match_lineups l JOIN matches m ON m.id = l.match_id JOIN seasons s ON s.id = m.season_id WHERE s.name = $1
    UNION ALL SELECT md5(x::text) FROM player_match_stats x JOIN matches m ON m.id = x.match_id JOIN seasons s ON s.id = m.season_id WHERE s.name = $1
    UNION ALL SELECT md5((to_jsonb(m) - 'updated_at' - 'last_imported_at')::text) FROM matches m JOIN seasons s ON s.id = m.season_id WHERE s.name = $1) y`, [season])).rows[0].h;
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const squad = (id: number, name: string): T => ({ id, name, star: { id: id * 1000 + 99, name: `Keeper ${id}`, age: 30 } });

// Current season first, as in production: Raya at Arsenal (31); Marmoush at City in August, at Spurs from 29 August.
await store(match(900001, '2026-08-21T20:00:00', '2026/2027', { id: ARSENAL, name: 'Arsenal', star: { id: RAYA, name: 'David Raya', age: 31, height: 183 } }, squad(EVERTON, 'Everton')));
await store(match(900002, '2026-08-23T16:30:00', '2026/2027', { id: CITY, name: 'Man City', star: { id: MARMOUSH, name: 'Omar Marmoush', age: 27 } }, squad(FOREST, 'Nottingham Forest')));
await store(match(900003, '2026-08-29T15:00:00', '2026/2027', { id: SPURS, name: 'Tottenham', star: { id: MARMOUSH, name: 'Omar Marmoush', age: 27 } }, squad(FOREST, 'Nottingham Forest')));
const raya = await profile(RAYA), marmoush = await profile(MARMOUSH), before = await snapshot('2026/2027');
check('setup: current profiles come from the newest match', raya.club === 'Arsenal' && raya.age === 31 && marmoush.club === 'Tottenham', { raya, marmoush });

// 1. The David Raya case: a past-season match with another club, a younger age and another spelling.
const old1 = match(800001, '2024-08-18T14:00:00', '2024/2025', { id: BRENTFORD, name: 'Brentford', star: { id: RAYA, name: 'D. Raya Martín', age: 29, height: 180 } }, { ...squad(EVERTON, 'Everton FC (old name)') });
const r1 = await store(old1);
check('Raya: an older match leaves name, age, height and club as they are', eq(await profile(RAYA), raya), await profile(RAYA));
check('Raya: each match keeps its own club, age and statistics', eq((await history(RAYA)).map((h) => [h.season, h.club, h.age, h.stats]), [['2024/2025', BRENTFORD, 29, 1], ['2026/2027', ARSENAL, 31, 1]]), await history(RAYA));
check('team name is not turned back by an older match', (await pool.query('SELECT name FROM teams WHERE source_id=$1', [EVERTON])).rows[0].name === 'Everton');
const fid = r1.checks.find((c) => c.check_key === 'source_fidelity');
check('audit accepts the earlier spelling and reports it', fid?.status === 'collected' && /spelled differently/.test(JSON.stringify(fid.details)), fid?.status);
check('one player row, not two', (await pool.query('SELECT count(*)::int AS n FROM players WHERE source_id=$1', [RAYA])).rows[0].n === 1);

// 2. Same older match again, and reprocessed: nothing changes.
await store(old1); await run(await queueReprocess(800001, 'test'));
check('repeat import: profile unchanged, no duplicate match or lineup', eq(await profile(RAYA), raya) && (await history(RAYA)).length === 2);

// 3. Mid-season transfer: reprocessing the August match must not move Marmoush back to City.
await run(await queueReprocess(900002, 'test'));
check('Marmoush: reprocessing an earlier round keeps the new club', eq(await profile(MARMOUSH), marmoush), await profile(MARMOUSH));

// 4. A player seen only in past seasons: the newest past season wins, whatever the import order.
await store(match(800003, '2026-05-10T15:00:00', '2025/2026', { id: SPURS, name: 'Tottenham', star: { id: OLDTIMER, name: 'Old Timer', age: 35 } }, squad(BRENTFORD, 'Brentford')));
await store(match(800002, '2025-05-10T15:00:00', '2024/2025', { id: CITY, name: 'Man City', star: { id: OLDTIMER, name: 'Old Timer', age: 34 } }, squad(BRENTFORD, 'Brentford')));
const ot = await profile(OLDTIMER);
check('past-only player: 2025/26 club and age, although 2024/25 was imported last', ot.club === 'Tottenham' && ot.age === 35, ot);

// 5. Newer matches still update the profile; a new player is created normally.
await store(match(900004, '2026-12-19T15:00:00', '2026/2027', { id: EVERTON, name: 'Everton', star: { id: RAYA, name: 'David Raya', age: 32 } }, { id: SPURS, name: 'Tottenham', star: { id: NEWCOMER, name: 'New Comer', age: 18 } }));
const moved = await profile(RAYA), nc = await profile(NEWCOMER);
check('a newer match does update club and age', moved.club === 'Everton' && moved.age === 32, moved);
check('new player gets a profile', nc?.club === 'Tottenham' && nc.age === 18, nc);

// 6. A match without a kickoff time cannot be dated, so it never replaces an existing profile.
const undated = match(800004, '', '2024/2025', { id: BRENTFORD, name: 'Brentford', star: { id: RAYA, name: 'David Raya', age: 28 } }, squad(FOREST, 'Nottingham Forest'));
await store(undated);
check('undated match leaves the profile alone', eq(await profile(RAYA), moved), await profile(RAYA));

// 7. Rows of the current season are identical to before the historical imports (match 900004 is the only addition).
await pool.query('DELETE FROM matches WHERE source_id = 900004');
check('2026/27 matches, lineups and player statistics identical', (await snapshot('2026/2027')) === before);

console.log(failures ? `${failures} FAILED` : 'ALL PASS');
await closePool();
process.exit(failures ? 1 : 0);
