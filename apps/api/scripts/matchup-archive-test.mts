// Integration test of the prediction archive against a THROW-AWAY, migrated, otherwise empty database.
//   DATABASE_URL=<temp db> node --import tsx apps/api/scripts/matchup-archive-test.mts
// Refuses to run unless the database name contains "test". The calendar is synthetic; the model is the real one.
import { isDeepStrictEqual } from 'node:util';
import { loadMatchupModel, predictMatchup } from '@fa/analytics';
import { getPool, closePool } from '@fa/db';
import { ingestCalendar } from '@fa/importer/src/calendar.ts';
import { archiveMatchup } from '../src/matchup-archive.ts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const db = getPool(), model = loadMatchupModel();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + JSON.stringify(detail)}`); if (!ok) failures++; };
const refused = async (name: string, why: RegExp, fn: () => Promise<unknown>) => {
  let msg = 'accepted';
  try { await fn(); } catch (e) { msg = (e as Error).message; }
  check(name, why.test(msg), msg.slice(0, 140));
};
const count = async (where = 'true') => Number((await db.query(`SELECT count(*) AS n FROM matchup_predictions WHERE ${where}`)).rows[0].n);
const content = async () => (await db.query(`SELECT count(*) AS n, md5(string_agg(p::text, ',' ORDER BY id)) AS h FROM matchup_predictions p`)).rows[0];

const STAGE = 99002, HOUR = 3_600_000;
const src = (i: number) => 5000 + model.teams[i].id;
const at = (h: number) => new Date(Date.now() + h * HOUR).toISOString();
const fx = (id: number, h: number, a: number, hours: number, more = {}) => ({ id, stageId: STAGE, status: 1, startTimeUtc: at(hours), elapsed: '', homeTeamId: src(h), awayTeamId: src(a), ...more });
const ingest = (matches: object[]) => ingestCalendar({ stageId: STAGE, month: '202612', captureMethod: 'test',
  payload: { tournaments: [{ tournamentId: 2, regionId: 252, stageId: STAGE, seasonId: 1, seasonName: 'not relied on', matches }] } as never });

for (const t of model.teams) await db.query('INSERT INTO teams (id, source_id, name) VALUES ($1,$2,$3)', [t.id, 5000 + t.id, t.name]);
await refused('an empty calendar is an error, not a quiet success', /No Premier League/, () => archiveMatchup());
const comp = (await db.query(`INSERT INTO competitions (source_id, region_source_id, name) VALUES (2, 252, $1) RETURNING id`, [model.competition])).rows[0].id;
await db.query('INSERT INTO seasons (competition_id, name, source_id, stage_source_id) VALUES ($1,$2,1,NULL)', [comp, model.season]); // as in Production: seasons has no stage id
await ingest([
  fx(1, 0, 1, 24), fx(2, 2, 3, 24 * 120),                         // open: tomorrow and in four months
  fx(3, 4, 5, -1), fx(4, 6, 7, 24, { elapsed: 'Post' }),          // started (calendar not refreshed), postponed
  fx(5, 8, 9, 24), fx(6, 10, 11, 24, { homeScore: 0, awayScore: 0 }), // 5 is played according to matches; 6 has a score
]);
await db.query(`INSERT INTO matches (source_id, status, kickoff_at) VALUES (5, 'finished', now() - interval '3 hours')`);

// ---- only matches that have not started, completely, with the site's numbers
const started = Date.now();
const [one, two] = await Promise.all([archiveMatchup(), archiveMatchup()]); // two runs at the same moment
const expected = [[0, 1], [2, 3]].flatMap(([h, a]) => predictMatchup(model, model.teams[h].id, model.teams[a].id).metrics.flatMap((m) => [m.home, m.away, m.total])).filter((f) => f && f.status !== 'unavailable').length;
check('both open matches archived, each forecast once, also with two runs in parallel', one.predictions + two.predictions === expected && await count() === expected, { expected });
check('nothing for started, postponed, played or scored matches', await count('source_match_id NOT IN (1, 2)') === 0);
const row = (await db.query(`SELECT p.*, m.version, m.trained_until, m.params::text AS params, f.start_time_utc FROM matchup_predictions p JOIN matchup_models m ON m.sha256 = p.model_sha256
  JOIN season_fixtures f USING (source, source_match_id) WHERE source_match_id = 1 AND market = 'shots' AND side = 'home'`)).rows[0];
