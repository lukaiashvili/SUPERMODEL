// The whole loop of both throw-in models, MAXIMUS and Achilles, over HTTP on a THROW-AWAY, migrated, otherwise empty database: learn, forecast, archive, new result, kick-off, score.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/maximus-test.mts
// Refuses to run unless the database name contains "test". Fixtures and results are synthetic; the model and the club ids are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { forecast, learn, loadMaximus, MAXIMUS_SIDES } from '@fa/analytics/src/maximus.ts';
import * as A from '@fa/analytics/src/achilles.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.MAXIMUS_TEST_PORT ?? 4063);
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: 'maximus-test-only-token', LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const { archiveMaximus, archiveMaximusSoon } = await import('../src/maximus.ts');

const db = getPool(), { file } = loadMaximus(), achilles = A.loadAchilles().file, pick = (body: any, engine = 'maximus') => body.models.find((m: any) => m.engine === engine);
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 600)}`); if (!ok) failures++; };
const get = async (path: string) => { const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`); return { status: r.status, body: (await r.json()) as any }; };
const rows = async (where = 'true', engine = 'maximus') => (await db.query(`SELECT p.*, p.expected::float8 AS e FROM matchup_predictions p JOIN matchup_models m ON m.sha256 = p.model_sha256 WHERE market = 'team_throw_ins' AND m.params->>'engine' = $1 AND ${where} ORDER BY id`, [engine])).rows;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b));
const refused = async (name: string, why: RegExp, sql: string) => { let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; } check(name, why.test(msg), msg); };

