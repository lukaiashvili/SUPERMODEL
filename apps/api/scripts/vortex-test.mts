// The whole VORTEX loop over HTTP on a THROW-AWAY, migrated, otherwise empty database: choose a run, predict, save, kick off, attach the
// result, compare. DATABASE_URL=<temp db> node --import tsx apps/api/scripts/vortex-test.mts
// Refuses to run unless the database name contains "test". Fixtures, team names and results are synthetic; the model runs are the real ones.
import { isDeepStrictEqual } from 'node:util';
import { loadMatchupModel } from '@fa/analytics';
import { loadVortexRuns, predictVortex, scoreForecasts, SIDES } from '@fa/analytics/src/vortex.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';
import { archiveMatchup } from '../src/matchup-archive.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.VORTEX_TEST_PORT ?? 4057), TOKEN = 'vortex-test-only-token';
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: TOKEN, LOG_LEVEL: 'silent' });
await import('../src/server.ts');

const db = getPool(), { runs } = loadVortexRuns(), matchup = loadMatchupModel();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail)}`); if (!ok) failures++; };
const call = async (path: string, body?: unknown, token: string | null = TOKEN) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const predict = (sourceMatchId: number, runId: string) => call('/admin/vortex/predictions', { sourceMatchId, runId });
const saved = async (id: number) => (await call(`/vortex/predictions?matchId=${id}`)).body.fixtures[0];
const count = async (where = 'true') => Number((await db.query(`SELECT count(*) AS n FROM matchup_predictions WHERE ${where}`)).rows[0].n);
const content = async (market: string) => (await db.query(`SELECT count(*)::int AS n, md5(string_agg(p::text, ',' ORDER BY id)) AS h FROM matchup_predictions p WHERE market ${market}`)).rows[0];
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b));
const byModel = (m: string) => runs.find((r) => r.run.model === m)!;
const B2 = byModel('B2'), C4 = byModel('C4'), C1 = byModel('C1');

// ---- synthetic calendar: the WhoScored ids the models know, with made-up fixtures
const epl = B2.run.leagues['2'].teams, serieA = B2.run.leagues['5'].teams;
for (const [i, t] of matchup.teams.entries()) await db.query('INSERT INTO teams (id, source_id, name) VALUES ($1,$2,$3)', [t.id, epl[i], t.name]);
for (const [i, t] of serieA.entries()) await db.query('INSERT INTO teams (id, source_id, name) VALUES ($1,$2,$3)', [9000 + i, t, `Demo team ${i + 1}`]);
const league = async (id: number, region: number, name: string) => {
  const c = (await db.query('INSERT INTO competitions (source_id, region_source_id, name) VALUES ($1,$2,$3) RETURNING id', [id, region, name])).rows[0].id;
  await db.query('INSERT INTO seasons (competition_id, name, source_id) VALUES ($1,$2,$3)', [c, matchup.season, id]);
  return c as number;
};
const leagueId: Record<number, number> = { 2: await league(2, 252, matchup.competition), 5: await league(5, 108, 'Serie A') };
const fx = (id: number, home: number, away: number, start: number, more = {}) => ({ id, status: 1, startTimeUtc: new Date(start).toISOString(), elapsed: '', homeTeamId: home, awayTeamId: away, ...more });
const ingest = (t: number, region: number, matches: object[]) => ingestCalendar({ stageId: 99000 + t, month: '202612', captureMethod: 'test',
  payload: { tournaments: [{ tournamentId: t, regionId: region, stageId: 99000 + t, seasonId: t, seasonName: 'synthetic', matches: matches.map((m) => ({ ...m, stageId: 99000 + t })) }] } as never });
const DAY = 86_400_000, soon = Math.ceil(Date.now() / 1000) * 1000 + 25_000;
const LOOP = Array.from({ length: 12 }, (_, i) => 101 + i); // these kick off during the test
await ingest(5, 108, [
  ...LOOP.map((id, i) => fx(id, serieA[i], serieA[(i + 7) % 20], soon)),
  fx(201, serieA[0], serieA[1], Date.now() + DAY), fx(202, serieA[2], serieA[3], Date.now() + 2 * DAY),
  fx(203, serieA[4], serieA[5], Date.now() - 3_600_000), fx(204, serieA[6], 999_999, Date.now() + DAY), fx(205, serieA[8], serieA[9], Date.now() + DAY, { elapsed: 'Post' }),
]);
await ingest(2, 252, [fx(301, epl[0], epl[1], Date.now() + DAY), fx(302, epl[2], epl[3], Date.now() + 2 * DAY)]);

// ---- matchup-1 archives first; nothing below may change its rows
const first = await archiveMatchup(), theirs = await content(`<> 'team_shots_total'`);
check('matchup-1 archives as before', first.predictions > 0 && first.sha256 === '72651c36' + first.sha256.slice(8) && first.sha256.endsWith('93df95'), first.sha256);

// ---- choosing
const offered = (await call('/vortex/models')).body;
check('every trained run is offered with name, version, type and training data', offered.runs.length === runs.length && offered.runs.every((r: any) => r.runId && r.name && r.version && r.type && r.training.matches > 0 && r.training.trainedUntil && r.training.snapshot));
check('nothing in the answer names a default, best or champion', !/champion|default|recommended|"best|winner/i.test(JSON.stringify(offered)));
const open = (await call('/vortex/fixtures?competitionId=5')).body.fixtures.map((f: any) => f.id);
check('only matches that have not started are offered', isDeepStrictEqual([...open].sort(), [...LOOP, 201, 202, 204].sort()), open);

// ---- refusals store nothing
const none = async (name: string, status: number, why: RegExp, r: Promise<{ status: number; body: any }>) => { const x = await r; check(name, x.status === status && why.test(x.body.error) && await count(`market = 'team_shots_total'`) === 0, x); };
await none('no token', 401, /Admin token/, call('/admin/vortex/predictions', { sourceMatchId: 201, runId: B2.runId }, null));
await none('no model named: there is no default', 400, /Invalid/, call('/admin/vortex/predictions', { sourceMatchId: 201 }));
await none('an unavailable run is an error, not another model', 404, /not available.*no other model/, predict(201, 'a'.repeat(64)));
await none('a short run ID is not guessed', 400, /Invalid/, predict(201, B2.runId.slice(0, 12)));
await none('a match that has started', 409, /has started/, predict(203, B2.runId));
await none('a postponed match', 409, /not open/, predict(205, B2.runId));
await none('a team the run has never seen', 409, /trained without matches of the away team/, predict(204, C4.runId));
await none('a match outside the calendar', 404, /calendar/, predict(999, B2.runId));

// ---- the same match with every model: each keeps its own numbers
for (const r of runs) {
  const made = await predict(201, r.runId), want = predictVortex(r.run, 5, serieA[0], serieA[1]);
  const p = made.body.fixture?.predictions.find((x: any) => x.runId === r.runId);
  check(`${r.run.model} predicts with its own parameters`, made.status === 201 && made.body.created && p.model === r.run.model && p.version === r.run.version && p.status === 'waiting'
    && SIDES.every((s) => near(p.sides[s].expected, want[s].expected) && isDeepStrictEqual(p.sides[s].interval80, want[s].forecast.interval80) && p.sides[s].pmf.every((x: number, k: number) => near(x, want[s].forecast.pmf[k]))), made);
}
const all = await saved(201);
check('all of them are kept side by side for one match', all.predictions.length === runs.length && new Set(all.predictions.map((p: any) => p.sides.home.expected)).size === runs.length);
const stored = await content(`= 'team_shots_total'`);
const again = await predict(201, B2.runId);
check('asking again returns the saved prediction and stores nothing', again.status === 200 && again.body.created === false && isDeepStrictEqual(await content(`= 'team_shots_total'`), stored));
const pair = await Promise.all([predict(202, C4.runId), predict(202, C4.runId)]);
check('two requests at the same moment store one prediction', pair.every((p) => p.status < 300) && await count('source_match_id = 202') === 3 && pair.filter((p) => p.body.created).length === 1);
const link = (await db.query(`SELECT m.version, encode(sha256(convert_to(m.params::text, 'UTF8')), 'hex') AS run, m.params->'coefficients' IS NOT NULL AS params, m.code LIKE '%predictVortex%' AS code FROM matchup_predictions p JOIN matchup_models m ON m.sha256 = p.model_sha256 WHERE p.source_match_id = 202 LIMIT 1`)).rows[0];
check('the database row leads to the exact run, its parameters and code', link.run === C4.runId && link.version === C4.run.version && link.params && link.code);

// ---- predictions before kickoff, then results
for (const id of LOOP) for (const r of runs) if (!(id === 112 && r === C4)) { const x = await predict(id, r.runId); if (x.status !== 201) check(`match ${id} with ${r.run.model}`, false, x); }
check('all of that happened before kickoff', Date.now() < soon);
check('no result, no score', (await call(`/vortex/comparison?runs=${B2.runId},${C4.runId}`)).body.commonMatches === 0);
await new Promise((r) => setTimeout(r, soon - Date.now() + 1500));
check('after kickoff the same request is refused', (await predict(112, C4.runId)).status === 409 && await count(`source_match_id = 112 AND model_sha256 IN (SELECT sha256 FROM matchup_models WHERE version = '${C4.run.version}')`) === 0);

await db.query(`INSERT INTO stat_definitions (stat_key, scope, aggregation) SELECT k, 'both', 'sum' FROM unnest($1::text[]) k ON CONFLICT DO NOTHING`, [['shotsTotal', 'foulsCommited']]);
let ev = 1;
const event = async (m: number, t: number, type: string, period: number, outcome = 'Successful') =>
  Number((await db.query(`INSERT INTO match_events (match_id, source_event_id, team_event_id, team_id, period, type_name, outcome) VALUES ($1,$2::int,$2::int,$3,$4,$5,$6) RETURNING id`, [m, ev++, t, period, type, outcome])).rows[0].id);
/** A finished, imported match as the importer would leave it. broken: one foul event is missing, so the match is not verified. */
const finish = async (id: number, home: number, away: number, shots: [number, number], broken = false) => {
  const t = async (s: number) => (await db.query('SELECT id FROM teams WHERE source_id = $1', [s])).rows[0].id as number;
  await db.query(`INSERT INTO matches (id, source_id, competition_id, home_team_id, away_team_id, status, import_status, kickoff_at) VALUES ($1::int,$1::int,$2,$3,$4,'finished','imported',$5)`, [id, leagueId[5], await t(home), await t(away), new Date(soon)]);
  for (const [side, src] of [home, away].entries()) {
    const team = await t(src);
    for (const p of [1, 2]) await event(id, team, 'End', p);
    for (let i = 0; i < shots[side]; i++) await db.query(`INSERT INTO shot_events (event_id, match_id, team_id, outcome, is_own_goal, is_on_target) VALUES ($1,$2,$3,'missed',false,false)`, [await event(id, team, 'MissedShots', 1), id, team]);
    if (!(broken && side === 1)) await event(id, team, 'Foul', 1, 'Unsuccessful');
    await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'shotsTotal',$3), ($1,$2,'foulsCommited',1)`, [id, team, shots[side]]);
  }
};
const before = await content(`= 'team_shots_total'`);
const result = new Map<number, [number, number]>(LOOP.map((id, i) => [id, [6 + ((i * 7) % 17), 5 + ((i * 5) % 13)]]));
for (const [i, id] of LOOP.entries()) await finish(id, serieA[i], serieA[(i + 7) % 20], result.get(id)!, id === 111);
const done = await saved(101), [h, a] = result.get(101)!;
check('the result is attached to every prediction of the match', isDeepStrictEqual(done.actual, { home: h, away: a, total: h + a }) && done.predictions.length === runs.length && done.predictions.every((p: any) => p.status === 'scored'), done.actual);
const bad = await saved(111);
check('an unverified result is not used', bad.actual === null && bad.predictions.every((p: any) => p.status === 'unverified'));
check('attaching results changed no prediction', isDeepStrictEqual(await content(`= 'team_shots_total'`), before));

