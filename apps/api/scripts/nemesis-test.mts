// The whole loop of NEMESIS over HTTP on a THROW-AWAY, migrated, otherwise empty database: learn, forecast, archive, new result, kick-off, score.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/nemesis-test.mts
// Refuses to run unless the database name contains "test". Fixtures and results are synthetic; the model and the club ids are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { forecast, NEMESIS_SIDES, learn, loadNemesis } from '@fa/analytics/src/nemesis.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.NEMESIS_TEST_PORT ?? 4074);
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: 'nemesis-test-only-token', LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const { archiveNemesis, archiveNemesisSoon } = await import('../src/nemesis.ts');

const db = getPool(), { file } = loadNemesis(), pick = (body: any) => body.models[0];
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 600)}`); if (!ok) failures++; };
const get = async (path: string) => { const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`); return { status: r.status, body: (await r.json()) as any }; };
const rows = async (where = 'true') => (await db.query(`SELECT *, expected::float8 AS e FROM matchup_predictions WHERE market = 'team_cards' AND ${where} ORDER BY id`)).rows;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b));
const refused = async (name: string, why: RegExp, sql: string) => { let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; } check(name, why.test(msg), msg); };

// ---- five leagues, real ids, made-up season
const DAY = 86_400_000, SEASON = '2026/2027', clubs: Record<number, number[]> = {}, teamId = new Map<number, number>(), seasonId: Record<number, number> = {}, compId: Record<number, number> = {};
for (const [key, { name }] of Object.entries(KNOWN_COMPETITIONS)) {
  const [region, t] = key.split('/').map(Number), old = file.leagues[String(t)];
  clubs[t] = [...(old?.yellow.clubs.filter((_, i) => old.yellow.lastSeason[i] === old.yellow.season).slice(0, 8) ?? Array.from({ length: 8 }, (_, i) => t * 10_000 + i)), t * 10_000 + 99];     // the last club is new and has never played
  compId[t] = (await db.query('INSERT INTO competitions (source_id, region_source_id, name) VALUES ($1,$2,$3) RETURNING id', [t, region, name])).rows[0].id;
  seasonId[t] = (await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,$3) RETURNING id', [compId[t], SEASON, t])).rows[0].id;
  for (const c of clubs[t]) teamId.set(c, (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [c, `Club ${c}`])).rows[0].id);
}
await db.query(`INSERT INTO stat_definitions (stat_key, label, scope, aggregation) SELECT k, k, 'both', 'sum' FROM unnest(ARRAY['shotsTotal','foulsCommited']) k ON CONFLICT DO NOTHING`);
const calendar: Record<number, any[]> = Object.fromEntries(Object.keys(clubs).map((t) => [t, []]));
const publish = async (t: number) => ingestCalendar({ stageId: 99_000 + t, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: t, regionId: Number(Object.keys(KNOWN_COMPETITIONS).find((k) => k.endsWith(`/${t}`))!.split('/')[0]), stageId: 99_000 + t, seasonId: t, seasonName: SEASON, matches: calendar[t] }] } as never });
const fx = (t: number, id: number, h: number, a: number, start: number, more = {}) => calendar[t].push({ id, stageId: 99_000 + t, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: clubs[t][h], awayTeamId: clubs[t][a], ...more });
let eventId = 1;
const played = new Map<number, any[]>();
const PLAYERS = (await db.query(`INSERT INTO players (source_id, name) SELECT n, 'Player ' || n FROM generate_series(1, 40) n RETURNING id`)).rows.map((r) => r.id as number);
interface Cards { yellow: [number, number]; second?: [number, number]; straight?: [number, number]; coach?: [number, number]; off?: [number, number] }
/** Stores a finished match as the importer does, every card with its event. `broken` leaves out one half's end, `odd` adds a card of an unknown kind: neither is proven. */
async function play(t: number, id: number, h: number, a: number, start: number, c: Cards, o: { broken?: boolean; odd?: boolean; goals?: [number, number] } = {}) {
  const T = [teamId.get(clubs[t][h])!, teamId.get(clubs[t][a])!], goals = o.goals ?? [1, 1], second = c.second ?? [0, 0], straight = c.straight ?? [0, 0];
  const m = (await db.query(`INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status, import_status, last_imported_at, home_score, away_score) VALUES ($1,$2,$3,$4,$5,$6,'finished','imported',clock_timestamp(),$7,$8) RETURNING id`,
    [id, compId[t], seasonId[t], T[0], T[1], new Date(start), ...goals])).rows[0].id;
  const ev = (team: number, type: string, period: number, outcome = 'Successful', card: string | null = null, player: number | null = null, minute = period === 1 ? 20 : 70, second = 0) => db.query(`INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome, card_type, player_id, minute, second) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [m, eventId++, team, type, period, outcome, card, player, minute, second]);
  for (const [i, team] of T.entries()) for (let k = 0; k < 20; k++) await db.query('INSERT INTO match_lineups (match_id, team_id, player_id, is_starter, played) VALUES ($1,$2,$3,$4,$5)', [m, team, PLAYERS[20 * i + k], k < 11 || k > 15, k !== 12]);
  for (const [i, team] of T.entries()) {
    await ev(team, 'End', 1, 'Successful', null, null, 45, 30); if (!(o.broken && i)) await ev(team, 'End', 2, 'Successful', null, null, 94, 10);
    await ev(team, 'Foul', 1, 'Unsuccessful');
    for (const key of ['shotsTotal', 'foulsCommited']) await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,$3,$4)`, [m, team, key, key === 'foulsCommited' ? 1 : 0]);
    for (let k = 0; k < c.yellow[i]; k++) await ev(team, 'Card', 1, 'Successful', 'Yellow', PLAYERS[20 * i + k]);
    for (let k = 0; k < second[i]; k++) await ev(team, 'Card', 2, 'Successful', 'SecondYellow', PLAYERS[20 * i + k]);
    for (let k = 0; k < straight[i]; k++) await ev(team, 'Card', 2, 'Successful', 'Red', PLAYERS[20 * i + 19 - k]);
    for (let k = 0; k < (c.coach?.[i] ?? 0); k++) await ev(team, 'Card', 2, 'Successful', 'Yellow');
    // `off`: four cards that do not count, of an unused substitute (12), of one before coming on (13), of one after going off (14), of a starter
    // taken off a second earlier (10).
    if (c.off?.[i]) {
      await ev(team, 'Card', 2, 'Successful', 'Red', PLAYERS[20 * i + 12]);
      await ev(team, 'Card', 1, 'Successful', 'Yellow', PLAYERS[20 * i + 13]); await ev(team, 'SubstitutionOn', 2, 'Successful', null, PLAYERS[20 * i + 13], 60, 0);
      await ev(team, 'SubstitutionOn', 2, 'Successful', null, PLAYERS[20 * i + 14], 46, 0); await ev(team, 'SubstitutionOff', 2, 'Successful', null, PLAYERS[20 * i + 14], 69, 59); await ev(team, 'Card', 2, 'Successful', 'Yellow', PLAYERS[20 * i + 14]);
      await ev(team, 'SubstitutionOff', 2, 'Successful', null, PLAYERS[20 * i + 10], 80, 5); await ev(team, 'Card', 2, 'Successful', 'Yellow', PLAYERS[20 * i + 10], 80, 6);
      // On the pitch: a substitute who has come on, and a player after the final whistle. Both count.
      await ev(team, 'SubstitutionOn', 2, 'Successful', null, PLAYERS[20 * i + 15], 60, 0); await ev(team, 'Card', 2, 'Successful', 'Yellow', PLAYERS[20 * i + 15], 60, 0);
      await ev(team, 'Card', 2, 'Successful', 'Yellow', PLAYERS[20 * i + 9], 94, 12);
    }
    if (o.odd && i) await ev(team, 'Card', 2, 'Successful', 'Void', PLAYERS[39]);
  }
  if (!o.odd && !o.broken) played.set(t, [...(played.get(t) ?? []), { id, season: SEASON, kickoff: new Date(start).toISOString(), home: clubs[t][h], away: clubs[t][a], yellow: c.yellow.map((n, i) => n + 2 * (c.off?.[i] ?? 0)) as [number, number], second, straight, goals }]);
}
const now = Date.now(), soon = now + 25_000;
for (const t of Object.keys(clubs).map(Number)) {
  const b = t * 1000;
  for (let w = 0; w < 4; w++) for (let i = 0; i < 4; i++) {           // four earlier rounds
    const start = now - (35 - 7 * w) * DAY, h = i, a = 4 + ((i + w) % 4), id = b + 10 * w + i;
    fx(t, id, h, a, start, { elapsed: 'FT', homeScore: 0, awayScore: 0 }); await play(t, id, h, a, start, { yellow: [1 + ((3 * i + w) % 4), 1 + ((i * 5 + w) % 5)], second: [Number(i === 1 && w === 2), 0], straight: [0, Number(i === 2 && w === 1)], coach: [w % 2, 0], off: [0, Number(i === 3 && w === 2)] }, { goals: [(i + w) % 4, w % 3] });
  }
  fx(t, b + 101, 0, 1, now + 2 * DAY); fx(t, b + 102, 2, 3, now + 5 * DAY); fx(t, b + 103, 0, 2, now + 30 * DAY); fx(t, b + 104, 4, 8, now + 2 * DAY);
  await publish(t);
}
fx(2, 2105, 5, 6, soon); fx(2, 2106, 6, 7, now + 3 * DAY, { elapsed: 'Post' }); await publish(2);

