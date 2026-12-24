import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getToken, qs } from '../api.ts';
import { ErrorBox, Panel, fmtDate, modelName } from './ui.tsx';

type Side = 'home' | 'away' | 'total';
type Bet = 'over' | 'under';
type Kind = 'TEST' | 'REAL';
type Field = 'bookmaker' | 'line' | 'over' | 'under';
type Form = Record<Field, string> & { replacesId?: number };
const SIDES: Side[] = ['home', 'away', 'total'], BETS: Bet[] = ['over', 'under'];
const EMPTY: Form = { bookmaker: '', line: '', over: '', under: '' };
const NAME = { over: 'Over', under: 'Under' };

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const signed = (x: number, unit = '%') => `${x > 0 ? '+' : ''}${(x * 100).toFixed(1)}${unit}`;
const tone = (x: number | null) => (x === null ? 'faint' : x > 0 ? 'kv-up' : 'kv-down');
/** A comma works as the decimal point. Text that is no number is sent as an impossible value, so the server names the problem. */
const number = (s: string) => { const t = s.trim().replace(',', '.'); return t === '' ? null : Number.isFinite(Number(t)) ? Number(t) : -1; };

const STATUS: Record<string, [string, string, string]> = {
  missing_odds: ['Odds missing', 's-unavailable', 'Enter the line and both prices to compare this market.'],
  invalid_input: ['Invalid input', 's-failed', ''],
  no_forecast: ['No forecast', 's-unavailable', 'Kairon I has no forecast for this match.'],
  check_odds: ['Check the odds', 's-failed', 'The two prices leave the bookmaker no margin. One of them is probably mistyped, so no value is named.'],
  no_value: ['No value', 's-unavailable', 'Neither side pays more than Kairon I’s probability is worth.'],
  within_error: ['Not enough evidence', 's-partial', 'One side has a positive EV, but it disappears within the known average error of Kairon I.'],
  unreliable_data: ['Incomplete data', 's-partial', 'The price stays positive after the deduction, but Kairon I is missing earlier matches of these clubs. Not a reliable candidate.'],
  model_not_proven: ['Model not proven here', 's-partial', 'The numbers look good, but a condition for trusting Kairon I here is not met. See the notes below.'],
  candidate: ['Value candidate', 's-collected', 'Positive even after the deduction for Kairon I’s average error. It still has to prove itself on real results.'],
};
const WARNING: Record<string, string> = {
  margin: 'Unusual margin (normally 3–15%). Check both prices for typing errors.',
  devig: 'The market probability depends on how the margin is removed: the power method gives {power} for Over. EV is not affected.',
  far_apart: 'Kairon I and the bookmaker are 15 points or more apart. Check the line, and whether the bookmaker knows something Kairon I does not, such as the line-ups.',
  missing_matches: 'Earlier matches of these clubs are not imported or not verified. The forecast does not know them.',
  league: 'In this league Kairon I has not been shown to beat a simple team average.',
  range: 'A probability here is outside the 10–90% range on which Kairon I was checked, so there is no conservative EV.',
  band_model: 'The average error was measured for another version of Kairon I.',
  confidence: 'To break even, Kairon I would need more trust than the experimental limit allows.',
  moved: 'The match was moved after this forecast was archived. The archived forecast is used, not the one shown above.',
};
export const StatusChip = ({ s }: { s: string }) => <span className={`chip ${STATUS[s][1]}`}>{STATUS[s][0]}</span>;
const KindTag = ({ kind }: { kind: Kind }) => <span className={`vp-kind vp-${kind.toLowerCase()}`}>{kind}</span>;

