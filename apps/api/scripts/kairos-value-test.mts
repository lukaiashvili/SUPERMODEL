// Bookmaker prices against KAIROS over HTTP on a THROW-AWAY, migrated, otherwise empty database: calculate, save, correct, read, evaluate.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/kairos-value-test.mts
// Refuses to run unless the database name contains "test". Fixtures, results and prices are synthetic; the models and the club ids are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { loadKairosModels } from '@fa/analytics/src/kairos.ts';
import { evaluate, loadBand } from '@fa/analytics/src/value.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.KAIROS_VALUE_TEST_PORT ?? 4062), TOKEN = 'kairos-value-test-only-token';
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: TOKEN, LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const { archiveKairos } = await import('../src/kairos.ts');

const db = getPool(), I = loadKairosModels().models.find((m) => m.file.generation === 'I')!, band = loadBand();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700)}`); if (!ok) failures++; };
const call = async (path: string, body?: unknown, token?: string) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}`, 'x-admin-token': token }) }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const calc = (matchId: number, markets: object) => call('/kairos/value/calculate', { matchId, markets });
const save = (matchId: number, kind: string, snapshot: string, markets: object, token = TOKEN) => call('/admin/kairos/value/snapshots', { matchId, kind, snapshot, markets }, token);
const history = async (matchId: number) => (await call(`/kairos/value/snapshots?matchId=${matchId}`)).body.snapshots as any[];
const count = async () => (await db.query('SELECT count(*)::int AS n FROM kairos_odds_snapshots')).rows[0].n as number;
const content = async (table: string, where = 'true') => (await db.query(`SELECT count(*)::int AS n, md5(string_agg(t::text, ',' ORDER BY t::text)) AS h FROM ${table} t WHERE ${where}`)).rows[0];
const refused = async (name: string, why: RegExp, sql: string) => { let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; } check(name, why.test(msg), msg); };
const price = (line: number | null, over: number | null, under: number | null, bookmaker: string | null = 'Test Bookmaker') => ({ bookmaker, line, over, under });

