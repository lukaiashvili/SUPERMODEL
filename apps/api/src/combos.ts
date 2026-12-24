// Combinations of saved shots and corners prices: what the model said about both together, and what became of them. Nothing is stored for this.
//
// Prices are saved line by line (odds.ts), each with its archived forecast. A combination is any shots price with any corners price of the same match,
// bookmaker and type, the odds multiplied. It is calculated when it is read, from the two archived distributions and the link in the archived corners
// model, so a saved combination never changes with the site.
import { pair, type Relation } from '@fa/analytics/src/corners.ts';
import { combine, relationOf, returnedBoth, type Combination } from '@fa/analytics/src/combo.ts';
import { getPool } from '@fa/db';
import { against, readOdds, type SavedPrice } from './odds.ts';

interface Leg { side: SavedPrice['side']; line: number; over: number; under: number; actual: number | null }
export interface Combo { relation: Relation; kind: SavedPrice['kind']; bookmaker: string; fixture: SavedPrice['fixture']; shots: Leg; corners: Leg; bets: (Combination & { returned: number | null })[] }

const leg = ({ side, line, over, under, actual }: SavedPrice): Leg => ({ side, line, over, under, actual });
const half = (x: Leg) => Math.abs(x.line % 1) === 0.5;

/** Of one match every combination, of a league (or all) only the evaluation. */
export async function readCombos(q: { matchId?: number; competitionId?: number }) {
  const [shots, corners] = await Promise.all((['shots', 'corners'] as const).map(async (market) => (await readOdds({ market, ...q })).prices.filter((p) => p.counts && p.models.length)));
  const key = (p: SavedPrice) => `${p.fixture.id}/${p.kind}/${p.bookmaker}`, by = new Map<string, SavedPrice[]>();
  for (const p of corners) by.set(key(p), [...(by.get(key(p)) ?? []), p]);
  const couples = shots.flatMap((s) => (by.get(key(s)) ?? []).map((c) => [s, c] as const));
  if (!couples.length) return { combos: [], evaluation: [] };

  const ids = [...new Set(couples.flatMap((x) => x.map((p) => p.models[0].predictionId)))];
  const archived = new Map((await getPool().query(`SELECT p.id::text AS id, p.forecast->'pmf' AS pmf, m.params->'params'->'links' AS links FROM matchup_predictions p JOIN matchup_models m ON m.sha256 = p.model_sha256 WHERE p.id = ANY($1::bigint[])`, [ids])).rows
    .map((r) => [r.id as string, r as { pmf: number[]; links: Record<Relation, number> | null }]));
  const tables = new Map<string, number[][]>();
  const combos = couples.map(([s, c]): Combo => {
    const relation = relationOf(s.side, c.side), a = String(s.models[0].predictionId), b = String(c.models[0].predictionId), k = `${a}/${b}`;
    if (!tables.has(k)) tables.set(k, pair(archived.get(a)!.pmf, archived.get(b)!.pmf, archived.get(b)!.links![relation]));
    const known = s.actual !== null && c.actual !== null;
    return { relation, kind: s.kind, bookmaker: s.bookmaker, fixture: s.fixture, shots: leg(s), corners: leg(c),
      bets: combine(tables.get(k)!, s, c).map((x) => ({ ...x, returned: known ? returnedBoth(s.actual!, c.actual!, s, c, [x.shots, x.corners]) : null })) };
  });
  return { combos: q.matchId ? combos : [], evaluation: evaluate(combos.filter((x) => x.kind === 'REAL' && x.bets[0].returned !== null)) };
}

const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;

/**
 * Model against bookmaker for each kind of pair, on REAL prices with a result. All combinations of one match share its result, so each match counts
 * once, with the average of its combinations. The error is the squared distance between the chance and what happened (Brier), on x.5 lines only, where
 * a combination is either won or lost. `same`: both Over or both Under, as promised with the link, without it, and as it happened.
 */
function evaluate(done: Combo[]) {
  return (['all', 'total', 'own', 'cross', 'team_total', 'total_team'] as const).flatMap((relation) => {
    const mine = done.filter((x) => relation === 'all' || x.relation === relation), by = new Map<number, Combo[]>();
    for (const x of mine) if (half(x.shots) && half(x.corners)) by.set(x.fixture.id, [...(by.get(x.fixture.id) ?? []), x]);
    if (!mine.length) return [];
    const each = (f: (b: Combo['bets'][number], won: number) => number) => [...by.values()].map((xs) => mean(xs.flatMap((x) => x.bets.map((b) => f(b, b.returned! > 0 ? 1 : 0)))));
    const same = (f: (b: Combo['bets'][number]) => number) => mean([...by.values()].map((xs) => mean(xs.map((x) => x.bets.filter((b) => b.shots === b.corners).reduce((s, b) => s + f(b), 0)))));
    // One unit on every combination whose expected return was positive, the same for each: a measure, not advice.
    const back = mine.flatMap((x) => x.bets.filter((b) => b.ev > 0));
    return [{ relation, combinations: mine.length * 4, ...(by.size ? { ...against(each((b, won) => (b.probability - won) ** 2), each((b, won) => (b.market - won) ** 2)), apart: mean(each((b, won) => (b.apart - won) ** 2)),
      same: { promised: same((b) => b.probability), apart: same((b) => b.apart), happened: same((b) => (b.returned! > 0 ? 1 : 0)) } } : { matches: 0, error: null, bookmaker: null, difference: null, range: null, apart: null, same: null }),
      positive: back.length, expected: back.length ? mean(back.map((b) => b.ev)) : null, returned: back.length ? mean(back.map((b) => b.returned!)) : null }];
  });
}