// ---- the forecast on the site
const info = (await get('/nemesis/model')).body;
check('the version is named and every league learned its 16 matches', info.model.version === 'nemesis-1.0' && info.competitions.length === 5 && info.competitions.every((c: any) => c.notProven === 0 && c.proven === 16), info);
for (const { id: t, name } of info.competitions) {
  const { body: r } = await get(`/nemesis/forecast?matchId=${t * 1000 + 101}`), s = pick(r)?.sides;
  // The same numbers straight from the library: the site adds nothing to them.
  const direct = forecast(file, learn(file, t, played.get(t)!)!, { competition: t, season: SEASON, kickoff: new Date(now + 2 * DAY), home: clubs[t][0], away: clubs[t][1] });
  check(`${name}: right fixture, three complete outputs, the numbers of the model`, r.status === 'available' && r.fixture.home_id === clubs[t][0] && r.fixture.away_id === clubs[t][1]
    && NEMESIS_SIDES.every((k) => near(s[k].pmf.reduce((x: number, y: number) => x + y, 0), 1) && s[k].expected === direct.sides[k].expected && isDeepStrictEqual(s[k].over, direct.sides[k].over)) && near(s.total.expected, s.home.expected + s.away.expected), r);
}
const list = (await get('/nemesis/fixtures?competitionId=2')).body.fixtures, shown = (await get('/nemesis/forecast?matchId=2101')).body;
check('only open matches are listed, each with the three numbers of its forecast', isDeepStrictEqual(list.map((f: any) => f.id).sort(), [2101, 2102, 2103, 2104, 2105]) && NEMESIS_SIDES.every((k) => list.find((f: any) => f.id === 2101).expected[k] === pick(shown).sides[k].expected) && list.find((f: any) => f.id === 2104).expected === null, list);
const poor = (await get('/nemesis/forecast?matchId=2104')).body;
check('a club without data: a clear reason and no number', poor.status === 'unavailable' && /Not enough data on Club 20099/.test(poor.reason) && poor.models.length === 0, poor);
check('unknown match and bad input', (await get('/nemesis/forecast?matchId=999999')).status === 404 && (await get('/nemesis/forecast?matchId=abc')).status === 400);

