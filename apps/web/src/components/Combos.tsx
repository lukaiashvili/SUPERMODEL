import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { combine, relationOf, type Combination } from '../../../../packages/analytics/src/combo.ts';
import { api, qs } from '../api.ts';
import type { Typed } from './Odds.tsx';
import { Empty, ErrorBox, Panel, fmtDate } from './ui.tsx';

// One line of shots and one line of corners on the same slip: the chance of both together against the odds multiplied.
type Side = 'home' | 'away' | 'total';
type Relation = ReturnType<typeof relationOf>;
interface Leg { side: Side; line: number; over: number; under: number; actual?: number | null }
interface Combo { relation: Relation; kind?: string; bookmaker?: string; shots: Leg; corners: Leg; bets: (Combination & { returned?: number | null })[] }
/** In the order they are shown. */
const RELATIONS: [Relation, string][] = [['total', 'Total + total'], ['own', 'Same team'], ['cross', 'Opposite teams'], ['team_total', 'Team shots + all corners'], ['total_team', 'All shots + team corners']];

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const signed = (x: number) => `${x > 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

/** Every combination of the prices in the form. `tables` are the chances of all pairs of counts, from the server. */
export const together = (tables: Record<Side, Record<Side, number[][]>>, prices: Typed[]): Combo[] => prices.filter((p) => p.market === 'shots').flatMap((shots) => prices.filter((p) => p.market === 'corners')
  .map((corners) => ({ relation: relationOf(shots.side, corners.side), shots, corners, bets: combine(tables[shots.side][corners.side], shots, corners) })));

/** The four combinations of every pair of lines: chance, fair odds, odds on the slip, difference. */
export function Combos({ rows, f, title }: { rows: Combo[]; f: any; title: string }) {
  const have = RELATIONS.filter(([k]) => rows.some((r) => r.relation === k)), [asked, setAsked] = useState<Relation | null>(null), shown = have.some(([k]) => k === asked) ? asked : have[0]?.[0];
  const name = { home: f.home, away: f.away, total: 'Match' }, settled = rows.some((r) => r.bets[0].returned != null);
  return (
    <div data-combos>
      <h3>{title}</h3>
      {!rows.length ? <p className="muted" style={{ marginTop: 6 }}>Appears once at least one line of shots and one line of corners have both prices.</p> : <>
        <div className="tabs" role="group" aria-label="Kind of combination" style={{ margin: '8px 0' }}>{have.map(([k, label]) => <button type="button" key={k} className={shown === k ? 'on' : ''} aria-pressed={shown === k} onClick={() => setAsked(k)}>{label}</button>)}</div>
        <div className="table-wrap"><table className="dense co-table">
          <thead><tr><th>Shots</th><th>Corners</th><th className="n">Over + over</th><th className="n">Over + under</th><th className="n">Under + over</th><th className="n">Under + under</th></tr></thead>
          <tbody>{rows.filter((r) => r.relation === shown).map((r, i) => (
            <tr key={i}>
              {[r.shots, r.corners].map((x, j) => <td key={j}><b>{x.line}</b> {name[x.side]}{x.actual != null && <div className="faint">result {x.actual}</div>}{!j && r.kind && <div><span className={`vp-kind vp-${r.kind.toLowerCase()}`}>{r.kind}</span> <span className="faint">{r.bookmaker}</span></div>}</td>)}
              {r.bets.map((b) => (
                <td className="n" key={b.shots + b.corners} data-combo={`${b.shots}/${b.corners}`}>
                  <div title={`${pct(b.apart)} if shots and corners had nothing to do with each other`}><b>{pct(b.probability)}</b></div>
                  <div className="faint">fair {b.fair.toFixed(2)} · slip {b.price.toFixed(2)}</div>
                  <div className={b.ev > 0 ? 'kv-up' : 'kv-down'}>{signed(b.ev)}</div>
                  {settled && b.returned != null && <div>{b.returned > 0 ? <b>won</b> : b.returned < 0 ? 'lost' : 'returned'}</div>}
                </td>
              ))}
            </tr>
          ))}</tbody>
        </table></div>
      </>}
    </div>
  );
}

export const CombosNote = () => (
  <details className="kv-about">
    <summary>How to read the combinations</summary>
    <p>The big number is the chance that both win, with the link between shots and corners. <b>Fair</b> is the price that chance is worth, <b>slip</b> is both odds multiplied, and the last number is the difference: what a unit would return on average if the model were right. Hold the pointer over a chance to see it without the link.</p>
    <p>A difference above zero has two sources: the link, which multiplied odds leave out, and a disagreement on one of the two prices. If a single price already shows a large EV, the model may simply be wrong about it.</p>
    <p>All combinations of a match depend on one result, so ten good looking ones are not ten chances. Whether the bookmaker accepts a pair on one slip, and at multiplied odds, is for you to check.</p>
  </details>
);

/** Combinations of the saved prices of one match, with the result once there is one. */
export function SavedCombos({ f }: { f: any }) {
  const q = useQuery({ queryKey: ['corners-combos', 'match', f.id], queryFn: () => api(`/api/corners/combos${qs({ matchId: f.id })}`) });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data?.combos.length) return null;
  return <Panel title="Saved combinations of this match" right={<span className="faint">from the prices saved above, {fmtDate(f.kickoff_at)}</span>}><div className="kv"><Combos rows={q.data.combos} f={f} title="Shots and corners on one slip" /><CombosNote /></div></Panel>;
}

/** The combinations of all saved REAL prices with a result. */
export function CombosRecord({ league }: { league: string }) {
  const q = useQuery({ queryKey: ['corners-combos', 'league', league], queryFn: () => api(`/api/corners/combos${qs({ competitionId: league })}`) });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return null;
  const says = (x: any) => (!x.range ? 'too few matches' : x.range[1] < 0 ? 'model better' : x.range[0] > 0 ? 'bookmaker better' : 'no clear difference'), rows = q.data.evaluation as any[];
  return (
    <Panel title="Combinations against the bookmaker" pad={!rows.length}>
      {!rows.length ? <Empty>Appears once a match with saved prices for shots and for corners has been played and imported.</Empty> : <>
        <div className="table-wrap" data-combo-record><table className="dense">
          <thead><tr><th>Pair</th><th className="n">Matches</th><th className="n">Combinations</th><th className="n" title="Both Over or both Under: as the model promised, without the link, and as it happened">Same way: promised / unlinked / happened</th><th className="n" title="Squared distance between the chance and what happened; lower is better">Error, model</th><th className="n">Error, bookmaker</th><th className="n" title="Model minus bookmaker, with its 95% range. Below 0 the model was better.">Difference</th><th>So far</th><th className="n" title="Average return if the same unit had been put on every combination with a positive difference, and what the model expected">Positive ones: return / expected</th></tr></thead>
          <tbody>{rows.map((x) => (
            <tr key={x.relation} className={x.relation === 'all' ? 'vx-actual' : ''}><td>{x.relation === 'all' ? <b>All</b> : RELATIONS.find(([k]) => k === x.relation)![1]}</td><td className="n">{x.matches}</td><td className="n">{x.combinations}</td>
              {x.same ? <><td className="n">{pct(x.same.promised)} / {pct(x.same.apart)} / <b>{pct(x.same.happened)}</b></td><td className="n">{x.error.toFixed(4)}</td><td className="n">{x.bookmaker.toFixed(4)}</td><td className="n">{x.difference > 0 ? '+' : ''}{x.difference.toFixed(4)}{x.range && <span className="faint"> ({x.range.map((r: number) => r.toFixed(4)).join(' to ')})</span>}</td><td>{says(x)}</td></> : <td colSpan={5} className="faint">only whole or quarter lines so far</td>}
              <td className="n">{x.returned === null ? '—' : <>{signed(x.returned)} / {signed(x.expected)} <span className="faint">of {x.positive}</span></>}</td></tr>
          ))}</tbody>
        </table></div>
        <div className="panel-b"><p className="faint mu-note">Every pair of saved REAL prices of one match and bookmaker, multiplied, whether or not it was ever on a slip. All combinations of a match share one result, so every match counts once in the error. The return is mostly luck until there are several hundred matches.</p></div>
      </>}
    </Panel>
  );
}
