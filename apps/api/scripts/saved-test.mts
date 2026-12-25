// Saving a forecast in every market over HTTP on a THROW-AWAY, migrated, otherwise empty database: save, refuse, kick off, attach the result, count.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/saved-test.mts
// Refuses to run unless the database name contains "test". Fixtures and results are synthetic; the models and the club ids are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { loadKairosModels } from '@fa/analytics/src/kairos.ts';
import { loadVortexRuns } from '@fa/analytics/src/vortex.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.SAVED_TEST_PORT ?? 4069), TOKEN = 'saved-test-only-token';
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: TOKEN, LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const { archiveKairos } = await import('../src/kairos.ts'), { archiveMaximus } = await import('../src/maximus.ts'), { archiveTeams } = await import('../src/vortex.ts'), { archiveHector } = await import('../src/hector.ts'), { archiveNemesis } = await import('../src/nemesis.ts');

const db = getPool(), { runs } = loadVortexRuns(), run = (m: string) => runs.find((r) => r.run.model === m)!, B2 = run('B2'), C1 = run('C1'), C4 = run('C4'), C5 = run('C5');
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail)?.slice(0, 900)}`); if (!ok) failures++; };
const call = async (path: string, body?: unknown, token: string | null = TOKEN) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const save = (b: object, token: string | null = TOKEN) => call('/admin/saved', { kind: 'REAL', ...b }, token);
const saved = async (q = '') => (await call(`/saved${q}`)).body;
const content = async (where: string) => (await db.query(`SELECT count(*)::int AS n, md5(string_agg(p::text, ',' ORDER BY id)) AS h FROM matchup_predictions p WHERE ${where}`)).rows[0];
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const MARKS = `market LIKE 'saved/%'`, ARCHIVE = `market NOT LIKE 'saved/%'`;

// ---- one league, the clubs the models know, three earlier rounds
const DAY = 86_400_000, SEASON = '2026/2027', clubs = B2.run.leagues['2'].teams.filter((t) => loadKairosModels().models[0].file.leagues['2'].clubs.includes(t)).slice(0, 12), ids = new Map<number, number>();
const comp = (await db.query(`INSERT INTO competitions (source_id, region_source_id, name) VALUES (2, 252, 'Premier League') RETURNING id`)).rows[0].id, season = (await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,2) RETURNING id', [comp, SEASON])).rows[0].id;
for (const [i, c] of clubs.entries()) ids.set(c, (await db.query('INSERT INTO teams (source_id, name) VALUES ($1,$2) RETURNING id', [c, `Club ${i}`])).rows[0].id);
await db.query(`INSERT INTO stat_definitions (stat_key, label, scope, aggregation) SELECT k, k, 'both', 'sum' FROM unnest(ARRAY['shotsTotal','foulsCommited','offsidesCaught','throwInsTotal']) k ON CONFLICT DO NOTHING`);
const calendar: any[] = [];
const fx = (id: number, h: number, a: number, start: number, more = {}) => calendar.push({ id, stageId: 99_002, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: clubs[h], awayTeamId: clubs[a], ...more });
const publish = () => ingestCalendar({ stageId: 99_002, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: 2, regionId: 252, stageId: 99_002, seasonId: 2, seasonName: SEASON, matches: calendar }] } as never });
let ev = 1;
const PLAYERS = (await db.query(`INSERT INTO players (source_id, name) SELECT n, 'Player ' || n FROM generate_series(1, 20) n RETURNING id`)).rows.map((r) => r.id as number);
/** A finished match as the importer stores it, with its counts of shots, offsides, throw-ins, fouls (1 each unless given) and yellow cards [home, away]. broken: half an event stream, so nothing is proven. */
async function play(id: number, h: number, a: number, start: number, n: { shots: number[]; offsides: number[]; throwins: number[]; fouls?: number[]; cards?: number[] }, broken = false) {
  const T = [ids.get(clubs[h])!, ids.get(clubs[a])!];
  const m = (await db.query(`INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status, import_status, last_imported_at, home_score, away_score) VALUES ($1,$2,$3,$4,$5,$6,'finished','imported',clock_timestamp(),0,0) RETURNING id`, [id, comp, season, T[0], T[1], new Date(start)])).rows[0].id;
  for (const [i, team] of T.entries()) for (let k = 0; k < 10; k++) await db.query('INSERT INTO match_lineups (match_id, team_id, player_id, is_starter, played) VALUES ($1,$2,$3,true,true)', [m, team, PLAYERS[10 * i + k]]);
  const event = async (team: number, type: string, period = 1, outcome = 'Successful') => (await db.query(`INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [m, ev++, team, type, period, outcome])).rows[0].id;
  for (const [i, team] of T.entries()) {
    await event(team, 'End', 1); if (!(broken && i)) await event(team, 'End', 2);
    const fouls = n.fouls?.[i] ?? 1;
    for (let k = 0; k < fouls; k++) await event(team, 'Foul', 1, 'Unsuccessful');
    for (let k = 0; k < (n.cards?.[i] ?? 0); k++) await db.query(`INSERT INTO match_events (match_id, source_event_id, team_id, type_name, period, outcome, card_type, player_id, minute, second) VALUES ($1,$2,$3,'Card',1,'Successful','Yellow',$4,20,0)`, [m, ev++, team, PLAYERS[10 * i + k]]);
    for (let k = 0; k < n.shots[i]; k++) await db.query(`INSERT INTO shot_events (event_id, match_id, team_id, outcome, is_own_goal, is_on_target) VALUES ($1,$2,$3,'missed',false,false)`, [await event(team, 'MissedShots'), m, team]);
    for (let k = 0; k < n.offsides[i]; k++) { await event(team, 'OffsidePass'); await event(team, 'OffsideGiven', 1, 'Unsuccessful'); await event(T[1 - i], 'OffsideProvoked'); }
    for (const [key, v] of [['shotsTotal', n.shots[i]], ['foulsCommited', fouls], ['throwInsTotal', n.throwins[i]], ['offsidesCaught', n.offsides[i]]] as const) if (v || key === 'shotsTotal') await db.query('INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,$3,$4)', [m, team, key, v]);
  }
}
const now = Date.now(), soon = now + 22_000;
for (let w = 0; w < 3; w++) for (let i = 0; i < 6; i++) { const id = 100 + 10 * w + i, start = now - (28 - 7 * w) * DAY; fx(id, i, 6 + ((i + w) % 6), start, { elapsed: 'FT', homeScore: 0, awayScore: 0 }); await play(id, i, 6 + ((i + w) % 6), start, { shots: [0, 0], offsides: [(i + w) % 3, i % 3], throwins: [16 + i, 14 + w], fouls: [9 + i, 8 + w], cards: [i % 4, 1 + w] }); }
fx(201, 0, 1, soon); fx(202, 2, 3, soon); fx(203, 4, 5, now + 3 * DAY); fx(204, 6, 7, now + 30 * DAY); fx(205, 8, 9, now - DAY); fx(206, 0, 2, now + 5 * DAY, { elapsed: 'Post' });
await publish();