// ---- missing is not zero
await play(2, 2801, 0, 5, now - 3 * DAY, { yellow: [9, 9] }, { broken: true });
await play(2, 2802, 0, 6, now - 3 * DAY, { yellow: [0, 9] }, { odd: true });
const known = async () => { const { proven, notProven } = (await get('/nemesis/model')).body.competitions.find((c: any) => c.id === 2); return { proven, notProven }; }, after = await known();
check('an incomplete event stream and a card of an unknown kind are left out, not read as 0', isDeepStrictEqual(after, { proven: 16, notProven: 2 }) && pick((await get('/nemesis/forecast?matchId=2101')).body).sides.home.expected === pick(shown).sides.home.expected, after);

// ---- archive
check('opening a page stores nothing', (await db.query('SELECT 1 FROM matchup_predictions')).rowCount === 0);
const [one, two] = await Promise.all([archiveNemesis(), archiveNemesis()]);
const expectN = (5 * 2 + 1) * 3;                                        // two matches a league within ten days, 2105 too, three sides
check('all forecasts of the next ten days once, also with two runs in parallel', one.predictions + two.predictions === expectN && (await rows()).length === expectN, { one, two });
check('nothing beyond ten days, postponed, played or without data', (await rows(`source_match_id % 1000 NOT IN (101, 102, 105)`)).length === 0 && one.insufficientData.length === 5);
const arch = await rows('source_match_id = 2101'), page = (await get('/nemesis/forecast?matchId=2101')).body;
check('the archive holds the numbers of the page', NEMESIS_SIDES.every((s) => { const r = arch.find((x) => x.side === s)!, m = pick(page); return r.e === m.sides[s].expected && ['pmf', 'over', 'interval80', 'interval95'].every((k) => isDeepStrictEqual(r.forecast[k], m.sides[s][k])); }) && !!pick(page).archivedAt);
const stored = (await db.query(`SELECT m.* FROM matchup_models m WHERE sha256 = $1`, [arch[0].model_sha256])).rows[0];
check('version, data cutoff, time, kickoff and code are recorded', stored.version === 'nemesis-1.0' && stored.params.name === 'Nemesis' && stored.params.data.matches === 16 && +stored.trained_until < +arch[0].predicted_at && Date.parse(arch[0].forecast.dataCutoff) <= +arch[0].predicted_at && +arch[0].kickoff_at > +arch[0].predicted_at && stored.code.includes('export function loadNemesis') && stored.code.includes('function jointTable') && stored.params.derbies.length > 0 && stored.params.derbies.every((d: number[]) => d[0] === 2));
const again = forecast(stored.params, stored.params.state, { competition: 2, season: SEASON, kickoff: arch[0].kickoff_at, home: arch[0].home_team_source_id, away: arch[0].away_team_source_id });
check('the forecast can be repeated from the archive alone', NEMESIS_SIDES.every((s) => again.sides[s].expected === arch.find((r) => r.side === s)!.e) && isDeepStrictEqual(again.joint, arch.find((r) => r.side === 'total')!.forecast.joint));
const before = await rows();
check('a second run without new results changes nothing', (await archiveNemesis()).predictions === 0 && isDeepStrictEqual(await rows(), before));

