// The whole VORTEX Player loop over HTTP on a THROW-AWAY, migrated, otherwise empty database: squads, two line-ups, forecast, save, kick off,
// attach the result, compare. DATABASE_URL=<temp db> node --import tsx apps/api/scripts/vortex-player-test.mts
// Refuses to run unless the database name contains "test". Names, fixtures and results are synthetic; the model runs are the real ones.
// VORTEX_TEST_SERVE=1 leaves the server running afterwards, to look at the page.
import { isDeepStrictEqual } from 'node:util';
import { FORMATIONS, POSITIONS } from '@fa/analytics/src/formations.ts';
import { forecastSide, loadPlayerRuns } from '@fa/analytics/src/vortex-player.ts';
import { loadVortexRuns, predictVortex, scoreForecasts } from '@fa/analytics/src/vortex.ts';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const PORT = Number(process.env.VORTEX_TEST_PORT ?? 4058), TOKEN = 'vortex-test-only-token';
Object.assign(process.env, { PORT: String(PORT), ADMIN_TOKEN: TOKEN, LOG_LEVEL: 'silent' });
await import('../src/server.ts');

const db = getPool(), players = loadPlayerRuns().runs, teams = loadVortexRuns().runs;
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 1500)}`); if (!ok) failures++; };
const call = async (path: string, body?: unknown, token: string | null = TOKEN) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b));
const [P1, P2, P3] = ['P1', 'P2', 'P3'].map((m) => players.find((r) => r.run.model === m)!), [B2, C4] = ['B2', 'C4'].map((m) => teams.find((r) => r.run.model === m)!);
const count = async () => Number((await db.query('SELECT count(*) AS n FROM vortex_player_predictions')).rows[0].n);
const content = async (t = 'vortex_player_predictions') => (await db.query(`SELECT count(*)::int AS n, md5(string_agg(p::text, ',' ORDER BY id)) AS h FROM ${t} p`)).rows[0];

// ---- synthetic world: real WhoScored ids that the runs know, made-up names
const T = B2.run.leagues['2'].teams.slice(0, 6);
for (const [i, t] of T.entries()) await db.query('INSERT INTO teams (id, source_id, name) VALUES ($1,$2,$3)', [100 + i, t, `Demo team ${i + 1}`]);
const comp = (await db.query(`INSERT INTO competitions (source_id, region_source_id, name) VALUES (2, 252, 'Premier League') RETURNING id`)).rows[0].id;
await db.query(`INSERT INTO seasons (competition_id, name, source_id) VALUES ($1, '2026/2027', 2)`, [comp]);
await db.query(`INSERT INTO stat_definitions (stat_key, scope, aggregation) SELECT k, 'both', 'sum' FROM unnest($1::text[]) k ON CONFLICT DO NOTHING`, [['shotsTotal', 'foulsCommited']]);
// Two teams of 14: an eleven for a 4-3-3 and three more strikers each, taken from the run by usual position.
const known = Object.entries(P3.run.parameters.players).filter(([, p]) => p[2] && p[4] >= 5).map(([id, p]) => ({ id: Number(id), g: p[2]! }));
const take = (g: string) => known.splice(known.findIndex((k) => k.g === g), 1)[0].id;
const SHAPE = [...FORMATIONS['4-3-3'].map(([p]) => p), 'FW', 'FW', 'FW'] as (keyof typeof POSITIONS)[];
const squads = [0, 1].map(() => SHAPE.map((p) => ({ id: take(POSITIONS[p]), p })));
let pid = 5000;
const inner = new Map<number, number>();
for (const p of [...squads.flat(), { id: 999_999_999, p: 'FW' }]) { inner.set(p.id, ++pid); await db.query('INSERT INTO players (id, source_id, name) VALUES ($1,$2,$3)', [pid, p.id, p.id === 999_999_999 ? 'New Signing' : `Demo Player${pid - 5000}`]); }

const DAY = 86_400_000, soon = Math.ceil(Date.now() / 1000) * 1000 + 15_000;
const fx = (id: number, h: number, a: number, at: number, more = {}) => ({ id, status: 1, startTimeUtc: new Date(at).toISOString(), elapsed: '', homeTeamId: h, awayTeamId: a, stageId: 1, ...more });
await ingestCalendar({ stageId: 1, month: '202612', captureMethod: 'test', payload: { tournaments: [{ tournamentId: 2, regionId: 252, stageId: 1, seasonId: 1, seasonName: 'synthetic', matches: [
  fx(101, T[0], T[1], soon), fx(102, T[1], T[0], soon), fx(103, T[0], T[1], soon), fx(201, T[0], T[1], Date.now() + DAY), fx(203, T[2], T[3], Date.now() - 3_600_000), fx(204, T[0], 999_999, Date.now() + DAY),
] }] } as never });

let ev = 1;
const event = async (m: number, t: number, type: string, period: number, outcome = 'Successful', p: number | null = null) =>
  Number((await db.query(`INSERT INTO match_events (match_id, source_event_id, team_event_id, team_id, player_id, period, type_name, outcome) VALUES ($1,$2::int,$2::int,$3,$4,$5,$6,$7) RETURNING id`, [m, ev++, t, p, period, type, outcome])).rows[0].id);
type Man = { id: number; p: string; starts: boolean; min: number; shots: number; missing?: boolean };
/** A finished, imported match as the importer would leave it. missing: the source row of his shots is absent. broken: the match fails the completeness check. */
const finish = async (id: number, at: number, sides: { team: number; men: Man[] }[], broken = false) => {
  await db.query(`INSERT INTO matches (id, source_id, competition_id, home_team_id, away_team_id, status, import_status, kickoff_at) VALUES ($1::int,$1::int,$2,$3,$4,'finished','imported',$5)`, [id, comp, sides[0].team, sides[1].team, new Date(at)]);
  for (const [n, { team, men }] of sides.entries()) {
    for (const p of [1, 2]) await event(id, team, 'End', p);
    if (!(broken && n)) await event(id, team, 'Foul', 1, 'Unsuccessful');
    let total = 0;
    for (const m of men) {
      const p = inner.get(m.id)!;
      await db.query('INSERT INTO match_lineups (match_id, team_id, player_id, position, is_starter, played, minutes_played) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, team, p, m.starts ? m.p : 'Sub', m.starts, m.min > 0, m.min || null]);
      for (let i = 0; i < m.shots; i++) await db.query(`INSERT INTO shot_events (event_id, match_id, team_id, player_id, outcome, is_own_goal, is_on_target) VALUES ($1,$2,$3,$4,'missed',false,false)`, [await event(id, team, 'MissedShots', 1, 'Successful', p), id, team, p]);
      if (m.shots && !m.missing) await db.query(`INSERT INTO player_match_stats (match_id, player_id, team_id, stat_key, value) VALUES ($1,$2,$3,'shotsTotal',$4)`, [id, p, team, m.shots]);
      total += m.shots;
    }
    await db.query(`INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,'shotsTotal',$3), ($1,$2,'foulsCommited',1)`, [id, team, total]);
  }
};
const men = (s: number, shots: number[]): Man[] => squads[s].map((p, i) => ({ ...p, starts: i < 11, min: i < 11 ? 90 : i === 11 ? 20 : 0, shots: shots[i] ?? 0 }));
await finish(1, Date.now() - 10 * DAY, [{ team: 100, men: men(0, [0, 1, 0, 0, 1, 1, 0, 2, 3, 4, 2]) }, { team: 101, men: men(1, [0, 0, 1, 0, 0, 1, 1, 0, 2, 3, 1]) }]);
// The last striker of team 1 moved to team 3 afterwards.
await finish(2, Date.now() - 5 * DAY, [{ team: 102, men: [{ ...squads[0][13], starts: true, min: 90, shots: 1 }] }, { team: 103, men: [] }]);

// ---- line-up data
const models = (await call('/vortex-player/models')).body;
check('every player run and team run is offered, none as default or best', models.runs.length === players.length && models.teamRuns.length === teams.length && !/champion|default|recommended|"best|winner/i.test(JSON.stringify(models)));
const open = (await call('/vortex-player/fixtures?competitionId=2')).body.fixtures;
check('only matches that have not started are offered, with both team ids', isDeepStrictEqual(open.map((f: any) => f.id).sort(), [101, 102, 103, 201, 204]) && open.find((f: any) => f.id === 201).home_id === T[0]);
const squad = (await call(`/vortex-player/squad?teamId=${T[0]}`)).body.players, first = squad.find((p: any) => p.id === squads[0][9].id), moved = squad.find((p: any) => p.id === squads[0][13].id);
check('the squad comes from the database with position, starts and shots', squad.length === 14 && first.position === 'FW' && first.starts === 1 && first.shots === 4 && first.shots_unknown === 0 && !first.moved, first);
check('a player whom another team listed since is marked, not hidden', moved.moved === true && moved.last_team === 'Demo team 3', moved);
check('a transfer without a match is found by name', isDeepStrictEqual((await call('/vortex-player/players?q=signing')).body.players.map((p: any) => [p.id, p.appearances, p.last_team]), [[999_999_999, 0, null]]));
check('wildcards in a search are plain text', (await call('/vortex-player/players?q=%25%25')).body.players.length === 0);

// ---- forecast
const lineup = (s: number, change: Record<number, number> = {}) => ({ formation: '4-3-3', starters: squads[s].slice(0, 11).map((p, slot) => ({ playerId: change[slot] ?? p.id, slot, position: p.p, role: null as string | null })) });
const ask = (sourceMatchId = 201, run = P3, team = C4, home = lineup(0), away = lineup(1)) => ({ sourceMatchId, runId: run.runId, teamRunId: team.runId, lineups: { home, away } });
const real = (b: object) => ({ ...b, kind: 'REAL' });
const forecast = async (b: unknown) => (await call('/vortex-player/forecast', b, null)).body.forecast;
const base = await forecast(ask()), team = predictVortex(C4.run, 2, T[0], T[1]);
for (const r of players) {
  const got = await forecast(ask(201, r)), want = [forecastSide(r.run, T[0], team.home.expected, lineup(0)), forecastSide(r.run, T[1], team.away.expected, lineup(1))];
  check(`${r.run.model} forecasts both elevens with its own parameters`, ['home', 'away'].every((s, i) => near(got[s].total, want[i].total) && near(got[s].difference, want[i].total - team[s as 'home'].expected) && got[s].players.every((p: any, k: number) => near(p.expected, want[i].players[k].expected) && p.name && p.pmf.length > 2)));
}
check('a forecast alone stores nothing', await count() === 0);
const swapped = await forecast(ask(201, P3, C4, lineup(0, { 9: squads[0][11].id })));
check('another striker changes his place, his team-mates and the total, and only his own team', swapped.home.players[9].expected !== base.home.players[9].expected && swapped.home.players[1].expected !== base.home.players[1].expected && swapped.home.total !== base.home.total && isDeepStrictEqual(swapped.away, base.away));
check('another team model changes the team total', !near((await forecast(ask(201, P3, B2))).home.team.expected, base.home.team.expected));
const fresh = (await forecast(ask(201, P3, C4, lineup(0, { 9: 999_999_999 })))).home.players[9];
check('a new signing keeps his place and is marked as unknown', fresh.playerId === 999_999_999 && fresh.history === 'none' && fresh.interval95[1] >= 4, fresh);

// ---- refusals
const refuse = async (name: string, status: number, why: RegExp, b: unknown, path = '/vortex-player/forecast', token: string | null = TOKEN) => { const r = await call(path, path === SAVE ? real(b as object) : b, token); check(`refused: ${name}`, r.status === status && why.test(r.body.error) && await count() === 0, r); };
const SAVE = '/admin/vortex-player/predictions';
await refuse('saving without the token', 401, /Admin token/, ask(), SAVE, null);
await refuse('ten players', 400, /10 of 11/, ask(201, P3, C4, { ...lineup(0), starters: lineup(0).starters.slice(1) }), SAVE);
await refuse('the same player twice', 400, /selected twice/, ask(201, P3, C4, lineup(0, { 9: squads[0][8].id })), SAVE);
await refuse('a player in both teams', 400, /both teams/, ask(201, P3, C4, lineup(0, { 9: squads[1][9].id })), SAVE);
await refuse('an unknown player', 400, /Unknown player 12345/, ask(201, P3, C4, lineup(0, { 9: 12345 })), SAVE);
await refuse('no team model named', 400, /Invalid/, { ...ask(), teamRunId: undefined }, SAVE);
await refuse('an unavailable run', 404, /not available.*no other model/, { ...ask(), runId: 'a'.repeat(64) }, SAVE);
await refuse('a match that has started', 409, /has started/, ask(203), SAVE);
await refuse('a team the team model has never seen', 409, /away team/, ask(204), SAVE);
await refuse('a match outside the calendar', 404, /calendar/, ask(999), SAVE);

// ---- saving
await call('/admin/vortex/predictions', { sourceMatchId: 201, runId: C4.runId });
const theirs = await content('matchup_predictions');
const one = await call(SAVE, real(ask())), p = one.body.prediction;
check('saved with both line-ups, both models and every distribution', one.status === 201 && one.body.created && isDeepStrictEqual(p.lineups, { home: lineup(0), away: lineup(1) }) && isDeepStrictEqual(p.forecast.home.players, base.home.players) && p.model.runId === P3.runId && p.teamModel.runId === C4.runId && p.status === 'waiting' && p.actual === null, one);
const reordered = ask(); reordered.lineups.home = { ...reordered.lineups.home, starters: [...reordered.lineups.home.starters].reverse() };
const again = await call(SAVE, real(reordered));
check('the same line-ups again store nothing, in whatever order they were entered', again.status === 200 && again.body.created === false && String(again.body.id) === String(one.body.id) && await count() === 1, again);
const twin = await Promise.all([1, 2].map(() => call(SAVE, real(ask(201, P3, C4, lineup(0, { 9: squads[0][11].id }))))));
check('two equal requests at the same moment store one; another line-up is another prediction', twin.every((t) => t.status < 300) && twin.filter((t) => t.body.created).length === 1 && await count() === 2);
const noted = lineup(0); noted.starters[9].role = 'Poacher';
const role = await call(SAVE, real(ask(201, P3, C4, noted)));
check('a role is stored and changes no number', role.body.created && role.body.prediction.lineups.home.starters[9].role === 'Poacher' && role.body.prediction.forecast.home.players.every((x: any, i: number) => x.expected === base.home.players[i].expected));
const insert = (lineups: string, fc = 'forecast') => db.query(`INSERT INTO vortex_player_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, team_model_sha256, lineups, forecast)
  SELECT source_match_id, home_team_source_id, away_team_source_id, model_sha256, team_model_sha256, ${lineups}, ${fc} FROM vortex_player_predictions ORDER BY id LIMIT 1`).then(() => 'accepted', (e) => (e as Error).message);
check('the database itself refuses ten players', /11 different starters/.test(await insert(`lineups #- '{home,starters,0}'`)));
check('the database itself refuses a forecast for another line-up', /not for the selected line-up/.test(await insert(`jsonb_set(lineups, '{home,starters,0,playerId}', '77')`)));

