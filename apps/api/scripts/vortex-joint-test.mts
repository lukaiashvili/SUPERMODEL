// C5.0 Joint over HTTP on a THROW-AWAY, migrated, otherwise empty database: forecast, refusals, saving, repeating a saved forecast from the
// archive alone, the result, both comparisons and deleting. DATABASE_URL=<temp db> node --import tsx apps/api/scripts/vortex-joint-test.mts
// Refuses to run unless the database name contains "test". Names, fixtures and results are synthetic; the model runs are the real ones.
// "repeat" as an argument only repeats every saved forecast of the database, for example after a restore.
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { FORMATIONS, POSITIONS } from '@fa/analytics/src/formations.ts';
import { forecastFrom, forecastJoint, loadJointRuns } from '@fa/analytics/src/vortex-joint.ts';
import { loadPlayerRuns } from '@fa/analytics/src/vortex-player.ts';
import { loadVortexRuns, scoreForecasts } from '@fa/analytics/src/vortex.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const db = getPool(), [C5] = loadJointRuns().runs, P3 = loadPlayerRuns().runs.find((r) => r.run.model === 'P3')!, C4 = loadVortexRuns().runs.find((r) => r.run.model === 'C4')!;
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 1500)}`); if (!ok) failures++; };
const json = (x: unknown) => JSON.parse(JSON.stringify(x));

/** Every saved C5.0 forecast, calculated again from nothing but the database: archived parameters, stored inputs and line-ups. */
const repeat = async () => {
  const rows = (await db.query(`SELECT p.id, p.home_team_source_id AS home, p.away_team_source_id AS away, p.lineups, p.forecast, p.model_sha256, p.team_model_sha256, m.version, m.params::text AS params, m.code
    FROM vortex_player_predictions p JOIN matchup_models m ON m.sha256 = p.model_sha256 WHERE m.params->>'engine' = 'vortex-joint' ORDER BY p.id`)).rows;
  const bad = rows.filter((r) => {
    const { home, away, joint } = r.forecast, again = json(forecastFrom(JSON.parse(r.params), joint.inputs, { home: r.home, away: r.away }, r.lineups));
    const plain = ({ difference, players, ...s }: any) => ({ ...s, players: players.map(({ name, lastTeamId, lastTeam, lastPlayedAt, ...p }: any) => p) });
    return !isDeepStrictEqual(again, { home: plain(home), away: plain(away), total: joint.total, inputs: joint.inputs }) || crypto.createHash('sha256').update(`${r.params}\n${r.code}`).digest('hex') !== r.model_sha256 || r.model_sha256 !== r.team_model_sha256;
  });
  check(`all ${rows.length} saved C5.0 forecasts are repeated to the last digit from the archive alone`, rows.length > 0 && !bad.length, bad.map((r) => r.id));
  return rows;
};
if (process.argv.includes('repeat')) { await repeat(); await closePool(); process.exit(failures ? 1 : 0); }

const PORT = Number(process.env.VORTEX_TEST_PORT ?? 4059), TOKEN = 'vortex-test-only-token', SAVE = '/admin/vortex-player/predictions';
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: TOKEN, LOG_LEVEL: 'silent' });
await import('../src/server.ts');
const call = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b));
const count = async () => Number((await db.query('SELECT (SELECT count(*) FROM vortex_player_predictions) + (SELECT count(*) FROM matchup_predictions) AS n')).rows[0].n);
const content = async (t: string) => (await db.query(`SELECT count(*)::int AS n, md5(string_agg(p::text, ',' ORDER BY id)) AS h FROM ${t} p`)).rows[0];

// ---- synthetic world: real WhoScored ids that the runs know, made-up names
const T = C5.run.leagues['2'].teams.slice(0, 2);
for (const [i, t] of T.entries()) await db.query('INSERT INTO teams (id, source_id, name) VALUES ($1,$2,$3)', [100 + i, t, `Demo team ${i + 1}`]);
const comp = (await db.query(`INSERT INTO competitions (source_id, region_source_id, name) VALUES (2, 252, 'Premier League') RETURNING id`)).rows[0].id;
await db.query(`INSERT INTO seasons (competition_id, name, source_id) VALUES ($1, '2026/2027', 2)`, [comp]);
await db.query(`INSERT INTO stat_definitions (stat_key, scope, aggregation) SELECT k, 'both', 'sum' FROM unnest($1::text[]) k ON CONFLICT DO NOTHING`, [['shotsTotal', 'foulsCommited']]);
const known = Object.entries(C5.run.line_up.players).filter(([, p]) => p[2] && p[4] >= 5).map(([id, p]) => ({ id: Number(id), g: p[2]! }));
const take = (g: string) => known.splice(known.findIndex((k) => k.g === g), 1)[0].id;
const SHAPE = [...FORMATIONS['4-3-3'].map(([p]) => p), 'FW'] as (keyof typeof POSITIONS)[], squads = [0, 1].map(() => SHAPE.map((p) => ({ id: take(POSITIONS[p]), p })));
const inner = new Map<number, number>();
for (const [i, p] of squads.flat().entries()) { inner.set(p.id, 5001 + i); await db.query('INSERT INTO players (id, source_id, name) VALUES ($1,$2,$3)', [5001 + i, p.id, `Demo Player${i + 1}`]); }
const DAY = 86_400_000, soon = Math.ceil(Date.now() / 1000) * 1000 + 15_000;
const fx = (id: number, h: number, a: number, at: number) => ({ id, status: 1, startTimeUtc: new Date(at).toISOString(), elapsed: '', homeTeamId: h, awayTeamId: a, stageId: 1 });
await ingestCalendar({ stageId: 1, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: 2, regionId: 252, stageId: 1, seasonId: 1, seasonName: 'synthetic', matches: [fx(101, T[0], T[1], soon), fx(201, T[0], T[1], Date.now() + DAY), fx(202, T[0], 999_999, Date.now() + DAY)] }] } as never });

const lineup = (s: number, change: Record<number, number> = {}) => ({ formation: '4-3-3', starters: squads[s].slice(0, 11).map((p, slot) => ({ playerId: change[slot] ?? p.id, slot, position: p.p, role: null as string | null })) });
const ask = (sourceMatchId = 201, home = lineup(0), away = lineup(1), runId = C5.runId, teamRunId = C5.runId) => ({ sourceMatchId, runId, teamRunId, lineups: { home, away } });
const other = lineup(0, { 9: squads[0][11].id }), OLD = [P3.runId, C4.runId] as const;

// ---- offered on both pages
for (const p of ['/vortex/models', '/vortex-player/models']) {
  const m = (await call(p)).body;
  check(`${p} offers C5.0 as one experimental model beside the others`, m.joint.length === 1 && m.joint[0].runId === C5.runId && m.joint[0].status === 'Experimental' && !m.runs.some((r: any) => r.runId === C5.runId) && !/champion|recommended|"best|winner/i.test(JSON.stringify(m)));
}

// ---- forecast
const got = (await call('/vortex-player/forecast', ask())).body.forecast, want = json(forecastJoint(C5, 2, { home: T[0], away: T[1] }, { home: lineup(0), away: lineup(1) }));
const theirs = (await call('/vortex-player/forecast', ask(201, lineup(0), lineup(1), ...OLD))).body.forecast;
check('the forecast holds both teams, 22 starters and the match total with whole distributions', isDeepStrictEqual(got.joint.total, want.total) && (['home', 'away'] as const).every((s) => isDeepStrictEqual(got[s].team, want[s].team) && got[s].players.length === 11
  && got[s].players.every((p: any, i: number) => p.name && p.expected === want[s].players[i].expected && isDeepStrictEqual(p.pmf, want[s].players[i].pmf)) && near(got[s].starters + got[s].substitutes, got[s].team.expected)));
check('a forecast alone stores nothing', await count() === 0);

// ---- refusals: never another model instead
const refuse = async (name: string, status: number, why: RegExp, b: unknown, path = SAVE) => { const r = await call(path, path === SAVE ? { ...(b as object), kind: 'REAL' } : b); check(`refused: ${name}`, r.status === status && why.test(r.body.error) && await count() === 0, r); };
await refuse('no away line-up', 400, /0 of 11/, ask(201, lineup(0), { formation: '4-3-3', starters: [] }));
await refuse('ten home players', 400, /10 of 11/, ask(201, { ...lineup(0), starters: lineup(0).starters.slice(1) }));
await refuse('no line-ups at all', 400, /Invalid/, { ...ask(), lineups: undefined });
await refuse('C5.0 divided by P3', 400, /not combined/, ask(201, lineup(0), lineup(1), P3.runId, C5.runId));
await refuse('C5.0 players with C4 teams', 400, /not combined/, ask(201, lineup(0), lineup(1), C5.runId, C4.runId));
await refuse('C5.0 on VORTEX Team without line-ups', 400, /needs both starting line-ups/, { sourceMatchId: 201, runId: C5.runId }, '/admin/vortex/predictions');
await refuse('a team C5.0 has never seen', 409, /away team.*no other model/, ask(202));

// ---- saving, beside C4 and P3 for the same match
await call('/admin/vortex/predictions', { sourceMatchId: 101, runId: C4.runId });
await call(SAVE, { ...ask(101, lineup(0), lineup(1), ...OLD), kind: 'REAL' });
const before = [await content('matchup_predictions'), (await db.query('SELECT p::text AS row FROM vortex_player_predictions p')).rows];
const first = await call(SAVE, { ...ask(101, other), kind: 'REAL' }), real = await call(SAVE, { ...ask(101), kind: 'REAL' }), tried = await call(SAVE, { ...ask(101, lineup(0, { 10: squads[0][11].id })), kind: 'TEST' }), later = await call(SAVE, { ...ask(), kind: 'REAL' });
check('saved with its version, run and line-ups', [first, real, tried, later].every((r) => r.status === 201 && r.body.created) && real.body.prediction.model.version === 'vortex-joint-1.0-C5.0' && real.body.prediction.model.runId === C5.runId && real.body.prediction.teamModel.runId === C5.runId && isDeepStrictEqual(real.body.prediction.forecast, got), real);
check('the same forecast again stores nothing and keeps its type', await call(SAVE, { ...ask(101), kind: 'TEST' }).then((r) => r.status === 200 && !r.body.created && r.body.prediction.kind === 'REAL'));
const kept = await repeat();
check('the archive holds the parameters, their checksums and the code', kept.length === 4 && kept.every((r) => JSON.parse(r.params).provenance.fit_sha256 === C5.run.provenance.fit_sha256 && JSON.parse(r.params).numbers.sha256 === C5.run.numbers.sha256 && /forecastFrom/.test(r.code)));
check('all of that happened before kickoff', Date.now() < soon);

// ---- kickoff and result
await new Promise((r) => setTimeout(r, soon - Date.now() + 1500));
check('after kickoff nothing can be saved', await call(SAVE, { ...ask(101, lineup(0, { 8: squads[0][11].id })), kind: 'REAL' }).then((r) => r.status === 409));
const saved = await content('vortex_player_predictions');
let ev = 1;
const event = async (t: number, type: string, period: number, outcome = 'Successful', p: number | null = null) => (await db.query(`INSERT INTO match_events (match_id, source_event_id, team_event_id, team_id, player_id, period, type_name, outcome) VALUES (101,$1::int,$1::int,$2,$3,$4,$5,$6) RETURNING id`, [ev++, t, p, period, type, outcome])).rows[0].id;
await db.query(`INSERT INTO matches (id, source_id, competition_id, home_team_id, away_team_id, status, import_status, kickoff_at) VALUES (101,101,$1,100,101,'finished','imported',$2)`, [comp, new Date(soon)]);
const SHOTS = [[0, 1, 0, 1, 0, 2, 0, 1, 3, 4, 2, 0], [0, 0, 2, 0, 1, 0, 1, 1, 2, 5, 0, 0]];
for (const [s, team] of [100, 101].entries()) {
  for (const p of [1, 2]) await event(team, 'End', p);
  await event(team, 'Foul', 1, 'Unsuccessful');
  for (const [i, m] of squads[s].entries()) {
    const p = inner.get(m.id)!;
    await db.query('INSERT INTO match_lineups (match_id, team_id, player_id, position, is_starter, played, minutes_played) VALUES (101,$1,$2,$3,$4,$4,$5)', [team, p, i < 11 ? m.p : 'Sub', i < 11, i < 11 ? 90 : null]);
    for (let k = 0; k < SHOTS[s][i]; k++) await db.query(`INSERT INTO shot_events (event_id, match_id, team_id, player_id, outcome, is_own_goal, is_on_target) VALUES ($1,101,$2,$3,'missed',false,false)`, [await event(team, 'MissedShots', 1, 'Successful', p), team, p]);
    if (SHOTS[s][i]) await db.query(`INSERT INTO player_match_stats (match_id, player_id, team_id, stat_key, value) VALUES (101,$1,$2,'shotsTotal',$3)`, [p, team, SHOTS[s][i]]);
  }
  await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES (101,$1,'shotsTotal',$2), (101,$1,'foulsCommited',1)`, [team, SHOTS[s].reduce((a, b) => a + b, 0)]);
}
const sum = SHOTS.map((x) => x.reduce((a, b) => a + b, 0));