const snap = { offsides: async (id: number) => (await call(`/kairos/forecast?matchId=${id}`)).body.models?.[0]?.snapshot, throwins: async (id: number) => (await call(`/maximus/forecast?matchId=${id}`)).body.models?.[0]?.snapshot, fouls: async (id: number) => (await call(`/hector/forecast?matchId=${id}`)).body.models?.[0]?.snapshot, cards: async (id: number) => (await call(`/nemesis/forecast?matchId=${id}`)).body.models?.[0]?.snapshot };
const K = await snap.offsides(201), M = await snap.throwins(201), H = (await call('/maximus/forecast?matchId=201')).body.models.find((m: any) => m.name === 'Achilles'), line = 2.5;

// ---- refusals store nothing
const none = async (name: string, status: number, why: RegExp, r: Promise<{ status: number; body: any }>) => { const before = await content(MARKS), x = await r; check(`refused: ${name}`, x.status === status && why.test(x.body.error) && isDeepStrictEqual(await content(MARKS), before), x); };
await none('no token', 401, /Admin token/, save({ market: 'offsides', matchId: 201, snapshot: K }, null));
await none('no type', 400, /Invalid/, call('/admin/saved', { market: 'offsides', matchId: 201, snapshot: K }));
await none('a quarter line', 400, /Invalid/, save({ market: 'offsides', matchId: 201, snapshot: K, picks: { total: { line: 2.25, bet: 'over' } } }));
await none('a line far away from the forecast', 400, /too far/, save({ market: 'offsides', matchId: 201, snapshot: K, picks: { total: { line: 90.5, bet: 'under' } } }));
await none('a forecast that is not the current one', 409, /new results/, save({ market: 'throwins', matchId: 201, snapshot: 'a'.repeat(64) }));
await none('an unknown model run', 404, /not available/, save({ market: 'shots', matchId: 201, snapshot: 'a'.repeat(64) }));
await none('offsides a month ahead', 409, /from 10 days before kickoff/, save({ market: 'offsides', matchId: 204, snapshot: await snap.offsides(204) }));
await none('a match that has started', 409, /has started/, save({ market: 'throwins', matchId: 205, snapshot: M }));
await none('a postponed match', 409, /not open/, save({ market: 'shots', matchId: 206, snapshot: B2.runId }));

