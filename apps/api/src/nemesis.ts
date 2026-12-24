// NEMESIS card forecasts of the five leagues, learned from the current season as its matches are imported.
//
//   results    finished matches of the current season with proven counts (stats_verified_matches; a match that is not proven is left out, never read as 0)
//   state      what those results say about every club; recalculated when an import changes the results
//   forecast   one fixture from the state of its league: the same for everybody
//   archive    every forecast of the next days, once per state, in the prediction archive of migration 011 (market 'team_cards')
//
// The archive works as for MAXIMUS (maximus.ts): a state is its own model row (settings + state + code), so each forecast can be repeated from the
// archive alone, new results give a new snapshot beside the old one, and the database refuses late, changed or duplicate rows.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setImmediate as breathe } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as X from '@fa/analytics/src/nemesis.ts';
import { NEMESIS_MARKET, NEMESIS_SIDES, type NemesisNumbers, type NemesisResult, type NemesisSide, type NemesisState } from '@fa/analytics/src/nemesis.ts';
import { scoreForecasts } from '@fa/analytics/src/vortex.ts';
import { getPool, withTransaction } from '@fa/db';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';

export class NemesisError extends Error { constructor(public statusCode: number, message: string) { super(message); } }

/** Forecasts are archived from this many days before kickoff, again whenever new results arrive. */
export const ARCHIVE_DAYS = 10;
/** A club is forecast once it has this many matches this season, or was in the league last season. */
const MIN_MATCHES = 3;
const LEAGUES = Object.entries(KNOWN_COMPETITIONS).map(([key, { name }]) => ({ id: Number(key.split('/')[1]), name }));

let model: X.NemesisModel | null = null;
try { model = X.loadNemesis(); } catch (e) { console.error('[nemesis] the model is not available:', (e as Error).message); }
const source = (file: string) => fs.readFileSync(fileURLToPath(import.meta.resolve(`@fa/analytics/src/${file}.ts`)), 'utf8').replace(/\r\n/g, '\n');
const CODE = source('nemesis');       // everything a repeat needs, together with the state

/** The cards that count, by side: those of players who were on the pitch when the card was shown. The one place that decides it.
 *  Not counted: coaches (WhoScored gives their cards no player), substitutes who never came on or not yet, and players already taken off. Counted: a
 *  card after the final whistle for a player who was on the pitch until then (WhoScored stamps it a few seconds after the end of the half).
 *  The settings of the model belong to this rule: after a change, build the research table with the same rule and fit again.
 *  A card of an unknown kind, of a player without a line-up, or a second yellow without a first or beside a straight red proves nothing, so that match
 *  is left out. That is judged on all cards of a player, on the pitch or not. */
const CARDS = `card AS (SELECT e.match_id, e.team_id, e.player_id, e.card_type, l.is_starter, (e.period, e.minute, coalesce(e.second, 0)) AS shown
    FROM game g JOIN match_events e ON e.match_id = g.match_id LEFT JOIN match_lineups l ON l.match_id = e.match_id AND l.player_id = e.player_id
    WHERE e.type_name = 'Card' AND e.player_id IS NOT NULL),
  counted AS (SELECT c.*, (c.is_starter OR EXISTS (SELECT 1 FROM match_events s WHERE s.match_id = c.match_id AND s.type_name = 'SubstitutionOn' AND s.player_id = c.player_id AND (s.period, s.minute, coalesce(s.second, 0)) <= c.shown))
      AND NOT EXISTS (SELECT 1 FROM match_events s WHERE s.match_id = c.match_id AND s.type_name = 'SubstitutionOff' AND s.player_id = c.player_id AND (s.period, s.minute, coalesce(s.second, 0)) < c.shown) AS on_pitch FROM card c),
  player AS (SELECT match_id, team_id, player_id, bool_or(on_pitch AND card_type = 'Yellow') AS yellow, bool_or(on_pitch AND card_type = 'SecondYellow') AS second, bool_or(on_pitch AND card_type = 'Red') AS straight,
      bool_or(card_type IS NULL OR card_type NOT IN ('Yellow', 'SecondYellow', 'Red') OR is_starter IS NULL OR shown IS NULL)
        OR (bool_or(card_type = 'SecondYellow') AND (bool_or(card_type = 'Red') OR NOT bool_or(card_type = 'Yellow'))) AS odd
    FROM counted GROUP BY 1, 2, 3),
  side AS (SELECT match_id, team_id, (count(*) FILTER (WHERE yellow))::int AS yellow, (count(*) FILTER (WHERE second))::int AS second, (count(*) FILTER (WHERE straight))::int AS straight, bool_or(odd) AS odd FROM player GROUP BY 1, 2)`;