/** The analysis of one market, from the server's answer or from a saved row. */
export function ValueResult({ m }: { m: any }) {
  if (!m.over || !m.under) return <p className={m.problems?.length ? 'kv-bad' : 'muted'}>{m.problems?.length ? m.problems.join(' ') : STATUS[m.status][2]}</p>;
  const refund = m.over.refund > 1e-9, row = (label: string, cell: (v: any) => any, title?: string, strong = false) => (
    <tr key={label} className={strong ? 'kv-main' : ''}><td title={title}>{label}</td>{BETS.map((b) => <td className="n" key={b}>{cell(m[b])}</td>)}</tr>
  );
  return (
    <div data-result={m.side}>
      <p className="kv-say">{STATUS[m.status][2]}{m.best && <> Side: <b>{NAME[m.best as Bet]} {m.line}</b>.</>}</p>
      <table className="dense kv-table">
        <thead><tr><th />{BETS.map((b) => <th className="n" key={b}>{NAME[b]} {m.line}</th>)}</tr></thead>
        <tbody>
          {row('Bookmaker odds', (v) => v.odds.toFixed(2))}
          {row('Kairon I probability', (v) => pct(v.probability), refund ? 'Chance to win when the stake is not refunded' : undefined)}
          {row('Market, margin removed', (v) => pct(v.market), 'The bookmaker’s probability after its margin is taken out in proportion')}
          {row('Edge', (v) => signed(v.edge, ' pp'), 'Kairon I minus market, in percentage points')}
          {row('Relative edge', (v) => signed(v.relativeEdge))}
          {row('Fair odds', (v) => (v.fairOdds === null ? '—' : v.fairOdds.toFixed(2)), 'The price at which Kairon I sees neither gain nor loss')}
          {refund && row('Stake refunded', (v) => pct(v.refund), 'Average share of the stake that comes back on this line')}
          {row('EV', (v) => <span className={tone(v.ev)}>{signed(v.ev)}</span>, 'Expected return per unit staked, at the real price, if Kairon I is right', true)}
          {row('Conservative EV *', (v) => (v.evLow === null ? <span className="faint">not available</span> : <span className={tone(v.evLow)}>{signed(v.evLow)}</span>), 'The same after a deduction for the average error of Kairon I. Experimental.', true)}
          {row('Needed trust in Kairon I **', (v) => (v.requiredConfidence === null || v.requiredConfidence > 9.99 ? '—' : pct(v.requiredConfidence, 0)), 'How much weight Kairon I needs against the bookmaker for the bet to break even. Above 100%: it loses even if Kairon I is right. The limit for a candidate is experimental.')}
        </tbody>
      </table>
      <p className="kv-foot">Bookmaker margin {pct(m.overround)}{m.kairosII && <> · Kairon II, for comparison only: Over {pct(m.kairosII.over)}, Under {pct(m.kairosII.under)}</>}</p>
      {m.warnings.length > 0 && <ul className="kv-notes">{m.warnings.map((w: string) => <li key={w}>{WARNING[w].replace('{power}', pct(m.over.marketPower))}</li>)}</ul>}
    </div>
  );
}

/** The answer for the whole match in one sentence. */
export function Verdict({ r, name }: { r: any; name: Record<Side, string> }) {
  const best = r.ranking.best as Side | null, m = best && r.markets[best];
  return (
    <div className={`notice ${m ? '' : 'warn'}`} data-verdict={best ?? 'none'}>
      {!m ? <b>No reliable value identified for this fixture.</b> : <><b>Best candidate: {name[best!]}, {NAME[m.best as Bet]} {m.line}</b> at {m[m.best].odds.toFixed(2)}, conservative EV {signed(m[m.best].evLow)}, EV {signed(m[m.best].ev)}. This is a candidate to be checked against real results, not a proven profit.</>}
      {r.ranking.candidates > 1 && <> {r.ranking.candidates} markets qualify, but they overlap: they are largely one opinion, so their EVs must not be added.</>}
      {r.ranking.order.length > 1 && <div className="muted" style={{ marginTop: 4 }}>Order by conservative EV: {r.ranking.order.map((s: Side) => name[s]).join(' › ')}</div>}
    </div>
  );
}

const KIND: Record<Kind, string> = { TEST: 'Only trying something out. Never used in an evaluation.', REAL: 'A price a bookmaker really offered. Counts in later evaluations.' };
export function SaveDialog({ what, onClose, onSave }: { what: string; onClose: () => void; onSave: (kind: Kind) => void }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => { box.current?.showModal(); }, []);
  return (
    <dialog ref={box} className="vp-dialog" aria-labelledby="kv-save-title" onClose={onClose}>
      <h2 id="kv-save-title">Save these odds as</h2>
      <p>{what}. A saved price can never be changed or deleted, only corrected by a new one.</p>
      <div className="vp-kinds">{(Object.keys(KIND) as Kind[]).map((k) => <button key={k} aria-label={`Save as ${k}`} onClick={() => onSave(k)}><KindTag kind={k} /><span>{KIND[k]}</span></button>)}</div>
      <footer><button autoFocus onClick={() => box.current?.close()}>Cancel</button></footer>
    </dialog>
  );
}

