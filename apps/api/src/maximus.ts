// MAXIMUS: throw-in forecasts of the five leagues, learned from the current season as its matches are imported.
//
//   results    finished matches of the current season with proven counts (stats_verified_matches; a missing count is left out, never read as 0)
//   state      what those results say about every club; recalculated when an import changes the results
//   forecast   one fixture from the state of its league: the same for everybody
//   archive    every forecast of the next days, once per state, in the prediction archive of migration 011 (market 'team_throw_ins')
//
// The archive works as for KAIROS (kairos.ts): a state is its own model row (settings + state + code), so each forecast can be repeated from
// the archive alone, new results give a new snapshot beside the old one, and the database refuses late, changed or duplicate rows.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { forecast, learn, loadMaximus, MAXIMUS_MARKET, MAXIMUS_SIDES, profile, type MaximusForecast, type MaximusModel, type MaximusNumbers, type MaximusResult, type MaximusSide, type MaximusState } from '@fa/analytics/src/maximus.ts';
import { scoreForecasts } from '@fa/analytics/src/vortex.ts';
import { getPool, withTransaction } from '@fa/db';
import { KNOWN_COMPETITIONS } from '@fa/importer/src/whoscored/normalize.ts';

export class MaximusError extends Error { constructor(public statusCode: number, message: string) { super(message); } }

/** Forecasts are archived from this many days before kickoff, again whenever new results arrive. */
export const ARCHIVE_DAYS = 10;
/** A club is forecast once it has this many matches this season, or was in the league last season. */
const MIN_MATCHES = 3;
const CODE = fs.readFileSync(fileURLToPath(import.meta.resolve('@fa/analytics/src/maximus.ts')), 'utf8').replace(/\r\n/g, '\n');
const LEAGUES = Object.entries(KNOWN_COMPETITIONS).map(([key, { name }]) => ({ id: Number(key.split('/')[1]), name }));
let model: MaximusModel | null = null;
try { model = loadMaximus(); } catch (e) { console.error('[maximus] no model:', (e as Error).message); }
const M = () => { if (!model) throw new MaximusError(503, 'The MAXIMUS model is not available on this server.'); return model; };

// ---------------------------------------------------------------- results and states
interface Learned { matches: Map<number, MaximusResult[]>; byId: Map<number, MaximusResult>; skipped: { id: number; competition: number }[]; cutoff: string; states: Map<number, MaximusState | null> }
let cache: { key: string; value: Promise<Learned> } | null = null;

async function load(m: MaximusModel): Promise<Learned> {
  const end = m.file.history.seasons.at(-1);
  // The kickoff is the later of the two known ones, so a match can only be learned later than it was played, never earlier.
  const rows = (await getPool().query(`SELECT m.source_id AS id, l.source_id AS competition, s.name AS season, greatest(m.kickoff_at, f.start_time_utc) AS kickoff,
      ht.source_id AS home, at.source_id AS away, hs.value::float8 AS yh, aw.value::float8 AS ya, now() AS cutoff,
      (v.match_id IS NOT NULL AND greatest(m.kickoff_at, f.start_time_utc) < now()) AS verified
    FROM matches m JOIN competitions l ON l.id = m.competition_id JOIN seasons s ON s.id = m.season_id
    JOIN teams ht ON ht.id = m.home_team_id JOIN teams at ON at.id = m.away_team_id
    LEFT JOIN season_fixtures f ON f.source = m.source AND f.source_match_id = m.source_id
    LEFT JOIN stats_verified_matches v ON v.match_id = m.id
    LEFT JOIN team_match_stats hs ON hs.match_id = m.id AND hs.team_id = m.home_team_id AND hs.stat_key = $3
    LEFT JOIN team_match_stats aw ON aw.match_id = m.id AND aw.team_id = m.away_team_id AND aw.stat_key = $3
    WHERE m.source = 'whoscored' AND m.status = 'finished' AND l.source_id = ANY($1::int[]) AND s.name > $2 ORDER BY m.kickoff_at, m.source_id`, [LEAGUES.map((l) => l.id), end, m.file.statKey])).rows;
  const matches = new Map<number, MaximusResult[]>(LEAGUES.map((l) => [l.id, []])), byId = new Map<number, MaximusResult>(), skipped: Learned['skipped'] = [];
  for (const r of rows) {
    if (!r.verified || r.yh === null || r.ya === null) { skipped.push({ id: r.id, competition: r.competition }); continue; }
    const x: MaximusResult = { id: r.id, season: r.season, kickoff: r.kickoff.toISOString(), home: r.home, away: r.away, yh: r.yh, ya: r.ya };
    matches.get(r.competition)!.push(x); byId.set(r.id, x);
  }
  return { matches, byId, skipped, cutoff: (rows[0]?.cutoff ?? new Date()).toISOString(), states: new Map([...matches].map(([c, ms]) => [c, learn(m.file, c, ms)])) };
}