// ---- comparison on identical matches
const cmp = async (...ids: string[]) => (await call(`/vortex/comparison?runs=${ids.join(',')}&competitionId=5`)).body;
const alone = await cmp(B2.runId), both = await cmp(B2.runId, C4.runId);
check('one model alone is scored on all of its verified matches', alone.commonMatches === 11, alone.commonMatches);
check('two models are scored only on matches both predicted', both.commonMatches === 10 && both.matches.every((m: any) => m.id !== 112 && m.id !== 111) && both.scores.every((s: any) => s.team.n === 20 && s.total.n === 10), both.commonMatches);
for (const r of [B2, C4]) {
  const own = LOOP.filter((id) => id < 111).map((id) => { const i = id - 101; return { p: predictVortex(r.run, 5, serieA[i], serieA[(i + 7) % 20]), y: result.get(id)! }; });
  const want = { team: scoreForecasts(own.flatMap(({ p, y }) => [{ expected: p.home.expected, pmf: p.home.forecast.pmf, actual: y[0] }, { expected: p.away.expected, pmf: p.away.forecast.pmf, actual: y[1] }]))!,
    total: scoreForecasts(own.map(({ p, y }) => ({ expected: p.total.expected, pmf: p.total.forecast.pmf, actual: y[0] + y[1] })))! };
  const got = both.scores.find((s: any) => s.runId === r.runId);
  check(`scores of ${r.run.model} equal a calculation from the run file`, (['team', 'total'] as const).every((k) => (['crps', 'nll', 'mae', 'rmse', 'bias'] as const).every((m) => near(got[k][m], want[k][m]))
    && [50, 80, 90, 95].every((l) => near(got[k].coverage[l].observed, want[k].coverage[l].observed) && near(got[k].coverage[l].promised, want[k].coverage[l].promised))), { got, want });
}
check('the comparison names no winner', !/champion|best|winner|rank/i.test(JSON.stringify({ ...both, matches: [] })));

