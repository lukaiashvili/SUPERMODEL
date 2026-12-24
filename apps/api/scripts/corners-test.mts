// Corners and their combinations with shots over HTTP on a THROW-AWAY, migrated, otherwise empty database: learn, forecast, archive, prices, kickoff,
// result, combinations.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/corners-test.mts
// Refuses to run unless the database name contains "test". Fixtures, results and prices are synthetic; the models and the club ids are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { CORNERS_SIDES, forecast, learn, loadCorners, pair, type CornersResult, type Relation } from '@fa/analytics/src/corners.ts';
import { combine, relationOf } from '@fa/analytics/src/combo.ts';
import { loadVortexRuns } from '@fa/analytics/src/vortex.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.CORNERS_TEST_PORT ?? 4082), TOKEN = 'corners-test-only-token';
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: TOKEN, LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const { archiveCorners, archiveCornersSoon } = await import('../src/corners.ts');

const db = getPool(), { file } = loadCorners();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700)}`); if (!ok) failures++; };
const call = async (path: string, body?: unknown, token = TOKEN) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const rows = async (where = 'true', market = 'team_corners') => (await db.query(`SELECT *, expected::float8 AS e FROM matchup_predictions WHERE market = '${market}' AND ${where} ORDER BY id`)).rows;
const near = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) < tol * Math.max(1, Math.abs(b));
const refused = async (name: string, why: RegExp, sql: string) => { let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; } check(name, why.test(msg), msg); };

// ---- one league, real ids, made-up season
const DAY = 86_400_000, SEASON = '2026/2027', T = 2, now = Date.now(), soon = now + 50_000, calendar: any[] = [], team: Record<number, number> = {};
const old = file.leagues[String(T)].corners, c4Teams = loadVortexRuns().runs.find((r) => r.run.model === 'C4')!.run.leagues[String(T)].teams, known = old.clubs.filter((_, i) => old.lastSeason[i] === old.season);
// Eight clubs both models know, one that is new and has never played, and one the shots model was not trained on.
const clubs = [...known.filter((c) => c4Teams.includes(c)).slice(0, 8), 20_099, known.find((c) => !c4Teams.includes(c))!];
await db.query(`INSERT INTO stat_definitions (stat_key, label, scope, aggregation) SELECT k, k, 'both', 'sum' FROM unnest(ARRAY['shotsTotal','cornersTotal','foulsCommited']) k ON CONFLICT DO NOTHING`);
const comp = (await db.query(`INSERT INTO competitions (source_id, region_source_id, name) VALUES (${T}, 252, 'Premier League') RETURNING id`)).rows[0].id;
const season = (await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,$3) RETURNING id', [comp, SEASON, T])).rows[0].id;
for (const c of clubs) team[c] = (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [c, `Club ${c}`])).rows[0].id;
const publish = () => ingestCalendar({ stageId: 99_002, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: T, regionId: 252, stageId: 99_002, seasonId: T, seasonName: SEASON, matches: calendar }] } as never });
const fx = (id: number, h: number, a: number, start: number, more = {}) => calendar.push({ id, stageId: 99_002, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: clubs[h], awayTeamId: clubs[a], ...more });
let eventId = 1;
const played: CornersResult[] = [];
/** Stores a finished match as the importer does: a team without corners has no cornersTotal. `lost` leaves the count out although the events hold corners; `broken` leaves out one half's end. Neither is proven. */
async function play(id: number, h: number, a: number, start: number, corners: [number, number], shots: [number, number], o: { lost?: boolean; broken?: boolean } = {}) {
  const sides = [team[clubs[h]], team[clubs[a]]];
  const m = (await db.query(`INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status, import_status, last_imported_at, home_score, away_score) VALUES ($1,$2,$3,$4,$5,$6,'finished','imported',clock_timestamp(),0,0) RETURNING id`, [id, comp, season, sides[0], sides[1], new Date(start)])).rows[0].id;
  for (const [i, x] of sides.entries()) {
    const ev = (type: string, period: number, outcome: string, n = 1) => db.query('INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome) SELECT $1, $2::int + g, $3, $4, $5, $6 FROM generate_series(1, $7::int) g', [m, (eventId += n + 1) - n - 1, x, type, period, outcome, n]);
    await ev('End', 1, 'Successful'); if (!(o.broken && i)) await ev('End', 2, 'Successful');
    await ev('CornerAwarded', 1, 'Successful', corners[i]); await ev('CornerAwarded', 1, 'Unsuccessful', corners[1 - i]); await ev('MissedShots', 1, 'Successful', shots[i]);
    await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'shotsTotal',$3),($1,$2,'foulsCommited',0)`, [m, x, shots[i]]);
    await db.query(`INSERT INTO shot_events (event_id, match_id, team_id, outcome, is_own_goal, is_on_target) SELECT id, match_id, team_id, 'missed', false, false FROM match_events WHERE match_id = $1 AND team_id = $2 AND type_name = 'MissedShots'`, [m, x]);
    if (corners[i] && !(o.lost && !i)) await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'cornersTotal',$3)`, [m, x, corners[i]]);
  }
  if (!o.lost && !o.broken) played.push({ id, season: SEASON, kickoff: new Date(start).toISOString(), home: clubs[h], away: clubs[a], yh: corners[0], ya: corners[1], sh: shots[0], sa: shots[1] });
}
for (let w = 0; w < 4; w++) for (let i = 0; i < 4; i++) {
  const start = now - (35 - 7 * w) * DAY, id = 2000 + 10 * w + i, a = 4 + ((i + w) % 4);
  fx(id, i, a, start, { elapsed: 'FT', homeScore: 0, awayScore: 0 }); await play(id, i, a, start, [(3 * i + w) % 9, (5 * i + w) % 7], [9 + ((i + 2 * w) % 9), 7 + ((3 * i + w) % 8)]);
}
fx(2101, 0, 1, now + 2 * DAY); fx(2102, 2, 3, now + 5 * DAY); fx(2103, 0, 2, now + 30 * DAY); fx(2104, 4, 8, now + 2 * DAY); fx(2105, 4, 5, soon); fx(2106, 0, 9, now + 3 * DAY);
await publish();

// ---- what is learned
const info = (await call('/corners/model')).body.competitions.find((c: any) => c.id === T), page = async (id: number) => (await call(`/corners/forecast?matchId=${id}`)).body;
check('a team without corners in a complete match counts as 0', played.some((x) => x.yh === 0 || x.ya === 0) && info.proven === 16 && info.notProven === 0, info);
const shown = await page(2101), m = shown.models[0], direct = forecast(file.params, learn(file, T, played)!, { season: SEASON, kickoff: new Date(now + 2 * DAY), home: clubs[0], away: clubs[1] });
check('the site shows the numbers of the model', shown.status === 'available' && CORNERS_SIDES.every((s) => m.sides[s].expected === direct.sides[s].expected && isDeepStrictEqual(m.sides[s].over, direct.sides[s].over)), shown.reason);
await play(2801, 0, 5, now - 3 * DAY, [9, 9], [20, 20], { lost: true }); await play(2802, 0, 6, now - 3 * DAY, [9, 9], [20, 20], { broken: true });
const left = (await call('/corners/model')).body.competitions.find((c: any) => c.id === T);
check('a missing count with corners in the events is not 0, an incomplete match is not learned', left.proven === 16 && left.notProven === 2 && (await page(2101)).models[0].sides.home.expected === m.sides.home.expected, left);
const poor = await page(2104);
check('a club without data: a clear reason and no number', poor.status === 'unavailable' && /Not enough data on Club 20099/.test(poor.reason) && poor.models.length === 0 && poor.shots === null);
const alone = await page(2106);
check('a club the shots model does not know: corners as usual, no combination, the reason', alone.status === 'available' && alone.models.length === 1 && !alone.shots.model && /trained without matches of the away team/.test(alone.shots.reason), alone.shots);
check('unknown match and bad input', (await call('/corners/forecast?matchId=999999')).status === 404 && (await call('/corners/forecast?matchId=abc')).status === 400 && (await call('/corners/combos?matchId=abc')).status === 400);

// ---- shots: exactly the forecast of the Shots page, and the tables that join them
const c4 = (await call('/vortex/models')).body.runs.find((r: any) => r.model === 'C4'), vortex = await call(`/vortex/forecast?matchId=2101&runId=${c4.runId}`);
const S = shown.shots, sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
check('shots are the C4 forecast of the Shots page', S.model.snapshot === c4.runId && S.model.name.startsWith('C4 ') && CORNERS_SIDES.every((s) => S.model.sides[s].expected === vortex.body.sides[s].expected), [S.model.name, vortex.status]);
check('every table keeps both forecasts', CORNERS_SIDES.every((a) => CORNERS_SIDES.every((b) => S.model.sides[a].pmf.every((p: number, i: number) => near(sum(S.tables[a][b][i]), p, 2e-5)) && m.sides[b].pmf.every((p: number, j: number) => near(sum(S.tables[a][b].map((r: number[]) => r[j])), p, 2e-5)))));

// ---- archive
check('opening a page stores nothing', (await db.query('SELECT 1 FROM matchup_predictions')).rowCount === 0);
const [one, two] = await Promise.all([archiveCorners(), archiveCorners()]);
check('all forecasts of the next ten days once, also with two runs in parallel', one.predictions + two.predictions === 12 && (await rows()).length === 12 && one.insufficientData.length === 1, { one, two });
const arch = await rows('source_match_id = 2101'), stored = (await db.query('SELECT * FROM matchup_models WHERE sha256 = $1', [arch[0].model_sha256])).rows[0];
const again = forecast(stored.params.params, stored.params.state, { season: SEASON, kickoff: arch[0].kickoff_at, home: arch[0].home_team_source_id, away: arch[0].away_team_source_id });
check('the forecast can be repeated from the archive alone', stored.version === 'corners-1.0' && ['export function loadCorners', 'function jointTable', 'export function normInv'].every((x) => stored.code.includes(x)) && CORNERS_SIDES.every((s) => again.sides[s].expected === arch.find((r) => r.side === s)!.e && m.sides[s].expected === again.sides[s].expected));
check('a second run changes nothing', (await archiveCorners()).predictions === 0);

// ---- a forecast and prices saved by hand
const picked = await call('/admin/saved', { market: 'corners', matchId: 2101, snapshot: m.snapshot, kind: 'REAL', picks: { total: { line: 9.5, bet: 'over' } } });
check('a corners forecast is saved like any other', picked.status === 201 && picked.body.item.model === 'Corners' && near(picked.body.item.picks[0].probability, sum(m.sides.total.pmf.slice(10))), picked);
const price = (side: string, line: number, over = 1.9, under = 1.85) => ({ side, line, over, under });
const save = async (market: 'shots' | 'corners', matchId: number, prices: object[], more: object = {}, token = TOKEN) => { const d = await page(matchId); return call('/admin/odds', { market, matchId, kind: 'REAL', bookmaker: 'Test Bookmaker', snapshots: [market === 'shots' ? d.shots.model.snapshot : d.models[0].snapshot], prices, ...more }, token); };
const combos = async (matchId: number) => (await call(`/corners/combos?matchId=${matchId}`)).body.combos as any[];
check('saving needs the admin token, and shots a known model run', (await save('shots', 2101, [price('home', 12.5)], {}, 'wrong')).status === 401 && (await save('shots', 2101, [price('home', 12.5)], { snapshots: ['a'.repeat(64)] })).status === 404);
check('corners too early: a clear reason', /from 10 days before kickoff/.test((await call('/admin/odds', { market: 'corners', matchId: 2103, kind: 'REAL', bookmaker: 'X', snapshots: [(await page(2103)).models[0].snapshot], prices: [price('home', 5.5)] })).body.error));
const s1 = await save('shots', 2101, [price('home', 12.5), price('away', 10.5), price('total', 23.5, 1.95, 1.8)]);
check('shots alone: saved against C4, archived, no combination yet', s1.status === 201 && s1.body.saved.every((p: any) => p.models.length === 1 && p.models[0].name === S.model.name) && (await rows('source_match_id = 2101', 'team_shots_total')).length === 3 && (await combos(2101)).length === 0, s1);
const c1 = await save('corners', 2101, [price('home', 5.5), price('away', 4.5, 2.05, 1.7), price('total', 9.5), price('total', 10)]);
const all = await combos(2101), of = (list: any[], s: string, c: string, line?: number) => list.find((x) => x.shots.side === s && x.corners.side === c && (line === undefined || x.corners.line === line));
check('then every line of shots with every line of corners', c1.status === 201 && all.length === 12 && CORNERS_SIDES.every((s) => CORNERS_SIDES.every((c) => of(all, s, c).relation === relationOf(s, c))), all.length);
const table = (s: 'home' | 'away' | 'total', c: 'home' | 'away' | 'total') => pair(vortex.body.sides[s].pmf, m.sides[c].pmf, file.params.links[relationOf(s, c) as Relation]);
check('chance, fair price and difference are those of the model by hand', all.every((x) => combine(table(x.shots.side, x.corners.side), x.shots, x.corners).every((b, i) => near(b.probability, x.bets[i].probability, 1e-7) && near(b.ev, x.bets[i].ev, 1e-7) && near(x.bets[i].price, x.shots[b.shots] * x.corners[b.corners]))));
check('and those on the page, from its rounded tables', all.every((x) => combine(S.tables[x.shots.side][x.corners.side], x.shots, x.corners).every((b, i) => near(b.probability, x.bets[i].probability, 1e-4) && near(b.fair, x.bets[i].fair, 1e-4))));
check('totals and one team rise together, opposite teams do not', of(all, 'total', 'total').bets[0].probability > of(all, 'total', 'total').bets[0].apart && of(all, 'home', 'home').bets[0].probability > of(all, 'home', 'home').bets[0].apart && of(all, 'home', 'away').bets[0].probability < of(all, 'home', 'away').bets[0].apart);
await save('corners', 2101, [price('total', 9.5, 3, 1.3)], { kind: 'TEST' }); await save('corners', 2101, [price('total', 9.5, 3, 1.3)], { bookmaker: 'Another' });
check('TEST and another bookmaker are not combined with these prices', isDeepStrictEqual(await combos(2101), all));
const newer = (await save('corners', 2101, [price('total', 9.5, 2.4, 1.5)])).body.saved.find((p: any) => p.over === 2.4);
check('a newer price replaces the old one', near(of(await combos(2101), 'total', 'total', 9.5).bets[0].price, 1.95 * 2.4));
await call(`/admin/odds/${newer.id}/mistake`, {});
check('and marked as a typing error it does not count', isDeepStrictEqual(await combos(2101), all));

// ---- new results move the forecast, not what was saved
await play(2803, 0, 7, now - 2 * DAY, [15, 1], [28, 5]); archiveCornersSoon(50);
for (let i = 0; i < 40 && (await rows('source_match_id = 2101')).length < 6; i++) await new Promise((r) => setTimeout(r, 200));
check('after an import the archive follows by itself and the forecast has moved', (await rows(`source_match_id = 2101 AND side = 'home'`)).length === 2 && (await page(2101)).models[0].sides.home.expected > m.sides.home.expected);
check('saved combinations stay as they were', isDeepStrictEqual(await combos(2101), all));

// ---- kickoff, result, settlement
const early = [await save('shots', 2105, [price('home', 10.5, 2, 1.8), price('total', 24, 2, 1.8)]), await save('corners', 2105, [price('home', 4.5, 1.9, 1.9), price('total', 8.5, 2.2, 1.65)])];
check('prices are accepted until kickoff; without a result nothing is evaluated', early.every((x) => x.status === 201) && (await call('/corners/combos')).body.evaluation.length === 0 && (await combos(2105)).every((x) => x.bets.every((b: any) => b.returned === null)), early);
const ready = { market: 'shots', matchId: 2105, kind: 'REAL', bookmaker: 'Test Bookmaker', snapshots: [c4.runId], prices: [price('home', 9.5)] };
await new Promise((r) => setTimeout(r, Math.max(0, soon - Date.now()) + 300));
const pre = await rows('source_match_id = 2105');
check('after kickoff the site refuses a price and archives nothing', (await call('/admin/odds', ready)).status === 409 && (await archiveCorners(), await rows('source_match_id = 2105')).length === pre.length);
await refused('after kickoff the database refuses a price', /has started/, `INSERT INTO market_odds (kind, source_match_id, home_team_source_id, away_team_source_id, market, side, bookmaker_id, line, over_odds, under_odds, prediction_ids) SELECT kind, source_match_id, home_team_source_id, away_team_source_id, market, side, bookmaker_id, 9.5, over_odds, under_odds, prediction_ids FROM market_odds WHERE source_match_id = 2105 LIMIT 1`);
await play(2105, 4, 5, soon, [6, 0], [14, 10]);
const closed = await page(2105), done = await combos(2105), bets = (s: string, c: string) => of(done, s, c).bets.map((b: any) => b.returned);
check('a played match shows its result, with 0 corners as 0, and no new forecast', closed.status === 'closed' && closed.models.length === 0 && closed.shots === null && isDeepStrictEqual(closed.actual, { home: 6, away: 0, total: 6 }), closed.actual);
check('settled by hand: both won, one lost, a returned leg', [[bets('home', 'home'), [2 * 1.9 - 1, -1, -1, -1]], [bets('home', 'total'), [-1, 2 * 1.65 - 1, -1, -1]], [bets('total', 'home'), [0.9, -1, 0.9, -1]]].every(([a, b]) => (a as number[]).every((x, i) => near(x, (b as number[])[i]))), done.map((x) => x.bets.map((b: any) => b.returned)));
const e = (await call(`/corners/combos?competitionId=${T}`)).body.evaluation as any[], own = e.find((x) => x.relation === 'own'), mine = of(done, 'home', 'home').bets, brier = (k: string) => mine.reduce((s: number, b: any, i: number) => s + (b[k] - (i ? 0 : 1)) ** 2, 0) / 4;
check('the record of one kind of pair by hand', own.matches === 1 && own.combinations === 4 && near(own.error, brier('probability')) && near(own.bookmaker, brier('market')) && near(own.apart, brier('apart')) && own.same.happened === 1 && near(own.same.promised, mine[0].probability + mine[3].probability) && own.range === null, own);
const up = mine.filter((b: any) => b.ev > 0);
check('the return of the positive ones by hand', own.positive === up.length && (up.length ? near(own.returned, sum(up.map((b: any) => b.returned)) / up.length) && near(own.expected, sum(up.map((b: any) => b.ev)) / up.length) : own.returned === null));
check('whole lines count in the return, not in the error', e.find((x) => x.relation === 'total').error === null && e.find((x) => x.relation === 'total').combinations === 4 && e.find((x) => x.relation === 'all').combinations === 16);
check('single prices of both markets have their own record', (await call('/odds?market=shots')).body.evaluation.some((x: any) => x.model === S.model.name) && (await call('/odds?market=corners')).body.evaluation.some((x: any) => x.model === 'Corners') && (await call('/corners/record')).body.scored === 1);
for (const sql of ['UPDATE matchup_predictions SET expected = 0', 'DELETE FROM market_odds']) await refused(`refused: ${sql}`, /append-only/, sql);

// ---- the pages, rendered from the server's answers
const show = await (await import('./kairos-page.mts')).pageRenderer(`http://127.0.0.1:${PORT}`);
const open = await show('?tab=corners&league=2&match=2101'), over = await show('?tab=corners&league=2&match=2105'), record = await show('?tab=corners&view=record&league=2'), none = await show('?tab=corners&league=2&match=2104');
check('page: one form for shots and corners, three sides each', open.html.includes('data-odds="shots"') && open.html.includes('data-odds="corners"') && open.html.split('data-side-odds=').length === 7 && open.text.includes('C4 Pooled') && open.html.includes('data-save="corners"'), open.text.slice(0, 900));
check('page: the saved combinations with chance, fair price and slip', open.html.split('data-combo=').length === 9 && open.text.includes(`fair ${of(all, 'total', 'total').bets[0].fair.toFixed(2)}`) && open.text.includes(`${(100 * of(all, 'total', 'total').bets[0].probability).toFixed(1)}%`));
check('page: experimental, and what is not known', /experimental/.test(open.text) && open.text.includes('Which source the bookmaker settles by is not known') && open.text.includes('Whether the bookmaker accepts a pair on one slip') && open.text.includes('not an independent proof') && !/stake \d|guarantee/i.test(open.text));
check('page: a played match shows won and lost and no entry', over.text.includes('won') && over.text.includes('lost') && !over.html.includes('data-side-odds'), over.text.slice(-900));
check('page: the record of the combinations', record.html.includes('data-combo-record') && record.text.includes('Same team') && record.text.includes('Live record of Corners: 1 of'), record.text.slice(0, 900));
check('page: without data the reason and no number', none.text.includes('Not enough data on Club 20099') && !none.html.includes('data-side='));

console.log(failures ? `${failures} FAILED` : 'all passed');
await closePool();
process.exit(failures ? 1 : 0);