/** Results and states, worked out once for each version of the imported data. */
async function learned(): Promise<Learned> {
  const m = M(), k = (await getPool().query(`SELECT (SELECT count(*) || '/' || coalesce(max(last_imported_at)::text, '') || '/' || coalesce(max(updated_at)::text, '') FROM matches) || '/' || (SELECT coalesce(max(updated_at)::text, '') FROM season_fixtures) AS key`)).rows[0].key as string;
  if (cache?.key !== k) {
    const entry = { key: k, value: load(m) };
    cache = entry;
    entry.value.catch(() => { if (cache === entry) cache = null; });
  }
  return cache!.value;
}

/** Identity of the model with the knowledge it has now about one league: this text is what the archive stores. */
function snapshot(L: Learned, competition: number) {
  const { modelId, file: f } = M(), ms = L.matches.get(competition) ?? [], state = L.states.get(competition) ?? null;
  const data = crypto.createHash('sha256').update(JSON.stringify([...ms].sort((a, b) => a.id - b.id))).digest('hex');
  const through = ms.length ? new Date(Math.max(...ms.map((x) => Date.parse(x.kickoff)))).toISOString() : f.history.until;
  const text = JSON.stringify({ engine: 'maximus', version: f.version, name: f.name, modelId, market: MAXIMUS_MARKET, competition, data: { matches: ms.length, through, sha256: data }, params: f.params, state });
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

/** Why a fixture has no forecast; null when it can have one. */
function missing(L: Learned, f: Fixture): string | null {
  const before = M().file.leagues[String(f.competition_id)], ms = L.matches.get(f.competition_id) ?? [];
  if (!L.states.get(f.competition_id)) return 'No finished match of this league has been imported yet.';
  for (const [id, name] of [[f.home_id, f.home], [f.away_id, f.away]] as const) {
    const n = ms.filter((x) => x.season === f.season && (x.home === id || x.away === id)).length;
    const i = before ? before.clubs.indexOf(id) : -1, known = i >= 0 && before.lastSeason[i] === before.season;
    if (n < MIN_MATCHES && !known) return `Not enough data on ${name}: ${n} of at least ${MIN_MATCHES} matches this season, and no earlier season.`;
  }
  return null;
}

const predict = (s: Snapshot, f: Fixture) => forecast(M().file.params, s.state!, { season: f.season, kickoff: f.kickoff_at, home: f.home_id, away: f.away_id });
const slim = (n: MaximusNumbers): MaximusNumbers => { let k = n.pmf.length; while (k > 1 && n.pmf[k - 1] < 1e-12) k--; return { ...n, pmf: n.pmf.slice(0, k) }; };
/** The rows of the archive: every number the site shows, and with the total everything needed to rebuild the joint table. */
const archiveRows = (L: Learned, s: Snapshot, r: MaximusForecast) => MAXIMUS_SIDES.map((side) => {
  const { expected, ...rest } = slim(r.sides[side]);
  return { side, status: 'preliminary', expected, forecast: { ...rest, dataCutoff: L.cutoff, learnedMatches: s.matches, ...(side === 'total' && { joint: r.joint }) } };
});

/** Every open match of a league with its three expected values. */
export async function maximusFixtures(competition: number) {
  const L = await learned(), s = snapshot(L, competition);
  const rows = (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND ${OPEN} ORDER BY f.start_time_utc, f.source_match_id LIMIT 40`, [competition])).rows as Fixture[];
  return { competition: LEAGUES.find((l) => l.id === competition)?.name ?? null, fixtures: rows.map((f) => {
    if (missing(L, f)) return { ...f, expected: null };
    const { sides } = predict(s, f);
    return { ...f, expected: Object.fromEntries(MAXIMUS_SIDES.map((k) => [k, sides[k].expected])), interval80: sides.total.interval80 };
  }) };
}

// ---------------------------------------------------------------- archive
export async function archiveMaximus() {
  const L = await learned(), db = getPool(), version = M().file.version;
  const fixtures = (await db.query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.tournament_source_id = ANY($1::int[]) AND ${OPEN} AND f.start_time_utc < now() + $2 * interval '1 day' ORDER BY f.start_time_utc, f.source_match_id`, [LEAGUES.map((l) => l.id), ARCHIVE_DAYS])).rows as Fixture[];
  let predictions = 0, fresh = 0;
  const errors: string[] = [], insufficientData: number[] = [];
  for (const { id: competition } of LEAGUES) {
    const ready = fixtures.filter((f) => { if (f.competition_id !== competition) return false; const no = missing(L, f); if (no) insufficientData.push(f.id); return !no; });
    if (!ready.length) continue;
    const s = snapshot(L, competition);
    const have = new Set((await db.query(`SELECT DISTINCT source_match_id AS id FROM matchup_predictions WHERE source = 'whoscored' AND model_sha256 = $1 AND source_match_id = ANY($2::int[])`, [s.sha256, ready.map((f) => f.id)])).rows.map((r) => r.id));
    const due = ready.filter((f) => !have.has(f.id));
    if (due.length) await db.query('INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [s.sha256, version, s.through, s.text, CODE]);
    for (const f of due) {
      try {
        const rows = archiveRows(L, s, predict(s, f));
        // One transaction per match: a forecast is archived completely or not at all.
        predictions += await withTransaction(async (c) => {
          await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
          return (await c.query(`INSERT INTO matchup_predictions (source_match_id, home_team_source_id, away_team_source_id, model_sha256, market, side, model_status, expected, forecast)
            SELECT $1, $2, $3, $4, '${MAXIMUS_MARKET}', r.side, r.status, r.expected, r.forecast FROM jsonb_to_recordset($5::jsonb) AS r(side text, status text, expected numeric, forecast jsonb)
            ON CONFLICT (source, source_match_id, model_sha256, market, side) DO NOTHING`, [f.id, f.home_id, f.away_id, s.sha256, JSON.stringify(rows)])).rowCount ?? 0;
        });
        fresh++;
      } catch (e) {
        errors.push(`match ${f.id}: ${(e as Error).message}`);
        if (['55P03', '57014'].includes((e as { code?: string }).code ?? '')) break;      // timed out: the next run tries again
      }
    }
  }
  if (errors.length) throw new Error(`${errors.length} MAXIMUS forecasts not archived (${fresh} were): ${errors.slice(0, 5).join('; ')}`);
  return { openFixtures: fixtures.length, newForecasts: fresh, predictions, learnedMatches: L.byId.size, notProven: L.skipped.map((x) => x.id).slice(0, 50), insufficientData };
}

let timer: NodeJS.Timeout | null = null;
/** After an import: archive forecasts with the new results once no other import has followed for a while. The scheduled task is the safety net. */
export function archiveMaximusSoon(ms = 90_000) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; archiveMaximus().catch((e) => console.error('[maximus] archive after import failed:', (e as Error).message)); }, ms);
  timer.unref();
}