// ---- a preview stores nothing; saving archives the whole round, not the picked match
const quiet = await content('true'), preview = (await call(`/vortex/forecast?matchId=201&runId=${C4.runId}`)).body;
check('looking at a shot forecast stores nothing', preview.model === 'C4' && preview.sides.home.over.length > 3 && isDeepStrictEqual(await content('true'), quiet), preview);
const first = await save({ market: 'offsides', matchId: 201, snapshot: K, picks: { total: { line, bet: 'over' }, home: { line: 0.5, bet: 'under' } } });
check('offsides: saved with two lines', first.status === 201 && first.body.item.status === 'waiting' && Object.keys(first.body.item.sides).length === 3 && first.body.item.picks.length === 2, first);
const kmatches = (await db.query(`SELECT DISTINCT source_match_id AS id FROM matchup_predictions WHERE market = 'team_offsides' ORDER BY 1`)).rows.map((r) => r.id);
check('the Record got every match of the next days, not only the saved one', isDeepStrictEqual(kmatches, [201, 202, 203]), kmatches);
const shown = (await call('/kairos/forecast?matchId=201')).body.models[0].sides.total, pick = first.body.item.picks.find((p: any) => p.side === 'total');
check('the saved chance is the one on the page', near(pick.probability, shown.over.find((o: any) => o.line === line).over) && first.body.item.sides.total.expected === shown.expected, pick);
const marks = await content(MARKS), again = await save({ market: 'offsides', matchId: 201, snapshot: K, picks: { total: { line, bet: 'over' } } });
check('the same save again stores nothing', again.status === 200 && again.body.created === false && isDeepStrictEqual(await content(MARKS), marks), again.status);
await none('Under on a line already saved as Over, with nothing else saved either', 409, /already saved/, save({ market: 'offsides', matchId: 201, snapshot: K, picks: { away: { line: 1.5, bet: 'over' }, total: { line, bet: 'under' } } }));
const test = await save({ market: 'offsides', matchId: 201, snapshot: K, kind: 'TEST', picks: { total: { line, bet: 'under' } } });
check('a TEST save stands beside the REAL one', test.status === 201 && test.body.item.kind === 'TEST' && (await saved('?matchId=201')).items.length === 2, test);
const two = await Promise.all([1, 2].map(() => save({ market: 'throwins', matchId: 201, snapshot: M, picks: { total: { line: 30.5, bet: 'over' } } })));
check('throw-ins: two saves at the same moment make one', two.every((r) => r.status < 300) && two.filter((r) => r.body.created).length === 1 && Number((await content(`market LIKE 'saved/team_throw_ins/%'`)).n) === 4, two.map((r) => [r.status, r.body.error]));
await save({ market: 'throwins', matchId: 202, snapshot: M });
const ach = await save({ market: 'throwins', matchId: 201, snapshot: H.snapshot, picks: { total: { line: 30.5, bet: 'under' } } }), hSide = H.sides.total.over.find((o: any) => o.line === 30.5);
check('throw-ins: Achilles is saved under its own name beside MAXIMUS, with its own chance', ach.status === 201 && ach.body.item.model === 'Achilles' && ach.body.item.sides.total.expected === H.sides.total.expected && (!hSide || near(ach.body.item.picks[0].probability, hSide.under)) && (await saved('?matchId=201')).items.filter((x: any) => x.market === 'throwins').length === 2, ach);
const FO = await snap.fouls(201), fo = await save({ market: 'fouls', matchId: 201, snapshot: FO, picks: { total: { line: 24.5, bet: 'over' } } }), fShown = (await call('/hector/forecast?matchId=201')).body.models[0].sides.total;
check('fouls: saved as Hector, with the chance on the page', fo.status === 201 && fo.body.item.model === 'Hector' && fo.body.item.sides.total.expected === fShown.expected && near(fo.body.item.picks[0].probability, fShown.over.find((o: any) => o.line === 24.5).over), fo);
check('fouls: the whole round is archived, and the same save again stores nothing', Number((await content(`market = 'team_fouls'`)).n) === 9 && (await save({ market: 'fouls', matchId: 201, snapshot: FO, picks: { total: { line: 24.5, bet: 'over' } } })).body.created === false);
const CA = await snap.cards(201), ca = await save({ market: 'cards', matchId: 201, snapshot: CA, picks: { total: { line: 4.5, bet: 'over' }, away: { line: 1.5, bet: 'under' } } }), cShown = (await call('/nemesis/forecast?matchId=201')).body.models[0].sides.total;
check('cards: saved as Nemesis, with the chance on the page, the whole round archived', ca.status === 201 && ca.body.item.model === 'Nemesis' && ca.body.item.sides.total.expected === cShown.expected && near(ca.body.item.picks.find((p: any) => p.side === 'total').probability, cShown.over.find((o: any) => o.line === 4.5).over) && Number((await content(`market = 'team_cards'`)).n) === 9, ca);
await none('a foul forecast saved as cards', 409, /new results/, save({ market: 'cards', matchId: 201, snapshot: FO }));
await none('a throw-in forecast saved as fouls', 409, /new results/, save({ market: 'fouls', matchId: 201, snapshot: M }));
const c1 = await save({ market: 'shots', matchId: 201, snapshot: C1.runId, picks: { home: { line: 5.5, bet: 'over' } } }), far = await save({ market: 'shots', matchId: 204, snapshot: B2.runId });
check('shots: saved with the chosen model; its fixed models can be saved at any time', c1.status === 201 && c1.body.item.model.startsWith('C1') && far.status === 201, [c1, far.status]);

