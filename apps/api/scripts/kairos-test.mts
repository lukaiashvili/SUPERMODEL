// The whole KAIROS loop over HTTP on a THROW-AWAY, migrated, otherwise empty database: learn, forecast, archive, new result, kick-off, score.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/kairos-test.mts
// Refuses to run unless the database name contains "test". Fixtures and results are synthetic; the models and the club ids are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { forecast, KAIROS_SIDES, learn, loadKairosModels } from '@fa/analytics/src/kairos.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.KAIROS_TEST_PORT ?? 4061);
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: 'kairos-test-only-token', LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const { archiveKairos, archiveKairosSoon } = await import('../src/kairos.ts');

const db = getPool(), { models } = loadKairosModels(), I = models.find((m) => m.file.generation === 'I')!;
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 600)}`); if (!ok) failures++; };
const get = async (path: string) => { const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`); return { status: r.status, body: (await r.json()) as any }; };
const rows = async (where = 'true') => (await db.query(`SELECT p.*, p.expected::float8 AS e FROM matchup_predictions p WHERE market = 'team_offsides' AND ${where} ORDER BY id`)).rows;
const content = async (where = 'true') => (await db.query(`SELECT count(*)::int AS n, md5(string_agg(p::text, ',' ORDER BY id)) AS h FROM matchup_predictions p WHERE ${where}`)).rows[0];
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b));
const refused = async (name: string, why: RegExp, sql: string) => { let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; } check(name, why.test(msg), msg); };

// ---- five leagues, real ids, made-up season
const DAY = 86_400_000, SEASON = '2026/2027', clubs: Record<number, number[]> = {}, teamId = new Map<number, number>(), seasonId: Record<number, number> = {}, compId: Record<number, number> = {};
for (const [key, { name }] of Object.entries(KNOWN_COMPETITIONS)) {
  const [region, t] = key.split('/').map(Number), old = I.file.leagues[String(t)];
  clubs[t] = [...(old?.clubs.filter((_, i) => old.lastSeason[i] === old.season).slice(0, 8) ?? Array.from({ length: 8 }, (_, i) => t * 10_000 + i)), t * 10_000 + 99];     // the last club is new and has never played
  compId[t] = (await db.query('INSERT INTO competitions (source_id, region_source_id, name) VALUES ($1,$2,$3) RETURNING id', [t, region, name])).rows[0].id;
  seasonId[t] = (await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,$3) RETURNING id', [compId[t], SEASON, t])).rows[0].id;
  for (const c of clubs[t]) teamId.set(c, (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [c, `Club ${c}`])).rows[0].id);
}
await db.query(`INSERT INTO stat_definitions (stat_key, label, scope, aggregation) SELECT k, k, 'both', 'sum' FROM unnest(ARRAY['shotsTotal','foulsCommited','offsidesCaught']) k ON CONFLICT DO NOTHING`);
const calendar: Record<number, any[]> = Object.fromEntries(Object.keys(clubs).map((t) => [t, []]));
const publish = async (t: number) => ingestCalendar({ stageId: 99_000 + t, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: t, regionId: Number(Object.keys(KNOWN_COMPETITIONS).find((k) => k.endsWith(`/${t}`))!.split('/')[0]), stageId: 99_000 + t, seasonId: t, seasonName: SEASON, matches: calendar[t] }] } as never });
const fx = (t: number, id: number, h: number, a: number, start: number, more = {}) => calendar[t].push({ id, stageId: 99_000 + t, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: clubs[t][h], awayTeamId: clubs[t][a], ...more });
let eventId = 1;
/** Stores a finished match as the importer does: a side without offsides has NO stored value. `broken` leaves out one half's end, so nothing is proven. */
async function play(t: number, id: number, h: number, a: number, start: number, yh: number, ya: number, o: { broken?: boolean; storedHome?: number; manager?: string } = {}) {
  const T = [teamId.get(clubs[t][h])!, teamId.get(clubs[t][a])!];
  const m = (await db.query(`INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status, import_status, last_imported_at, home_manager, away_manager) VALUES ($1,$2,$3,$4,$5,$6,'finished','imported',clock_timestamp(),$7,$8) RETURNING id`,
    [id, compId[t], seasonId[t], T[0], T[1], new Date(start), o.manager ?? `Coach ${clubs[t][h]}`, `Coach ${clubs[t][a]}`])).rows[0].id;
  const ev = (team: number, type: string, period = 1, outcome = 'Successful') => db.query(`INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome) VALUES ($1,$2,$3,$4,$5,$6)`, [m, eventId++, team, type, period, outcome]);
  for (const [i, team] of T.entries()) {
    await ev(team, 'End', 1); if (!(o.broken && i)) await ev(team, 'End', 2);
    await ev(team, 'Foul', 1, 'Unsuccessful');
    const n = [yh, ya][i], stored = i === 0 && o.storedHome !== undefined ? o.storedHome : n;
    for (let k = 0; k < n; k++) { await ev(team, 'OffsidePass'); await ev(team, 'OffsideGiven', 1, 'Unsuccessful'); await ev(T[1 - i], 'OffsideProvoked'); }
    await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'shotsTotal',0),($1,$2,'foulsCommited',1)`, [m, team]);
    if (stored) await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'offsidesCaught',$3)`, [m, team, stored]);
  }
}
const now = Date.now(), soon = now + 45_000;
for (const t of Object.keys(clubs).map(Number)) {
  const b = t * 1000;
  for (let w = 0; w < 4; w++) for (let i = 0; i < 4; i++) {           // four earlier rounds
    const start = now - (35 - 7 * w) * DAY, h = i, a = 4 + ((i + w) % 4), id = b + 10 * w + i;
    fx(t, id, h, a, start, { elapsed: 'FT', homeScore: 0, awayScore: 0 }); await play(t, id, h, a, start, (i + w) % 3, (i * 2 + w) % 4);
  }
  fx(t, b + 101, 0, 1, now + 2 * DAY); fx(t, b + 102, 2, 3, now + 5 * DAY); fx(t, b + 103, 0, 2, now + 30 * DAY); fx(t, b + 104, 4, 8, now + 2 * DAY);
  await publish(t);
}
fx(2, 2105, 5, 6, soon); fx(2, 2106, 6, 7, now + 3 * DAY, { elapsed: 'Post' }); await publish(2);

