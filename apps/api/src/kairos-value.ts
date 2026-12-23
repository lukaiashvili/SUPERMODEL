// Bookmaker prices against KAIROS I: calculating stores nothing, saving writes one row per market that can never change (migration 016).
//
// This module only reads KAIROS: the forecast through kairosForecast() and its archived rows. Nothing in KAIROS reads prices or results from here.
// A saved price is always calculated on the server, from the archived distribution its prediction_id names, never from numbers sent by a browser.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluate, loadBand, rank, TRUST, VALUE_SIDES, VALUE_VERSION, type MarketValue, type ValueSide } from '@fa/analytics/src/value.ts';
import { getPool, withTransaction } from '@fa/db';
import { kairosForecast, KairosError } from './kairos.ts';

const BAND = loadBand();
const CODE = fs.readFileSync(fileURLToPath(import.meta.resolve('@fa/analytics/src/value.ts')), 'utf8').replace(/\r\n/g, '\n');
const PARAMS = JSON.stringify({ engine: 'kairos-value', version: VALUE_VERSION, uncertainty: BAND });
/** Identity of the calculation: its code and its uncertainty table. */
const ENGINE = crypto.createHash('sha256').update(`${PARAMS}\n${CODE}`).digest('hex');
/** Suggestions for the input field. A bookmaker gets a row in the database with its first saved price. */
const GEORGIAN = ['Adjarabet', 'Betlive', 'Crocobet', 'Crystalbet', 'Europebet', 'Lider-Bet'];

export type Kind = 'REAL' | 'TEST';
export interface Entry { bookmaker: string | null; line: number | null; over: number | null; under: number | null; replacesId?: number }
export type Entries = Partial<Record<ValueSide, Entry>>;

export async function valueInfo() {
  const known = (await getPool().query('SELECT name FROM bookmakers')).rows.map((r) => r.name as string), have = new Set(known.map((n) => n.toLowerCase()));
  return { engine: { version: VALUE_VERSION, sha256: ENGINE }, trustLimit: TRUST, uncertainty: { version: BAND.version, method: BAND.method, evidence: BAND.evidence, range: BAND.range, leagues: BAND.leagues },
    bookmakers: [...known, ...GEORGIAN.filter((n) => !have.has(n.toLowerCase()))].sort((a, b) => a.localeCompare(b)) };
}

interface Archived { id: number; pmf: number[]; expected: number; predictedAt: Date }

/** Everything the comparison needs to know about the forecast of a match. The archived numbers are used wherever they exist. */
async function forecastOf(matchId: number) {
  const f = await kairosForecast(matchId), champion = f.models.find((m) => m.role === 'champion') ?? null, second = f.models.find((m) => m.role !== 'champion') ?? null;
  const rows = f.models.length ? (await getPool().query(`SELECT id, side, model_sha256, expected::float8 AS expected, forecast->'pmf' AS pmf, predicted_at FROM matchup_predictions
    WHERE source = 'whoscored' AND source_match_id = $1 AND market = 'team_offsides' AND model_sha256 = ANY($2::text[])`, [matchId, f.models.map((m) => m.snapshot)])).rows : [];
  const archived = (sha?: string) => new Map<ValueSide, Archived>(rows.filter((r) => r.model_sha256 === sha).map((r) => [r.side, { id: r.id, pmf: r.pmf, expected: r.expected, predictedAt: r.predicted_at }]));
  const mine = archived(champion?.snapshot), complete = VALUE_SIDES.every((s) => mine.has(s));
  const cannot = !champion ? f.reason ?? 'There is no Kairon I forecast for this match.'
    : !complete ? `This forecast is not archived yet, so a price cannot be tied to it. Kairon I archives by itself from ${f.archiveDays} days before kickoff and about a minute after an import.` : null;
  return { f, champion, second, mine: complete ? mine : new Map<ValueSide, Archived>(), theirs: archived(second?.snapshot), cannot };
}
type Forecast = Awaited<ReturnType<typeof forecastOf>>;

function compare({ f, champion, second, mine, theirs }: Forecast, side: ValueSide, e: Entry) {
  const a = mine.get(side), shown = champion?.sides[side];
  // The kickoff moved to another week after archiving: the archived forecast stays the one that counts, but it is not the one on the page.
  const moved = !!a && !!shown && Math.abs(a.expected - shown.expected) > 1e-9;
  const m = evaluate(BAND, side, e, a?.pmf ?? shown?.pmf ?? null, champion && { competition: f.fixture.competition_id, modelId: champion.modelId, missingMatches: f.notImported, moved });
  const b = theirs.get(side), other = second && m.over ? evaluate(BAND, side, e, b?.pmf ?? second.sides[side].pmf, { competition: f.fixture.competition_id, modelId: second.modelId, missingMatches: f.notImported }) : null;
  return { ...m, bookmaker: e.bookmaker?.trim() || null, predictionId: a?.id ?? null,
    // For comparison only: KAIROS II shares nearly everything with KAIROS I, so its agreement confirms nothing and it has no part in the status.
    kairosII: other?.over && other.under && second ? { version: second.version, snapshot: second.snapshot, predictionId: b?.id ?? null, over: other.over.probability, under: other.under.probability, evOver: other.over.ev, evUnder: other.under.ev } : null };
}

