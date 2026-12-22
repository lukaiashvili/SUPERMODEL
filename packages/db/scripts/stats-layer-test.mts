// Test of the statistics layer (migration 012) on a THROW-AWAY, migrated, otherwise empty database. Synthetic data only.
//   DATABASE_URL=<temp db> node --import tsx packages/db/scripts/stats-layer-test.mts
// Every scenario runs for all five leagues, and for a sixth league whose card rules nobody has confirmed.
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { getPool, closePool } from '../src/index.ts';
import { migrate } from '../src/migrate.ts';
import { checkStatsLayer, inlineCheckSql } from './stats-layer-check.mts';

const dbName = new URL(process.env.DATABASE_URL ?? 'x://x/none').pathname.slice(1);
if (!/test/.test(dbName)) throw new Error(`refusing to run against database "${dbName}"`);
const db = getPool();
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail)}`); if (!ok) failures++; };
const q = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;

const YELLOW = 'derived:yellowCards', RED = 'derived:redCards';
const LEAGUES = [['Premier League', 2], ['LaLiga', 4], ['Serie A', 5], ['Bundesliga', 3], ['Ligue 1', 22]] as const;
const NEW_LEAGUE = ['New league', 9999] as const;

await q(`INSERT INTO stat_definitions (stat_key, scope, aggregation) SELECT k, 'both', 'sum' FROM unnest($1::text[]) k`,
  [['shotsTotal', 'shotsOnTarget', 'cornersTotal', 'offsidesCaught', 'foulsCommited', 'passesKey', YELLOW, RED]]);

let eventId = 1;
const event = async (match: number, team: number, player: number | null, type: string, outcome = 'Successful', more: { period?: number; card?: string } = {}) => {
  const id = eventId++;
  return Number((await q(`INSERT INTO match_events (match_id, source_event_id, team_event_id, team_id, player_id, period, type_name, outcome, card_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [match, id, id, team, player, more.period ?? 1, type, outcome, more.card ?? null]))[0].id);
};
const teamStat = (match: number, team: number, key: string, value: number) => q('INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,$3,$4)', [match, team, key, value]);
const playerStat = (match: number, team: number, player: number, key: string, value: number) => q('INSERT INTO player_match_stats (match_id, player_id, team_id, stat_key, value) VALUES ($1,$2,$3,$4,$5)', [match, player, team, key, value]);

/** Two teams; the first two players start, the third stays on the bench. Home: one shot on target. Away: one missed shot. One foul each. */
type Side = { team: number; p: [number, number, number] };
async function match(id: number, league: number, [home, away]: [Side, Side], opt: { awayFoulEventMissing?: boolean; status?: string } = {}) {
  await q(`INSERT INTO matches (id, source_id, competition_id, home_team_id, away_team_id, status, import_status, kickoff_at) VALUES ($1::int,$1::int,$2,$3,$4,'finished',$5,now())`, [id, league, home.team, away.team, opt.status ?? 'imported']);
  for (const s of [home, away]) {
    for (const [i, player] of s.p.entries()) await q('INSERT INTO match_lineups (match_id, team_id, player_id, is_starter, played) VALUES ($1,$2,$3,$4,$4)', [id, s.team, player, i < 2]);
    for (const period of [1, 2]) await event(id, s.team, null, 'End', 'Successful', { period });
    const onTarget = s === home;
    const shot = await event(id, s.team, s.p[0], onTarget ? 'SavedShot' : 'MissedShots');
    await q('INSERT INTO shot_events (event_id, match_id, team_id, player_id, outcome, is_own_goal, is_on_target) VALUES ($1,$2,$3,$4,$5,false,$6)', [shot, id, s.team, s.p[0], onTarget ? 'saved' : 'missed', onTarget]);
    if (!(opt.awayFoulEventMissing && s === away)) await event(id, s.team, s.p[0], 'Foul', 'Unsuccessful');
    await teamStat(id, s.team, 'shotsTotal', 1); await teamStat(id, s.team, 'foulsCommited', 1);
    if (onTarget) await teamStat(id, s.team, 'shotsOnTarget', 1);
    await playerStat(id, s.team, s.p[0], 'shotsTotal', 1);
  }
}
/** Cards as [player or null for staff, card type]. Stores the team counts the way the importer does: every card, staff included. */
async function cards(match: number, team: number, list: [number | null, 'Yellow' | 'SecondYellow' | 'Red'][]) {
  for (const [player, card] of list) await event(match, team, player, 'Card', 'Successful', { card });
  const n = (...types: string[]) => list.filter(([, c]) => types.includes(c)).length;
  await teamStat(match, team, YELLOW, n('Yellow', 'SecondYellow')); await teamStat(match, team, RED, n('Red', 'SecondYellow'));
}

