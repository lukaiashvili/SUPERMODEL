// One bookmaker price (a line, Over and Under) against the finished distribution of any count market. Used by the API and by the page, so it must
// not import anything of Node.
//
// Arithmetic only: nothing is fitted, and no model reads it. Unlike value.ts (offsides) there is no error band and no verdict, because for these
// models no band has been measured on matches that did not take part in building them.

export interface Price { line: number; over: number; under: number }
export type Bet = 'over' | 'under';
/** probability and market leave refunds out: the chance to win when the stake is not returned. ev: expected return per unit, if the model is right. */
export interface BetValue { probability: number; market: number; ev: number }
export interface Comparison { margin: number; refund: number; over: BetValue; under: BetValue }

export const isLine = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x * 4) && x > 0 && x <= 200;
export const isOdds = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 1 && x <= 1000;

/** Net result of one unit on Over at odds of 2: 1 won, 0 returned, -1 lost. A quarter line is two equal bets on its neighbours, so halves are possible. */
export const settleOver = (count: number, line: number): number =>
  (Number.isInteger(line * 2) ? [line] : [line - 0.25, line + 0.25]).reduce((s, x, _, all) => s + Math.sign(count - x) / all.length, 0);

/** What one unit really returned, net. */
export const returned = (count: number, { line, ...odds }: Price, bet: Bet): number => {
  const s = settleOver(count, line) * (bet === 'over' ? 1 : -1);
  return s > 0 ? s * (odds[bet] - 1) : s;
};

export const margin = ({ over, under }: Pick<Price, Bet>): number => 1 / over + 1 / under - 1;

export function compare(pmf: number[], price: Price): Comparison {
  let up = 0, down = 0, all = 0;
  pmf.forEach((p, k) => { const s = settleOver(k, price.line); all += p; if (s > 0) up += p * s; else down -= p * s; });
  if (!(Math.abs(all - 1) < 1e-6)) throw new Error('the distribution is not complete');
  up /= all; down /= all;
  const m = margin(price), decided = up + down;
  const bet = (win: number, lose: number, odds: number): BetValue => ({ probability: win / decided, market: 1 / odds / (1 + m), ev: win * (odds - 1) - lose });
  return { margin: m, refund: Math.max(0, 1 - decided), over: bet(up, down, price.over), under: bet(down, up, price.under) };
}

/** What looks like a typing error. A saved price cannot be changed, so the page says it before saving. */
export function doubts(c: Comparison[]): string[] {
  const out: string[] = [];
  if (c.length && (c[0].margin < 0.01 || c[0].margin > 0.2)) out.push(`unusual margin of ${(c[0].margin * 100).toFixed(1)}%`);
  if (c.some((x) => Math.abs(x.over.probability - x.over.market) > 0.25)) out.push('very far from the forecast');
  return out;
}