// ---- the forecast on the site
const info = (await get('/kairos/models')).body;
check('both generations and their roles; KAIROS I is the champion', isDeepStrictEqual(info.models.map((m: any) => [m.name, m.role]), [['KAIROS I', 'champion'], ['KAIROS II', 'challenger']]));
check('every league learned its 16 matches', info.competitions.length === 5 && info.competitions.every((c: any) => c.learned === 16 && c.notProven === 0), info.competitions);
for (const { id: t, name } of info.competitions) {
  const { body: r } = await get(`/kairos/forecast?matchId=${t * 1000 + 101}`), s = r.models[0]?.sides;
  check(`${name}: right fixture, three complete outputs, both models`, r.status === 'available' && r.models.length === 2 && r.fixture.home_id === clubs[t][0] && r.fixture.away_id === clubs[t][1]
    && KAIROS_SIDES.every((k) => near(s[k].pmf.reduce((x: number, y: number) => x + y, 0), 1) && s[k].over.length >= 5 && s[k].over.every((o: any) => near(o.over + o.under, 1))) && near(s.total.expected, s.home.expected + s.away.expected), r);
}
const open = (await get('/kairos/fixtures?competitionId=2')).body.fixtures.map((f: any) => f.id).sort();
check('only open matches are offered', isDeepStrictEqual(open, [2101, 2102, 2103, 2104, 2105]), open);
const poor = (await get('/kairos/forecast?matchId=2104')).body;
check('a club without data: a clear reason and no number', poor.status === 'unavailable' && /Not enough data on Club 20099/.test(poor.reason) && poor.models.length === 0, poor);
check('unknown match and bad input', (await get('/kairos/forecast?matchId=999999')).status === 404 && (await get('/kairos/forecast?matchId=abc')).status === 400);
// The same numbers straight from the library: the page adds nothing to them.
const known = new Map([[2, (await db.query(`SELECT m.source_id AS id, m.kickoff_at, h.source_id AS home, a.source_id AS away, m.home_manager, m.away_manager,
  (SELECT count(*)::int FROM match_events e WHERE e.match_id = m.id AND e.type_name = 'OffsideGiven' AND e.team_id = m.home_team_id) AS yh, (SELECT count(*)::int FROM match_events e WHERE e.match_id = m.id AND e.type_name = 'OffsideProvoked' AND e.team_id = m.home_team_id) AS ya
  FROM matches m JOIN teams h ON h.id = m.home_team_id JOIN teams a ON a.id = m.away_team_id WHERE m.competition_id = $1`, [compId[2]])).rows.map((r) => ({ id: r.id, season: SEASON, kickoff: r.kickoff_at.toISOString(), home: r.home, away: r.away, homeManager: r.home_manager, awayManager: r.away_manager, yh: r.yh, ya: r.ya }))]]);