// ---------------------------------------------------------------- results and states
type Output = Pick<X.NemesisForecast, 'sides' | 'joint' | 'match'>;
interface Learned { model: X.NemesisModel; matches: Map<number, NemesisResult[]>; states: Map<number, NemesisState | null>; byId: Map<number, NemesisResult>; skipped: { id: number; competition: number }[]; cutoff: string; forecasts: Map<string, Output> }
let cache: { key: string; value: Promise<Learned> } | null = null;

async function load(m: X.NemesisModel): Promise<Learned> {
  // The kickoff is the later of the two known ones, so a match can only be learned later than it was played, never earlier.
  const rows = (await getPool().query(`WITH game AS (SELECT m.id AS match_id, m.source_id AS id, l.source_id AS competition, s.name AS season, greatest(m.kickoff_at, f.start_time_utc) AS kickoff,
      ht.source_id AS home, at.source_id AS away, m.home_team_id, m.away_team_id, m.home_score, m.away_score
    FROM matches m JOIN competitions l ON l.id = m.competition_id JOIN seasons s ON s.id = m.season_id
    JOIN teams ht ON ht.id = m.home_team_id JOIN teams at ON at.id = m.away_team_id
    LEFT JOIN season_fixtures f ON f.source = m.source AND f.source_match_id = m.source_id
    WHERE m.source = 'whoscored' AND m.status = 'finished' AND l.source_id = ANY($1::int[]) AND s.name > $2),
    ${CARDS}
    SELECT g.id, g.competition, g.season, g.kickoff, g.home, g.away, g.home_score, g.away_score, now() AS cutoff,
      (v.card_rule_confirmed IS TRUE AND g.kickoff < now() AND h.odd IS NOT TRUE AND a.odd IS NOT TRUE) AS verified,
      coalesce(h.yellow, 0) AS yh, coalesce(h.second, 0) AS sh, coalesce(h.straight, 0) AS rh, coalesce(a.yellow, 0) AS ya, coalesce(a.second, 0) AS sa, coalesce(a.straight, 0) AS ra
    FROM game g LEFT JOIN stats_verified_matches v ON v.match_id = g.match_id
    LEFT JOIN side h ON h.match_id = g.match_id AND h.team_id = g.home_team_id LEFT JOIN side a ON a.match_id = g.match_id AND a.team_id = g.away_team_id
    ORDER BY g.kickoff, g.id`, [LEAGUES.map((l) => l.id), m.file.history.seasons.at(-1)])).rows;
  const matches = new Map<number, NemesisResult[]>(LEAGUES.map((l) => [l.id, []])), byId = new Map<number, NemesisResult>(), skipped: Learned['skipped'] = [];
  for (const r of rows) {
    // No card at all is a proven 0 only in a verified match, whose event stream is complete.
    if (!r.verified || r.home_score === null || r.away_score === null) { skipped.push({ id: r.id, competition: r.competition }); continue; }
    const x: NemesisResult = { id: r.id, season: r.season, kickoff: r.kickoff.toISOString(), home: r.home, away: r.away, yellow: [r.yh, r.ya], second: [r.sh, r.sa], straight: [r.rh, r.ra], goals: [r.home_score, r.away_score] };
    matches.get(r.competition)!.push(x); byId.set(r.id, x);
  }
  return { model: m, matches, states: new Map([...matches].map(([c, ms]) => [c, X.learn(m.file, c, ms)])), byId, skipped, cutoff: (rows[0]?.cutoff ?? new Date()).toISOString(), forecasts: new Map() };
}

