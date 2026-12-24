// Bookmaker prices for Throw Ins and Fouls over HTTP on a THROW-AWAY, migrated, otherwise empty database: save, mark a mistake, kickoff, result, evaluation.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/odds-test.mts
// Refuses to run unless the database name contains "test". Fixtures, results and prices are synthetic; the models and the club ids are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { loadMaximus } from '@fa/analytics/src/maximus.ts';
import { compare } from '@fa/analytics/src/odds.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.ODDS_TEST_PORT ?? 4078), TOKEN = 'odds-test-only-token';
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: TOKEN, LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const { archiveMaximus } = await import('../src/maximus.ts'), { archiveHector } = await import('../src/hector.ts');

const db = getPool();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700)}`); if (!ok) failures++; };
const call = async (path: string, body?: unknown, token?: string) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const count = async (table = 'market_odds') => (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
const content = async (table: string, where = 'true') => (await db.query(`SELECT count(*)::int AS n, md5(string_agg(t::text, ',' ORDER BY t::text)) AS h FROM ${table} t WHERE ${where}`)).rows[0];
const refused = async (name: string, why: RegExp, sql: string) => { let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; } check(name, why.test(msg), msg); };

// ---- one league, real ids, made-up season
const DAY = 86_400_000, SEASON = '2026/2027', T = 2, now = Date.now(), soon = now + 30_000, calendar: any[] = [], team: Record<number, number> = {};
const old = loadMaximus().file.leagues[String(T)], clubs = old.clubs.filter((_: number, i: number) => old.lastSeason[i] === old.season).slice(0, 8);
await db.query(`INSERT INTO stat_definitions (stat_key, label, scope, aggregation) SELECT k, k, 'both', 'sum' FROM unnest(ARRAY['shotsTotal','foulsCommited','throwInsTotal']) k ON CONFLICT DO NOTHING`);
const comp = (await db.query(`INSERT INTO competitions (source_id, region_source_id, name) VALUES (${T}, 252, 'Premier League') RETURNING id`)).rows[0].id;
const season = (await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,$3) RETURNING id', [comp, SEASON, T])).rows[0].id;
for (const c of clubs) team[c] = (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [c, `Club ${c}`])).rows[0].id;
const publish = () => ingestCalendar({ stageId: 99_002, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: T, regionId: 252, stageId: 99_002, seasonId: T, seasonName: SEASON, matches: calendar }] } as never });
const fx = (id: number, h: number, a: number, start: number, more = {}) => calendar.push({ id, stageId: 99_002, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: clubs[h], awayTeamId: clubs[a], ...more });
let eventId = 1;
async function play(id: number, h: number, a: number, start: number, throws: [number, number], fouls: [number, number]) {
  const sides = [team[clubs[h]], team[clubs[a]]];
  const m = (await db.query(`INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status, import_status, last_imported_at, home_score, away_score) VALUES ($1,$2,$3,$4,$5,$6,'finished','imported',clock_timestamp(),0,0) RETURNING id`, [id, comp, season, sides[0], sides[1], new Date(start)])).rows[0].id;
  for (const [i, x] of sides.entries()) {
    const ev = (type: string, period: number, outcome: string, n = 1) => db.query('INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome) SELECT $1, $2::int + g, $3, $4, $5, $6 FROM generate_series(1, $7::int) g', [m, (eventId += n + 1) - n - 1, x, type, period, outcome, n]);
    await ev('End', 1, 'Successful'); await ev('End', 2, 'Successful'); await ev('Foul', 1, 'Unsuccessful', fouls[i]);
    await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'shotsTotal',0),($1,$2,'foulsCommited',$3),($1,$2,'throwInsTotal',$4)`, [m, x, fouls[i], throws[i]]);
  }
}
for (let w = 0; w < 3; w++) for (let i = 0; i < 4; i++) {
  const start = now - (35 - 7 * w) * DAY, id = 2000 + 10 * w + i;
  fx(id, i, 4 + ((i + w) % 4), start, { elapsed: 'FT', homeScore: 0, awayScore: 0 }); await play(id, i, 4 + ((i + w) % 4), start, [16 + ((3 * i + w) % 9), 15 + ((5 * i + w) % 9)], [8 + ((i + w) % 6), 9 + ((i * 2 + w) % 7)]);
}
fx(2101, 0, 1, now + 2 * DAY); fx(2102, 2, 3, now + 30 * DAY); fx(2105, 4, 5, soon); fx(2106, 5, 6, now + 3 * DAY);
await publish();