const direct = forecast(I.file.params, learn(I.file, known).get(2)!, { season: SEASON, kickoff: new Date(now + 2 * DAY), home: clubs[2][0], away: clubs[2][1] }), shown = (await get('/kairos/forecast?matchId=2101')).body.models[0];
check('offsides belong to the team caught (OffsideGiven of the team, OffsideProvoked of its opponent give the same forecast)', near(shown.sides.home.expected, direct.sides.home.expected) && near(shown.sides.away.expected, direct.sides.away.expected));

// ---- missing is not zero
const base = shown.sides.home.expected;
await play(2, 2801, 0, 5, now - 3 * DAY, 0, 0, { broken: true });
await play(2, 2802, 0, 6, now - 3 * DAY, 2, 1, { storedHome: 5 });
const after = (await get('/kairos/models')).body.competitions.find((c: any) => c.id === 2);
check('an incomplete event stream and a contradicting count are left out, not read as 0', after.learned === 16 && after.notProven === 2 && near((await get('/kairos/forecast?matchId=2101')).body.models[0].sides.home.expected, base), after);

// ---- archive
check('opening a page stores nothing', (await rows()).length === 0);
const [one, two] = await Promise.all([archiveKairos(), archiveKairos()]);
const expectN = (5 * 2 + 1) * 2 * 3;                                    // two matches a league within ten days, 2105 too, two models, three sides
check('all forecasts of the next ten days once, also with two runs in parallel', one.predictions + two.predictions === expectN && (await rows()).length === expectN, { one, two });
check('nothing beyond ten days, postponed, played or without data', (await rows(`source_match_id % 1000 NOT IN (101, 102, 105)`)).length === 0 && one.insufficientData.length === 5);
const arch = await rows(`source_match_id = 2101`), champ = arch.filter((r) => r.forecast.role === 'champion'), page = (await get('/kairos/forecast?matchId=2101')).body;
check('the archive holds the numbers of the page', KAIROS_SIDES.every((s) => { const r = champ.find((x) => x.side === s)!; return r.e === page.models[0].sides[s].expected && ['pmf', 'over', 'interval80', 'interval95'].every((k) => isDeepStrictEqual(r.forecast[k], page.models[0].sides[s][k])); }) && page.models.every((m: any) => m.archivedAt));
const stored = (await db.query(`SELECT m.* FROM matchup_models m WHERE sha256 = $1`, [champ[0].model_sha256])).rows[0];
check('version, data cutoff, time, kickoff and role are recorded', stored.version === 'kairos-I-1.0' && stored.params.data.matches === 16 && +stored.trained_until < +champ[0].predicted_at && Date.parse(champ[0].forecast.dataCutoff) <= +champ[0].predicted_at && +champ[0].kickoff_at > +champ[0].predicted_at && stored.code.includes('export function forecast'));
const again = forecast(stored.params.params, stored.params.state, { season: SEASON, kickoff: champ[0].kickoff_at, home: champ[0].home_team_source_id, away: champ[0].away_team_source_id });
check('the forecast can be repeated from the archive alone', KAIROS_SIDES.every((s) => again.sides[s].expected === champ.find((r) => r.side === s)!.e) && isDeepStrictEqual(again.joint, champ.find((r) => r.side === 'total')!.forecast.joint));
const before = await content(), upTo = (await db.query('SELECT max(id) AS id FROM matchup_predictions')).rows[0].id;
check('a second run without new results changes nothing', (await archiveKairos()).predictions === 0 && isDeepStrictEqual(await content(), before));

// ---- a new result: a new snapshot beside the old one, in its league only
await play(2, 2803, 0, 7, now - 2 * DAY, 9, 0);
archiveKairosSoon(50);
await new Promise((r) => setTimeout(r, 4000));
const snaps = (await rows(`source_match_id = 2101 AND side = 'home' AND forecast->>'generation' = 'I'`));
check('after an import the archive follows by itself and the forecast has moved with the result', snaps.length === 2 && snaps[1].e > snaps[0].e, snaps.map((r) => r.e));
check('other leagues keep their snapshot', (await rows(`source_match_id = 4101`)).length === 6);
check('the earlier snapshots are untouched', isDeepStrictEqual(await content(`id <= ${upTo}`), before) && snaps[0].e === champ.find((r) => r.side === 'home')!.e);