// ---- deleting before kickoff
const remove = async (id: unknown, token: string | null = TOKEN) => { const r = await fetch(`http://127.0.0.1:${PORT}/api${SAVE}/${id}`, { method: 'DELETE', headers: token ? { Authorization: `Bearer ${token}` } : {} }); return { status: r.status, body: (await r.json()) as any }; };
const rows = async () => new Map((await db.query('SELECT id::text AS id, p::text AS row FROM vortex_player_predictions p')).rows.map((r) => [r.id as string, r.row as string]));
const log = async () => (await db.query('SELECT prediction_id::text AS id, kind, deleted_at FROM vortex_player_prediction_deletions ORDER BY deleted_at')).rows;
/** Every other row is still there, byte for byte. */
const onlyGone = (was: Map<string, string>, now: Map<string, string>, gone: unknown) => was.has(String(gone)) && isDeepStrictEqual(new Map([...was].filter(([id]) => id !== String(gone))), now);
check('a prediction saved as REAL says so and can still be deleted before kickoff', p.kind === 'REAL' && p.deletable === true, p);
check('refused: saving without a type or with an invented one', (await call(SAVE, ask())).status === 400 && (await call(SAVE, { ...ask(), kind: 'DEMO' })).status === 400);
const retyped = await call(SAVE, { ...ask(), kind: 'TEST' });
check('saving a REAL prediction again as TEST does not change its type', retyped.body.created === false && retyped.body.prediction.kind === 'REAL', retyped);
const all = await rows(), roleId = role.body.id;
check('refused: deleting without the token', (await remove(roleId, null)).status === 401 && isDeepStrictEqual(await rows(), all));
check('refused: deleting something that is not one number', (await Promise.all(['all', '1,2', '0', '-1'].map((x) => remove(x)))).every((r) => r.status === 400) && (await remove(999_999)).status === 404 && isDeepStrictEqual(await rows(), all));
const race = await Promise.all([remove(roleId), remove(roleId)]), left = await rows();
check('before kickoff a REAL prediction is deleted once, even when asked twice at the same moment', isDeepStrictEqual(race.map((r) => r.status).sort(), [200, 404]), race);
check('every other prediction is byte for byte as before', onlyGone(all, left, roleId) && left.size === 2);
check('the deletion is logged with number, type and time', isDeepStrictEqual((await log()).map((x) => [x.id, x.kind]), [[String(roleId), 'REAL']]) && Math.abs(Date.now() - (await log())[0].deleted_at.getTime()) < 60_000);
const tried = await call(SAVE, { ...ask(101, P2, C4), kind: 'TEST' });
check('a TEST prediction is saved as TEST', tried.status === 201 && tried.body.prediction.kind === 'TEST', tried);