const shown = predictMatchup(model, model.teams[0].id, model.teams[1].id).metrics.find((m) => m.key === 'shots')!.home;
check('the archived numbers are the ones the site shows', row.expected === shown.expected && ['interval80', 'interval95', 'distribution', 'over'].every((k) => isDeepStrictEqual(row.forecast[k], (shown as any)[k])));
check('time, kickoff and calendar capture are recorded', +row.predicted_at >= started - 1000 && +row.predicted_at <= Date.now() + 1000 && +row.kickoff_at === +row.start_time_utc && row.raw_calendar_id > 0);
check('the stored model gives the same forecast again', row.version === model.version && JSON.stringify(predictMatchup(JSON.parse(row.params), model.teams[0].id, model.teams[1].id)) === JSON.stringify(predictMatchup(model, model.teams[0].id, model.teams[1].id)));

check('the code behind the model is stored', (await db.query('SELECT code FROM matchup_models')).rows[0].code.includes('export function predictMatchup'));
check('leagues without a calendar are named', isDeepStrictEqual(one.withoutCalendar, ['LaLiga', 'Serie A', 'Bundesliga', 'Ligue 1', 'Eredivisie', 'Primeira Liga']) && one.calendars[0].fixtures === 6, one.withoutCalendar);

// ---- history stays as it is
const before = await content();
const again = await archiveMatchup();
check('a second run adds and changes nothing', again.predictions === 0 && again.newFixtures === 0 && JSON.stringify(await content()) === JSON.stringify(before));
await ingest([fx(1, 0, 1, 72), fx(2, 2, 3, 24 * 120), fx(4, 6, 7, 96)]);
await archiveMatchup();
check('a moved match keeps its first forecast and gets no second one', await count('source_match_id = 1') * 2 === expected && +(await db.query(`SELECT kickoff_at FROM matchup_predictions WHERE source_match_id = 1 LIMIT 1`)).rows[0].kickoff_at === +row.kickoff_at);
check('a postponed match is archived once it has a new date', await count('source_match_id = 4') > 0);
const total = await count();
const refit = await archiveMatchup({ ...model, trainedUntil: at(-2) });
check('a refitted model adds forecasts next to the old ones', refit.predictions === total && await count(`model_sha256 = '${one.sha256}'`) === total);