// ---- a new result: a new snapshot beside the old one, in its league only
await play(2, 2803, 0, 7, now - 2 * DAY, { yellow: [9, 1] });
archiveNemesisSoon(50);
for (let i = 0; i < 40 && (await rows('source_match_id = 2102')).length < 6; i++) await new Promise((r) => setTimeout(r, 200));
const snaps = await rows(`source_match_id = 2101 AND side = 'home'`);
check('after an import the archive follows by itself and the forecast has moved with the result', snaps.length === 2 && snaps[1].e > snaps[0].e, snaps.map((r) => r.e));
check('other leagues keep their snapshot, and the earlier rows are untouched', (await rows('source_match_id = 4101')).length === 3 && isDeepStrictEqual((await rows()).slice(0, before.length), before));

// ---- kick-off, result, score
await new Promise((r) => setTimeout(r, Math.max(0, soon - Date.now()) + 300));
const pre = await rows('source_match_id = 2105');
await archiveNemesis();
check('after kickoff nothing is added', pre.length > 0 && pre.length % 3 === 0 && (await rows('source_match_id = 2105')).length === pre.length, pre.length);
await refused('the database refuses a late forecast', /has started/, `INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast) SELECT source_match_id, home_team_source_id, away_team_source_id, model_sha256, 'team_cards_late', side, model_status, expected, forecast FROM matchup_predictions WHERE id = ${pre[0].id}`);
// home: yellow 3 with one second yellow, and a coach's card: 5. away: a substitute who came on, one after the final whistle, yellow 1 and a straight red: 5, and four cards off the pitch: 0
await play(2, 2105, 5, 6, soon, { yellow: [3, 1], second: [1, 0], straight: [0, 1], coach: [1, 0], off: [0, 1] });
const closed = (await get('/nemesis/forecast?matchId=2105')).body, record = (await get('/nemesis/record')).body, last = pre.filter((r) => r.side === 'home').at(-1)!;
check('a played match shows the archived forecast and the result, and no new forecast', closed.status === 'closed' && closed.models.length === 0 && closed.archived.length === pre.length / 3 && closed.archived.every((x: any) => x.name === 'Nemesis') && isDeepStrictEqual(closed.actual, { home: 5, away: 5, total: 10 }), closed.status);
check('its own result did not touch its forecast', isDeepStrictEqual(await rows('source_match_id = 2105'), pre));
check('the record scores the last snapshot before kickoff', record.scored === 1 && near(record.scores.home.mae, Math.abs(last.e - 5)) && record.matches.find((m: any) => m.id === 2105).expected.home === last.e, record.scores);
for (const sql of ['UPDATE matchup_predictions SET expected = 0', 'DELETE FROM matchup_predictions']) await refused(`refused: ${sql}`, /append-only/, sql);