// ---- both archives and both comparisons
const list = (await call('/vortex/predictions?competitionId=2')).body, match = list.fixtures.find((f: any) => f.id === 101), joint = match.predictions.filter((p: any) => p.runId === C5.runId);
check('VORTEX Team lists C5.0 with type and number beside C4', list.total === 2 && match.predictions.length === 4 && isDeepStrictEqual(joint.map((p: any) => [p.joint.kind, p.joint.counts, p.status]), [['REAL', false, 'scored'], ['REAL', true, 'scored'], ['TEST', false, 'scored']]) && isDeepStrictEqual(joint[1].sides.total, got.joint.total), match);
const team = (await call(`/vortex/comparison?runs=${C5.runId},${C4.runId}`)).body, sides = joint[1].sides, own = scoreForecasts([{ ...sides.home, actual: sum[0] }, { ...sides.away, actual: sum[1] }])!;
check('team comparison: C5.0 and C4 on the same match, the last REAL line-up counts', team.commonMatches === 1 && isDeepStrictEqual(team.runs.map((r: any) => [r.model, r.saved, r.scored]).sort(), [['C4', 1, 1], ['C5.0', 2, 1]]) && near(team.scores[0].team.crps, own.crps) && near(team.scores[0].team.nll, own.nll) && team.scores.every((s: any) => s.team.n === 2 && s.total.n === 1), team);
const pair = (a: string, b: string) => `${a}:${b}`, cmp = async (kind = 'REAL') => (await call(`/vortex-player/comparison?kind=${kind}&pairs=${pair(C5.runId, C5.runId)},${pair(...OLD)}`)).body, players = await cmp();
check('player comparison: C5.0 and P3 on the same 22 starters', players.commonPlayers === 22 && players.commonMatches === 1 && players.scores.every((s: any) => s.players.n === 22), [players.commonPlayers, players.commonMatches]);
const mine = ['home', 'away'].flatMap((s, h) => got[s].players.map((p: any, i: number) => ({ expected: p.expected, pmf: p.pmf, actual: SHOTS[h][i] })));
check('the player scores equal a separate calculation', (['crps', 'nll', 'mae', 'rmse', 'bias'] as const).every((m) => near(players.scores[0].players[m], scoreForecasts(mine)![m])));
check('TEST and REAL are never mixed', isDeepStrictEqual((await cmp('TEST')).pairs.map((p: any) => [p.key, p.matches]), [[pair(C5.runId, C5.runId), 1]]));
check('no page names a winner', !/champion|"best|winner|rank/i.test(JSON.stringify([team, players])));
check('attaching the result changed no saved forecast', isDeepStrictEqual(await content('vortex_player_predictions'), saved));

// ---- the rules of deleting are the same
const remove = async (r: any) => (await call(`${SAVE}/${r.body.id}`, undefined, 'DELETE')).status;
check('after kickoff a REAL forecast is protected and a TEST one can be deleted', await remove(real) === 409 && await remove(tried) === 200);
check('a REAL forecast of a match that has not started can be deleted', await remove(later) === 200);
const refused = async (sql: string) => db.query(sql).then(() => false, (e) => /append-only/.test((e as Error).message));
check('the database refuses to change a saved forecast or its model', await refused(`UPDATE vortex_player_predictions SET forecast = '{}'`) && await refused(`UPDATE matchup_models SET version = 'x'`));

// ---- C4 and P3 beside it
// lastTeam and lastPlayedAt describe the player in the database, which has one more match by now; everything else is the forecast.
const numbers = (x: unknown) => JSON.parse(JSON.stringify(x, (k, v) => (/^last(Team|TeamId|PlayedAt)$/.test(k) ? undefined : v)));
check('the forecasts of P3 and C4 are the same before and after', isDeepStrictEqual(numbers((await call('/vortex-player/forecast', ask(201, lineup(0), lineup(1), ...OLD))).body.forecast), numbers(theirs)));
check('their saved forecasts are byte for byte as before', isDeepStrictEqual(await content('matchup_predictions'), before[0]) && (await db.query('SELECT p::text AS row FROM vortex_player_predictions p')).rows.some((r) => r.row === (before[1] as any)[0].row));
await repeat();

console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
if (!process.env.VORTEX_TEST_SERVE) { await closePool(); process.exit(failures ? 1 : 0); }
