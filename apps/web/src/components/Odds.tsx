import { useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { compare, doubts, isLine, isOdds, type Comparison } from '../../../../packages/analytics/src/odds.ts';
import { api, getToken, qs } from '../api.ts';
import { SaveDialog } from './KairosValue.tsx';
import { Empty, ErrorBox, Panel, fmtDate } from './ui.tsx';

// Bookmaker prices for markets of several lines (Throw Ins, Fouls, Shots and Corners). One price is typed once and compared with every model of the market.
type Side = 'home' | 'away' | 'total';
type Field = 'line' | 'over' | 'under';
type Row = Record<Field, string>;
type OddsMarket = 'throwins' | 'fouls' | 'shots' | 'corners';
const UNIT: Record<OddsMarket, string> = { throwins: 'throw-ins', fouls: 'fouls', shots: 'shots', corners: 'corners' };
interface Model { name: string; snapshot: string; sides: Record<Side, { expected: number; pmf: number[] }> }
const SIDES: Side[] = ['home', 'away', 'total'], FIELDS: Field[] = ['line', 'over', 'under'], NEW: Row = { line: '', over: '', under: '' };
const NAME = { home: 'Home', away: 'Away', total: 'Match total' }, BOOKMAKER = 'fa_bookmaker';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const signed = (x: number) => `${x > 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
/** A comma works as the decimal point. */
const number = (s: string) => { const t = s.trim().replace(',', '.'); return t === '' ? NaN : Number(t); };
const empty = (r: Row) => FIELDS.every((k) => !r[k].trim());
const priceOf = (r: Row) => { const p = { line: number(r.line), over: number(r.over), under: number(r.under) }; return isLine(p.line) && isOdds(p.over) && isOdds(p.under) ? p : null; };
const titleOf = (f: any) => ({ home: f.home, away: f.away, total: 'Match total' });
/** A model this close to a simple average, or worse, has shown nothing in that league. */
export const noBetter = (own: number, simple: number) => own > simple * 0.9975;

const Ev = ({ x }: { x: number }) => <span className={x > 0 ? 'kv-up' : 'kv-down'}>{signed(x)}</span>;
/** The numbers of one price: the bookmaker first, then each model, or a gap where it had no forecast. */
function Cells({ c }: { c: (Comparison | undefined)[] }) {
  const any = c.find((x) => x)!;
  return <><td className="n faint">{pct(any.margin)}</td><td className="n">{pct(any.over.market)}</td>{c.flatMap((x, i) => !x ? [<td className="faint od-model" key={i} colSpan={2}>no forecast</td>] : [<td className="n od-model" key={i}><b>{pct(x.over.probability)}</b></td>, <td className="n" key={`${i}ev`}><Ev x={x.over.ev} /> / <Ev x={x.under.ev} /></td>])}</>;
}
const Heads = ({ models }: { models: string[] }) => <><th className="n">Margin</th><th className="n" title="Chance of Over in the bookmaker’s prices, after its margin is taken out in proportion">Bookmaker: Over</th>{models.flatMap((m) => [<th className="n od-model" key={m} title="Chance of Over. On whole lines: when the stake is not returned.">{m}: Over</th>, <th className="n" key={`${m}ev`} title="Expected return of a unit on Over and on Under at this price, if the model is right">EV Over / Under</th>])}</>;

const WON: Record<string, string> = { over: 'Over won', under: 'Under won', refund: 'Stake returned' };
/** Saved prices. A price can lack a model that had no forecast then. */
function Prices({ rows, match, onMistake }: { rows: any[]; match: boolean; onMistake?: (p: any) => void }) {
  const models = [...new Set(rows.flatMap((p) => p.models.map((m: any) => m.name as string)))];
  return (
    <div className="table-wrap" data-prices><table className="dense">
      <thead><tr>{match && <><th>Kickoff</th><th>Match</th></>}<th>Side</th><th className="n">Line</th><th className="n">Over / Under</th><th>Result</th><th>Bookmaker, saved</th><Heads models={models} /></tr></thead>
      <tbody>{rows.map((p) => (
        <tr key={p.id} data-price={p.id} className={p.counts ? '' : 'kv-old'}>
          {match && <><td>{fmtDate(p.fixture.kickoff_at)}</td><td>{p.fixture.home} – {p.fixture.away}</td></>}
          <td>{match ? NAME[p.side as Side] : titleOf(p.fixture)[p.side as Side]}</td><td className="n"><b>{p.line}</b></td><td className="n">{p.over.toFixed(2)} / {p.under.toFixed(2)}</td>
          <td>{p.won ? <><b>{p.actual}</b> · {WON[p.won]}</> : onMistake && !p.mistake ? <button type="button" className="mu-toggle" onClick={() => onMistake(p)}>Typing error?</button> : <span className="faint">waiting</span>}</td>
          <td>{p.bookmaker} <span className="faint">{fmtDate(p.enteredAt)}</span>{!match && <> <span className={`vp-kind vp-${p.kind.toLowerCase()}`}>{p.kind}</span></>}
            {p.mistake ? <span className="prov" title="Marked as a typing error. Left out of the evaluation.">mistake</span> : !p.counts && <span className="prov" title="Only the last price before kickoff is evaluated.">newer price saved</span>}</td>
          <Cells c={models.map((n) => p.models.find((m: any) => m.name === n))} />
        </tr>
      ))}</tbody>
    </table></div>
  );
}

/** One market of the panel. `models` is empty once the match is not open any more. */
export interface OddsPart { market: OddsMarket; models: Model[] }
export interface Typed { market: OddsMarket; side: Side; line: number; over: number; under: number }
const at = (market: OddsMarket, s: Side) => `${market}/${s}`;

/**
 * Prices of one match: entering, comparing, saving, and what was saved. Several markets share one form, one bookmaker and one Save.
 * `limits` says where the models have shown nothing; `opensAt` is set while it is too early to save. `extra` is shown under the form and gets every
 * price that is typed, or else the last saved one of this bookmaker for the line.
 */
export function OddsPanel({ parts, f, limits, opensAt, extra }: { parts: OddsPart[]; f: any; limits: string | null; opensAt: Date | null; extra?: (prices: Typed[]) => ReactNode }) {
  const client = useQueryClient(), name = titleOf(f), open = parts.some((p) => p.models.length > 0), early = !!opensAt && +opensAt > Date.now(), several = parts.length > 1;
  const names = [...new Set(parts.flatMap((p) => p.models.map((m) => m.name)))], label = (market: OddsMarket, s: Side) => (several ? `${name[s]}, ${UNIT[market]}` : name[s]);
  const [bookmaker, setBookmaker] = useState(() => localStorage.getItem(BOOKMAKER) ?? ''), [rows, setRows] = useState<Record<string, Row[]>>({}), [choosing, setChoosing] = useState(false), [wrong, setWrong] = useState<any>(null);
  const known = useQuery({ queryKey: ['odds-bookmakers'], enabled: open, queryFn: () => api('/api/odds/bookmakers') });
  const saved = useQueries({ queries: parts.map(({ market }) => ({ queryKey: ['odds', market, 'match', f.id], queryFn: () => api(`/api/odds${qs({ market, matchId: f.id })}`) })) });
  const again = () => client.invalidateQueries({ predicate: (q) => /^odds|-forecast$|-combos$/.test(String(q.queryKey[0])) });
  const save = useMutation({
    mutationFn: async (all: { market: OddsMarket; prices: unknown[] }[]) => {
      const done: string[] = [];
      for (const b of all) {
        try { await api('/api/admin/odds', { method: 'POST', admin: true, body: b }); } catch (e) { throw done.length ? new Error(`Saved: ${done.join(', ')}. The ${UNIT[b.market]} are not saved. ${(e as Error).message}`) : e; }
        done.push(`${b.prices.length} ${b.prices.length === 1 ? 'price' : 'prices'}${several ? ` for ${UNIT[b.market]}` : ''}`);
        setRows((x) => Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith(`${b.market}/`))));
      }
      return done.join(', ');
    }, onSettled: () => { localStorage.setItem(BOOKMAKER, bookmaker.trim()); again(); },
  });
  const mistake = useMutation({ mutationFn: (id: number) => api(`/api/admin/odds/${id}/mistake`, { method: 'POST', admin: true, body: {} }), onSettled: () => { setWrong(null); again(); } });

  const of = (market: OddsMarket, s: Side) => rows[at(market, s)] ?? [NEW];
  const change = (market: OddsMarket, s: Side, i: number, k: Field, v: string) => { save.reset(); const next = of(market, s).map((r, j) => (j === i ? { ...r, [k]: v } : r)); setRows((x) => ({ ...x, [at(market, s)]: empty(next.at(-1)!) ? next : [...next, NEW] })); };
  const filled = parts.flatMap(({ market, models }) => (models.length ? SIDES : []).flatMap((s) => of(market, s).flatMap((r, i) => { if (empty(r)) return []; const p = priceOf(r), c = p && models.map((m) => compare(m.sides[s].pmf, p)); return [{ market, s, i, p, c, why: c ? doubts(c) : [] }]; })));
  const ready = filled.filter((x) => x.p), twice = ready.some((x, i) => ready.some((y, j) => j < i && x.market === y.market && x.s === y.s && x.p!.line === y.p!.line));
  const strange = ready.filter((x) => x.why.length), prices = saved.map((q) => (q.data?.prices ?? []) as any[]), before = prices.map((ps) => ps.filter((p) => p.counts && p.bookmaker.toLowerCase() === bookmaker.trim().toLowerCase()));
  const lines = () => { save.reset(); setRows(Object.fromEntries(parts.flatMap(({ market }, n) => SIDES.map((s) => [at(market, s), [...[...new Set<number>(before[n].filter((p) => p.side === s).map((p) => p.line))].map((line) => ({ ...NEW, line: String(line) })), NEW]])))); };
  const typed: Typed[] = ready.map((x) => ({ market: x.market, side: x.s, ...x.p! }));
  const all = [...typed, ...parts.flatMap(({ market }, n) => before[n].filter((p, i, ps) => !ps.slice(i + 1).some((q) => q.side === p.side && q.line === p.line) && !typed.some((t) => t.market === market && t.side === p.side && t.line === p.line)).map((p) => ({ market, side: p.side, line: p.line, over: p.over, under: p.under })))];
  // Enter goes to the next field, and from an empty row to the next side, so a whole list can be typed without the mouse.
  const enter = (e: KeyboardEvent<HTMLFormElement>) => { if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return; e.preventDefault(); const inputs = [...e.currentTarget.querySelectorAll('input')]; inputs[inputs.indexOf(e.target) + (e.target.dataset.field === 'line' && !e.target.value.trim() ? FIELDS.length : 1)]?.focus(); };
  const hint = early ? `Saving opens on ${fmtDate(opensAt!.toISOString())}. Until then new results still change the forecast.`
    : !filled.length ? 'Type a line and both prices; a new row appears by itself. Enter goes to the next field, and from an empty row to the next team.'
    : filled.length > ready.length ? `${filled.length - ready.length} ${filled.length - ready.length === 1 ? 'row is' : 'rows are'} not complete. A line is a number like 22.5 or 22, odds are above 1.`
    : twice ? 'The same line is entered twice for one side.'
    : !bookmaker.trim() ? 'Choose or type the bookmaker.'
    : !getToken() ? <>Saving needs the admin token. Enter it in <Link className="link" to="/settings">Settings</Link>.</>
    : 'Save every line the bookmaker offers, not only the ones that look good. Otherwise a later comparison is worth nothing.';
  const able = !early && !!ready.length && ready.length === filled.length && !twice && !!bookmaker.trim() && !!getToken() && !save.isPending;
  if (!open && !prices.some((ps) => ps.length)) return null;
  return (
    <Panel title={several ? `Bookmaker odds: ${parts.map((p) => UNIT[p.market]).join(' and ')}` : 'Bookmaker odds'} right={open && <span className="faint">against {names.join(' and ')}</span>}>
      <div className="kv">
        {open && <>
          <div className="notice warn">How often {names.length > 1 ? 'these models beat' : `${names[0]} beats`} a bookmaker is not known yet: that is what these prices are collected for. A positive EV means the model sees it that way, not that it is right.{limits && <> <b>{limits}</b></>}</div>
          <form className="kv-form" onKeyDown={enter} onSubmit={(e: FormEvent) => { e.preventDefault(); if (able) setChoosing(true); }}>
            <div className="mu-form">
              <div className="field"><label htmlFor="od-bookmaker">Bookmaker</label><input id="od-bookmaker" list="od-bookmakers" maxLength={60} autoComplete="off" placeholder="Choose or type" value={bookmaker} onChange={(e) => { save.reset(); setBookmaker(e.target.value); }} />
                <datalist id="od-bookmakers">{(known.data ?? []).map((b: string) => <option key={b} value={b} />)}</datalist></div>
              {before.some((ps) => ps.length > 0) && !filled.length && <button type="button" onClick={lines}>Same lines as last time</button>}
            </div>
            {parts.map(({ market, models }) => models.length > 0 && (
              <div key={market} data-odds={market}>{several && <h3>{UNIT[market][0].toUpperCase() + UNIT[market].slice(1)}</h3>}<div className="table-wrap"><table className="dense od-entry">
                <thead><tr><th>Line</th><th>Over</th><th>Under</th><Heads models={models.map((m) => m.name)} /></tr></thead>
                {SIDES.map((s) => (
                  <tbody key={s} data-side-odds={s}>
                    <tr className="od-side"><th colSpan={5 + 2 * models.length}>{name[s]} <span className="faint">expected {models.map((m) => (models.length > 1 ? `${m.name} ` : '') + m.sides[s].expected.toFixed(1)).join(' · ')}</span></th></tr>
                    {of(market, s).map((r, i) => { const x = filled.find((y) => y.market === market && y.s === s && y.i === i); return (
                      <tr key={i}>
                        {FIELDS.map((k) => { const v = number(r[k]), bad = r[k].trim() !== '' && (!(k === 'line' ? isLine(v) : isOdds(v)) || !!x?.why.length); return <td key={k}><input data-field={k} className={bad ? 'od-bad' : ''} aria-invalid={bad} aria-label={`${label(market, s)}, row ${i + 1}, ${k}`} inputMode="decimal" autoComplete="off" value={r[k]} onChange={(e) => change(market, s, i, k, e.target.value)} /></td>; })}
                        {x?.c ? <Cells c={x.c} /> : <td colSpan={2 + 2 * models.length} />}
                      </tr>
                    ); })}
                  </tbody>
                ))}
              </table></div></div>
            ))}
            <div className="vx-go">
              <button type="submit" className="primary" disabled={!able}>{save.isPending ? 'Saving…' : `Save${ready.length ? ` ${ready.length} ${ready.length === 1 ? 'price' : 'prices'}` : ''}…`}</button>
              <span className="muted kv-hint">{hint}</span>
            </div>
            {strange.map((x) => <p key={`${x.market}${x.s}${x.i}`} className="kv-bad" data-check>Please check {label(x.market, x.s)} {x.p!.line} ({x.p!.over} / {x.p!.under}): {x.why.join(', ')}.</p>)}
          </form>
          {choosing && <SaveDialog what={`${ready.length} ${ready.length === 1 ? 'price' : 'prices'} of ${bookmaker.trim()}, ${f.home} – ${f.away}${strange.length ? `. Please check first: ${strange.map((x) => `${label(x.market, x.s)} ${x.p!.line} (${x.why.join(', ')})`).join('; ')}` : ''}`} onClose={() => setChoosing(false)} onSave={(kind) => {
            setChoosing(false);
            save.mutate(parts.map(({ market, models }) => ({ market, matchId: f.id, kind, bookmaker: bookmaker.trim(), snapshots: models.map((m) => m.snapshot), prices: ready.filter((x) => x.market === market).map((x) => ({ side: x.s, ...x.p })) })).filter((b) => b.prices.length));
          }} />}
          {save.error && <ErrorBox error={save.error} />}{mistake.error && <ErrorBox error={mistake.error} />}
          {save.data && <div className="notice">Saved: {save.data}.</div>}
          {wrong && <div className="notice warn" role="alertdialog" aria-label="Typing error">Mark {label(wrong.market, wrong.side)} {wrong.line} ({wrong.over.toFixed(2)} / {wrong.under.toFixed(2)}) as a typing error? It stays visible, is left out of the evaluation, and this cannot be undone. Then enter the right price above.
            <div className="vx-go" style={{ marginTop: 8 }}><button type="button" disabled={mistake.isPending} onClick={() => mistake.mutate(wrong.id)}>Mark as typing error</button><button type="button" onClick={() => setWrong(null)}>Cancel</button></div></div>}
          {extra?.(all)}
          <details className="kv-about">
            <summary>How to read this</summary>
            <p><b>Bookmaker</b> is the chance of Over in its prices once its margin is taken out. <b>EV</b> is what a unit would return on average at the real price if the model were right. On whole lines (22, not 22.5) the stake comes back when the count is exactly the line; EV includes that, and the chances are given for a stake that is not returned.</p>
            <p><b>Counting:</b> we count {parts.map((p) => UNIT[p.market]).join(' and ')} as WhoScored does. Which source the bookmaker settles by is not known, and the two may differ.</p>
            <p>Prices are never used to make a forecast.</p>
          </details>
        </>}
        {saved.map((q, n) => (q.error ? <ErrorBox key={parts[n].market} error={q.error} /> : null))}
        {parts.map(({ market }, n) => prices[n].length > 0 && <div key={market}><h3 style={{ marginBottom: 8 }}>Saved prices of this match{several && `: ${UNIT[market]}`}</h3><Prices rows={prices[n]} match={false} onMistake={open && getToken() ? (p) => setWrong({ ...p, market }) : undefined} /></div>)}
      </div>
    </Panel>
  );
}

const SHOWN = 100;
/** The models against the bookmaker, on all saved REAL prices with a result. */
export function OddsRecord({ market, league, title = 'Against the bookmaker' }: { market: OddsMarket; league: string; title?: string }) {
  const [all, setAll] = useState(false), q = useQuery({ queryKey: ['odds', market, 'league', league], queryFn: () => api(`/api/odds${qs({ market, competitionId: league })}`) });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return null;
  const rows = q.data.prices.filter((p: any) => p.kind === 'REAL'), e = q.data.evaluation as any[];
  const says = (x: any) => (!x.range ? 'too few matches' : x.range[1] < 0 ? 'model better' : x.range[0] > 0 ? 'bookmaker better' : 'no clear difference');
  return (
    <Panel title={title} right={<span className="faint">{rows.length} saved {rows.length === 1 ? 'price' : 'prices'}</span>} pad={false}>
      {!rows.length ? <Empty>No real price has been saved yet. Prices are entered on the page of a match, under Forecast.</Empty> : <>
        {!e.length ? <Empty>The comparison appears once a match with saved prices has been played and imported.</Empty> : <>
          <div className="table-wrap" data-evaluation><table className="dense">
            <thead><tr><th>Model</th><th>Side</th><th className="n">Matches</th><th className="n">Prices</th><th className="n" title="Squared distance between the chance of Over and what happened; lower is better">Error, model</th><th className="n">Error, bookmaker</th><th className="n" title="Model minus bookmaker, with its 95% range. Below 0 the model was better.">Difference</th><th>So far</th><th className="n" title="Average return if the same unit had been put on every side with a positive EV">Positive EV: return</th></tr></thead>
            <tbody>{e.map((x) => (
              <tr key={x.model + x.side} className={x.side === 'all' ? 'vx-actual' : ''}><td>{x.side === 'all' && <b>{x.model}</b>}</td><td>{x.side === 'all' ? 'All' : NAME[x.side as Side]}</td><td className="n">{x.matches}</td><td className="n">{x.prices}</td><td className="n">{x.error.toFixed(4)}</td><td className="n">{x.bookmaker.toFixed(4)}</td>
                <td className="n">{x.difference > 0 ? '+' : ''}{x.difference.toFixed(4)}{x.range && <span className="faint"> ({x.range.map((r: number) => r.toFixed(4)).join(' to ')})</span>}</td><td>{says(x)}</td><td className="n">{x.returned === null ? '—' : <>{signed(x.returned)} <span className="faint">of {x.positive}</span></>}</td></tr>
            ))}</tbody>
          </table></div>
          <div className="panel-b"><p className="faint mu-note">Only REAL prices, and of several saves of one line only the last before kickoff. The lines of one match share one result, so every match counts once in the error. The return is mostly luck until there are several hundred matches. Looking at many rows, one will look good by chance.</p></div>
        </>}
        <Prices rows={all ? rows : rows.slice(0, SHOWN)} match />
        {!all && rows.length > SHOWN && <div className="panel-b"><button onClick={() => setAll(true)}>Show all {rows.length}</button></div>}
      </>}
    </Panel>
  );
}