// ---- kickoff and result
for (const [r, t, id] of [[P1, C4, 101], [P3, C4, 101], [P3, C4, 102], [P2, B2, 101], [P3, C4, 103]] as const) {
  const b = id === 102 ? ask(id, r, t, lineup(1), lineup(0)) : ask(id, r, t), s = await call(SAVE, real(b));
  if (s.status !== 201) check(`save ${id} with ${r.run.model}`, false, s);
}
// Saved last and for the pair P3 + C4: if types were mixed, this one would replace the REAL prediction of match 101 in the comparison.
const decoy = await call(SAVE, { ...ask(101, P3, C4, lineup(0, { 9: squads[0][11].id })), kind: 'TEST' });
check('a TEST prediction of a pair that also has a REAL one', decoy.status === 201 && decoy.body.prediction.kind === 'TEST', decoy);
check('all of that happened before kickoff', Date.now() < soon);
const pair = (r: { runId: string }, t: { runId: string }) => `${r.runId}:${t.runId}`;
check('no result, no score', (await call(`/vortex-player/comparison?pairs=${pair(P3, C4)}`)).body.commonPlayers === 0);
await new Promise((r) => setTimeout(r, soon - Date.now() + 1500));
const late = await call(SAVE, real(ask(101, P2, C4)));
check('after kickoff nothing can be saved', late.status === 409 && /has started/.test(late.body.error));
check('the database itself refuses after kickoff', /started|kickoff/i.test(await db.query(`INSERT INTO vortex_player_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, team_model_sha256, lineups, forecast)
  SELECT source_match_id, home_team_source_id, away_team_source_id, model_sha256, team_model_sha256, jsonb_set(lineups, '{note}', '1'), forecast FROM vortex_player_predictions WHERE source_match_id = 101 LIMIT 1`).then(() => 'accepted', (e) => e.message)));