function History({ rows, name, actual, onUse }: { rows: any[]; name: Record<Side, string>; actual: Record<Side, number> | null; onUse?: (s: any, correct: boolean) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="table-wrap" data-history>
      <table className="dense">
        <thead><tr><th>No.</th><th>Type</th><th>Saved</th><th>Market</th><th>Bookmaker</th><th className="n">Line</th><th className="n">Over / Under</th><th className="n" title="Over / Under">EV</th><th className="n" title="Over / Under">Conservative EV</th><th>Result then</th>{actual && <th className="n">Actual</th>}</tr></thead>
        <tbody>{rows.flatMap((s) => [
          <tr key={s.id} data-snapshot={s.id} className={s.replacedBy ? 'kv-old' : ''}>
            <td><button className="mu-toggle" aria-expanded={open === s.id} aria-label={`Details of no. ${s.id}`} onClick={() => setOpen(open === s.id ? null : s.id)}>{open === s.id ? '\u25be' : '\u25b8'} {s.id}</button></td><td><KindTag kind={s.kind} /></td><td>{fmtDate(s.enteredAt)}</td><td>{name[s.side as Side]}</td>
            <td>{s.bookmaker}{s.replacedBy && <span className="prov" title="This entry was a mistake and is left out of evaluations.">corrected by {s.replacedBy}</span>}{s.replacesId && <span className="prov">corrects {s.replacesId}</span>}</td>
            <td className="n">{s.line}</td><td className="n">{s.over.toFixed(2)} / {s.under.toFixed(2)}</td>
            <td className="n">{BETS.map((b) => signed(s.result[b].ev)).join(' / ')}</td><td className="n">{BETS.map((b) => (s.result[b].evLow === null ? '—' : signed(s.result[b].evLow))).join(' / ')}</td>
            <td><StatusChip s={s.result.status} /></td>{actual && <td className="n"><b>{actual[s.side as Side]}</b></td>}
          </tr>,
          open === s.id && (
            <tr key={`${s.id}-d`} className="mu-open"><td colSpan={actual ? 11 : 10}><div className="kv-detail">
              <ValueResult m={s.result} />
              <div className="muted">
                <p>Forecast: {modelName(s.result.kairos.name)}, version <span className="mono">{s.result.kairos.version}</span>, archived prediction no. {s.predictionId}, from {s.result.kairos.learnedMatches} learned matches (snapshot <span className="mono">{s.result.kairos.snapshot.slice(0, 12)}</span>).</p>
                <p>Calculation: <span className="mono">{s.result.engine.version}</span> (<span className="mono">{s.result.engine.sha256.slice(0, 12)}</span>), uncertainty <span className="mono">{s.result.uncertainty}</span>. Kickoff known then: {fmtDate(s.kickoffAt)}.</p>
                {onUse && <p className="vx-go"><button onClick={() => onUse(s, false)}>Use as a new price</button>{!s.replacedBy && <button onClick={() => onUse(s, true)}>Correct a mistake</button>}</p>}
              </div>
            </div></td></tr>
          ),
        ])}</tbody>
      </table>
    </div>
  );
}