// ---- a run whose file is gone keeps its predictions, but makes no new ones
const gone = JSON.stringify({ ...C1.run, model: 'X9', version: 'vortex-team-0.9-X9' });
const sha = (await db.query(`INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES (encode(sha256(convert_to($1::text || E'\\n', 'UTF8')), 'hex'), 'vortex-team-0.9-X9', '2026-12-01', $1::json, '') RETURNING sha256, encode(sha256(convert_to(params::text, 'UTF8')), 'hex') AS run`, [gone])).rows[0];
for (const s of SIDES) await db.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, market, side, model_sha256, model_status, expected, forecast) VALUES (202, $1, $2, 'team_shots_total', $3, $4, 'preliminary', 10, '{"interval80":[5,15],"interval95":[3,18],"pmf":[1]}')`, [serieA[2], serieA[3], s, sha.sha256]);
const old = (await saved(202)).predictions.find((p: any) => p.model === 'X9');
check('a retired run stays visible and is refused for new predictions', old?.available === false && old.runId === sha.run && (await predict(201, sha.run)).status === 404);

// ---- history cannot be rewritten
for (const sql of [`UPDATE matchup_predictions SET expected = 0`, `DELETE FROM matchup_predictions`, `TRUNCATE matchup_predictions`, `UPDATE matchup_models SET version = 'z'`]) {
  let msg = 'accepted'; try { await db.query(sql); } catch (e) { msg = (e as Error).message; }
  check(`refused: ${sql}`, /append-only/.test(msg), msg);
}
await archiveMatchup();
check('the rows of matchup-1 are exactly as before', isDeepStrictEqual(await content(`<> 'team_shots_total'`), theirs));

console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
await closePool();
process.exit(failures ? 1 : 0);