// ---- five leagues, real ids, made-up season
const DAY = 86_400_000, SEASON = '2026/2027', clubs: Record<number, number[]> = {}, teamId = new Map<number, number>(), seasonId: Record<number, number> = {}, compId: Record<number, number> = {};
for (const [key, { name }] of Object.entries(KNOWN_COMPETITIONS)) {
  const [region, t] = key.split('/').map(Number), old = file.leagues[String(t)];
  clubs[t] = [...(old?.clubs.filter((_, i) => old.lastSeason[i] === old.season).slice(0, 8) ?? Array.from({ length: 8 }, (_, i) => t * 10_000 + i)), t * 10_000 + 99];     // the last club is new and has never played
  compId[t] = (await db.query('INSERT INTO competitions (source_id, region_source_id, name) VALUES ($1,$2,$3) RETURNING id', [t, region, name])).rows[0].id;
  seasonId[t] = (await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,$3) RETURNING id', [compId[t], SEASON, t])).rows[0].id;
  for (const c of clubs[t]) teamId.set(c, (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [c, `Club ${c}`])).rows[0].id);
}
await db.query(`INSERT INTO stat_definitions (stat_key, label, scope, aggregation) SELECT k, k, 'both', 'sum' FROM unnest(ARRAY['shotsTotal','foulsCommited','throwInsTotal']) k ON CONFLICT DO NOTHING`);
const calendar: Record<number, any[]> = Object.fromEntries(Object.keys(clubs).map((t) => [t, []]));
const publish = async (t: number) => ingestCalendar({ stageId: 99_000 + t, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: t, regionId: Number(Object.keys(KNOWN_COMPETITIONS).find((k) => k.endsWith(`/${t}`))!.split('/')[0]), stageId: 99_000 + t, seasonId: t, seasonName: SEASON, matches: calendar[t] }] } as never });
const fx = (t: number, id: number, h: number, a: number, start: number, more = {}) => calendar[t].push({ id, stageId: 99_000 + t, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: clubs[t][h], awayTeamId: clubs[t][a], ...more });
let eventId = 1;
const played = new Map<number, any[]>();
/** Stores a finished match as the importer does. The last goal of the away side is an own goal; `lost` leaves the events of the goals out. `broken` leaves out one half's end, so nothing is proven; a count of null is not stored. */
async function play(t: number, id: number, h: number, a: number, start: number, yh: number | null, ya: number, o: { broken?: boolean; goals?: A.Goal[]; lost?: boolean } = {}) {
  const T = [teamId.get(clubs[t][h])!, teamId.get(clubs[t][a])!], goals = o.goals ?? [], own = goals.findLastIndex((g) => !g[2]);
  const m = (await db.query(`INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status, import_status, last_imported_at, home_score, away_score) VALUES ($1,$2,$3,$4,$5,$6,'finished','imported',clock_timestamp(),$7,$8) RETURNING id`,
    [id, compId[t], seasonId[t], T[0], T[1], new Date(start), goals.filter((g) => g[2]).length, goals.filter((g) => !g[2]).length])).rows[0].id;
  const ev = (team: number, type: string, period: number, outcome = 'Successful') => db.query(`INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome) VALUES ($1,$2,$3,$4,$5,$6)`, [m, eventId++, team, type, period, outcome]);
  for (const [i, team] of T.entries()) {
    await ev(team, 'End', 1); if (!(o.broken && i)) await ev(team, 'End', 2);
    await ev(team, 'Foul', 1, 'Unsuccessful');
    const n = [yh, ya][i];
    await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'shotsTotal',0),($1,$2,'foulsCommited',1)`, [m, team]);
    if (n !== null) await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'throwInsTotal',$3)`, [m, team, n]);
  }
  if (!o.lost) for (const [i, [period, s, home]] of goals.entries()) await db.query(`INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome, minute, second, is_goal, is_own_goal) VALUES ($1,$2,$3,'Goal',$4,'Successful',$5,$6,true,$7)`,
    [m, eventId++, T[(home ? 0 : 1) ^ (i === own ? 1 : 0)], period, Math.floor(s / 60), s % 60, i === own ? true : null]);
  if (yh !== null && !o.broken) played.set(t, [...(played.get(t) ?? []), { id, season: SEASON, kickoff: new Date(start).toISOString(), home: clubs[t][h], away: clubs[t][a], yh, ya, goals: o.lost ? null : goals }]);
}
const plain = (ms: any[]) => ms.map(({ goals, ...x }) => x);
const now = Date.now(), soon = now + 25_000;
for (const t of Object.keys(clubs).map(Number)) {
  const b = t * 1000;
  for (let w = 0; w < 4; w++) for (let i = 0; i < 4; i++) {           // four earlier rounds
    const start = now - (35 - 7 * w) * DAY, h = i, a = 4 + ((i + w) % 4), id = b + 10 * w + i;
    fx(t, id, h, a, start, { elapsed: 'FT', homeScore: 0, awayScore: 0 }); await play(t, id, h, a, start, 14 + ((3 * i + w) % 9), 13 + ((i * 5 + w) % 11), { goals: ([[1, 700 + 90 * i, 1], [2, 3300, 0], [2, 4100 + 60 * w, i % 2]] as A.Goal[]).slice(0, (i + w) % 4) });
  }
  fx(t, b + 101, 0, 1, now + 2 * DAY); fx(t, b + 102, 2, 3, now + 5 * DAY); fx(t, b + 103, 0, 2, now + 30 * DAY); fx(t, b + 104, 4, 8, now + 2 * DAY);
  await publish(t);
}
fx(2, 2105, 5, 6, soon); fx(2, 2106, 6, 7, now + 3 * DAY, { elapsed: 'Post' }); await publish(2);