const versions = (x: Forecast) => ({
  engine: { version: VALUE_VERSION, sha256: ENGINE }, uncertainty: BAND.version,
  kairos: x.champion && { name: x.champion.name, version: x.champion.version, modelId: x.champion.modelId, snapshot: x.champion.snapshot, learnedMatches: x.champion.learnedMatches, learnedThrough: x.champion.learnedThrough, missingMatches: x.f.notImported, archivedAt: x.mine.get('home')?.predictedAt ?? null },
});

export async function calculateValue(matchId: number, entries: Entries) {
  const x = await forecastOf(matchId), markets: Partial<Record<ValueSide, ReturnType<typeof compare>>> = {};
  for (const s of VALUE_SIDES) if (entries[s]) markets[s] = compare(x, s, entries[s]);
  return { fixture: x.f.fixture, ...versions(x), saving: { possible: !x.cannot, reason: x.cannot }, markets, ranking: rank(Object.values(markets) as MarketValue[]) };
}

/** Saves the given markets, all or none. `snapshot` is the KAIROS state the user looked at: if new results arrived since, he has to see the new numbers first. */
export async function saveValue(matchId: number, kind: Kind, snapshot: string, entries: Entries) {
  const x = await forecastOf(matchId), sides = VALUE_SIDES.filter((s) => entries[s]), who = x.f.fixture;
  if (x.cannot) throw new KairosError(409, `Not saved: ${x.cannot}`);
  if (x.champion!.snapshot !== snapshot) throw new KairosError(409, 'Not saved: Kairon I has learned new results since you calculated. Calculate again and check the new numbers.');
  const rows = sides.map((s) => {
    const e = entries[s]!, { bookmaker, predictionId, ...result } = compare(x, s, e);
    if (!bookmaker) throw new KairosError(400, `Not saved: the ${s} market has no bookmaker.`);
    if (result.status === 'missing_odds') throw new KairosError(400, `Not saved: the ${s} market needs a line, Over odds and Under odds.`);
    if (result.status === 'invalid_input') throw new KairosError(400, `Not saved: ${s} market. ${result.problems.join(' ')}`);
    return { side: s, e, bookmaker, predictionId, result: { ...result, bookmaker, ...versions(x) } };
  });
  if (!rows.length) throw new KairosError(400, 'Not saved: no market was filled in.');
  try {
    const ids = await withTransaction(async (c) => {
      await c.query(`SET LOCAL lock_timeout = '10s'; SET LOCAL statement_timeout = '30s'`);
      await c.query('INSERT INTO matchup_models (sha256, version, trained_until, params, code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [ENGINE, VALUE_VERSION, BAND.evidence.until, PARAMS, CODE]);
      const out: number[] = [];
      for (const r of rows) {
        // The same name in another case is the same bookmaker.
        const find = async () => (await c.query('SELECT id FROM bookmakers WHERE lower(name) = lower($1) ORDER BY id LIMIT 1', [r.bookmaker])).rows[0]?.id as number | undefined;
        const bookmaker = await find() ?? (await c.query('INSERT INTO bookmakers (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', [r.bookmaker])).rows[0]?.id ?? await find();
        out.push((await c.query(`INSERT INTO kairos_odds_snapshots (kind, source_match_id, home_team_source_id, away_team_source_id, side, bookmaker_id, line, over_odds, under_odds, prediction_id, value_model_sha256, result, replaces_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`, [kind, who.id, who.home_id, who.away_id, r.side, bookmaker, r.e.line, r.e.over, r.e.under, r.predictionId, ENGINE, JSON.stringify(r.result), r.e.replacesId ?? null])).rows[0].id);
      }
      return out;
    });
    return { saved: (await valueHistory(matchId)).snapshots.filter((s) => ids.includes(s.id)) };
  } catch (e) {
    const { code, constraint } = e as { code?: string; constraint?: string };
    // The database has the last word on time and on what a correction may replace.
    if (code === 'P0001') throw new KairosError(409, `Not saved: ${(e as Error).message}`);
    if (code === '23505' && constraint === 'kairos_odds_snapshots_replaces_id_key') throw new KairosError(409, 'Not saved: this price was already corrected. Correct the newest one instead.');
    throw e;
  }
}

export interface Snapshot { id: number; kind: Kind; side: ValueSide; bookmaker: string; line: number; over: number; under: number; predictionId: number; enteredAt: Date; kickoffAt: Date; replacesId: number | null; replacedBy: number | null; result: Record<string, any> }

/** Every price saved for a match, newest first, exactly as it was calculated then. */
export async function valueHistory(matchId: number): Promise<{ snapshots: Snapshot[] }> {
  return { snapshots: (await getPool().query(`SELECT s.id, s.kind, s.side, b.name AS bookmaker, s.line::float8 AS line, s.over_odds::float8 AS over, s.under_odds::float8 AS under, s.prediction_id AS "predictionId",
      s.entered_at AS "enteredAt", s.kickoff_at AS "kickoffAt", s.replaces_id AS "replacesId", c.id AS "replacedBy", s.result
    FROM kairos_odds_snapshots s JOIN bookmakers b ON b.id = s.bookmaker_id LEFT JOIN kairos_odds_snapshots c ON c.replaces_id = s.id
    WHERE s.source = 'whoscored' AND s.source_match_id = $1 ORDER BY s.id DESC`, [matchId])).rows };
}