const team = async (m: number, t: number, k: string) => (await q('SELECT value::float AS value, source_value::float AS source, value_status AS status FROM canonical_team_stats WHERE match_id=$1 AND team_id=$2 AND stat_key=$3', [m, t, k]))[0];
const player = async (m: number, p: number, k: string) => (await q('SELECT value::float AS value, source_value::float AS source, value_status AS status FROM canonical_player_stats WHERE match_id=$1 AND player_id=$2 AND stat_key=$3', [m, p, k]))[0];
const row = (value: number | null, status: string, source: number | null = null) => ({ value, source, status });
const same = async (name: string, got: Promise<unknown>, want: unknown) => { const g = await got; check(name, isDeepStrictEqual(g && { ...g }, want), g ?? 'no row'); };

type CalendarRow = { id: number; elapsed: string; homeYellowCards: number; awayYellowCards: number; homeRedCards: number; awayRedCards: number };
const calendar: CalendarRow[] = [];
const cal = (id: number, hy: number, ay: number, hr: number, ar: number) => calendar.push({ id, elapsed: 'FT', homeYellowCards: hy, awayYellowCards: ay, homeRedCards: hr, awayRedCards: ar });
const saveCalendar = (c: { query: (sql: string, args: unknown[]) => Promise<unknown> }, matches: CalendarRow[], sha: string, minutesLater = 0) =>
  c.query(`INSERT INTO raw_calendar_data (stage_source_id, month, source_url, payload, payload_sha256, capture_method, captured_at) VALUES (1, '202612', 'test', $1, $2, 'test', now() + make_interval(mins => $3))`,
    [JSON.stringify({ tournaments: [{ matches }] }), sha, minutesLater]);