// ---- the forecast on the site
const info = (await get('/maximus/model')).body;
check('both versions are named, MAXIMUS first, and every league learned its 16 matches', isDeepStrictEqual(info.models.map((m: any) => m.version), ['maximus-1.0', 'achilles-1.0']) && info.competitions.length === 5 && info.competitions.every((c: any) => c.notProven === 0 && info.models.every((m: any) => m.learned[c.id] === 16)), info);
for (const { id: t, name } of info.competitions) {
  const { body: r } = await get(`/maximus/forecast?matchId=${t * 1000 + 101}`), s = pick(r)?.sides, q = pick(r, 'achilles');
  // The same numbers straight from the library: the site adds nothing to them.
  const direct = forecast(file.params, learn(file, t, plain(played.get(t)!))!, { season: SEASON, kickoff: new Date(now + 2 * DAY), home: clubs[t][0], away: clubs[t][1] });
  check(`${name}: right fixture, three complete outputs, the numbers of the model`, r.status === 'available' && r.fixture.home_id === clubs[t][0] && r.fixture.away_id === clubs[t][1]
    && MAXIMUS_SIDES.every((k) => near(s[k].pmf.reduce((x: number, y: number) => x + y, 0), 1) && s[k].expected === direct.sides[k].expected && isDeepStrictEqual(s[k].over, direct.sides[k].over)) && near(s.total.expected, s.home.expected + s.away.expected), r);
  const mine = A.forecast(achilles, A.learn(achilles, t, played.get(t)!)!, { season: SEASON, kickoff: new Date(now + 2 * DAY), home: clubs[t][0], away: clubs[t][1] });
  check(`${name}: Achilles learned the goals too, own goals for the right side`, MAXIMUS_SIDES.every((k) => q.sides[k].expected === mine.sides[k].expected && isDeepStrictEqual(q.sides[k].over, mine.sides[k].over)) && isDeepStrictEqual(q.course, mine.course) && q.snapshot !== pick(r).snapshot && q.sides.total.expected !== s.total.expected, q);
}
const list = (await get('/maximus/fixtures?competitionId=2')).body.fixtures, shown = (await get('/maximus/forecast?matchId=2101')).body;
check('only open matches are listed, each with the three numbers of its forecast', isDeepStrictEqual(list.map((f: any) => f.id).sort(), [2101, 2102, 2103, 2104, 2105]) && ['maximus', 'achilles'].every((e) => MAXIMUS_SIDES.every((k) => list.find((f: any) => f.id === 2101).models[e].expected[k] === pick(shown, e).sides[k].expected)) && isDeepStrictEqual(list.find((f: any) => f.id === 2104).models, {}), list);
const poor = (await get('/maximus/forecast?matchId=2104')).body;
check('a club without data: a clear reason and no number', poor.status === 'unavailable' && /Not enough data on Club 20099/.test(poor.reason) && poor.models.length === 0, poor);
check('unknown match and bad input', (await get('/maximus/forecast?matchId=999999')).status === 404 && (await get('/maximus/forecast?matchId=abc')).status === 400);

// ---- missing is not zero
await play(2, 2801, 0, 5, now - 3 * DAY, 30, 30, { broken: true });
await play(2, 2802, 0, 6, now - 3 * DAY, null, 20);
const known = async () => { const b = (await get('/maximus/model')).body; return { notProven: b.competitions.find((c: any) => c.id === 2).notProven, maximus: pick(b).learned[2], achilles: pick(b, 'achilles').learned[2] }; }, after = await known();
check('an incomplete event stream and a missing count are left out, not read as 0', isDeepStrictEqual(after, { notProven: 2, maximus: 16, achilles: 16 }) && pick((await get('/maximus/forecast?matchId=2101')).body).sides.home.expected === pick(shown).sides.home.expected, after);