// ---- two leagues, real ids, made-up season
const DAY = 86_400_000, SEASON = '2026/2027', now = Date.now(), soon = now + 40_000, clubs: Record<number, number[]> = {}, calendar: Record<number, any[]> = {}, dbId: Record<number, any> = {}, region: Record<number, number> = { 2: 252, 22: 74 };
await db.query(`INSERT INTO stat_definitions (stat_key, label, scope, aggregation) SELECT k, k, 'both', 'sum' FROM unnest(ARRAY['shotsTotal','foulsCommited','offsidesCaught']) k ON CONFLICT DO NOTHING`);
for (const t of [2, 22]) {
  const old = I.file.leagues[String(t)];
  clubs[t] = old?.clubs.filter((_, i) => old.lastSeason[i] === old.season).slice(0, 8) ?? Array.from({ length: 8 }, (_, i) => t * 10_000 + i); calendar[t] = [];
  const c = (await db.query('INSERT INTO competitions (source_id, region_source_id, name) VALUES ($1,$2,$3) RETURNING id', [t, region[t], `League ${t}`])).rows[0].id;
  dbId[t] = { c, s: (await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,$3) RETURNING id', [c, SEASON, t])).rows[0].id, team: {} };
  for (const k of clubs[t]) dbId[t].team[k] = (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [k, `Club ${k}`])).rows[0].id;
}
const publish = (t: number) => ingestCalendar({ stageId: 99_000 + t, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: t, regionId: region[t], stageId: 99_000 + t, seasonId: t, seasonName: SEASON, matches: calendar[t] }] } as never });
const fx = (t: number, id: number, h: number, a: number, start: number, more = {}) => calendar[t].push({ id, stageId: 99_000 + t, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: clubs[t][h], awayTeamId: clubs[t][a], ...more });
let eventId = 1;
async function play(t: number, id: number, h: number, a: number, start: number, yh: number, ya: number, broken = false) {
  const T = [dbId[t].team[clubs[t][h]], dbId[t].team[clubs[t][a]]];
  const m = (await db.query(`INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status, import_status, last_imported_at) VALUES ($1,$2,$3,$4,$5,$6,'finished','imported',clock_timestamp()) RETURNING id`, [id, dbId[t].c, dbId[t].s, T[0], T[1], new Date(start)])).rows[0].id;
  const ev = (team: number, type: string, period = 1, outcome = 'Successful') => db.query('INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome) VALUES ($1,$2,$3,$4,$5,$6)', [m, eventId++, team, type, period, outcome]);
  for (const [i, team] of T.entries()) {
    await ev(team, 'End', 1); if (!(broken && i)) await ev(team, 'End', 2);
    await ev(team, 'Foul', 1, 'Unsuccessful');
    await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'shotsTotal',0),($1,$2,'foulsCommited',1)`, [m, team]);
    const n = [yh, ya][i];
    for (let k = 0; k < n; k++) { await ev(team, 'OffsidePass'); await ev(team, 'OffsideGiven', 1, 'Unsuccessful'); await ev(T[1 - i], 'OffsideProvoked'); }
    if (n) await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'offsidesCaught',$3)`, [m, team, n]);
  }
}
const FT = { elapsed: 'FT', homeScore: 0, awayScore: 0 };
for (const t of [2, 22]) {
  for (let w = 0; w < 3; w++) for (let i = 0; i < 4; i++) {
    const start = now - (35 - 7 * w) * DAY, a = 4 + ((i + w) % 4), id = t * 1000 + 10 * w + i;
    fx(t, id, i, a, start, FT); await play(t, id, i, a, start, 1 + ((i + w) % 3), (i * 2 + w) % 4);
  }
  fx(t, t * 1000 + 101, 0, 1, now + 2 * DAY);
}
fx(2, 2102, 2, 3, now + 30 * DAY); fx(2, 2105, 4, 5, soon); fx(2, 2106, 5, 6, now + 3 * DAY); fx(2, 2050, 6, 7, now - 4 * DAY, FT);   // 2050 was played and is not imported
await publish(2); await publish(22);

// ---- before anything is archived
const f0 = (await call('/kairos/forecast?matchId=2101')).body, mine = f0.models.find((m: any) => m.role === 'champion'), P = (side: string, line: number) => mine.sides[side].pmf.reduce((s: number, p: number, k: number) => (k > line ? s + p : s), 0) as number;
/** Prices with an 8% margin whose market probability of Over is `gap` below KAIROS's. */
const priced = (side: string, line: number, gap: number, bookmaker: string | null = 'Test Bookmaker') => { const q = P(side, line) - gap; return price(line, +(1 / (q * 1.08)).toFixed(3), +(1 / ((1 - q) * 1.08)).toFixed(3), bookmaker); };
const lineOf = (side: string) => [0.5, 1.5, 2.5, 3.5, 4.5, 5.5].reduce((x, y) => (Math.abs(P(side, y) - 0.5) < Math.abs(P(side, x) - 0.5) ? y : x));
const L = { home: lineOf('home'), away: lineOf('away'), total: lineOf('total') };
const c0 = (await calc(2101, { home: priced('home', L.home, 0) })).body;
check('an unarchived forecast can be calculated with, but not saved', c0.saving.possible === false && /not archived/.test(c0.saving.reason) && !!c0.markets.home.over, c0.saving);
const s0 = await save(2101, 'TEST', mine.snapshot, { home: priced('home', L.home, 0) });
check('saving it anyway is refused with the reason', s0.status === 409 && /not archived/.test(s0.body.error ?? s0.body.message), s0);
await archiveKairos();
const kairosBefore = await content('matchup_predictions'), modelsBefore = await content('matchup_models'), forecastBefore = (await call('/kairos/forecast?matchId=2101')).body;