// ---- shots archive themselves with B2, C4 and C5
await call('/admin/vortex/predictions', { sourceMatchId: 202, runId: C4.runId });
const auto = await archiveTeams(), more = await archiveTeams();
check('B2, C4 and C5 for every match of the next days, once', auto.models.length === 3 && auto.predictions === (3 * 3 - 1) * 3 && more.predictions === 0, { auto, more });
const list = await saved(), shots = list.items.filter((x: any) => x.market === 'shots').map((x: any) => `${x.fixture.id} ${x.model.split(' ')[0]} ${x.kind}`).sort();
check('the list holds what a person saved, the old button included, and not the automatic rows', isDeepStrictEqual(shots, ['201 C1 REAL', '202 C4 REAL', '204 B2 REAL']), shots);
const autos = (l: any, market: string) => l.automatic.filter((x: any) => x.market === market).map((x: any) => `${x.fixture.id} ${x.model.split(' ')[0]}`).sort();
check('the automatic rows are listed apart, without what a person saved', isDeepStrictEqual(autos(list, 'shots'), ['201 B2', '201 C4', '201 C5', '202 B2', '202 C5', '203 B2', '203 C4', '203 C5']) && isDeepStrictEqual(autos(list, 'fouls'), ['202 Hector', '203 Hector']) && isDeepStrictEqual(autos(list, 'cards'), ['202 Nemesis', '203 Nemesis'])
  && isDeepStrictEqual(autos(list, 'throwins'), ['202 Achilles', '203 Achilles', '203 MAXIMUS']) && list.automatic.every((x: any) => x.status === 'waiting' && ['home', 'away', 'total'].every((k) => x.sides[k].interval80.length === 2)), list.automatic.map((x: any) => `${x.market} ${x.fixture.id} ${x.model}`));
check('one match can be asked for', autos(await saved('?matchId=202'), 'shots').length === 2 && (await saved('?matchId=202')).automatic.every((x: any) => x.fixture.id === 202));
await save({ market: 'shots', matchId: 201, snapshot: C4.runId });
check('saved by hand, it leaves the automatic list', !autos(await saved(), 'shots').includes('201 C4'));
check('an automatic forecast can be saved by hand afterwards', (await saved('?matchId=201')).items.some((x: any) => x.market === 'shots' && x.model.startsWith('C4')));