// ---- archive
check('opening a page stores nothing', (await db.query('SELECT 1 FROM matchup_predictions')).rowCount === 0);
const [one, two] = await Promise.all([archiveMaximus(), archiveMaximus()]);
const expectN = (5 * 2 + 1) * 3;                                        // two matches a league within ten days, 2105 too, three sides
check('all forecasts of the next ten days once, also with two runs in parallel', one.predictions + two.predictions === 2 * expectN && (await rows()).length === expectN && (await rows('true', 'achilles')).length === expectN, { one, two });
check('nothing beyond ten days, postponed, played or without data', (await rows(`source_match_id % 1000 NOT IN (101, 102, 105)`)).length === 0 && one.insufficientData.length === 5);
const arch = await rows('source_match_id = 2101'), arch2 = await rows('source_match_id = 2101', 'achilles'), page = (await get('/maximus/forecast?matchId=2101')).body;
for (const [e, a] of [['maximus', arch], ['achilles', arch2]] as const) check(`the archive holds the numbers of the page: ${e}`, MAXIMUS_SIDES.every((s) => { const r = a.find((x) => x.side === s)!, m = pick(page, e); return r.e === m.sides[s].expected && ['pmf', 'over', 'interval80', 'interval95'].every((k) => isDeepStrictEqual(r.forecast[k], m.sides[s][k])); }) && !!pick(page, e).archivedAt);
const stored = (await db.query(`SELECT m.* FROM matchup_models m WHERE sha256 = $1`, [arch[0].model_sha256])).rows[0];
check('version, data cutoff, time, kickoff and code are recorded', stored.version === 'maximus-1.0' && stored.params.data.matches === 16 && +stored.trained_until < +arch[0].predicted_at && Date.parse(arch[0].forecast.dataCutoff) <= +arch[0].predicted_at && +arch[0].kickoff_at > +arch[0].predicted_at && stored.code.includes('export function forecast'));
const again = forecast(stored.params.params, stored.params.state, { season: SEASON, kickoff: arch[0].kickoff_at, home: arch[0].home_team_source_id, away: arch[0].away_team_source_id });
check('the forecast can be repeated from the archive alone', MAXIMUS_SIDES.every((s) => again.sides[s].expected === arch.find((r) => r.side === s)!.e) && isDeepStrictEqual(again.joint, arch.find((r) => r.side === 'total')!.forecast.joint));
const stored2 = (await db.query(`SELECT m.* FROM matchup_models m WHERE sha256 = $1`, [arch2[0].model_sha256])).rows[0], again2 = A.forecast(stored2.params.params, stored2.params.state, { season: SEASON, kickoff: arch2[0].kickoff_at, home: arch2[0].home_team_source_id, away: arch2[0].away_team_source_id }), total2 = arch2.find((r) => r.side === 'total')!;
check('the same for Achilles, with its course of the match', stored2.version === 'achilles-1.0' && stored2.params.name === 'Achilles' && stored2.code.includes('export function forecast') && MAXIMUS_SIDES.every((s) => again2.sides[s].expected === arch2.find((r) => r.side === s)!.e) && isDeepStrictEqual(again2.joint, total2.forecast.joint) && isDeepStrictEqual(again2.course, total2.forecast.course));
const before = await rows();
check('a second run without new results changes nothing', (await archiveMaximus()).predictions === 0 && isDeepStrictEqual(await rows(), before));

// ---- a new result: a new snapshot beside the old one, in its league only
await play(2, 2803, 0, 7, now - 2 * DAY, 35, 15);
archiveMaximusSoon(50);
for (let i = 0; i < 40 && (await rows('source_match_id = 2102', 'achilles')).length < 6; i++) await new Promise((r) => setTimeout(r, 200));
const snaps = await rows(`source_match_id = 2101 AND side = 'home'`);
check('after an import the archive follows by itself and the forecast has moved with the result', snaps.length === 2 && snaps[1].e > snaps[0].e, snaps.map((r) => r.e));
const snaps2 = await rows(`source_match_id = 2101 AND side = 'home'`, 'achilles');
check('Achilles follows too', snaps2.length === 2 && snaps2[1].e > snaps2[0].e, snaps2.map((r) => r.e));
check('other leagues keep their snapshot, and the earlier rows are untouched', (await rows('source_match_id = 4101')).length === 3 && isDeepStrictEqual((await rows()).slice(0, before.length), before));

// ---- kick-off, result, score
await new Promise((r) => setTimeout(r, Math.max(0, soon - Date.now()) + 300));
const pre = await rows('source_match_id = 2105');
await archiveMaximus();
check('after kickoff nothing is added', pre.length > 0 && pre.length % 3 === 0 && (await rows('source_match_id = 2105')).length === pre.length, pre.length);
await refused('the database refuses a late forecast', /has started/, `INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast) SELECT source_match_id, home_team_source_id, away_team_source_id, model_sha256, 'team_throw_ins_late', side, model_status, expected, forecast FROM matchup_predictions WHERE id = ${pre[0].id}`);
// The goals of this one are not in the events: MAXIMUS learns it, Achilles does not, and both are judged by it.
await play(2, 2105, 5, 6, soon, 21, 17, { goals: [[1, 900, 1]], lost: true });
const lost = await known();
check('goals that do not add up to the score: left out by Achilles alone', lost.maximus === 18 && lost.achilles === 17, lost);
const closed = (await get('/maximus/forecast?matchId=2105')).body, records = (await get('/maximus/record')).body, record = pick(records), record2 = pick(records, 'achilles'), last = pre.filter((r) => r.side === 'home').at(-1)!;
check('a played match shows the archived forecast and the result, and no new forecast', closed.status === 'closed' && closed.models.length === 0 && closed.archived.filter((x: any) => x.engine === 'maximus').length === pre.length / 3 && closed.archived.some((x: any) => x.name === 'Achilles') && isDeepStrictEqual(closed.actual, { home: 21, away: 17, total: 38 }), closed.status);
check('its own result did not touch its forecast', isDeepStrictEqual(await rows('source_match_id = 2105'), pre));
check('the record scores the last snapshot before kickoff', record.scored === 1 && near(record.scores.home.mae, Math.abs(last.e - 21)) && record.matches.find((m: any) => m.id === 2105).expected.home === last.e, record.scores);
const last2 = (await rows(`source_match_id = 2105 AND side = 'home'`, 'achilles')).at(-1)!;
check('Achilles is scored the same way, and both are compared on the same matches', record2.scored === 1 && near(record2.scores.home.mae, Math.abs(last2.e - 21)) && records.common.matches === 1 && isDeepStrictEqual(records.common.scores.map((m: any) => m.scores), [record.scores, record2.scores]), records.common);
for (const sql of ['UPDATE matchup_predictions SET expected = 0', 'DELETE FROM matchup_predictions']) await refused(`refused: ${sql}`, /append-only/, sql);

