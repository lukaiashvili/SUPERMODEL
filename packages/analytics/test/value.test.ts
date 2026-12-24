import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { jointTable, loadKairosModels } from '../src/kairos.ts';
import { bounds, conservative, devigPower, evaluate, loadBand, rank, settle, VALUE_SIDES, type Bet, type Context, type MarketValue, type Price, type ValueSide } from '../src/value.ts';
import { compare, doubts, isLine, returned, settleOver } from '../src/odds.ts';

const band = loadBand(), BETS: Bet[] = ['over', 'under'];
// The example fixture and its expected results, worked out by services/ml/fa_ml/kairos_value/parity.py: payouts count by count, no shared code.
const parity: { pmf: Record<ValueSide, number[]>; cases: [ValueSide, number, number, number, number, number[], number[]][] } = JSON.parse(fs.readFileSync(new URL('../kairos-value/parity.json', import.meta.url), 'utf8'));
const pmf = parity.pmf, ctx: Context = { competition: 2, modelId: band.modelId, missingMatches: 0 };
const near = (a: number | null, b: number, what: string, tol = 1e-9) => assert.ok(a !== null && Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
const run = (side: ValueSide, line: number | null, over: number | null, under: number | null, more: Partial<Context> = {}, p: number[] | null = pmf[side]) => evaluate(band, side, { line, over, under } as Price, p, { ...ctx, ...more });
const above = (p: number[], t: number) => p.reduce((s, x, k) => (k > t ? s + x : s), 0);
const status = (m: MarketValue) => m.status;

test('every case agrees with an independent count-by-count calculation', () => {
  assert.equal(parity.cases.length, 15);
  for (const [side, line, o, u, overround, ...sides] of parity.cases) {
    const m = run(side, line, o, u), what = `${side} ${line} ${o}/${u}`;
    near(m.overround, overround, `${what} overround`);
    BETS.forEach((b, i) => {
      const [q, refund, market, ev, evLow] = sides[i], v = m[b]!;
      near(v.probability, q, `${what} ${b} q`); near(v.refund, refund, `${what} ${b} refund`); near(v.market, market, `${what} ${b} market`);
      near(v.ev, ev, `${what} ${b} EV`); near(v.evLow, evLow, `${what} ${b} EV low`);
      near(v.edge, q - market, 'edge'); near(v.relativeEdge, q / market - 1, 'relative edge'); near(v.fairOdds, 1 / q, 'fair odds'); near(v.raw, 1 / [o, u][i], 'raw');
    });
  }
});

test('half line: Over and Under, by hand', () => {
  const m = run('total', 3.5, 2.25, 1.58);
  near(m.over!.probability, 0.5111, 'P(4+)', 5e-5); near(m.over!.ev, 0.1499, 'EV', 1e-4); near(m.under!.ev, -0.2275, 'EV under', 1e-4);
  near(m.over!.ev, m.over!.probability * 2.25 - 1, 'P x odds - 1 holds on half lines'); assert.equal(m.over!.refund, 0);
});

test('whole line: the middle count is refunded, and P x odds - 1 would be wrong', () => {
  const m = run('total', 4, 2.6, 1.45), v = m.over!;
  near(v.win, above(pmf.total, 4), 'wins on 5+'); near(v.lose, 1 - above(pmf.total, 3), 'loses on 3-'); near(v.refund, pmf.total[4], 'refund on 4');
  near(v.ev, v.win * 1.6 - v.lose, 'EV'); assert.ok(v.ev > 0 && v.win * 2.6 - 1 < 0, 'the simple formula even has the wrong sign');
  near(v.fairOdds, 2.4685, 'fair odds', 1e-4);
});

test('quarter lines: half win and half loss, for both sides', () => {
  assert.deepEqual([3, 4, 5].map((k) => settle(k, 3.75, 'over', 2.25)), [-1, 0.625, 1.25]);        // 4: half win
  assert.deepEqual([2, 3, 4].map((k) => settle(k, 3.25, 'over', 1.85)), [-1, -0.5, 0.8500000000000001]);   // 3: half loss
  assert.deepEqual([3, 4, 5].map((k) => settle(k, 3.75, 'under', 2)), [1, -0.5, -1]);              // 4: half loss
  assert.deepEqual([2, 3, 4].map((k) => settle(k, 3.25, 'under', 2)), [1, 0.5, -1]);               // 3: half win
  assert.deepEqual([3, 4, 5].map((k) => settle(k, 4, 'under', 2)), [1, 0, -1]);
  const a = run('total', 3.75, 2.25, 1.58).over!, b = run('total', 3.25, 1.85, 1.85).over!;
  near(a.win, above(pmf.total, 4) + pmf.total[4] / 2, '3.75 wins'); near(a.lose, 1 - above(pmf.total, 3), '3.75 loses');
  near(b.win, above(pmf.total, 3), '3.25 wins'); near(b.lose, 1 - above(pmf.total, 2) + pmf.total[3] / 2, '3.25 loses');
});

test('at the fair odds the EV is exactly zero on every line, and one side’s win is the other’s loss', () => {
  for (const side of VALUE_SIDES) for (let line = 0.25; line <= 9; line += 0.25) {
    const m = run(side, line, 1.9, 1.9);
    near(m.over!.probability + m.under!.probability, 1, `${side} ${line} q`); near(m.over!.win, m.under!.lose, 'mirror');
    for (const b of BETS) {
      const o = m[b]!.fairOdds!;
      near(pmf[side].reduce((s, p, k) => s + p * settle(k, line, b, o), 0), 0, `${side} ${line} ${b} at fair odds`);
      near(m[b]!.ev, pmf[side].reduce((s, p, k) => s + p * settle(k, line, b, 1.9), 0), `${side} ${line} ${b} payouts`);
    }
  }
});

test('margin: from the entered prices only; proportional and power methods', () => {
  const m = run('home', 2.5, 3.1, 1.33);
  near(m.overround, 1 / 3.1 + 1 / 1.33 - 1, 'overround'); near(m.over!.market + m.under!.market, 1, 'adds up'); near(m.over!.market, 0.3002, 'proportional', 1e-4); near(m.over!.marketPower, 0.277, 'power', 1e-3);
  assert.ok(m.warnings.includes('devig'), 'the methods differ by more than 2 points');
  near(devigPower(2, 2), 0.5, 'equal prices'); near(devigPower(1.9, 1.9), 0.5, 'equal prices with margin');
  near(devigPower(2.3, 1.95), 1 - devigPower(1.95, 2.3), 'also below 100%');
  assert.ok(run('total', 3.5, 1.75, 1.7).warnings.includes('margin') && run('total', 3.5, 1.98, 1.98).warnings.includes('margin') && !run('total', 3.5, 1.85, 1.85).warnings.includes('margin'), '16% and 1% are unusual, 8% is not');
  assert.equal(status(run('total', 3.5, 1.75, 1.7)), 'no_value', 'the margin warning does not change the status');
});

test('a price that needs more than its edge: positive edge, negative EV', () => {
  const m = run('home', 2.5, 2.5, 1.47);
  assert.ok(m.under!.edge > 0.03 && m.under!.ev < 0 && m.under!.requiredConfidence! > 1); assert.equal(m.status, 'no_value'); assert.equal(m.best, null);
});

test('input: missing, invalid, and a market at or below 100%', () => {
  for (const [l, o, u] of [[3.5, 2, null], [3.5, null, 2], [null, 2, 2], [null, null, null]] as const) { const m = run('total', l, o, u); assert.equal(m.status, 'missing_odds'); assert.equal(m.over, null); }
  for (const [l, o, u] of [[3.5, 1, 2], [3.5, 0.95, 2], [3.5, 2, NaN], [3.5, Infinity, 2], [2.3, 2, 2], [0, 2, 2], [-1.5, 2, 2], [31, 2, 2], [2.3, null, 2]] as const) {
    const m = run('total', l, o, u); assert.equal(m.status, 'invalid_input', `${l} ${o}/${u}`); assert.ok(m.problems.length && m.over === null && m.under === null);
  }
  for (const [o, u] of [[2.3, 1.95], [2, 2]] as const) { const m = run('total', 3.5, o, u); assert.equal(m.status, 'check_odds'); assert.equal(m.best, null); assert.ok(m.over!.ev > 0); }
  assert.equal(status(run('total', 3.5, 2.3, 1.6, {}, null)), 'no_forecast'); assert.throws(() => run('total', 3.5, 2.3, 1.6, {}, [0.5, 0.2]), /not complete/);
});

test('with a margin the two sides can never both have a positive EV', () => {
  for (const side of VALUE_SIDES) for (let line = 0.5; line <= 6; line += 0.25) for (let o = 1.05; o < 12; o *= 1.17) {
    const u = 1 / (1.0001 - 1 / o); if (u <= 1.0005 || u > 900) continue;
    const m = run(side, line, o, u); assert.ok(!(m.over!.ev > 0 && m.under!.ev > 0), `${side} ${line} ${o}/${u}`);
  }
});

test('home, away and total use their own distribution; the total comes from the joint table', () => {
  const t = jointTable([Math.log(2), Math.log(1.7)], [0.05, 0.0005, 0.05], 23.398113339285747), total = new Array<number>(61).fill(0);
  t.forEach((r, i) => r.forEach((p, j) => { total[i + j] += p; }));
  const own = { home: t.map((r) => r.reduce((s, p) => s + p, 0)), away: t[0].map((_, j) => t.reduce((s, r) => s + r[j], 0)), total };
  for (const s of VALUE_SIDES) own[s].forEach((p, k) => near(p, pmf[s][k], `${s} ${k}`));
  const q = VALUE_SIDES.map((s) => run(s, 1.5, 1.9, 1.9).over!.probability);
  [0.5827, 0.5023, 0.8713].forEach((p, i) => near(q[i], p, VALUE_SIDES[i], 5e-5));
  // A table with strong dependence: the same margins, another total. An independence shortcut would miss it.
  const dep = [[0.5, 0], [0, 0.5]], sum = [0, 0, 0]; dep.forEach((r, i) => r.forEach((p, j) => { sum[i + j] += p; }));
  near(run('total', 1.5, 1.9, 1.9, {}, sum).over!.probability, 0.5, 'dependent total');
});

test('uncertainty: the band moves every probability against the bet, on both sides and at every line', () => {
  for (const s of VALUE_SIDES) for (let p = 0.1; p <= 0.9; p += 0.01) {
    const b = bounds(band, s, p)!; assert.ok(b.low < p && b.high > p && b.low > p - 0.12 && b.high < p + 0.12, `${s} ${p}`);
  }
  near(0.5 - bounds(band, 'home', 0.5)!.low, 0.070, 'home at 50%', 5e-4); near(bounds(band, 'home', 0.5)!.high - 0.5, 0.080, 'home at 50%, upwards', 5e-4);
  near(0.5 - bounds(band, 'away', 0.5)!.low, 0.099, 'away', 5e-4); near(0.5 - bounds(band, 'total', 0.5)!.low, 0.086, 'total', 5e-4);
  assert.equal(bounds(band, 'home', 0.0999), null); assert.equal(bounds(band, 'home', 0.9001), null); assert.ok(bounds(band, 'home', 0.1) && bounds(band, 'home', 0.9)); assert.equal(bounds(band, 'home', NaN), null);
  for (const [side, line, o, u] of parity.cases) for (const b of BETS) { const v = run(side, line, o, u)[b]!; assert.ok(v.evLow! < v.ev); }
});

test('uncertainty is only used for the model and the leagues it was measured on', () => {
  const champion = loadKairosModels().models.find((m) => m.file.role === 'champion')!;
  assert.equal(band.modelId, champion.modelId); assert.ok(Date.parse(band.evidence.until) < Date.parse('2026-12-24')); assert.equal(band.evidence.matches, 262);
  assert.ok(Date.parse(band.evidence.from) >= Date.parse('2026-11-03'), 'only matches KAIROS was not tuned on');
  assert.deepEqual(Object.entries(band.leagues).filter(([, l]) => l.demonstrated).map(([k]) => k).sort(), ['2', '3', '4', '5']);
  for (const l of Object.values(band.leagues)) assert.equal(l.demonstrated, l.upper95 < 0);
});

test('status: from no value to candidate', () => {
  assert.equal(status(run('home', 1.5, 1.6, 2.19)), 'no_value');
  assert.equal(status(run('total', 3.5, 2.1, 1.66)), 'within_error');              // EV +7.3%, conservative EV -10.7%
  const c = run('total', 3.5, 2.5, 1.48); assert.equal(c.status, 'candidate'); assert.equal(c.best, 'over'); assert.ok(c.over!.evLow! > 0 && c.over!.requiredConfidence! < 0.5);
  const u = run('away', 1.5, 1.45, 2.6); assert.equal(u.status, 'candidate'); assert.equal(u.best, 'under');
  // Break-even exactly at the conservative limit: nothing is left, so it is not a candidate.
  const low = bounds(band, 'total', above(pmf.total, 3))!.low; assert.equal(status(run('total', 3.5, 1 / low, 1.5)), 'within_error'); assert.equal(status(run('total', 3.5, 1 / low + 0.01, 1.5)), 'candidate');
});

test('status: good prices without the conditions for a candidate', () => {
  const at = (more: Partial<Context>) => run('total', 3.5, 2.5, 1.48, more);
  const missing = at({ missingMatches: 1 }); assert.equal(missing.status, 'unreliable_data'); assert.ok(missing.warnings.includes('missing_matches') && missing.best === null);
  assert.equal(status(at({ missingMatches: 1, competition: 22 })), 'unreliable_data');
  for (const [more, w] of [[{ competition: 22 }, 'league'], [{ competition: 999 }, 'league'], [{ modelId: 'another' }, 'band_model'], [{ moved: true }, 'moved']] as const) { const m = at(more); assert.equal(m.status, 'model_not_proven'); assert.ok(m.warnings.includes(w)); assert.equal(m.best, null); }
  const far = run('total', 7.5, 40, 1.01); assert.ok(far.over!.ev > 0 && far.over!.evLow === null && far.warnings.includes('range')); assert.equal(far.status, 'model_not_proven');
  // A 40% margin: the price is good, but only if KAIROS is trusted more than the bookmaker.
  const dear = evaluate(band, 'total', { line: 3.5, over: 2.38, under: 1.02 }, pmf.total, ctx); assert.ok(dear.over!.requiredConfidence! > 0.5 && dear.over!.evLow! > 0); assert.equal(dear.status, 'model_not_proven'); assert.ok(dear.warnings.includes('confidence'));
  // A weak price with missing data stays what it is; the warning is still shown.
  const weak = run('home', 1.5, 1.6, 2.19, { missingMatches: 2 }); assert.equal(weak.status, 'no_value'); assert.ok(weak.warnings.includes('missing_matches'));
});

test('required confidence: at that share of KAIROS and the rest of the market the bet breaks even', () => {
  const v = run('total', 3.5, 2.25, 1.58).over!, w = v.requiredConfidence!;
  near(w, 0.32, 'about a third', 5e-3); near((w * v.probability + (1 - w) * v.market) * v.odds - 1, 0, 'break-even');
});

test('ranking: conservative EV, no sum, no forced choice', () => {
  const home = run('home', 1.5, 1.62, 2.15), away = run('away', 1.5, 1.45, 2.6), total = run('total', 3.5, 2.6, 1.45);
  assert.deepEqual(rank([home, away, total]), { order: ['total', 'away', 'home'], best: 'total', candidates: 2 });
  // Higher raw EV, but only within the error of KAIROS: it does not win.
  const loud = run('home', 3.5, 8.2, 1.05), quiet = run('away', 0.75, 1.6, 2.3);
  assert.ok(loud.over!.ev > quiet.over!.ev && conservative(loud)! < conservative(quiet)!); assert.equal(rank([loud, quiet]).best, 'away');
  assert.equal(rank([home, run('total', 3.5, 2.1, 1.66)]).best, null);
  // A better number without the conditions stays behind a candidate, and alone it is no best market.
  const gap = run('total', 3.5, 2.6, 1.45, { missingMatches: 1 }); assert.ok(conservative(gap)! > conservative(away)!); assert.equal(rank([gap, away]).best, 'away'); assert.equal(rank([gap]).best, null);
  assert.deepEqual(rank([run('home', null, null, null), away]).order, ['away', 'home']); assert.equal(rank([]).best, null);
});

test('choosing among three markets and two sides: a market that is right rarely looks like a candidate through KAIROS’s average error', () => {
  // KAIROS off by its own band's standard error everywhere, the bookmaker exactly right at 50% with 8% margin.
  let seed = 11; const u = () => ((seed = (seed * 48271) % 2147483647) / 2147483647), z = () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
  let hit = 0; const n = 4000;
  for (let i = 0; i < n; i++) {
    const ms = VALUE_SIDES.map((s) => { const h = 0.5 - bounds(band, s, 0.5)!.low, p = 0.5 + (h / band.critical) * z(); return evaluate(band, s, { line: 0.5, over: 1 / 0.54, under: 1 / 0.54 }, [1 - p, p], ctx); });
    if (rank(ms).best) hit++;
  }
  assert.ok(hit / n < 0.05, `${hit} of ${n}`);
});

test('KAIROS is untouched and knows nothing of prices', () => {
  const src = (f: string) => fs.readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(crypto.createHash('sha256').update(src('../src/kairos.ts')).digest('hex'), '3d8193fcb7381fae71ad4092ab7d4f4b2a772f5c0c9b59ac240f4fdcb5f57a53');
  for (const f of ['../src/kairos.ts', '../../../apps/api/src/kairos.ts', '../../../apps/api/src/cron.ts']) assert.doesNotMatch(src(f), /odds|bookmaker|kairos-value|value\.ts/i, f);
  assert.doesNotMatch(src('../src/value.ts'), /from '\.\/kairos/, 'and the calculation does not call KAIROS');
});

// ---------------------------------------------------------------- odds.ts, for the markets of several lines
test('the arithmetic for throw-ins and fouls agrees with the one for offsides on every line', () => {
  for (const side of VALUE_SIDES) for (let line = 0.25; line <= 9; line += 0.25) {
    const old = run(side, line, 2.1, 1.7), c = compare(pmf[side], { line, over: 2.1, under: 1.7 });
    near(c.margin, old.overround!, 'margin'); near(c.refund, old.over!.refund, `refund ${side} ${line}`);
    for (const b of BETS) { near(c[b].probability, old[b]!.probability, `${side} ${line} ${b} q`); near(c[b].market, old[b]!.market, 'market'); near(c[b].ev, old[b]!.ev, `${side} ${line} ${b} EV`); }
  }
});

test('what a price returned: win, loss, refund and the halves of quarter lines', () => {
  for (const line of [21.5, 22, 22.25, 22.75]) for (let k = 18; k < 27; k++) for (const b of BETS) near(returned(k, { line, over: 2.5, under: 1.5 }, b), settle(k, line, b, b === 'over' ? 2.5 : 1.5), `${k} ${line} ${b}`);
  assert.deepEqual([21, 22, 23].map((k) => settleOver(k, 22)), [-1, 0, 1]);
});

test('lines, and what looks like a typing error', () => {
  assert.deepEqual([22, 22.5, 41.25, 0, 22.3, 201, NaN].map(isLine), [true, true, true, false, false, false, false]);
  const c = (over: number, under: number) => [compare(pmf.total, { line: 3.5, over, under })];
  assert.deepEqual(doubts(c(1.95, 1.85)), []);
  assert.match(doubts(c(1.95, 18.5)).join(), /margin/); assert.match(doubts(c(8.5, 1.05)).join(), /far from the forecast/);
  assert.throws(() => compare([0.5, 0.3], { line: 0.5, over: 2, under: 2 }), /not complete/);
});

test('no model and no scheduled task reads prices', () => {
  for (const f of ['../src/maximus.ts', '../src/achilles.ts', '../src/hector.ts', '../../../apps/api/src/maximus.ts', '../../../apps/api/src/hector.ts', '../../../apps/api/src/cron.ts']) assert.doesNotMatch(fs.readFileSync(new URL(f, import.meta.url), 'utf8'), /market_odds|odds\.ts|value\.ts/, f);
});