// ---- saving archives what is missing: no scheduled task has run here
const FORECAST = { throwins: 'maximus', fouls: 'hector' } as const, STORED = { throwins: 'team_throw_ins', fouls: 'team_fouls' } as const;
type M = keyof typeof FORECAST;
const models = async (m: M, id: number) => (await call(`/${FORECAST[m]}/forecast?matchId=${id}`)).body.models as any[];
const save = async (market: M, matchId: number, prices: object[], more: object = {}, token = TOKEN) => call('/admin/odds', { market, matchId, kind: 'REAL', bookmaker: 'Test Bookmaker', snapshots: (await models(market, matchId)).map((x) => x.snapshot), prices, ...more }, token);
const read = async (market: M, matchId: number) => (await call(`/odds?market=${market}&matchId=${matchId}`)).body.prices as any[];
const price = (side: string, line: number, over = 1.9, under = 1.85) => ({ side, line, over, under });
const many = [price('home', 19.5), price('home', 20), price('home', 20.5, 2.1, 1.7), price('away', 18.5), price('away', 19), price('total', 38.5), price('total', 39.5, 2.05, 1.75), price('total', 40)];

check('nothing is archived before', (await count('matchup_predictions')) === 0);
check('saving needs the admin token', (await save('throwins', 2101, many, {}, '')).status === 401 && (await save('throwins', 2101, many, {}, 'wrong')).status === 401);
check('the type, a bookmaker and a price are needed', (await save('throwins', 2101, many, { kind: undefined })).status === 400 && (await save('throwins', 2101, many, { bookmaker: ' ' })).status === 400 && (await save('throwins', 2101, [])).status === 400);
check('one bad price and nothing is saved', (await save('throwins', 2101, [...many, price('away', 19.3)])).status === 400 && (await save('throwins', 2101, [...many, price('away', 21, 1)])).status === 400 && (await save('throwins', 2101, [...many, price('home', 20)])).status === 400);
check('another forecast than the current one is refused', (await save('throwins', 2101, many, { snapshots: ['a'.repeat(64)] })).status === 409);
check('offsides are not taken here', (await call('/admin/odds', { market: 'offsides', matchId: 2101, kind: 'REAL', bookmaker: 'X', snapshots: ['a'.repeat(64)], prices: many }, TOKEN)).status === 400);
const far = await save('throwins', 2102, many);
check('too early: a clear reason', far.status === 409 && /from 10 days before kickoff/.test(far.body.error), far);
check('nothing of that was stored', (await count()) === 0 && (await count('bookmakers')) === 0 && (await count('matchup_predictions')) === 0);

const shown = await models('throwins', 2101), one = await save('throwins', 2101, many), saved = one.body.saved ?? [];
check('eight lines are saved at once, typed once for both models', one.status === 201 && saved.length === 8 && saved.every((p: any) => isDeepStrictEqual(p.models.map((m: any) => m.name), ['MAXIMUS', 'Achilles'])), one);
check('saving archived the forecasts of all open matches, for both models', (await db.query(`SELECT count(DISTINCT (source_match_id, model_sha256))::int AS n FROM matchup_predictions WHERE market = 'team_throw_ins'`)).rows[0].n === 6 && (await archiveMaximus()).predictions === 0);
check('every number is that of the forecast on the screen', saved.every((p: any) => p.models.every((m: any, i: number) => { const c = compare(shown[i].sides[p.side].pmf, p); return near(m.over.probability, c.over.probability) && near(m.under.ev, c.under.ev) && near(m.refund, c.refund); })) && saved.find((p: any) => p.line === 20).models[0].refund > 0.03, saved[0]);
const foul = await save('fouls', 2101, [price('home', 10.5), price('away', 11.5), price('total', 22.5)], { bookmaker: 'test BOOKMAKER' });
check('fouls with one model; the bookmaker in other letters is the same one', foul.status === 201 && foul.body.saved.every((p: any) => p.models.length === 1 && p.models[0].name === 'Hector' && p.bookmaker === 'Test Bookmaker') && (await count('bookmakers')) === 1, foul);
check('the markets do not mix', (await read('throwins', 2101)).length === 8 && (await read('fouls', 2101)).length === 3);
const trial = await save('fouls', 2101, [price('home', 10.5, 5, 1.1)], { kind: 'TEST' });
check('TEST is kept apart and does not replace a REAL price', trial.status === 201 && (await read('fouls', 2101)).filter((p) => p.side === 'home').every((p) => p.counts));