// ---- the page itself, rendered from the server's answers
const show = await (await import('./kairos-page.mts')).pageRenderer(`http://127.0.0.1:${PORT}`);
const live = (await get('/maximus/forecast?matchId=2101')).body, livePage = await show('?tab=maximus&league=2&match=2101'), page2 = await show('?tab=maximus&model=achilles&league=2&match=2101');
for (const [name, e, livePage] of [['MAXIMUS', 'maximus', await show('?tab=maximus&league=2&match=2101')], ['Achilles', 'achilles', page2]] as const) check(`page: expected value and every line of home, away and total, ${name}`, livePage.text.includes(`${live.fixture.home} – ${live.fixture.away}`) && MAXIMUS_SIDES.every((s) => {
  const part = livePage.html.split(`data-side="${s}"`)[1]?.split('</table>')[0] ?? '', x = pick(live, e).sides[s];
  return part.includes(`${x.expected.toFixed(1)} throw-ins`) && x.over.every((o: any) => part.includes(`<td>${o.line}</td>`) && part.includes(`${(o.over * 100).toFixed(1)}%`));
}), livePage.text.slice(0, 800));
check('page: the version and the limits of the evidence', livePage.text.includes('maximus-1.0') && livePage.text.includes('not an independent proof'));
check('page: Achilles shows the course of the match, its comparison with MAXIMUS and its own Save', page2.html.includes('data-course') && page2.text.includes('not more accurate than MAXIMUS') && page2.text.includes('achilles-1.0') && page2.html.includes('data-save="throwins"') && !livePage.html.includes('data-course'), page2.text.slice(0, 900));
const poorPage = await show('?tab=maximus&league=2&match=2104'), closedPage = await show('?tab=maximus&league=2&match=2105'), wrongPage = await show('?tab=maximus&league=2&match=999999'), recordPage = await show('?tab=maximus&view=record&league=2'), recordPage2 = await show('?tab=maximus&model=achilles&view=record&league=2');
check('page: without data the reason and no number', poorPage.text.includes('Not enough data on Club 20099') && !poorPage.html.includes('data-side='));
check('page: a played match shows archive and result, no new forecast', closedPage.text.includes('Forecasts are made only before kickoff') && closedPage.text.includes('Actual result') && !closedPage.html.includes('data-side='));
check('page: an error is shown as an error', wrongPage.text.includes('not in the season calendar') && !wrongPage.html.includes('data-side='), wrongPage.text.slice(-400));
check('page: the live record', recordPage.text.includes('Live record of MAXIMUS: 1 of') && recordPage.text.includes('21 / 17 / 38') && recordPage.html.includes('data-compare') && recordPage2.text.includes('Live record of Achilles: 1 of'), recordPage.text.slice(0, 600));

// ---- the other engines
check('VORTEX and KAIROS see none of it', (await get('/vortex/predictions')).body.total === 0 && (await get('/kairos/record')).body.archivedMatches === 0 && (await db.query(`SELECT 1 FROM matchup_predictions WHERE market <> 'team_throw_ins'`)).rowCount === 0);
console.log(failures ? `${failures} FAILED` : 'all passed');
await closePool();
process.exit(failures ? 1 : 0);