/** Results and states, worked out once for each version of the imported data. */
async function learned(): Promise<Learned> {
  if (!model) throw new NemesisError(503, 'The Nemesis model is not available on this server.');
  const k = (await getPool().query(`SELECT (SELECT count(*) || '/' || coalesce(max(last_imported_at)::text, '') || '/' || coalesce(max(updated_at)::text, '') FROM matches) || '/' || (SELECT coalesce(max(updated_at)::text, '') FROM season_fixtures) AS key`)).rows[0].key as string;
  if (cache?.key !== k) {
    const entry = { key: k, value: load(model) };
    cache = entry;
    entry.value.catch(() => { if (cache === entry) cache = null; });
  }
  return cache!.value;
}

/** Identity of the model with the knowledge it has now about one league: this text is what the archive stores. */
function snapshot(L: Learned, competition: number) {
  const { modelId, file: f } = L.model, ms = L.matches.get(competition) ?? [], state = L.states.get(competition) ?? null;
  const data = crypto.createHash('sha256').update(JSON.stringify([...ms].sort((a, b) => a.id - b.id))).digest('hex');
  const through = ms.length ? new Date(Math.max(...ms.map((x) => Date.parse(x.kickoff)))).toISOString() : f.history.until;
  const text = JSON.stringify({ engine: f.engine, version: f.version, name: f.name, modelId, market: NEMESIS_MARKET, competition, data: { matches: ms.length, through, sha256: data }, params: f.params, pool: f.pool, derbies: f.derbies.filter(([c]) => c === competition), state });
  return { text, state, through, matches: ms.length, sha256: crypto.createHash('sha256').update(`${text}\n${CODE}`).digest('hex') };
}
type Snapshot = ReturnType<typeof snapshot>;

// ---------------------------------------------------------------- fixtures
// The conditions of the archive's own trigger, so that only matches it would accept are offered.
const OPEN = `f.start_time_utc > now() AND coalesce(f.elapsed, '') = '' AND f.home_score IS NULL AND f.away_score IS NULL
  AND NOT EXISTS (SELECT 1 FROM matches x WHERE x.source = f.source AND x.source_id = f.source_match_id AND (x.status IS DISTINCT FROM 'scheduled' OR x.kickoff_at <= now()))`;
const FIXTURE = `f.source_match_id AS id, f.tournament_source_id AS competition_id, s.name AS season, f.start_time_utc AS kickoff_at, f.home_team_source_id AS home_id, f.away_team_source_id AS away_id,
  coalesce(h.name, f.home_team_name, 'Team ' || f.home_team_source_id) AS home, coalesce(a.name, f.away_team_name, 'Team ' || f.away_team_source_id) AS away, (${OPEN}) AS open`;
const FROM = `FROM season_fixtures f JOIN competitions c ON c.source = f.source AND c.source_id = f.tournament_source_id JOIN seasons s ON s.competition_id = c.id AND s.source_id = f.season_source_id
  LEFT JOIN teams h ON h.source = f.source AND h.source_id = f.home_team_source_id LEFT JOIN teams a ON a.source = f.source AND a.source_id = f.away_team_source_id`;
interface Fixture { id: number; competition_id: number; season: string; kickoff_at: Date; home_id: number; away_id: number; home: string; away: string; open: boolean }

/** Why there is no forecast for a fixture; null when there can be one. */
function missing(L: Learned, f: Fixture): string | null {
  const before = L.model.file.leagues[String(f.competition_id)], ms = L.matches.get(f.competition_id) ?? [];
  if (!L.states.get(f.competition_id)) return 'No finished match of this league has been imported yet.';
  for (const [id, name] of [[f.home_id, f.home], [f.away_id, f.away]] as const) {
    const n = ms.filter((x) => x.season === f.season && (x.home === id || x.away === id)).length;
    const i = before ? before.yellow.clubs.indexOf(id) : -1, old = i >= 0 && before.yellow.lastSeason[i] === before.yellow.season;
    if (n < MIN_MATCHES && !old) return `Not enough data on ${name}: ${n} of at least ${MIN_MATCHES} matches this season, and no earlier season.`;
  }
  return null;
}