// ---- calculate
const all = (await calc(2101, { home: priced('home', L.home, 0), away: priced('away', L.away, 0.05), total: priced('total', L.total, 0.13) })).body;
check('the three markets are independent: no value, not enough evidence, candidate', isDeepStrictEqual(['home', 'away', 'total'].map((s) => all.markets[s].status), ['no_value', 'within_error', 'candidate']) && all.ranking.best === 'total' && all.ranking.candidates === 1, all.markets);
check('the server gives exactly what the library gives for the archived distribution', ['home', 'away', 'total'].every((s) => {
  const m = all.markets[s], e = evaluate(band, s as never, m.over && { line: m.line, over: m.over.odds, under: m.under.odds }, mine.sides[s].pmf, { competition: 2, modelId: mine.modelId, missingMatches: 0 });
  return isDeepStrictEqual(m.over, JSON.parse(JSON.stringify(e.over))) && isDeepStrictEqual(m.under, JSON.parse(JSON.stringify(e.under)));
}));
check('the exact KAIROS version, snapshot and prediction are named', all.kairos.version === 'kairos-I-1.0' && all.kairos.snapshot === mine.snapshot && all.kairos.archivedAt && Number(all.markets.home.predictionId) > 0 && all.saving.possible, all.kairos);
check('KAIROS II is shown beside it and has no say', !!all.markets.home.kairosII && all.markets.home.kairosII.snapshot !== mine.snapshot);
const part = (await calc(2101, { home: price(L.home, 1.9, null), away: price(1.3, 1.9, 0.9), total: priced('total', L.total, 0.13) })).body;
check('an incomplete and an invalid market do not stop the third', isDeepStrictEqual(['home', 'away', 'total'].map((s) => part.markets[s].status), ['missing_odds', 'invalid_input', 'candidate']) && part.markets.away.problems.length === 2, part.markets);
const free = (await calc(2101, { total: price(L.total, 2.2, 2.2) })).body;
check('prices without a margin are questioned, not called value', free.markets.total.status === 'check_odds' && free.ranking.best === null);
const whole = (await calc(2101, { total: price(Math.floor(L.total), 1.9, 1.9), home: price(L.home + 0.25, 1.9, 1.9) })).body;
check('whole and quarter lines have refunds', whole.markets.total.over.refund > 0.05 && whole.markets.home.over.refund > 0.01, whole.markets);
const f22 = (await call('/kairos/forecast?matchId=22101')).body.models.find((m: any) => m.role === 'champion'), q22 = 1 - f22.sides.total.pmf.slice(0, Math.ceil(L.total)).reduce((a: number, b: number) => a + b, 0);
const l1 = (await calc(22101, { total: price(L.total, +(1 / ((q22 - 0.13) * 1.08)).toFixed(3), +(1 / ((1.13 - q22) * 1.08)).toFixed(3)) })).body;
check('Ligue 1 is never a candidate', l1.markets.total.over.evLow > 0 && l1.markets.total.status === 'model_not_proven' && l1.markets.total.warnings.includes('league') && l1.ranking.best === null, l1.markets.total);
const g = (await call('/kairos/forecast?matchId=2106')).body, m6 = g.models.find((m: any) => m.role === 'champion'), q6 = 1 - m6.sides.total.pmf.slice(0, Math.ceil(L.total)).reduce((a: number, b: number) => a + b, 0);
const miss = (await calc(2106, { total: price(L.total, +(1 / ((q6 - 0.13) * 1.08)).toFixed(3), +(1 / ((1.13 - q6) * 1.08)).toFixed(3)) })).body;
check('an earlier match that is not imported: never a candidate', g.notImported === 1 && miss.kairos.missingMatches === 1 && miss.markets.total.over.evLow > 0 && miss.markets.total.status === 'unreliable_data' && miss.ranking.best === null, { n: g.notImported, m: miss.markets.total });
check('bad requests', (await calc(999999, { home: price(1.5, 2, 1.8) })).status === 404 && (await calc(2101, { corners: price(1.5, 2, 1.8) })).status === 400 && (await calc(2101, { home: { ...price(1.5, 2, 1.8), line: '1.5' } })).status === 400);
check('calculating stores nothing at all', (await count()) === 0 && (await db.query('SELECT count(*)::int AS n FROM bookmakers')).rows[0].n === 0 && isDeepStrictEqual(await content('matchup_models'), modelsBefore));

