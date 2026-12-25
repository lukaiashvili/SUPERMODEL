import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getToken, qs } from '../api.ts';
import { Empty, ErrorBox, Loading, Panel, fmtDate, modelName } from './ui.tsx';

// Saving a forecast and seeing what became of it: the same for every market.
type Side = 'home' | 'away' | 'total';
type Kind = 'REAL' | 'TEST';
type Market = 'shots' | 'offsides' | 'throwins' | 'fouls' | 'cards' | 'corners';
const SIDES: Side[] = ['home', 'away', 'total'];
export const MARKET: Record<Market | 'players', string> = { shots: 'Shots, Team', players: 'Shots, Players', offsides: 'Offsides', throwins: 'Throw Ins', fouls: 'Fouls', cards: 'Cards', corners: 'Corners' };
/** The forecast query that shows whether it is archived, asked again after a save. */
const FORECAST: Partial<Record<Market, string>> = { offsides: 'kairos-forecast', throwins: 'maximus-forecast', fouls: 'hector-forecast', cards: 'nemesis-forecast', corners: 'corners-forecast' };
const KIND: Record<Kind, string> = { REAL: 'A forecast you want to be judged by. Counts in the results.', TEST: 'Only trying something out. Its results are kept apart.' };
const STATUS: Record<string, [string, string]> = {
  waiting: ['s-pending', 'Waiting'], scored: ['s-collected', 'Result attached'], unverified: ['s-partial', 'Result not verified'], kickoff_unclear: ['s-partial', 'Not provably before kickoff'],
};
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const Tag = ({ kind }: { kind: Kind }) => <span className={`vp-kind vp-${kind.toLowerCase()}`} title={KIND[kind]}>{kind}</span>;
const Bet = ({ p }: { p: any }) => <>{p.bet === 'over' ? 'Over' : 'Under'} {p.line}</>;

const Auto = () => <span className="vp-kind vp-auto" title="Saved by the site itself. Not one of your own saves, so it is not counted among them.">AUTO</span>;
/** Forecasts the site saved by itself, in the shape of a row. */
const automatic = (data: any) => ((data.automatic ?? []) as any[]).map((x) => ({ ...x, kind: 'AUTO', id: null, counts: true, picks: [], players: null }));
/** Coming matches first, the next one at the top; then the played ones, the latest first. */
const order = (rows: any[]) => { const now = Date.now(), at = (x: any) => Date.parse(x.fixture.kickoff_at); return [...rows].sort((a, b) => Number(at(a) < now) - Number(at(b) < now) || (at(a) < now ? at(b) - at(a) : at(a) - at(b)) || a.fixture.id - b.fixture.id || a.market.localeCompare(b.market) || a.model.localeCompare(b.model)); };

function KindDialog({ what, onClose, onSave }: { what: string; onClose: () => void; onSave: (kind: Kind) => void }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => { box.current?.showModal(); }, []);
  return (
    <dialog ref={box} className="vp-dialog" aria-labelledby="sv-title" onClose={onClose}>
      <h2 id="sv-title">Save this forecast as</h2>
      <p>{what}. It cannot be changed or deleted afterwards.</p>
      <div className="vp-kinds">{(Object.keys(KIND) as Kind[]).map((k) => <button key={k} aria-label={`Save as ${k}`} onClick={() => onSave(k)}><Tag kind={k} /><span>{KIND[k]}</span></button>)}</div>
      <footer><button autoFocus onClick={() => box.current?.close()}>Cancel</button></footer>
    </dialog>
  );
}