const before = await content();
// 101: the selected striker (place 9) is on the bench and another one starts; the away winger's shot row is missing in the source but his shot events exist.
const home = men(0, [0, 1, 0, 1, 0, 2, 0, 1, 3, 1, 2, 4]); home[9].starts = false; home[9].min = 30; home[11].starts = true; home[11].min = 60;
const away = men(1, [0, 0, 2, 0, 1, 0, 1, 1, 2, 5, 0]); away[8].missing = true;
await finish(101, soon, [{ team: 100, men: home }, { team: 101, men: away }]);
await finish(102, soon, [{ team: 101, men: men(1, [0, 1, 0, 1, 0, 2, 0, 1, 1, 3, 2]) }, { team: 100, men: men(0, [0, 0, 2, 0, 1, 0, 1, 1, 2, 5, 0]) }]);
await finish(103, soon, [{ team: 100, men: men(0, [0, 1]) }, { team: 101, men: men(1, [0, 1]) }], true);
const done = (await call('/vortex-player/predictions?matchId=101')).body.predictions, d = done.find((x: any) => x.model.model === 'P3' && x.kind === 'REAL'), at = (s: number, i: number) => d.actual[squads[s][i].id];
check('the result is attached to every prediction of the match', done.length === 5 && done.every((x: any) => x.status === 'scored') && isDeepStrictEqual(d.actualTeam, { home: 15, away: 12 }), d.actualTeam);
check('a starter without a shot has a proven zero', at(0, 0).shots === 0 && at(0, 0).started === true, at(0, 0));
check('a selected player who did not start is marked', at(0, 9).started === false && at(0, 9).played === true, at(0, 9));
check('a missing count with shot events stays unknown, never zero', at(1, 8).shots === null, at(1, 8));
check('an unverified result is not used', (await call('/vortex-player/predictions?matchId=103')).body.predictions.every((x: any) => x.status === 'unverified' && x.actual === null && x.actualTeam === null));
check('attaching results changed no prediction', isDeepStrictEqual(await content(), before));