// ---- marks disturb nobody
const archive = await content(ARCHIVE);
check('the archives find nothing left to do', (await archiveKairos()).predictions === 0 && (await archiveMaximus()).predictions === 0 && (await archiveHector()).predictions === 0 && (await archiveNemesis()).predictions === 0 && isDeepStrictEqual(await content(ARCHIVE), archive));
for (const sql of [`UPDATE matchup_predictions SET expected = 0 WHERE ${MARKS}`, `DELETE FROM matchup_predictions WHERE ${MARKS}`]) { let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; } check(`refused: ${sql.slice(0, 6)} of a saved forecast`, /append-only/.test(msg), msg); }
check('all of that happened before kickoff', Date.now() < soon, Date.now() - soon);

// ---- kickoff, results
await new Promise((r) => setTimeout(r, Math.max(0, soon - Date.now()) + 500));
await none('saving after kickoff, archived or not', 409, /has started/, save({ market: 'offsides', matchId: 202, snapshot: K }));
await none('a second line after kickoff', 409, /has started/, save({ market: 'shots', matchId: 201, snapshot: C1.runId, picks: { total: { line: 20.5, bet: 'over' } } }));
await play(201, 0, 1, soon, { shots: [9, 4], offsides: [2, 1], throwins: [20, 15], fouls: [15, 12], cards: [3, 2] });
await play(202, 2, 3, soon, { shots: [7, 7], offsides: [1, 1], throwins: [18, 18] }, true);
const after = await saved(), get = (id: number, market: string, kind = 'REAL', model = '') => after.items.find((x: any) => x.fixture.id === id && x.market === market && x.kind === kind && x.model.startsWith(model));
const o = get(201, 'offsides'), t = get(201, 'offsides', 'TEST'), w = get(201, 'throwins', 'REAL', 'MAXIMUS'), h = get(201, 'throwins', 'REAL', 'Achilles'), s = get(201, 'shots', 'REAL', 'C1');
check('results are attached in every market', [o, w, s].every((x) => x.status === 'scored') && o.sides.total.actual === 3 && w.sides.total.actual === 35 && s.sides.home.actual === 9 && s.sides.total.actual === 13, [o, w, s]);
check('Over 2.5 with 3 offsides is right, Under 0.5 with 2 is wrong, and the TEST on Under is wrong', o.picks.find((p: any) => p.side === 'total').won === true && o.picks.find((p: any) => p.side === 'home').won === false && t.picks[0].won === false && w.picks[0].won === true && s.picks[0].won === true, o.picks);
check('Achilles gets the same result, and is judged and counted for itself', h.status === 'scored' && h.sides.total.actual === 35 && h.picks[0].won === false && after.summary.find((x: any) => x.model === 'Achilles').picks.decided === 1, h);
const fDone = get(201, 'fouls');
check('fouls: 27 against Over 24.5 is right, counted for itself', fDone.status === 'scored' && fDone.sides.total.actual === 27 && fDone.picks[0].won === true && after.summary.find((x: any) => x.market === 'fouls').picks.won === 1, fDone);
const cDone = get(201, 'cards');
check('cards: 5 against Over 4.5 is right, 2 against Under 1.5 is wrong', cDone.status === 'scored' && cDone.sides.total.actual === 5 && cDone.picks.find((p: any) => p.side === 'total').won === true && cDone.picks.find((p: any) => p.side === 'away').won === false && after.summary.find((x: any) => x.market === 'cards').picks.decided === 2, cDone);
check('a result that is not proven judges nothing', get(202, 'throwins').status === 'unverified' && get(202, 'throwins').sides.total.actual === null && get(202, 'shots').status === 'unverified');
const sum = (m: string, k = 'REAL') => after.summary.find((x: any) => x.market === m && x.kind === k && x.model !== 'Achilles');
check('the summary counts lines and ranges, REAL and TEST apart', sum('offsides').picks.decided === 2 && sum('offsides').picks.won === 1 && near(sum('offsides').picks.expected, o.picks[0].probability + o.picks[1].probability) && sum('offsides', 'TEST').picks.won === 0 && sum('throwins').matches === 2 && sum('throwins').scored === 1
  && sum('offsides').sides.total.inside === Number(o.sides.total.interval80[0] <= 3 && 3 <= o.sides.total.interval80[1]) && near(sum('offsides').sides.total.mae, Math.abs(o.sides.total.expected - 3)), after.summary);