// ---- a newer price, a typing error
const newer = (await save('throwins', 2101, [price('home', 19.5, 1.8, 1.95)])).body.saved[0], first = saved.find((p: any) => p.side === 'home' && p.line === 19.5);
const states = async () => { const x = await read('throwins', 2101); return [first.id, newer.id].map((id) => x.find((p) => p.id === id)).map((p) => [p.counts, p.mistake]); };
check('of two prices for one line the later counts, both stay', isDeepStrictEqual(await states(), [[false, false], [true, false]]), await states());
check('a mistake needs the token and an existing price', (await call(`/admin/odds/${newer.id}/mistake`, {})).status === 401 && (await call('/admin/odds/999999/mistake', {}, TOKEN)).status === 404 && (await count('market_odds_mistakes')) === 0);
const marked = [(await call(`/admin/odds/${newer.id}/mistake`, {}, TOKEN)).status, (await call(`/admin/odds/${newer.id}/mistake`, {}, TOKEN)).status];
check('a price marked as a mistake stays and does not count; the earlier one counts again', isDeepStrictEqual(marked, [200, 200]) && isDeepStrictEqual(await states(), [[true, false], [false, true]]), marked);

// ---- the database itself
const before = await content('market_odds'), columns = 'kind, source_match_id, home_team_source_id, away_team_source_id, market, side, bookmaker_id, line, over_odds, under_odds, prediction_ids';
const copy = (change: Record<string, string>, id = first.id) => `INSERT INTO market_odds (${columns}) SELECT ${columns.split(', ').map((c) => change[c] ?? c).join(', ')} FROM market_odds WHERE id = ${id}`;
for (const t of ['market_odds', 'market_odds_mistakes']) for (const sql of [`UPDATE ${t} SET ${t === 'market_odds' ? 'over_odds = 9' : 'marked_at = now()'}`, `DELETE FROM ${t}`, `TRUNCATE ${t} CASCADE`]) await refused(`refused: ${sql}`, /append-only/, sql);
const other = async (where: string) => `ARRAY[${(await db.query(`SELECT id FROM matchup_predictions WHERE ${where} LIMIT 1`)).rows[0].id}]::bigint[]`;
await refused('refused: the forecast of another match', /not all archived forecasts/, copy({ prediction_ids: await other(`source_match_id = 2106 AND side = 'home' AND market = 'team_throw_ins'`) }));
await refused('refused: the forecast of another side', /not all archived forecasts/, copy({ prediction_ids: await other(`source_match_id = 2101 AND side = 'away' AND market = 'team_throw_ins'`) }));
await refused('refused: the forecast of another market', /not all archived forecasts/, copy({ prediction_ids: await other(`source_match_id = 2101 AND side = 'home' AND market = 'team_fouls'`) }));
await refused('refused: the same forecast twice', /not all archived forecasts/, copy({ prediction_ids: 'ARRAY[prediction_ids[1], prediction_ids[1]]' }));
await refused('refused: no forecast', /prediction_ids_check|null value/, copy({ prediction_ids: `'{}'::bigint[]` }));
await refused('refused: exchanged teams', /differ from the season calendar/, copy({ home_team_source_id: 'away_team_source_id', away_team_source_id: 'home_team_source_id' }));
await refused('refused: a line of 1.3', /line_check/, copy({ line: '1.3' }));
await refused('refused: odds of 1', /over_odds_check/, copy({ over_odds: '1' }));
await refused('refused: an unknown type', /kind_check/, copy({ kind: `'MAYBE'` }));
check('nothing of that was stored', isDeepStrictEqual(await content('market_odds'), before));