// ---- save
const snap = mine.snapshot, three = { home: priced('home', L.home, 0), away: priced('away', L.away, 0.05), total: priced('total', L.total, 0.13) };
check('saving needs the admin token', (await save(2101, 'REAL', snap, three, '')).status === 401 && (await save(2101, 'REAL', snap, three, 'wrong')).status === 401 && (await count()) === 0);
check('the type must be named', (await save(2101, '', snap, three)).status === 400 && (await call('/admin/kairos/value/snapshots', { matchId: 2101, snapshot: snap, markets: three }, TOKEN)).status === 400);
check('one bad market and nothing is saved', (await save(2101, 'REAL', snap, { ...three, away: price(1.5, 1.9, null) })).status === 400 && (await save(2101, 'REAL', snap, { ...three, away: { ...three.away, bookmaker: ' ' } })).status === 400 && (await save(2101, 'REAL', snap, {})).status === 400 && (await count()) === 0);
check('a forecast that moved on since the calculation is refused', (await save(2101, 'REAL', 'a'.repeat(64), three)).status === 409);
const real = await save(2101, 'REAL', snap, three), r = real.body.saved ?? [];
check('all three are saved, the poor prices too', real.status === 201 && r.length === 3 && r.every((s: any) => s.kind === 'REAL'), real);
check('a saved row holds the prices, the whole analysis and every version', r.every((s: any) => {
  const m = all.markets[s.side], x = s.result;
  return s.line === m.line && s.over === m.over.odds && s.predictionId === m.predictionId && isDeepStrictEqual(x.over, m.over) && isDeepStrictEqual(x.under, m.under) && x.status === m.status && x.overround === m.overround
    && x.kairos.snapshot === snap && x.engine.sha256.length === 64 && x.uncertainty === 'kairos-band-1.1' && s.enteredAt < s.kickoffAt && isDeepStrictEqual(x.warnings, m.warnings);
}), r);
const archived = (await db.query(`SELECT s.side, s.line::float8 AS line, s.over_odds::float8 AS over, s.under_odds::float8 AS under, s.result, p.forecast->'pmf' AS pmf, v.params FROM kairos_odds_snapshots s JOIN matchup_predictions p ON p.id = s.prediction_id JOIN matchup_models v ON v.sha256 = s.value_model_sha256`)).rows;
check('every saved result can be repeated from the archive alone', archived.length === 3 && archived.every((a) => { const e = evaluate(a.params.uncertainty, a.side, a, a.pmf, { competition: 2, modelId: a.result.kairos.modelId, missingMatches: a.result.kairos.missingMatches }); return isDeepStrictEqual(JSON.parse(JSON.stringify([e.over, e.under, e.status])), [a.result.over, a.result.under, a.result.status]); }));
const trial = await save(2101, 'TEST', snap, { home: price(L.home, 1.8, 1.9, 'test BOOKMAKER') });
check('a bookmaker in other letters is the same one; TEST is saved beside REAL', trial.status === 201 && trial.body.saved[0].kind === 'TEST' && trial.body.saved[0].bookmaker === 'Test Bookmaker' && (await db.query('SELECT count(*)::int AS n FROM bookmakers')).rows[0].n === 1, trial);

// ---- corrections
const wrong = r.find((s: any) => s.side === 'home').id, fix = { ...three.home, over: 1.77 };
check('a correction must stay in its market and type', (await save(2101, 'TEST', snap, { home: { ...fix, replacesId: Number(wrong) } })).status === 409 && (await save(2101, 'REAL', snap, { away: { ...fix, replacesId: Number(wrong) } })).status === 409);
const fixed = await save(2101, 'REAL', snap, { home: { ...fix, replacesId: Number(wrong) } });
check('a correction is a new row; the wrong one stays and is marked', fixed.status === 201 && Number(fixed.body.saved[0].replacesId) === Number(wrong) && (await history(2101)).find((s) => s.id === wrong).replacedBy === fixed.body.saved[0].id, fixed);
check('a row can be corrected only once', (await save(2101, 'REAL', snap, { home: { ...fix, replacesId: Number(wrong) } })).status === 409);