/** Save for the forecast shown above it. `snapshot` names exactly that forecast; `opensAt` is set while it is too early to save. */
export function SavePanel({ market, f, model, snapshot, sides, opensAt }: { market: Market; f: any; model: string; snapshot: string; sides: any; opensAt?: Date | null }) {
  const client = useQueryClient(), [picks, setPicks] = useState<Partial<Record<Side, string>>>({}), [choosing, setChoosing] = useState(false);
  const save = useMutation({
    mutationFn: (b: any) => api('/api/admin/saved', { method: 'POST', admin: true, body: b }),
    onSuccess: () => { for (const k of ['saved', 'vortex-comparison', ...(FORECAST[market] ? [FORECAST[market]] : [])]) client.invalidateQueries({ queryKey: [k] }); },
  });
  const name = { home: f.home, away: f.away, total: 'Match total' }, early = !!opensAt && +opensAt > Date.now();
  const chosen = SIDES.flatMap((s) => { const [bet, line] = picks[s]?.split(' ') ?? []; return bet ? [{ side: s, bet, line: Number(line) }] : []; });
  const text = chosen.map((p) => `${name[p.side]}: ${p.bet === 'over' ? 'Over' : 'Under'} ${p.line}`).join(', ');
  return (
    <Panel title="Save this forecast" right={<span className="faint">{model}</span>}>
      <div data-save={market}>
        <p className="muted" style={{ marginTop: 0 }}>Save keeps all three numbers. If you also want a clear right or wrong after the match, choose Over or Under as well.</p>
        <div className="mu-form">{SIDES.map((s) => (
          <div className="field" key={s}><label htmlFor={`sv-${s}`}>{name[s]} · {sides[s].expected.toFixed(1)}</label>
            <select id={`sv-${s}`} value={picks[s] ?? ''} disabled={early} onChange={(e) => { save.reset(); setPicks((x) => ({ ...x, [s]: e.target.value })); }}>
              <option value="">No line</option>
              {(['over', 'under'] as const).map((b) => <optgroup key={b} label={b === 'over' ? 'Over' : 'Under'}>{sides[s].over.filter((o: any) => o[b] > 0.001 && o[b] < 0.999).map((o: any) => <option key={o.line} value={`${b} ${o.line}`}>{b === 'over' ? 'Over' : 'Under'} {o.line} · {pct(o[b])}</option>)}</optgroup>)}
            </select></div>
        ))}</div>
        <div className="vx-go" style={{ marginTop: 14 }}>
          <button className="primary" disabled={early || !getToken() || save.isPending} onClick={() => setChoosing(true)}>{save.isPending ? 'Saving…' : 'Save…'}</button>
          <span className="muted">{early ? `Saving opens on ${fmtDate(opensAt!.toISOString())}. Until then new results still change this forecast.`
            : !getToken() ? <>Saving needs the admin token. Enter it in <Link className="link" to="/settings">Settings</Link>.</> : 'Possible until kickoff. The result is attached once the match has been imported.'}</span>
        </div>
        {choosing && <KindDialog what={`${f.home} – ${f.away}, ${model}${text && `. ${text}`}`} onClose={() => setChoosing(false)} onSave={(kind) => { setChoosing(false); save.mutate({ market, matchId: f.id, snapshot, kind, picks: Object.fromEntries(chosen.map(({ side, ...p }) => [side, p])) }); }} />}
        {save.error && <div style={{ marginTop: 12 }}><ErrorBox error={save.error} /></div>}
        {save.data && <div className="notice" style={{ marginTop: 12 }}>{save.data.created ? `Saved as ${save.data.item.kind}.` : `This was already saved as ${save.data.item.kind}. Nothing new was stored.`} You will find it below and in <Link className="link" to="?tab=results">Results</Link>.</div>}
      </div>
    </Panel>
  );
}

const hit = (s: any) => s.interval80[0] <= s.actual && s.actual <= s.interval80[1];

function Row({ x, match }: { x: any; match: boolean }) {
  return (
    <tr data-saved={x.market} className={x.counts ? '' : 'kv-old'}>
      {match && <><td>{fmtDate(x.fixture.kickoff_at)}</td><td>{x.fixture.home} – {x.fixture.away}</td></>}
      <td><b>{MARKET[x.market as Market]}</b>{x.id && <span className="faint" title="Number of the forecast under Shots, Players, where its players are"> no. {x.id}</span>}{x.kind === 'AUTO' ? <> <Auto /></> : !match && <> <Tag kind={x.kind} /></>}
        <div className="faint" title={`${x.version}, saved ${fmtDate(x.savedAt)}`}>{x.model.split(' + ').map((m: string) => (/^(KAIROS|MAXIMUS)/.test(m) ? modelName(m) : m.split(' ')[0])).join(' + ')} · {fmtDate(x.savedAt)}</div>
        {!x.counts && x.status !== 'kickoff_unclear' && <span className="prov" title="The same model was saved again later for this match. Only the last forecast counts.">saved again later</span>}</td>
      <td>{x.players && <div>{x.players.inside} of {x.players.n} starters inside their 80% range</div>}{x.picks.length ? x.picks.map((p: any) => (
        <div key={`${p.side}${p.line}`}>{{ home: x.fixture.home, away: x.fixture.away, total: 'Total' }[p.side as Side]} <b><Bet p={p} /></b> <span className="faint">{pct(p.probability)}</span> {p.won === null ? '' : p.won ? <b className="kv-up">right</b> : <b className="kv-bad">wrong</b>}</div>
      )) : !x.players && <span className="faint">no line</span>}</td>
      {SIDES.map((s) => { const v = x.sides[s]; return <td className="n" key={s}>{!v ? '—' : <><b>{v.expected.toFixed(1)}</b> <span className="faint">{v.interval80.join('–')}</span>{v.actual !== null && <div title={hit(v) ? 'Inside the 80% range' : 'Outside the 80% range'}>actual <b className={hit(v) ? 'kv-up' : 'kv-bad'}>{v.actual}</b></div>}</>}</td>; })}
      <td><span className={`chip ${STATUS[x.status][0]}`}>{STATUS[x.status][1]}</span></td>
    </tr>
  );
}

const Table = ({ rows, match }: { rows: any[]; match: boolean }) => (
  <div className="table-wrap"><table className="dense">
    <thead><tr>{match && <><th>Kickoff</th><th>Match</th></>}<th>Market, model, saved</th><th>Your line</th><th className="n">Home</th><th className="n">Away</th><th className="n">Total</th><th>Status</th></tr></thead>
    <tbody>{rows.map((x) => <Row key={`${x.market}${x.id ?? ''}${x.kind}${x.sha256}${x.fixture.id}`} x={x} match={match} />)}</tbody>
  </table></div>
);

