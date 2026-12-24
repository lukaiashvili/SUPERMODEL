// Two prices of one match on one slip, a line of shots and a line of corners, whose odds the bookmaker multiplies. Used by the API and by the page, so
// it must not import anything of Node.
//
// Arithmetic only: the table says how likely every pair of counts is (corners.ts); nothing is fitted here and no model reads prices.
import { margin, returned, type Bet, type Price } from './odds.ts';

export type Side = 'home' | 'away' | 'total';
/** The kind of pair, which decides the link between its two counts. The names are those of the model file. */
export const relationOf = (shots: Side, corners: Side) => (shots === 'total' ? (corners === 'total' ? 'total' : 'total_team') : corners === 'total' ? 'team_total' : shots === corners ? 'own' : 'cross');
export const BETS: readonly [Bet, Bet][] = [['over', 'over'], ['over', 'under'], ['under', 'over'], ['under', 'under']];

export interface Combination {
  shots: Bet; corners: Bet;
  /** Chance that both win; `apart` is what the same two forecasts would give without the link. */
  probability: number; apart: number;
  /** price: both odds multiplied. fair: the odds at which nothing is won or lost on average. market: chance in the prices, their margins taken out. */
  price: number; fair: number; market: number;
  /** Expected return per unit at that price, if the model is right. Refunds and half results count as the bookmaker pays them. */
  ev: number;
}

/** What one unit on both bets together really returned, net. A returned leg counts as odds of 1. */
export const returnedBoth = (shots: number, corners: number, s: Price, c: Price, bets: readonly [Bet, Bet]): number => (1 + returned(shots, s, bets[0])) * (1 + returned(corners, c, bets[1])) - 1;

/** The four combinations of Over and Under. table[i][j] = P(shots = i, corners = j). */
export function combine(table: number[][], s: Price, c: Price): Combination[] {
  const rows = table.map((r) => r.reduce((x, y) => x + y, 0)), columns = table[0].map((_, j) => table.reduce((x, r) => x + r[j], 0)), all = rows.reduce((x, y) => x + y, 0);
  if (!(Math.abs(all - 1) < 1e-3)) throw new Error('the table is not complete');
  return BETS.map((bets) => {
    const a = rows.map((_, i) => 1 + returned(i, s, bets[0])), b = columns.map((_, j) => 1 + returned(j, c, bets[1]));
    let win = 0, back = 0;
    table.forEach((r, i) => r.forEach((p, j) => { back += p * a[i] * b[j]; if (a[i] > 1 && b[j] > 1) win += p; }));
    const one = (p: number[], f: number[]) => p.reduce((x, y, i) => (f[i] > 1 ? x + y : x), 0) / all, price = s[bets[0]] * c[bets[1]];
    back /= all;
    return { shots: bets[0], corners: bets[1], probability: win / all, apart: one(rows, a) * one(columns, b), price, fair: price / back, market: 1 / price / (1 + margin(s)) / (1 + margin(c)), ev: back - 1 };
  });
}