// ---- the database itself
const saved = await content('kairos_odds_snapshots'), columns = 'kind, source_match_id, home_team_source_id, away_team_source_id, side, bookmaker_id, line, over_odds, under_odds, prediction_id, value_model_sha256, result';
const copy = (change: Record<string, string>, id = wrong) => `INSERT INTO kairos_odds_snapshots (${columns}) SELECT ${columns.split(', ').map((c) => change[c] ?? c).join(', ')} FROM kairos_odds_snapshots WHERE id = ${id}`;
for (const sql of ['UPDATE kairos_odds_snapshots SET over_odds = 9', `UPDATE kairos_odds_snapshots SET kind = 'REAL'`, 'DELETE FROM kairos_odds_snapshots', 'TRUNCATE kairos_odds_snapshots']) await refused(`refused: ${sql}`, /append-only/, sql);
const other = async (where: string) => String((await db.query(`SELECT id FROM matchup_predictions WHERE market = 'team_offsides' AND ${where} LIMIT 1`)).rows[0].id);
await refused('refused: the forecast of another match', /not the archived KAIROS champion/, copy({ prediction_id: await other(`source_match_id = 2106 AND side = 'home' AND forecast->>'role' = 'champion'`) }));
await refused('refused: the forecast of another market', /not the archived KAIROS champion/, copy({ prediction_id: await other(`source_match_id = 2101 AND side = 'away' AND forecast->>'role' = 'champion'`) }));
await refused('refused: KAIROS II as the reference', /not the archived KAIROS champion/, copy({ prediction_id: await other(`source_match_id = 2101 AND side = 'home' AND forecast->>'role' <> 'champion'`) }));
await refused('refused: a forecast that does not exist', /not the archived KAIROS champion/, copy({ prediction_id: '999999999' }));
await refused('refused: exchanged teams', /differ from the season calendar/, copy({ home_team_source_id: 'away_team_source_id', away_team_source_id: 'home_team_source_id' }));
await refused('refused: a line of 1.3', /line_check/, copy({ line: '1.3' }));
await refused('refused: odds of 1', /over_odds_check/, copy({ over_odds: '1' }));
await refused('refused: an unknown type', /kind_check/, copy({ kind: `'MAYBE'` }));
check('nothing of that was stored', isDeepStrictEqual(await content('kairos_odds_snapshots'), saved));

// ---- kickoff and evaluation
const soonForecast = (await call('/kairos/forecast?matchId=2105')).body.models.find((m: any) => m.role === 'champion');
const early = await save(2105, 'REAL', soonForecast.snapshot, { total: price(2.5, 1.9, 1.9), home: price(1.5, 1.9, 1.9) }), last = await save(2105, 'REAL', soonForecast.snapshot, { total: price(2.5, 2.0, 1.8) });
await save(2105, 'TEST', soonForecast.snapshot, { total: price(2.5, 5, 1.2) });
check('prices are accepted until kickoff', early.status === 201 && last.status === 201, [early, last]);
await new Promise((x) => setTimeout(x, Math.max(0, soon - Date.now()) + 300));
const late = await save(2105, 'REAL', soonForecast.snapshot, { total: price(2.5, 1.9, 1.9) });
check('after kickoff the site refuses', late.status === 409, late);
await refused('after kickoff the database refuses', /has started/, copy({}, last.body.saved?.[0].id));
await play(2, 2105, 4, 5, soon, 3, 1);
const view = (await db.query('SELECT * FROM kairos_odds_evaluation ORDER BY id')).rows, at = (id: number) => view.filter((v) => v.source_match_id === id);
check('the evaluation holds REAL prices only and leaves corrected ones out', view.length === 6 && at(2101).length === 3 && !view.some((v) => v.id === wrong) && at(2105).length === 3, view.map((v) => [v.id, v.source_match_id, v.side]));
check('it knows the result and the last price before kickoff', at(2105).every((v) => v.actual === (v.side === 'total' ? 4 : 3)) && isDeepStrictEqual(at(2105).filter((v) => v.side === 'total').map((v) => v.latest), [false, true]) && at(2101).every((v) => v.actual === null), at(2105));
check('an unproven result stays unknown', await (async () => { await db.query(`DELETE FROM match_events WHERE type_name = 'End' AND period = 2 AND match_id = (SELECT id FROM matches WHERE source_id = 2105)`); return (await db.query('SELECT actual FROM kairos_odds_evaluation WHERE source_match_id = 2105')).rows.every((v) => v.actual === null); })());