// ---- the page itself, rendered from the server's answers
const show = await (await import('./kairos-page.mts')).pageRenderer(`http://127.0.0.1:${PORT}`);
const live = (await get('/nemesis/forecast?matchId=2101')).body, livePage = await show('?tab=nemesis&league=2&match=2101');
check('page: expected value and every line of home, away and total', livePage.text.includes(`${live.fixture.home} – ${live.fixture.away}`) && NEMESIS_SIDES.every((s) => {
  const part = livePage.html.split(`data-side="${s}"`)[1]?.split('</table>')[0] ?? '', x = pick(live).sides[s];
  return part.includes(`${x.expected.toFixed(2)} cards`) && x.over.every((o: any) => part.includes(`<td>${o.line}</td>`) && part.includes(`${(o.over * 100).toFixed(1)}%`));
}), livePage.text.slice(0, 800));
check('page: the version and the limits of the evidence', livePage.text.includes('nemesis-1.0') && livePage.text.includes('not an independent proof') && livePage.text.includes('small and not proven') && livePage.text.includes('Only cards of players on the pitch count') && livePage.text.includes('Difference in strength') && livePage.html.includes('data-save="cards"'));
const poorPage = await show('?tab=nemesis&league=2&match=2104'), closedPage = await show('?tab=nemesis&league=2&match=2105'), wrongPage = await show('?tab=nemesis&league=2&match=999999'), recordPage = await show('?tab=nemesis&view=record&league=2');
check('page: without data the reason and no number', poorPage.text.includes('Not enough data on Club 20099') && !poorPage.html.includes('data-side='));
check('page: a played match shows archive and result, no new forecast', closedPage.text.includes('Forecasts are made only before kickoff') && closedPage.text.includes('Actual result') && !closedPage.html.includes('data-side='));
check('page: an error is shown as an error', wrongPage.text.includes('not in the season calendar') && !wrongPage.html.includes('data-side='), wrongPage.text.slice(-400));
check('page: the live record', recordPage.text.includes('Live record of Nemesis: 1 of') && recordPage.text.includes('5 / 5 / 10'), recordPage.text.slice(0, 600));

// ---- a derby: two clubs of the list meet
const [, da, dg] = file.derbies.find(([c, a, b]) => c === 2 && [a, b].every((x) => file.leagues['2'].yellow.lastSeason[file.leagues['2'].yellow.clubs.indexOf(x)] === '2025/2026') && ![a, b].some((x) => clubs[2].includes(x)))!;
for (const c of [da, dg]) { clubs[2].push(c); teamId.set(c, (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [c, `Club ${c}`])).rows[0].id); }
fx(2, 2107, 9, 10, now + 4 * DAY); await publish(2);
const derby = (await get('/nemesis/forecast?matchId=2107')).body, derbyPage = await show('?tab=nemesis&league=2&match=2107');
check('a derby is recognised, named on the page, and adds cards', pick(derby).match.derby === true && pick(derby).match.derbyEffect > 1.2 && derbyPage.text.includes('Yes, on the list of derbies') && pick(live).match.derby === false && pick(live).match.derbyEffect === 1, pick(derby)?.match);

// ---- the other engines
check('the other engines see none of it', (await get('/vortex/predictions')).body.total === 0 && (await get('/maximus/record')).body.models.every((m: any) => m.archivedMatches === 0) && (await get('/kairos/record')).body.archivedMatches === 0 && (await get('/hector/record')).body.archivedMatches === 0 && (await db.query(`SELECT 1 FROM matchup_predictions WHERE market <> 'team_cards'`)).rowCount === 0);
console.log(failures ? `${failures} FAILED` : 'all passed');
await closePool();
process.exit(failures ? 1 : 0);