// ---- comparison
const cmp = async (...k: string[]) => (await call(`/vortex-player/comparison?pairs=${k.join(',')}&competitionId=2`)).body;
const alone = await cmp(pair(P3, C4)), both = await cmp(pair(P3, C4), pair(P1, C4));
check('one model is scored on its starters with a known result', alone.commonPlayers === 42 && alone.commonMatches === 2, [alone.commonPlayers, alone.commonMatches]);
check('two models are scored only on the same starters', both.commonPlayers === 20 && both.commonMatches === 1 && both.scores.every((s: any) => s.players.n === 20), both.commonPlayers);
const own = ['home', 'away'].flatMap((s) => d.forecast[s].players).filter((x: any) => d.actual[x.playerId].started && d.actual[x.playerId].shots !== null).map((x: any) => ({ expected: x.expected, pmf: x.pmf, actual: d.actual[x.playerId].shots }));
check('the scores equal a separate calculation', (['crps', 'nll', 'mae', 'rmse', 'bias'] as const).every((m) => near(both.scores[0].players[m], scoreForecasts(own)![m])));
const mode = async (kind: string, ...k: string[]) => (await call(`/vortex-player/comparison?pairs=${k.join(',')}&competitionId=2&kind=${kind}`)).body;
const named = (x: any) => x.pairs.map((p: any) => p.key).sort(), tests = await mode('TEST', pair(P3, C4), pair(P2, C4));
check('the comparison is REAL unless TEST is asked for, and says which', alone.kind === 'REAL' && tests.kind === 'TEST' && isDeepStrictEqual(await mode('REAL', pair(P3, C4)), alone));
check('REAL lists no pair that has only TEST predictions', isDeepStrictEqual(named(alone), [pair(P1, C4), pair(P2, B2), pair(P3, C4)].sort()), named(alone));
check('TEST lists and scores only TEST predictions', isDeepStrictEqual(named(tests), [pair(P2, C4), pair(P3, C4)].sort()) && tests.commonMatches === 1 && tests.commonPlayers === 20, [named(tests), tests.commonPlayers]);
check('a REAL pair asked for in TEST mode has nothing to compare', (await mode('TEST', pair(P1, C4))).commonPlayers === 0 && (await mode('TEST', pair(P1, C4), pair(P3, C4))).commonPlayers === 0);
check('refused: both types at once', (await call('/vortex-player/comparison?kind=ALL')).status === 400 && (await call('/vortex-player/comparison?kind=REAL&kind=TEST')).status === 400);
check('the comparison names no winner', !/champion|best|winner|rank/i.test(JSON.stringify(both)));
check('all saved predictions are listed', (await call('/vortex-player/predictions?competitionId=2')).body.total === await count());