// ---- KAIROS does not notice
check('no archived KAIROS forecast changed', isDeepStrictEqual(await content('matchup_predictions'), kairosBefore));
check('KAIROS forecasts the same as before any price was saved', isDeepStrictEqual((await call('/kairos/forecast?matchId=2101')).body.models.map((m: any) => m.sides), forecastBefore.models.map((m: any) => m.sides)));
check('a new KAIROS run stores nothing new because of prices', (await archiveKairos()).predictions === 0 && isDeepStrictEqual(await content('matchup_predictions'), kairosBefore));
check('only the calculation itself was added to the model archive', (await db.query(`SELECT count(*)::int AS n FROM matchup_models WHERE version LIKE 'kairos-value-%'`)).rows[0].n === 1 && (await content('matchup_models')).n === modelsBefore.n + 1);

// ---- new results after saving: the saved row stays, the old snapshot can no longer be saved against
await play(2, 2803, 0, 7, now - 2 * DAY, 6, 0);
await archiveKairos();
const kept = (await history(2101)).find((s) => s.id === r[0].id);
check('after a new result the old numbers are refused and the saved ones stay', (await save(2101, 'REAL', snap, three)).status === 409 && isDeepStrictEqual({ ...kept, replacedBy: null }, { ...r[0], replacedBy: null }), kept);

// ---- the page, rendered from the server's answers
const show = await (await import('./kairos-page.mts')).pageRenderer(`http://127.0.0.1:${PORT}`), React = (await import('react')).default, { renderToString } = await import('react-dom/server');
const page = await show('?tab=kairos&league=2&match=2101'), closed = await show('?tab=kairos&league=2&match=2105');
check('page: the section with its three markets, Calculate and Save', page.text.includes('Bookmaker Odds & Betting Value') && ['home', 'away', 'total'].every((s) => page.html.includes(`data-market="${s}"`)) && page.text.includes('Calculate') && page.text.includes('Save…'), page.text.slice(-1500));
check('page: the saved prices, corrected ones marked', (await history(2101)).every((s) => page.html.includes(`data-snapshot="${s.id}"`)) && page.text.includes('corrected by') && page.text.includes('TEST'));
check('page: a played match shows its saved prices and no form', closed.html.includes('data-history') && !closed.html.includes('data-market='));
const { ValueResult, Verdict } = await import('../../web/src/components/KairosValue.tsx'), text = (el: any) => renderToString(el).replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '|');
const names = { home: 'H', away: 'A', total: 'T' };
check('page: the exact sentence when nothing qualifies', text(React.createElement(Verdict, { r: free, name: names })).includes('No reliable value identified for this fixture.') && text(React.createElement(Verdict, { r: all, name: names })).includes('Best candidate: T, Over'));
const shown = text(React.createElement(ValueResult, { m: all.markets.total })), v = all.markets.total.over, pc = (x: number) => `${(x * 100).toFixed(1)}%`;
check('page: every number of a market', [v.odds.toFixed(2), pc(v.probability), pc(v.market), v.fairOdds.toFixed(2), `+${pc(v.ev)}`, `+${pc(v.evLow)}`, `+${pc(v.relativeEdge)}`, `Bookmaker margin ${pc(all.markets.total.overround)}`].every((x) => shown.includes(x)), shown);

console.log(failures ? `${failures} FAILED` : 'all passed');
await closePool();
process.exit(failures ? 1 : 0);