const autoDone = (id: number, m: string, model: string) => after.automatic.find((x: any) => x.fixture.id === id && x.market === m && x.model.startsWith(model));
check('automatic forecasts get their results too, and stay out of the summary', autoDone(201, 'shots', 'C5').status === 'scored' && autoDone(201, 'shots', 'C5').sides.total.actual === 13 && autoDone(202, 'fouls', 'Hector').status === 'unverified' && autoDone(202, 'fouls', 'Hector').sides.total.actual === null && !after.summary.some((x: any) => x.model.startsWith('C5')), after.automatic.length);
const record = (await call('/kairos/record')).body, compare = (await call(`/vortex/comparison?runs=${[B2, C4, C5].map((r) => r.runId).join(',')}`)).body;
check('the Record and the comparison read the archive, not the saves', record.archivedMatches === 3 && record.scored === 1 && compare.commonMatches === 1 && compare.scores.length === 3 && compare.runs.find((r: any) => r.model === 'C5').saved === 3, [record.archivedMatches, record.scored, compare.commonMatches, compare.runs]);
check('nothing that was saved has changed', isDeepStrictEqual((await db.query(`SELECT count(*)::int AS n FROM matchup_predictions WHERE ${ARCHIVE}`)).rows[0].n, Number(archive.n)));

// ---- a new round of results: a new forecast of the same match, and only the last save of it counts
const K2 = await snap.offsides(203), old = (await db.query(`SELECT DISTINCT model_sha256 AS s FROM matchup_predictions p JOIN matchup_models m ON m.sha256 = p.model_sha256 WHERE market = 'team_offsides' AND source_match_id = 203`)).rows.map((r) => r.s);
check('new results made a new forecast', !!K2 && !old.includes(K2));
await archiveKairos();
const k203 = (await saved('?matchId=203')).automatic.filter((x: any) => x.market === 'offsides');
check('of an automatic forecast made twice only the last one is listed', k203.length === new Set(k203.map((x: any) => x.model)).size && k203.some((x: any) => x.sha256 === K2), k203);
await none('the forecast from before the results', 409, /new results/, save({ market: 'offsides', matchId: 203, snapshot: K }));
check('the new one is archived and saved', (await save({ market: 'offsides', matchId: 203, snapshot: K2 })).status === 201);

// ---- the pages
const show = await (await import('./kairos-page.mts')).pageRenderer(`http://127.0.0.1:${PORT}`);
const all = await show('?tab=results'), off = await show('?tab=kairos&view=saved'), one = await show('?tab=maximus&league=2&match=203'), kpage = await show('?tab=kairos&league=2&match=203'), late = await show('?tab=kairos&league=2&match=204'), foulPage = await show('?tab=hector&view=saved'), cardPage = await show('?tab=nemesis&view=saved');
check('page: Results shows every market with right and wrong', ['Shots, Team', 'Offsides', 'Throw Ins', 'Fouls', 'Cards', 'right', 'wrong', 'Club 0 – Club 1'].every((x) => all.text.includes(x)) && !all.html.includes('>TEST</span>'), all.text.slice(0, 1500));
check('page: Offsides, Saved shows only offsides', off.html.includes('data-saved="offsides"') && !off.html.includes('data-saved="throwins"'), off.text.slice(0, 600));
check('page: automatic forecasts are marked, in Results and in the tab of a market', all.html.includes('>AUTO</span>') && foulPage.html.includes('>AUTO</span>') && foulPage.text.includes('by the site') && !foulPage.html.includes('>TEST</span>'), foulPage.text.slice(0, 600));
check('page: both forecasts offer Save, and what is saved for the match', one.html.includes('data-save="throwins"') && kpage.html.includes('data-save="offsides"') && kpage.text.includes('Saved for this match'));
check('page: Fouls, Saved shows only fouls, under Hector', foulPage.html.includes('data-saved="fouls"') && !foulPage.html.includes('data-saved="offsides"') && foulPage.text.includes('Hector'), foulPage.text.slice(0, 600));
check('page: Cards, Saved shows only cards, under Nemesis', cardPage.html.includes('data-saved="cards"') && !cardPage.html.includes('data-saved="fouls"') && cardPage.text.includes('Nemesis'), cardPage.text.slice(0, 600));
check('page: a month ahead it says when saving opens', late.text.includes('Saving opens on'), late.text.slice(0, 600));

console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
await closePool();
process.exit(failures ? 1 : 0);