/** Kept until the next import; without the joint table, which nobody reads here. */
function predict(L: Learned, s: Snapshot, f: Fixture): Output {
  const key = `${s.sha256}/${f.season}/${+f.kickoff_at}/${f.home_id}/${f.away_id}`;
  let r = L.forecasts.get(key);
  if (!r) { const { sides, joint, match } = X.forecast(L.model.file, s.state!, { competition: f.competition_id, season: f.season, kickoff: f.kickoff_at, home: f.home_id, away: f.away_id }); r = { sides, joint, match }; L.forecasts.set(key, r); }
  return r;
}
const slim = (n: NemesisNumbers): NemesisNumbers => { let k = n.pmf.length; while (k > 1 && n.pmf[k - 1] < 1e-12) k--; return { ...n, pmf: n.pmf.slice(0, k) }; };
/** The rows of the archive: every number the site shows, and with the total everything needed to rebuild the joint table. */
const archiveRows = (L: Learned, s: Snapshot, r: Output) => NEMESIS_SIDES.map((side) => {
  const { expected, ...rest } = slim(r.sides[side]);
  return { side, status: 'preliminary', expected, forecast: { ...rest, dataCutoff: L.cutoff, learnedMatches: s.matches, ...(side === 'total' && { joint: r.joint, match: r.match }) } };
});
const each = <T,>(fn: (side: NemesisSide) => T) => Object.fromEntries(NEMESIS_SIDES.map((k) => [k, fn(k)])) as Record<NemesisSide, T>;