// ---- kickoff, result, evaluation
const A = [price('home', 18.5, 2, 1.8), price('home', 22, 2, 1.8), price('total', 39.5, 2.4, 1.55)];
const inTime = await save('throwins', 2105, A), foulInTime = await save('fouls', 2105, [price('total', 22.5)]);
check('prices are accepted until kickoff', inTime.status === 201 && foulInTime.status === 201, [inTime, foulInTime]);
const waiting = (await call('/odds?market=throwins')).body;
check('without a result nothing is evaluated', waiting.evaluation.length === 0 && waiting.prices.every((p: any) => p.actual === null && p.won === null));
const forecasts = await content('matchup_predictions');
await new Promise((x) => setTimeout(x, Math.max(0, soon - Date.now()) + 300));
const id = inTime.body.saved[0].id, late = await call('/admin/odds', { market: 'throwins', matchId: 2105, kind: 'REAL', bookmaker: 'Test Bookmaker', snapshots: shown.map((m) => m.snapshot), prices: A }, TOKEN);
check('after kickoff the site refuses a price and a mistake', late.status === 409 && (await call(`/admin/odds/${id}/mistake`, {}, TOKEN)).status === 409, late);
await refused('after kickoff the database refuses a price', /has started/, copy({}, id));
await refused('after kickoff the database refuses a mistake', /has started/, `INSERT INTO market_odds_mistakes (odds_id) VALUES (${id})`);
await play(2105, 4, 5, soon, [22, 15], [10, 12]);
const done = (await call('/odds?market=throwins&competitionId=2')).body, mine = done.prices.filter((p: any) => p.fixture.id === 2105);
check('the result is attached: won, returned, lost', isDeepStrictEqual(mine.map((p: any) => [p.side, p.line, p.actual, p.won]), [['home', 18.5, 22, 'over'], ['home', 22, 22, 'refund'], ['total', 39.5, 37, 'under']]), mine);
const e = (side: string, model = 'MAXIMUS') => done.evaluation.find((x: any) => x.side === side && x.model === model), q = (line: number, i = 0) => mine.find((p: any) => p.line === line).models[i], half = (x: number, y: number) => (x - y) ** 2;
check('the evaluation compares model and bookmaker by hand', e('all').matches === 1 && e('all').prices === 3 && near(e('all').error, (half(q(18.5).over.probability, 1) + half(q(39.5).over.probability, 0)) / 2) && near(e('all').bookmaker, (half(q(18.5).over.market, 1) + half(q(39.5).over.market, 0)) / 2)
  && near(e('home').error, half(q(18.5).over.probability, 1)) && near(e('total', 'Achilles').error, half(q(39.5, 1).over.probability, 0)) && e('all').range === null && !e('away'), done.evaluation);
const back = [[18.5, 1, -1], [22, 0, 0], [39.5, -1, 0.55]].flatMap(([line, over, under]) => { const m = q(line); return [...(m.over.ev > 0 ? [over] : []), ...(m.under.ev > 0 ? [under] : [])]; });
check('the return of the sides with a positive EV by hand', e('all').positive === back.length && (back.length ? near(e('all').returned, back.reduce((a, b) => a + b, 0) / back.length) : e('all').returned === null), [back, e('all')]);
check('fouls are evaluated on their own', (await call('/odds?market=fouls')).body.evaluation.find((x: any) => x.side === 'total').model === 'Hector');

// ---- the models do not notice
check('prices added and changed no forecast', isDeepStrictEqual(await content('matchup_predictions'), forecasts));
check('a new archive run stores nothing because of prices', isDeepStrictEqual(await content('market_odds', `source_match_id = 2101`), before) && (await count('kairos_odds_snapshots')) === 0);
await play(2803, 0, 7, now - 2 * DAY, [30, 10], [20, 5]); await archiveMaximus(); await archiveHector();
check('after a new result the forecast moves and the saved comparison stays', (await models('throwins', 2101))[0].sides.home.expected !== shown[0].sides.home.expected && near((await read('throwins', 2101)).find((p) => p.id === first.id).models[0].over.probability, first.models[0].over.probability));

// ---- the pages, rendered from the server's answers
const show = await (await import('./kairos-page.mts')).pageRenderer(`http://127.0.0.1:${PORT}`);
const page = await show('?tab=maximus&league=2&match=2101'), second = await show('?tab=maximus&model=achilles&league=2&match=2101'), closed = await show('?tab=maximus&league=2&match=2105'), fouls = await show('?tab=hector&league=2&match=2101'), record = await show('?tab=maximus&view=record&league=2'), offsides = await show('?tab=kairos&league=2&match=2101');
check('page: entry for all three sides against both models, whichever is chosen', [page, second].every((x) => ['home', 'away', 'total'].every((s) => x.html.includes(`data-side-odds="${s}"`)) && x.text.includes('MAXIMUS: Over') && x.text.includes('Achilles: Over')) && fouls.text.includes('Hector: Over'), page.text.slice(-1200));
check('page: every saved price, the mistake marked', (await read('throwins', 2101)).every((p) => page.html.includes(`data-price="${p.id}"`)) && page.text.includes('mistake'));
check('page: it says what is not known', page.text.includes('is not known yet') && page.text.includes('Which source the bookmaker settles by is not known') && !/candidate/i.test(page.text));
check('page: a played match shows prices with results and no entry', closed.text.includes('Stake returned') && !closed.html.includes('data-side-odds'), closed.text.slice(-900));
check('page: the record compares with the bookmaker', record.html.includes('data-evaluation') && record.text.includes('too few matches'), record.text.slice(-900));
check('page: offsides keep their own section', !offsides.html.includes('data-odds='));

console.log(failures ? `${failures} FAILED` : 'all passed');
await closePool();
process.exit(failures ? 1 : 0);