// ---------------------------------------------------------------- reading
interface Saved { version: string; sha256: string; predictedAt: Date; dataCutoff: string; learnedMatches: number; preMatch: boolean | null; sides: Record<MaximusSide, MaximusNumbers> }

async function saved(ids: number[]): Promise<Map<number, Saved[]>> {
  const rows = (await getPool().query(`SELECT p.source_match_id, p.side, p.expected::float8 AS expected, p.forecast, p.model_sha256, p.predicted_at, p.pre_match, m.version
    FROM matchup_predictions_checked p JOIN matchup_models m ON m.sha256 = p.model_sha256
    WHERE p.source = 'whoscored' AND p.market = '${MAXIMUS_MARKET}' AND p.source_match_id = ANY($1::int[]) ORDER BY p.id`, [ids])).rows;
  const by = new Map<string, any[]>(), out = new Map<number, Saved[]>();
  for (const r of rows) { const k = `${r.source_match_id}/${r.model_sha256}`; by.set(k, [...(by.get(k) ?? []), r]); }
  for (const g of by.values()) {
    if (g.length !== MAXIMUS_SIDES.length) continue;
    const { dataCutoff, learnedMatches } = g[0].forecast;
    out.set(g[0].source_match_id, [...(out.get(g[0].source_match_id) ?? []), { version: g[0].version, sha256: g[0].model_sha256, predictedAt: g[0].predicted_at, dataCutoff, learnedMatches, preMatch: g[0].pre_match,
      sides: Object.fromEntries(g.map((r) => [r.side, { expected: r.expected, interval80: r.forecast.interval80, interval95: r.forecast.interval95, pmf: r.forecast.pmf, over: r.forecast.over }])) as Saved['sides'] }]);
  }
  return out;
}

const result = (L: Learned, id: number) => { const r = L.byId.get(id); return r ? { home: r.yh, away: r.ya, total: r.yh + r.ya } : null; };
/** Proven results of the given matches, by the same rule the model learns by. */
export async function maximusActuals(ids: number[]) { const L = await learned(); return new Map(ids.flatMap((id) => { const r = result(L, id); return r ? [[id, r] as const] : []; })); }