// ---- the database refuses bad rows whoever writes them
const insert = (id: number, h: number, a: number, extra = '', values = '') => db.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, market, side, model_sha256, model_status, expected, forecast${extra})
  VALUES (${id}, ${src(h)}, ${src(a)}, 'x', 'home', '${one.sha256}', 'validated', 1, '{}'${values})`);
await refused('insert after kickoff', /has started/, () => insert(3, 4, 5));
await refused('insert after kickoff with a forged earlier time', /has started/, () => insert(3, 4, 5, ', predicted_at, kickoff_at', `, '2026-01-01', '2027-01-01'`));
await refused('insert for a match that matches says is finished', /has started/, () => insert(5, 8, 9));
await refused('insert for a match that is not in the calendar', /not in the season calendar/, () => insert(77, 0, 1));
await refused('insert with the wrong teams', /differ from/, () => insert(1, 1, 0));
await insert(1, 0, 1, ', predicted_at', `, '2020-01-01'`);
check('a forged time is replaced by the database clock', await count(`market = 'x' AND predicted_at > now() - interval '1 minute'`) === 1);
await refused('duplicate', /duplicate key/, () => insert(1, 0, 1));
await refused('a model trained past the kickoff', /leakage/, async () => {
  const params = '{}', sha = (await db.query(`SELECT encode(sha256(E'{}\\n'), 'hex') AS h`)).rows[0].h;
  await db.query(`INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1, 'late', $2, $3, '')`, [sha, at(24 * 365), params]);
  await db.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, market, side, model_sha256, model_status, expected, forecast) VALUES (1, ${src(0)}, ${src(1)}, 'y', 'home', $1, 'validated', 1, '{}')`, [sha]);
});
await refused('a model stored under a wrong hash', /matchup_models_hash/, () => db.query(`INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ('abc', 'v', now(), '{}', '')`));
// ---- a kickoff that changes after the forecast, with either source being the outdated one
const cases: [string, number, number | null, boolean | null][] = [ // hours from the forecast: calendar, imported match, expected
  ['no imported match, calendar ahead', 48, null, true],
  ['no imported match, calendar moved to before the forecast', -1, null, false],
  ['moved later, both still ahead, match outdated', 72, 24, true],
  ['moved later, both still ahead, calendar outdated', 24, 72, true],
  ['moved later across the forecast, match outdated', 48, -1, null],
  ['moved later across the forecast, calendar outdated', -1, 48, null],
  ['moved earlier, both still ahead, match outdated', 24, 72, true],
  ['moved earlier, both still ahead, calendar outdated', 72, 24, true],
  ['moved earlier across the forecast, match outdated', -1, 48, null],
  ['moved earlier across the forecast, calendar outdated', 48, -1, null],
  ['both agree the forecast was late', -1, -1, false],
];
const T = (await db.query('SELECT max(predicted_at) AS t FROM matchup_predictions WHERE source_match_id = 4')).rows[0].t;
const verdict = async () => (await db.query('SELECT bool_and(pre_match) AS all_true, bool_or(pre_match) AS any_true, bool_and(pre_match IS NULL) AS unknown FROM matchup_predictions_checked WHERE source_match_id = 4 AND predicted_at <= $1', [T])).rows[0];
for (const elapsed of ['', 'Post']) for (const updated of ['2026-12-18', '2027-12-18']) for (const [name, cal, match, want] of cases) {
  await db.query(`DELETE FROM matches WHERE source_id = 4`);
  await db.query(`UPDATE season_fixtures SET start_time_utc = $1::timestamptz + $2 * interval '1 hour', elapsed = $3, updated_at = $4 WHERE source_match_id = 4`, [T, cal, elapsed, updated]);
  if (match !== null) await db.query(`INSERT INTO matches (source_id, status, kickoff_at) VALUES (4, 'finished', $1::timestamptz + $2 * interval '1 hour')`, [T, match]);
  const v = await verdict(), got = v.unknown ? null : v.all_true ? true : v.any_true ? 'mixed' : false;
  if (got !== want || (elapsed === '' && updated === '2026-12-18')) check(`${name}${elapsed ? ', postponed' : ''}: pre_match ${want}`, got === want);
}
await ingest([fx(4, 6, 7, 96)]);
await db.query(`UPDATE matches SET status = 'scheduled', kickoff_at = now() - interval '1 hour' WHERE source_id = 4`);
check('a match whose two kickoffs disagree is reported', isDeepStrictEqual((await archiveMatchup()).kickoffConflicts, [5, 4]));
check('the row says when the kickoff was last confirmed', (await db.query(`SELECT bool_and(p.calendar_checked_at <= p.predicted_at) AS ok FROM matchup_predictions p`)).rows[0].ok);
const held = await content();
for (const t of ['matchup_predictions', 'matchup_models']) {
  await refused(`${t}: UPDATE`, /append-only/, () => db.query(`UPDATE ${t} SET ${t === 'matchup_models' ? "version = 'z'" : 'expected = 0'}`));
  await refused(`${t}: DELETE`, /append-only/, () => db.query(`DELETE FROM ${t}`));
  await refused(`${t}: TRUNCATE`, /append-only/, () => db.query(`TRUNCATE ${t} CASCADE`));
}
check('the archive is unchanged after all of that', JSON.stringify(await content()) === JSON.stringify(held));
await db.query(`UPDATE teams SET name = 'Someone else' WHERE id = $1`, [model.teams[0].id]);
await refused('a different team behind a model id stops the run', /do not match/, () => archiveMatchup());

const size = (await db.query(`SELECT pg_total_relation_size('matchup_predictions') / count(*) AS b FROM matchup_predictions`)).rows[0].b;
console.log(`${failures ? `${failures} FAILED` : 'ALL PASSED'} (${expected / 2} forecasts per match, about ${size} bytes each with indexes)`);
await closePool();
process.exit(failures ? 1 : 0);