for (const [i, [name, sourceId]] of [...LEAGUES, NEW_LEAGUE].entries()) {
  const confirmed = name !== NEW_LEAGUE[0], league = i + 1, n = league * 10;
  const home: Side = { team: n + 1, p: [n + 1, n + 2, n + 3] }, away: Side = { team: n + 2, p: [n + 4, n + 5, n + 6] };
  await q('INSERT INTO competitions (id, source_id, name) VALUES ($1,$2,$3)', [league, sourceId, name]);
  for (const s of [home, away]) {
    await q('INSERT INTO teams (id, source_id, name) VALUES ($1::int,$1::int,$2)', [s.team, `${name} ${s.team}`]);
    for (const p of s.p) await q('INSERT INTO players (id, source_id, name) VALUES ($1::int,$1::int,$2)', [p, `P${p}`]);
  }
  const [complete, noFoul, partial, corner] = [n + 1, n + 2, n + 3, n + 4];

  await match(complete, league, [home, away]);
  // Home: a second yellow for the first player, a yellow for the unused substitute, and staff cards of every type.
  await cards(complete, home.team, [[home.p[0], 'Yellow'], [home.p[0], 'SecondYellow'], [home.p[2], 'Yellow'], [null, 'Yellow'], [null, 'Red'], [null, 'SecondYellow']]);
  // Away: a yellow and then a straight red, and one sending-off that the source reports twice.
  await cards(complete, away.team, [[away.p[0], 'Yellow'], [away.p[0], 'Red'], [away.p[1], 'Yellow'], [away.p[1], 'SecondYellow'], [away.p[1], 'Red']]);
  await playerStat(complete, home.team, home.p[0], YELLOW, 2); await playerStat(complete, home.team, home.p[0], RED, 1);
  await playerStat(complete, home.team, home.p[1], YELLOW, 0); await playerStat(complete, away.team, away.p[1], RED, 2);
  await match(noFoul, league, [home, away], { awayFoulEventMissing: true });
  await match(partial, league, [home, away], { status: 'partial' });
  await match(corner, league, [home, away]);
  await event(corner, home.team, home.p[0], 'CornerAwarded'); // a corner in the events, but no value from WhoScored
  for (const m of [noFoul, partial, corner]) for (const s of [home, away]) await cards(m, s.team, m === noFoul ? [[s.p[0], 'Yellow']] : []);
  cal(complete, 2, 2, 1, 2); cal(noFoul, 1, 1, 0, 0); cal(partial, 0, 0, 0, 0); cal(corner, 0, 0, 0, 0);

  await same(`${name}: Shots on Target left out, none in complete events = 0`, team(complete, away.team, 'shotsOnTarget'), row(0, 'verified_zero'));
  await same(`${name}: Corners left out, none in complete events = 0`, team(complete, home.team, 'cornersTotal'), row(0, 'verified_zero'));
  await same(`${name}: Offsides left out, none in complete events = 0`, team(complete, home.team, 'offsidesCaught'), row(0, 'verified_zero'));
  await same(`${name}: a stored value stays as it is`, team(complete, home.team, 'shotsOnTarget'), row(1, 'source', 1));
  await same(`${name}: an event without a WhoScored value is unknown, not 0`, team(corner, home.team, 'cornersTotal'), row(null, 'unknown'));
  for (const s of [home, away]) await same(`${name}: one missing foul event proves no zero, ${s === home ? 'home' : 'away'}`, team(noFoul, s.team, 'offsidesCaught'), row(null, 'unknown'));
  await same(`${name}: a partial import proves no zero`, team(partial, home.team, 'offsidesCaught'), row(null, 'unknown'));
  await same(`${name}: Total Shots pass unchanged, also in an incomplete match`, team(noFoul, home.team, 'shotsTotal'), row(1, 'source', 1));
  await same(`${name}: a stat without a rule gets no row`, team(complete, home.team, 'passesKey'), undefined);

  if (confirmed) {
    await same(`${name}: Yellow = first yellows of players, bench included, staff and second yellow not`, team(complete, home.team, YELLOW), row(2, 'corrected', 5));
    await same(`${name}: Red by second yellow counts once, staff cards not`, team(complete, home.team, RED), row(1, 'corrected', 3));
    await same(`${name}: straight red counts, a sending-off reported twice counts once`, team(complete, away.team, RED), row(2, 'corrected', 3));
    await same(`${name}: the yellow before a red still counts`, team(complete, away.team, YELLOW), row(2, 'corrected', 3));
    await same(`${name}: no cards stay 0`, team(corner, home.team, RED), row(0, 'source', 0));
    await same(`${name}: player sent off for a second yellow has one Yellow`, player(complete, home.p[0], YELLOW), row(1, 'corrected', 2));
    await same(`${name}: ... and one Red`, player(complete, home.p[0], RED), row(1, 'source', 1));
    await same(`${name}: player sent off twice in the source has one Red`, player(complete, away.p[1], RED), row(1, 'corrected', 2));
    await same(`${name}: player without a card stays 0`, player(complete, home.p[1], YELLOW), row(0, 'source', 0));
  } else for (const [k, stored] of [[YELLOW, 5], [RED, 3]] as const) await same(`${name}, not confirmed: ${k} is unknown, the stored count is kept`, team(complete, home.team, k), row(null, 'unknown', stored));
  for (const [m, stored] of [[noFoul, 1], [partial, 0]]) await same(`${name}: cards are unknown when the events are not proven complete`, team(m, home.team, YELLOW), row(null, 'unknown', stored));

  await same(`${name}: player who played gets a proven 0`, player(complete, home.p[1], 'shotsTotal'), row(0, 'verified_zero'));
  await same(`${name}: player foul without a WhoScored value is unknown`, player(complete, home.p[0], 'foulsCommited'), row(null, 'unknown'));
  await same(`${name}: player zero is unknown in an incomplete match`, player(noFoul, home.p[1], 'shotsTotal'), row(null, 'unknown'));
  await same(`${name}: unused substitute gets no row`, player(complete, home.p[2], 'shotsTotal'), undefined);
}
await saveCalendar(db, calendar, 'first');