/** What is saved for one match, in every market. */
export function SavedForMatch({ id }: { id: number | string }) {
  const q = useQuery({ queryKey: ['saved', 'match', String(id)], queryFn: () => api(`/api/saved${qs({ matchId: id })}`) });
  if (q.error) return <ErrorBox error={q.error} />;
  const rows = q.data ? [...q.data.items, ...automatic(q.data)] : [];
  return rows.length ? <Panel title="Saved for this match" right={<span className="faint">all markets</span>} pad={false}><Table rows={rows} match={false} /></Panel> : null;
}

const SHOWN = 100;
/** Everything saved by hand and how it turned out; `market` limits it to one tab. */
export default function Results({ market }: { market?: Market }) {
  const [league, setLeague] = useState(''), [kind, setKind] = useState<Kind>('REAL'), [all, setAll] = useState(false);
  const leagues = useQuery({ queryKey: ['vortex-models'], queryFn: () => api('/api/vortex/models') });
  const q = useQuery({ queryKey: ['saved', league], queryFn: () => api(`/api/saved${qs({ competitionId: league })}`) });
  const mine = (x: any) => x.kind === kind && (!market || x.market === market || (market === 'shots' && x.market === 'players'));
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const own = q.data.items.filter(mine), auto = kind === 'REAL' ? automatic(q.data).filter((x) => !market || x.market === market) : [], rows = order([...own, ...auto]), coming = new Set(rows.filter((x) => Date.parse(x.fixture.kickoff_at) > Date.now()).map((x) => x.fixture.id)).size, summary = q.data.summary.filter(mine), cell = (s: any) => (s ? <>{s.inside} of {s.n} <span className="faint">({s.promised.toFixed(1)})</span></> : '—');
  return (
    <>
      <div className="filters">
        <div className="field"><label htmlFor="sv-league">League</label><select id="sv-league" value={league} onChange={(e) => setLeague(e.target.value)}><option value="">All</option>{(leagues.data?.competitions ?? []).map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
        <div className="tabs" role="group" aria-label="Type">{(['REAL', 'TEST'] as const).map((k) => <button key={k} className={kind === k ? 'on' : ''} aria-pressed={kind === k} onClick={() => setKind(k)}>{k}</button>)}</div>
      </div>
      {!rows.length ? <Panel><Empty>No {kind} forecast has been saved here yet.</Empty></Panel> : (
        <>
          <Panel title="Saved forecasts" right={<span className="faint">{[`${coming} coming ${coming === 1 ? 'match' : 'matches'}`, `${own.length} saved by you`, kind === 'REAL' && `${auto.length} by the site`].filter(Boolean).join(' · ')}</span>} pad={false}>
            <Table rows={all ? rows : rows.slice(0, SHOWN)} match />
            {!all && rows.length > SHOWN && <div className="panel-b"><button onClick={() => setAll(true)}>Show all {rows.length}</button></div>}
            {auto.length > 0 && <div className="panel-b"><p className="faint mu-note"><Auto /> The site saves the forecasts of the next 10 days by itself; you need not save them again. Played matches leave this list after a week and stay {market === 'shots' ? 'under Compare models' : 'in the Record of their market'}.</p></div>}
          </Panel>
          {own.length > 0 && <Panel title="How your own saves turned out" right={<span className="faint">Home, Away, Total, Players: results inside the 80% range</span>} pad={false}>
            <div className="table-wrap"><table className="dense">
              <thead><tr><th>Market</th><th>Model</th><th className="n">Matches</th><th className="n">With result</th><th className="n" title="Of the lines you chose; in brackets how many the model expected to be right">Lines right</th>{['Home', 'Away', 'Total'].map((n) => <th className="n" key={n} title="Results inside the 80% range; in brackets how many the model expected">{n}</th>)}<th className="n" title="Starters whose shots were inside their 80% range">Players</th></tr></thead>
              <tbody>{summary.map((s: any) => (
                <tr key={s.market + s.model} data-summary={s.market}><td>{MARKET[s.market as Market]}</td><td title={modelName(s.model)}>{s.market === 'shots' || s.market === 'players' ? s.model.split(' + ').map((m: string) => m.split(' ')[0]).join(' + ') : modelName(s.model)}</td><td className="n">{s.matches}</td><td className="n">{s.scored}</td>
                  <td className="n">{s.picks.decided ? <><b>{s.picks.won} of {s.picks.decided}</b> <span className="faint">({s.picks.expected.toFixed(1)})</span></> : s.picks.saved ? `${s.picks.saved} waiting` : '—'}</td>
                  {SIDES.map((x) => <td className="n" key={x}>{cell(s.sides[x])}</td>)}<td className="n">{cell(s.players)}</td></tr>
              ))}</tbody>
            </table></div>
            <div className="panel-b"><p className="faint mu-note">The number in brackets is how many the model itself expected. Being right more often than that over many matches would be good; over a few matches it is mostly chance. Results appear once the match has been imported.</p></div>
          </Panel>}
        </>
      )}
    </>
  );
}