export async function maximusInfo() {
  const L = await learned(), { modelId, file: f } = M();
  return { market: MAXIMUS_MARKET, archiveDays: ARCHIVE_DAYS, model: { modelId, name: f.name, version: f.version, about: f.about, history: f.history, test: f.test },
    competitions: LEAGUES.map((l) => ({ ...l, learned: L.matches.get(l.id)!.length, notProven: L.skipped.filter((x) => x.competition === l.id).length, history: f.history.matches[l.name] ?? 0 })) };
}

/** One fixture: the forecast from today's knowledge, or, once it is not open any more, what was archived before kickoff. */
export async function maximusForecast(sourceMatchId: number) {
  const f = (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.source_match_id = $1`, [sourceMatchId])).rows[0] as Fixture | undefined;
  if (!f) throw new MaximusError(404, 'This match is not in the season calendar.');
  const L = await learned(), archived = (await saved([f.id])).get(f.id) ?? [], base = { fixture: f, actual: result(L, f.id), archived, archiveDays: ARCHIVE_DAYS, forecast: null, notImported: 0 };
  if (!f.open) return { ...base, status: 'closed' as const, reason: 'This match has started, is over or is postponed. Forecasts are made only before kickoff.' };
  const reason = missing(L, f);
  if (reason) return { ...base, status: 'unavailable' as const, reason };
  // Matches of either club that should be over but are not learned yet: the forecast does not know them.
  const past = (await getPool().query(`SELECT f.source_match_id AS id FROM season_fixtures f WHERE f.source = 'whoscored' AND f.tournament_source_id = $1 AND f.start_time_utc < now() - interval '3 hours'
    AND coalesce(f.elapsed, '') !~* '^(post|can|abd|susp)' AND (f.home_team_source_id = ANY($2::int[]) OR f.away_team_source_id = ANY($2::int[]))`, [f.competition_id, [f.home_id, f.away_id]])).rows as { id: number }[];
  const s = snapshot(L, f.competition_id), r = predict(s, f), club = (id: number) => profile(M().file.params, s.state!, { season: f.season, kickoff: f.kickoff_at }, id);
  return { ...base, status: 'available' as const, reason: null, notImported: past.filter((x) => !L.byId.has(x.id)).length,
    forecast: { version: M().file.version, learnedMatches: s.matches, learnedThrough: s.through, snapshot: s.sha256, sides: Object.fromEntries(MAXIMUS_SIDES.map((k) => [k, slim(r.sides[k])])) as Record<MaximusSide, MaximusNumbers>,
      clubs: { home: club(f.home_id), away: club(f.away_id) }, archivedAt: archived.find((x) => x.sha256 === s.sha256)?.predictedAt ?? null } };
}

/** Archived forecasts against results: for every match the last snapshot before kickoff. */
export async function maximusRecord(competition?: number) {
  const L = await learned();
  const ids = (await getPool().query(`SELECT DISTINCT p.source_match_id AS id FROM matchup_predictions p JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
    WHERE p.source = 'whoscored' AND p.market = '${MAXIMUS_MARKET}' AND ($1::int IS NULL OR f.tournament_source_id = $1)`, [competition ?? null])).rows.map((r) => r.id as number);
  if (!ids.length) return { archivedMatches: 0, scored: 0, scores: null, matches: [] };
  const all = await saved(ids), fixtures = (await getPool().query(`SELECT ${FIXTURE} ${FROM} WHERE f.source = 'whoscored' AND f.source_match_id = ANY($1::int[]) ORDER BY f.start_time_utc DESC, f.source_match_id`, [ids])).rows as Fixture[];
  // preMatch is true only if the forecast came before every kickoff known for the match.
  const rows = fixtures.map((f) => { const mine = all.get(f.id) ?? []; return { f, actual: result(L, f.id), last: mine.filter((x) => x.preMatch === true).at(-1) ?? null, snapshots: mine.length }; });
  const scored = rows.filter((r) => r.actual && r.last);
  return { archivedMatches: rows.length, scored: scored.length,
    scores: scored.length ? Object.fromEntries(MAXIMUS_SIDES.map((s) => [s, scoreForecasts(scored.map((r) => ({ ...r.last!.sides[s], actual: r.actual![s] })))])) : null,
    matches: rows.slice(0, 100).map((r) => ({ ...r.f, actual: r.actual, snapshots: r.snapshots, expected: r.last ? Object.fromEntries(MAXIMUS_SIDES.map((s) => [s, r.last!.sides[s].expected])) : null, interval80: r.last?.sides.total.interval80 ?? null })) };
}