// ---- deleting after kickoff
const played = await rows(), realId = d.id;
const locked = await remove(realId);
check('refused: a REAL prediction after kickoff, and the list says so', locked.status === 409 && /REAL.*protected/.test(locked.body.error) && d.deletable === false && isDeepStrictEqual(await rows(), played), locked);
const direct = async (named: unknown, sql: string) => { const c = await db.connect(); try { await c.query('BEGIN'); await c.query(`SELECT set_config('argus.delete_vortex_player_prediction', $1, true)`, [String(named)]); await c.query(sql); await c.query('COMMIT'); return 'accepted'; } catch (e) { await c.query('ROLLBACK'); return (e as Error).message; } finally { c.release(); } };
check('the database itself refuses a REAL prediction after kickoff', /protected/.test(await direct(realId, `DELETE FROM vortex_player_predictions WHERE id = ${realId}`)));
check('the database itself refuses several at once, even with one of them named', /one at a time/.test(await direct(tried.body.id, `DELETE FROM vortex_player_predictions WHERE id >= ${tried.body.id}`)));
check('the database itself refuses to turn REAL into TEST', /append-only/.test(await direct(realId, `UPDATE vortex_player_predictions SET kind = 'TEST' WHERE id = ${realId}`)));
check('refusals deleted nothing and logged nothing', isDeepStrictEqual(await rows(), played) && (await log()).length === 1);
const testGone = await remove(tried.body.id);
check('after kickoff a TEST prediction is deleted, and only it', testGone.status === 200 && onlyGone(played, await rows(), tried.body.id), testGone);
check('the log holds both deletions with their types', isDeepStrictEqual((await log()).map((x) => [x.id, x.kind]), [[String(roleId), 'REAL'], [String(tried.body.id), 'TEST']]));
check('the comparison of REAL predictions is unchanged to the last digit', isDeepStrictEqual(await cmp(pair(P3, C4), pair(P1, C4)), both) && isDeepStrictEqual(await cmp(pair(P3, C4)), alone));
check('a deleted prediction is gone from the comparison', isDeepStrictEqual(named(await mode('TEST')), [pair(P3, C4)]));
for (const sql of ['UPDATE vortex_player_prediction_deletions SET deleted_at = now()', 'DELETE FROM vortex_player_prediction_deletions', 'TRUNCATE vortex_player_prediction_deletions']) check(`refused: ${sql}`, /append-only/.test(await db.query(sql).then(() => 'accepted', (e) => (e as Error).message)));

// ---- history cannot be rewritten
for (const sql of [`UPDATE vortex_player_predictions SET forecast = '{}'`, 'DELETE FROM vortex_player_predictions', 'TRUNCATE vortex_player_predictions']) {
  const msg = await db.query(sql).then(() => 'accepted', (e) => (e as Error).message);
  check(`refused: ${sql}`, /append-only/.test(msg), msg);
}
check('saved VORTEX Team predictions are exactly as before', isDeepStrictEqual(await content('matchup_predictions'), theirs) && theirs.n === 3);
const teamModels = (await call('/vortex/comparison')).body.runs;
check('VORTEX Team lists only its own models', teamModels.length === 1 && teamModels[0].runId === C4.runId, teamModels);

console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
if (process.env.VORTEX_TEST_SERVE) console.log(`serving on ${PORT}`);
else { await closePool(); process.exit(failures ? 1 : 0); }