// ---- kick-off, result, score
const pre = await rows('source_match_id = 2105');
await new Promise((r) => setTimeout(r, Math.max(0, soon - Date.now()) + 300));
await archiveKairos();
check('after kickoff nothing is added', (await rows('source_match_id = 2105')).length === pre.length && pre.length === 12, pre.length);
await refused('the database refuses a late forecast', /has started/, `INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast) SELECT source_match_id, home_team_source_id, away_team_source_id, model_sha256, 'team_offsides_late', side, model_status, expected, forecast FROM matchup_predictions WHERE id = ${pre[0].id}`);
await play(2, 2105, 5, 6, soon, 3, 1);
const closed = (await get('/kairos/forecast?matchId=2105')).body, record = (await get('/kairos/record')).body;
check('a played match shows the archived forecasts and the result, and no new forecast', closed.status === 'closed' && closed.models.length === 0 && closed.archived.length === 4 && isDeepStrictEqual(closed.actual, { home: 3, away: 1, total: 4 }), closed.status);
check('its own result did not touch its forecast', isDeepStrictEqual(await rows('source_match_id = 2105'), pre));
check('both models are scored on the same matches, with the last snapshot before kickoff', record.scored === 1 && record.scores.length === 2 && record.scores.every((s: any) => s.total.n === 1) && record.matches.find((m: any) => m.id === 2105).expected.I.home === pre.filter((r) => r.side === 'home' && r.forecast.generation === 'I').at(-1)!.e, record.scores);
for (const sql of ['UPDATE matchup_predictions SET expected = 0', 'DELETE FROM matchup_predictions', 'TRUNCATE matchup_predictions', `UPDATE matchup_models SET version = 'z'`]) await refused(`refused: ${sql}`, /append-only/, sql);

// ---- the page itself, rendered from the server's answers
const show = await (await import('./kairos-page.mts')).pageRenderer(`http://127.0.0.1:${PORT}`);
const live = (await get('/kairos/forecast?matchId=2101')).body, best = live.models.find((m: any) => m.role === 'champion'), livePage = await show('?tab=kairos&league=2&match=2101');
check('page: the chosen fixture, after a loading state', !livePage.first.includes('data-side=') && livePage.text.includes(`${live.fixture.home} – ${live.fixture.away}`) && livePage.asked.includes('kairos-forecast'), livePage.asked);
check('page: expected value and every line of home, away and total, from the champion', KAIROS_SIDES.every((s) => {
  const part = livePage.html.split(`data-side="${s}"`)[1]?.split('</table>')[0] ?? '', x = best.sides[s];
  return part.includes(`${x.expected.toFixed(2)} offsides`) && x.over.every((o: any) => part.includes(`<td>${o.line}</td>`) && (o.over < 0.001 || o.over > 0.999 || part.includes(`${(o.over * 100).toFixed(1)}%`)));
}));
check('page: both models carry the name people see, with their roles', !livePage.text.includes('KAIROS') && ['Kairon I|', 'Kairon II|', 'Champion', 'Challenger'].every((x) => livePage.text.includes(x)));
const poorPage = await show('?tab=kairos&league=2&match=2104'), closedPage = await show('?tab=kairos&league=2&match=2105'), wrongPage = await show('?tab=kairos&league=2&match=999999'), recordPage = await show('?tab=kairos&view=record&league=2');
check('page: without data the reason and no number', poorPage.text.includes('No forecast.') && poorPage.text.includes('Not enough data on Club 20099') && !poorPage.html.includes('data-side='));
check('page: a played match shows archive and result, no new forecast', closedPage.text.includes('Forecasts are made only before kickoff') && closedPage.text.includes('Actual result') && !closedPage.html.includes('data-side='));
check('page: an error is shown as an error', wrongPage.text.includes('not in the season calendar') && !wrongPage.html.includes('data-side='), wrongPage.text.slice(-400));
check('page: the live record', recordPage.text.includes('Live record: 1 of') && recordPage.text.includes('3 / 1 / 4'), recordPage.text.slice(0, 600));

// ---- the other engines
check('VORTEX and matchup-1 see none of it', (await get('/vortex/predictions')).body.total === 0 && (await rows()).every((r) => r.market === 'team_offsides'));
const size = (await db.query(`SELECT pg_total_relation_size('matchup_predictions') / count(*) AS row, (SELECT pg_total_relation_size('matchup_models') / count(*) FROM matchup_models) AS model FROM matchup_predictions`)).rows[0];
console.log(`storage: about ${size.row} bytes a forecast row, ${size.model} bytes a league snapshot`);
console.log(failures ? `${failures} FAILED` : 'all passed');
await closePool();
process.exit(failures ? 1 : 0);