/** Prices entered by hand against the champion's forecast. `d` is the answer of /api/kairos/forecast that the page above shows. */
export default function KairosValue({ d }: { d: any }) {
  const client = useQueryClient(), f = d.fixture, open = d.status === 'available', champion = d.models.find((m: any) => m.role === 'champion');
  const name: Record<Side, string> = { home: `${f.home} (home)`, away: `${f.away} (away)`, total: 'Match total' };
  const [forms, setForms] = useState<Record<Side, Form>>({ home: EMPTY, away: EMPTY, total: EMPTY }), [choosing, setChoosing] = useState(false);
  const info = useQuery({ queryKey: ['kairos-value-info'], enabled: open, queryFn: () => api('/api/kairos/value/info') });
  const history = useQuery({ queryKey: ['kairos-value-snapshots', f.id], queryFn: () => api(`/api/kairos/value/snapshots${qs({ matchId: f.id })}`) });
  const filled = SIDES.filter((s) => forms[s].line.trim() || forms[s].over.trim() || forms[s].under.trim());
  const markets = Object.fromEntries(filled.map((s) => [s, { bookmaker: forms[s].bookmaker.trim() || null, line: number(forms[s].line), over: number(forms[s].over), under: number(forms[s].under) }]));
  const calc = useMutation({ mutationFn: (b: any) => api('/api/kairos/value/calculate', { method: 'POST', body: b }) });
  const save = useMutation({
    mutationFn: (b: any) => api('/api/admin/kairos/value/snapshots', { method: 'POST', admin: true, body: b }),
    onSuccess: () => { setForms((x) => Object.fromEntries(SIDES.map((s) => [s, { ...x[s], replacesId: undefined }])) as Record<Side, Form>); for (const k of ['kairos-value-snapshots', 'kairos-value-info']) client.invalidateQueries({ queryKey: [k] }); },
  });
  // A result stays on screen only as long as it belongs to what is entered; changing one market does not clear the others.
  const result = (s: Side) => (calc.data?.markets[s] && JSON.stringify(calc.variables.markets[s]) === JSON.stringify(markets[s]) ? calc.data.markets[s] : null);
  const current = !!calc.data && filled.length > 0 && JSON.stringify(calc.variables.markets) === JSON.stringify(markets);
  const ready = current ? filled.filter((s) => result(s)?.over && markets[s].bookmaker) : [], left = current ? filled.filter((s) => !ready.includes(s)) : [];
  const change = (s: Side, k: Field, v: string) => { save.reset(); setForms((x) => ({ ...x, [s]: { ...x[s], [k]: v } })); };
  const use = (r: any, correct: boolean) => { save.reset(); setForms((x) => ({ ...x, [r.side]: { bookmaker: r.bookmaker, line: String(r.line), over: String(r.over), under: String(r.under), replacesId: correct ? r.id : undefined } })); };
  const rows = history.data?.snapshots ?? [], why = calc.data?.saving;
  const hint = !filled.length ? 'Fill in one, two or all three markets. Calculating stores nothing.'
    : !current ? 'Calculate to see the comparison. Nothing is stored.'
    : !why.possible ? `Saving is not possible yet. ${why.reason}`
    : !getToken() ? <>Not saved. Saving needs the admin token. Enter it in <Link className="link" to="/settings">Settings</Link>.</>
    : !ready.length ? 'Saving needs a bookmaker, a line and both prices.'
    : left.length ? `Save stores ${ready.length} of ${filled.length} markets. Not complete: ${left.map((s) => name[s]).join(', ')}.`
    : 'Save every price you look at, the poor ones too. Keeping only good ones would falsify any later evaluation.';
  if (!open && !rows.length) return null;
  return (
    <Panel title="Bookmaker Odds & Betting Value" right={champion && <span className="faint">against {modelName(champion.name)} <span className="mono">{champion.version}</span> · {calc.data?.markets && calc.data.kairos?.archivedAt ? `archived ${fmtDate(calc.data.kairos.archivedAt)}` : champion.archivedAt ? `archived ${fmtDate(champion.archivedAt)}` : 'not archived yet'}</span>}>
      <div className="kv" data-kairos-value>
        {open && <>
          <datalist id="kv-bookmakers">{(info.data?.bookmakers ?? []).map((b: string) => <option key={b} value={b} />)}</datalist>
          {d.notImported > 0 && <div className="notice warn">{d.notImported} earlier {d.notImported === 1 ? 'match' : 'matches'} of these clubs {d.notImported === 1 ? 'is' : 'are'} missing in Kairon I. Until then no market of this fixture can be a candidate.</div>}
          {current && <Verdict r={calc.data} name={name} />}
          <form className="kv-form" onSubmit={(e) => { e.preventDefault(); if (filled.length) { save.reset(); calc.mutate({ matchId: f.id, markets }); } }}>
            <div className="kv-cards">
              {SIDES.map((s) => {
                const m = result(s), field = (k: Field, label: string, more: object) => <div className={`field kv-${k}`}><label htmlFor={`kv-${s}-${k}`}>{label}</label><input id={`kv-${s}-${k}`} value={forms[s][k]} autoComplete="off" onChange={(e) => change(s, k, e.target.value)} {...more} /></div>;
                return (
                  <section key={s} className="kv-card" data-market={s} aria-label={name[s]}>
                    <header><h3>{{ home: 'Home Team Offsides', away: 'Away Team Offsides', total: 'Total Match Offsides' }[s]}</h3>{m && <StatusChip s={m.status} />}</header>
                    <b className="kv-name">{{ home: f.home, away: f.away, total: `${f.home} + ${f.away}` }[s]}</b>
                    <div className="kv-inputs">
                      {field('bookmaker', 'Bookmaker', { list: 'kv-bookmakers', maxLength: 60, placeholder: 'Choose or type' })}
                      {field('line', 'Line', { inputMode: 'decimal', placeholder: s === 'total' ? '3.5' : '1.5' })}{field('over', 'Over odds', { inputMode: 'decimal', placeholder: '1.85' })}{field('under', 'Under odds', { inputMode: 'decimal', placeholder: '1.85' })}
                    </div>
                    {forms[s].replacesId && <p className="kv-foot">Saving corrects entry {forms[s].replacesId}. <button type="button" className="mu-toggle" onClick={() => setForms((x) => ({ ...x, [s]: { ...x[s], replacesId: undefined } }))}>Save as a new price instead</button></p>}
                    {m ? <ValueResult m={m} /> : filled.includes(s) && calc.data && <p className="faint kv-foot">Changed. Calculate again.</p>}
                  </section>
                );
              })}
            </div>
            <div className="vx-go">
              <button type="submit" className="primary" disabled={!filled.length || calc.isPending}>{calc.isPending ? 'Calculating…' : 'Calculate'}</button>
              <button type="button" disabled={!ready.length || !why?.possible || !getToken() || save.isPending || !!save.data} onClick={() => setChoosing(true)}>{save.isPending ? 'Saving…' : 'Save…'}</button>
              <span className="muted kv-hint">{hint}</span>
            </div>
          </form>
          {choosing && <SaveDialog what={ready.map((s) => `${name[s]} ${forms[s].line}, ${forms[s].bookmaker}`).join('; ')} onClose={() => setChoosing(false)} onSave={(kind) => {
            setChoosing(false);
            save.mutate({ matchId: f.id, kind, snapshot: calc.data.kairos.snapshot, markets: Object.fromEntries(ready.map((s) => [s, { ...markets[s], ...(forms[s].replacesId && { replacesId: forms[s].replacesId }) }])) });
          }} />}
          {calc.error && <ErrorBox error={calc.error} />}{save.error && <ErrorBox error={save.error} />}
          {save.data && <div className="notice">Saved as {save.data.saved[0].kind}: {save.data.saved.map((s: any) => `no. ${s.id} (${name[s.side as Side]})`).join(', ')}.</div>}
          <details className="kv-about">
            <summary>* ** How to read this, and what it cannot tell</summary>
            <p><b>EV</b> uses the real price and Kairon I’s probability as it is. On whole and quarter lines refunds and half results are included, and probabilities are given for a stake that is not refunded.</p>
            <p><b>Conservative EV (experimental)</b> first moves every Kairon I probability against the bet by its measured average error, about 7 to 10 points near 50%. The deduction comes from the {info.data?.uncertainty.evidence.matches ?? 262} matches of this season (from November) on which Kairon I was not tuned, although they were used once to choose between Kairon I and Kairon II. It covers every line, both sides and the choice among the three markets together, at 95%. It is about the average of many matches: a single match can be much further off, and no league was measured on its own. It is not a guaranteed lower limit.</p>
            <p><b>Not covered:</b> Kairon I has never been compared with real bookmaker odds. It does not know line-ups, injuries or the referee. A bookmaker that knows more will look like value here and still win.</p>
            <p><b>Settlement:</b> Kairon I counts offsides as WhoScored does. A bookmaker may settle by another source (Betlive’s rules name ESPN), and how often the two differ has not been checked.</p>
            <p>A candidate needs: a margin above 0%, a positive conservative EV, all earlier matches of both clubs imported, a league where Kairon I beat a team average (checked on this whole season, part of which Kairon I was tuned on, so not an independent test), probabilities between 10% and 90%, and no more than {pct(info.data?.trustLimit ?? 0.5, 0)} needed trust.</p>
            <p><b>** The {pct(info.data?.trustLimit ?? 0.5, 0)} trust limit is experimental.</b> It is a judgement, not a measurement: without a record of real odds nobody knows how much weight Kairon I deserves against a bookmaker.</p>
          </details>
        </>}
        {history.error && <ErrorBox error={history.error} />}
        {rows.length > 0 ? <div><h3 style={{ marginBottom: 8 }}>Saved odds of this fixture</h3><History rows={rows} name={name} actual={d.actual} onUse={open ? use : undefined} /></div> : history.data && <p className="faint kv-foot">No odds have been saved for this fixture yet.</p>}
      </div>
    </Panel>
  );
}