/** Every open match of a league with its three expected values. */
export async function nemesisFixtures(competition: number) {
  const L = await learned(), s = snapshot(L, competition);
  const rows = (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND ${OPEN} ORDER BY f.start_time_utc, f.source_match_id LIMIT 40`, [competition])).rows as Fixture[];
  const fixtures = [];
  for (const f of rows) {
    const sides = missing(L, f) ? null : predict(L, s, f).sides;
    fixtures.push({ ...f, expected: sides && each((k) => sides[k].expected), interval80: sides && sides.total.interval80 });
    await breathe();                                                       // a long list must not hold up other requests
  }
  return { competition: LEAGUES.find((l) => l.id === competition)?.name ?? null, fixtures };
}

// ---------------------------------------------------------------- archive
export async function archiveNemesis() {
  const L = await learned(), db = getPool();
  const fixtures = (await db.query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.tournament_source_id = ANY($1::int[]) AND ${OPEN} AND f.start_time_utc < now() + $2 * interval '1 day' ORDER BY f.start_time_utc, f.source_match_id`, [LEAGUES.map((l) => l.id), ARCHIVE_DAYS])).rows as Fixture[];
  let predictions = 0, fresh = 0;
  const errors: string[] = [], insufficientData: number[] = [];
  for (const { id: competition } of LEAGUES) {
    try {
      const open = fixtures.filter((f) => { if (f.competition_id !== competition) return false; const no = missing(L, f); if (no) insufficientData.push(f.id); return !no; });
      if (!open.length) continue;
      const s = snapshot(L, competition);
      const have = new Set((await db.query(`SELECT DISTINCT source_match_id AS id FROM matchup_predictions WHERE source = 'whoscored' AND market = '${NEMESIS_MARKET}' AND model_sha256 = $1 AND source_match_id = ANY($2::int[])`, [s.sha256, open.map((f) => f.id)])).rows.map((r) => r.id));
      const due = open.filter((f) => !have.has(f.id));
      if (due.length) await db.query('INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [s.sha256, L.model.file.version, s.through, s.text, CODE]);
      for (const f of due) {
        try {
          const rows = archiveRows(L, s, predict(L, s, f));
          // One transaction per match: a forecast is archived completely or not at all.
          predictions += await withTransaction(async (c) => {
            await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
            return (await c.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast)
              SELECT $1, $2, $3, $4, '${NEMESIS_MARKET}', r.side, r.status, r.expected, r.forecast FROM jsonb_to_recordset($5::jsonb) AS r(side text, status text, expected numeric, forecast jsonb)
              ON CONFLICT (source, source_match_id, model_sha256, market, side) DO NOTHING`, [f.id, f.home_id, f.away_id, s.sha256, JSON.stringify(rows)])).rowCount ?? 0;
          });
          fresh++;
        } catch (x) {
          errors.push(`match ${f.id}: ${(x as Error).message}`);
          if (['55P03', '57014'].includes((x as { code?: string }).code ?? '')) break;      // timed out: the next run tries again
        }
      }
    } catch (x) { errors.push(`league ${competition}: ${(x as Error).message}`); }
  }
  if (errors.length) throw new Error(`${errors.length} card forecasts not archived (${fresh} were): ${errors.slice(0, 5).join('; ')}`);
  return { openFixtures: fixtures.length, newForecasts: fresh, predictions, learnedMatches: L.byId.size, notProven: L.skipped.map((x) => x.id).slice(0, 50), insufficientData };
}

let timer: NodeJS.Timeout | null = null;
/** After an import: archive forecasts with the new results once no other import has followed for a while. The scheduled task is the safety net. */
export function archiveNemesisSoon(ms = 90_000) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; archiveNemesis().catch((e) => console.error('[nemesis] archive after import failed:', (e as Error).message)); }, ms);
  timer.unref();
}

// ---------------------------------------------------------------- reading
interface Saved { name: string; version: string; sha256: string; predictedAt: Date; dataCutoff: string; learnedMatches: number; preMatch: boolean | null; sides: Record<NemesisSide, NemesisNumbers> }

async function saved(ids: number[]): Promise<Map<number, Saved[]>> {
  const rows = (await getPool().query(`SELECT p.source_match_id, p.side, p.expected::float8 AS expected, p.forecast, p.model_sha256, p.predicted_at, p.pre_match, m.version, m.params->>'name' AS name
    FROM matchup_predictions_checked p JOIN matchup_models m ON m.sha256 = p.model_sha256
    WHERE p.source = 'whoscored' AND p.market = '${NEMESIS_MARKET}' AND p.source_match_id = ANY($1::int[]) ORDER BY p.id`, [ids])).rows;
  const by = new Map<string, any[]>(), out = new Map<number, Saved[]>();
  for (const r of rows) { const k = `${r.source_match_id}/${r.model_sha256}`; by.set(k, [...(by.get(k) ?? []), r]); }
  for (const g of by.values()) {
    if (g.length !== NEMESIS_SIDES.length) continue;
    const { dataCutoff, learnedMatches } = g[0].forecast;
    out.set(g[0].source_match_id, [...(out.get(g[0].source_match_id) ?? []), { name: g[0].name, version: g[0].version, sha256: g[0].model_sha256, predictedAt: g[0].predicted_at, dataCutoff, learnedMatches, preMatch: g[0].pre_match,
      sides: Object.fromEntries(g.map((r) => [r.side, { expected: r.expected, interval80: r.forecast.interval80, interval95: r.forecast.interval95, pmf: r.forecast.pmf, over: r.forecast.over }])) as Saved['sides'] }]);
  }
  return out;
}

const result = (L: Learned, id: number) => { const r = L.byId.get(id); return r ? X.cards(r) : null; };
/** Proven results of the given matches, by the same rule the model learns by. */
export async function nemesisActuals(ids: number[]) { const L = await learned(); return new Map(ids.flatMap((id) => { const r = result(L, id); return r ? [[id, r] as const] : []; })); }

export async function nemesisInfo() {
  const L = await learned(), { modelId, file: f } = L.model;
  return { market: NEMESIS_MARKET, archiveDays: ARCHIVE_DAYS, model: { modelId, name: f.name, version: f.version, about: f.about, history: f.history, test: f.test },
    competitions: LEAGUES.map((l) => ({ ...l, proven: L.matches.get(l.id)!.length, notProven: L.skipped.filter((x) => x.competition === l.id).length })) };
}

/** One fixture: the forecast from today's knowledge, or, once it is not open any more, what was archived before kickoff. */
export async function nemesisForecast(sourceMatchId: number) {
  const f = (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.source_match_id = $1`, [sourceMatchId])).rows[0] as Fixture | undefined;
  if (!f) throw new NemesisError(404, 'This match is not in the season calendar.');
  const L = await learned(), archived = (await saved([f.id])).get(f.id) ?? [], base = { fixture: f, actual: result(L, f.id), archived, archiveDays: ARCHIVE_DAYS, models: [], notImported: 0 };
  if (!f.open) return { ...base, status: 'closed' as const, reason: 'This match has started, is over or is postponed. Forecasts are made only before kickoff.' };
  const no = missing(L, f);
  if (no) return { ...base, status: 'unavailable' as const, reason: no };
  // Matches of either club that should be over but are not learned yet: the forecast does not know them.
  const past = (await getPool().query(`SELECT f.source_match_id AS id FROM season_fixtures f WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND f.start_time_utc < now() - interval '3 hours'
    AND coalesce(f.elapsed, '') !~* '^(post|can|abd|susp)' AND (f.home_team_source_id = ANY($2::int[]) OR f.away_team_source_id = ANY($2::int[]))`, [f.competition_id, [f.home_id, f.away_id]])).rows as { id: number }[];
  const s = snapshot(L, f.competition_id), r = predict(L, s, f), club = (id: number) => X.profile(L.model.file, s.state!, { season: f.season, kickoff: f.kickoff_at }, id);
  return { ...base, status: 'available' as const, reason: null, notImported: past.filter((x) => !L.byId.has(x.id)).length, models: [{ name: L.model.file.name, version: L.model.file.version, learnedMatches: s.matches, learnedThrough: s.through,
    snapshot: s.sha256, sides: each((k) => slim(r.sides[k])), match: r.match, clubs: { home: club(f.home_id), away: club(f.away_id) }, archivedAt: archived.find((x) => x.sha256 === s.sha256)?.predictedAt ?? null }] };
}

/** Archived forecasts against results: for every match the last snapshot before kickoff. */
export async function nemesisRecord(competition?: number) {
  const L = await learned(), { name, version } = L.model.file;
  const ids = (await getPool().query(`SELECT DISTINCT p.source_match_id AS id FROM matchup_predictions p JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
    WHERE p.source = 'whoscored' AND p.market = '${NEMESIS_MARKET}' AND ($1::int IS NULL OR f.tournament_source_id = $1)`, [competition ?? null])).rows.map((r) => r.id as number);
  const all = ids.length ? await saved(ids) : new Map<number, Saved[]>(), fixtures = ids.length ? (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.source_match_id = ANY($1::int[]) ORDER BY f.start_time_utc DESC, f.source_match_id`, [ids])).rows as Fixture[] : [];
  // preMatch is true only if the forecast came before every kickoff known for the match.
  const rows = fixtures.flatMap((f) => { const mine = all.get(f.id) ?? []; return mine.length ? [{ f, actual: result(L, f.id), last: mine.filter((x) => x.preMatch === true).at(-1) ?? null, snapshots: mine.length }] : []; });
  const scored = rows.filter((r) => r.actual && r.last);
  return { name, version, archivedMatches: rows.length, scored: scored.length, scores: scored.length ? each((s) => scoreForecasts(scored.map((r) => ({ ...r.last!.sides[s], actual: r.actual![s] })))) : null,
    matches: rows.slice(0, 100).map((r) => ({ ...r.f, actual: r.actual, snapshots: r.snapshots, expected: r.last && each((s) => r.last!.sides[s].expected), interval80: r.last?.sides.total.interval80 ?? null })) };
}