// ---- the check that is run on real data
const results = await checkStatsLayer(db as never);
const failed = (rows: typeof results) => rows.filter((r) => r.result === 'FAIL').map((r) => `${r.league}: ${r.check}`);
check('stats-layer-check passes on this database', results.length > 0 && !failed(results).length, failed(results));
for (const [name] of LEAGUES) check(`${name}: both card rules were compared with the calendar`, [YELLOW, RED].every((k) => results.some((r) => r.league === name && r.check === `card value = calendar: ${k}` && r.total === 4)));
check('a league that is not confirmed is still compared by rule', results.some((r) => r.league === NEW_LEAGUE[0] && r.check === `card rule = calendar: ${RED}` && r.ok === 8));
check('the check gives the same answer with the views written inline', isDeepStrictEqual((await db.query(inlineCheckSql())).rows, results));

const breaks = async (name: string, expected: string, change: (c: { query: (sql: string, args?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
  const c = await db.connect();
  try { await c.query('BEGIN'); await change(c as never); const f = failed(await checkStatsLayer(c as never)); check(name, f.length > 0 && f.every((x) => x.startsWith(expected)), f); }
  finally { await c.query('ROLLBACK'); c.release(); }
};
await breaks('the check fails when a stored value differs from its rule', 'LaLiga: team rule = stored value: shotsOnTarget', (c) => c.query(`UPDATE team_match_stats SET value = 5 WHERE match_id = 21 AND stat_key = 'shotsOnTarget'`));
await breaks('the check fails when a newer calendar has another Red Cards count', 'Premier League: card', (c) => saveCalendar(c, [{ ...calendar[0], homeRedCards: 2 }], 'second', 60));

// ---- only the home and the away team can prove a match complete: 16 matches, each built and rolled back in every confirmed league
type Tx = { query: (sql: string, args?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };
const attack = (c: Tx, league: number) => {
  const id = 900, H = league * 10 + 1, A = league * 10 + 2, F = 901, F2 = 902; // F and F2 do not play in this match
  let n = 1e6;
  const ev = async (t: number | null, type: string, o: { period?: number; outcome?: string; card?: string; player?: number } = {}) => (await c.query(
    `INSERT INTO match_events (match_id, source_event_id, team_event_id, team_id, player_id, period, type_name, outcome, card_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [id, ++n, n, t, o.player ?? null, o.period ?? 1, type, o.outcome ?? 'Successful', o.card ?? null])).rows[0].id;
  const stat = (t: number, key: string, value: number) => c.query('INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES ($1,$2,$3,$4)', [id, t, key, value]);
  const end = async (t: number | null, ...periods: number[]) => { for (const period of periods) await ev(t, 'End', { period }); };
  const shot = async (t: number) => c.query(`INSERT INTO shot_events (event_id, match_id, team_id, outcome, is_own_goal, is_on_target) VALUES ($1,$2,$3,'missed',false,false)`, [await ev(t, 'MissedShots'), id, t]);
  const foul = (t: number) => ev(t, 'Foul', { outcome: 'Unsuccessful' });
  const ends = async () => { await end(H, 1, 2); await end(A, 1, 2); };
  const shots = async () => { for (const t of [H, A]) { await shot(t); await stat(t, 'shotsTotal', 1); } };
  const fouls = async () => { for (const t of [H, A]) { await foul(t); await stat(t, 'foulsCommited', 1); } };
  const whole = async () => { await ends(); await shots(); await fouls(); };
  const start = async () => {
    await c.query(`INSERT INTO teams (id, source_id, name) VALUES ($1::int,$1::int,'Foreign'), ($2::int,$2::int,'Foreign 2')`, [F, F2]);
    await c.query(`INSERT INTO matches (id, source_id, competition_id, home_team_id, away_team_id, status, import_status, kickoff_at) VALUES ($1::int,$1::int,$2,$3,$4,'finished','imported',now())`, [id, league, H, A]);
  };
  const cases: [name: string, verified: boolean, build: () => Promise<unknown>][] = [
    ['a correct match', true, whole],
    ['every End twice, all of the two teams', true, async () => { await ends(); await whole(); }],
    ['End: away has none, a foreign team has both', false, async () => { await end(H, 1, 2); await end(F, 1, 2); await shots(); await fouls(); }],
    ['End: one of the away team is under a foreign team', false, async () => { await end(H, 1, 2); await end(A, 1); await end(F, 2); await shots(); await fouls(); }],
    ['End: one of the away team has no team', false, async () => { await end(H, 1, 2); await end(A, 1); await end(null, 2); await shots(); await fouls(); }],
    ['End: only the home team, twice', false, async () => { await end(H, 1, 2, 1, 2); await shots(); await fouls(); }],
    ['End: only the first half, twice', false, async () => { await end(H, 1, 1); await end(A, 1, 1); await shots(); await fouls(); }],
    ['Shots: away differs, a foreign team makes the pair', false, async () => { await ends(); await shot(H); await stat(H, 'shotsTotal', 1); await stat(A, 'shotsTotal', 5); await shot(F); await stat(F, 'shotsTotal', 1); await fouls(); }],
    ['Shots: away has no count, a foreign team has', false, async () => { await ends(); await shot(H); await stat(H, 'shotsTotal', 1); await stat(F, 'shotsTotal', 0); await fouls(); }],
    ['Shots: the away shot is under a foreign team', false, async () => { await ends(); await shot(H); await stat(H, 'shotsTotal', 1); await stat(A, 'shotsTotal', 1); await shot(F); await fouls(); }],
    ['Fouls: away differs, a foreign team makes the pair', false, async () => { await ends(); await shots(); await foul(H); await stat(H, 'foulsCommited', 1); await stat(A, 'foulsCommited', 9); await stat(F, 'foulsCommited', 0); }],
    ['all evidence is of two foreign teams', false, async () => { for (const t of [F, F2]) { await end(t, 1, 2); await stat(t, 'shotsTotal', 0); await stat(t, 'foulsCommited', 0); } }],
    ['complete, plus an End of a foreign team', false, async () => { await whole(); await end(F, 1); }],
    ['complete, but an offside is under a foreign team', false, async () => { await whole(); await ev(F, 'OffsidePass'); }],
    ['complete, but a yellow card has no team', false, async () => { await whole(); await stat(A, YELLOW, 0); await ev(null, 'Card', { card: 'Yellow', player: league * 10 + 4 }); }],
    ['complete, plus a team stat of a foreign team', false, async () => { await whole(); await stat(F, 'cornersTotal', 3); }],
  ];
  return { id, A, start, cases };
};
for (const [i, [name]] of LEAGUES.entries()) {
  const c = await db.connect();
  try {
    const { id, A, start, cases } = attack(c as never, i + 1);
    check(`${name}: 16 scenarios`, cases.length === 16, cases.length);
    for (const [what, verified, build] of cases) {
      await c.query('BEGIN');
      try {
        await start(); await build();
        const got = (await c.query('SELECT 1 FROM stats_verified_matches WHERE match_id = $1', [id])).rowCount === 1;
        const rows = (await c.query(`SELECT value::float AS value, value_status AS status FROM canonical_team_stats WHERE match_id = $1 AND team_id = $2 AND stat_key IN ('offsidesCaught', $3)`, [id, A, YELLOW])).rows;
        const values = rows.length > 0 && rows.every((r) => verified ? r.value === 0 && r.status === 'verified_zero' : r.value === null && r.status === 'unknown');
        check(`${name}: ${verified ? 'verified' : 'refused'}: ${what}`, got === verified && values, { got, rows });
      } finally { await c.query('ROLLBACK'); }
    }
  } finally { c.release(); }
}

// ---- nothing that exists changes
const tables = (await q(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name <> 'schema_migrations' ORDER BY 1`)).map((r) => r.t as string);
const content = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await q(`SELECT md5(coalesce(string_agg(x::text, ',' ORDER BY x::text), '')) AS h FROM "${t}" x`))[0].h])));
const before = await content();
await q(`DELETE FROM schema_migrations WHERE name = '012_unified_statistics.sql'`); // what a restored backup from before 012 looks like
check('012 also applies where the views already exist (restore of an older backup)', isDeepStrictEqual(await migrate(() => undefined), ['012_unified_statistics.sql']));
check('012 changes no row in any table', isDeepStrictEqual(await content(), before));
const statements = fs.readFileSync(new URL('../migrations/012_unified_statistics.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '').split(';').map((s) => s.trim()).filter(Boolean);
check('012 only creates views', statements.length === 6 && statements.every((s) => /^CREATE OR REPLACE VIEW \w+ AS\s/.test(s)));
await same('v_team_match_core still shows the stored values', q('SELECT offsides, yellow_cards::int AS y, red_cards::int AS r FROM v_team_match_core WHERE match_id = 11 AND team_id = 11').then((r) => r[0]), { offsides: null, y: 5, r: 3 });

await closePool();
console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
