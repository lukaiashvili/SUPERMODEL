import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api.ts';
import KairosValue from './KairosValue.tsx';
import { Distribution } from './Matchup.tsx';
import Results, { SavedForMatch, SavePanel } from './Saved.tsx';
import { Empty, ErrorBox, Loading, Panel, fmtDate, modelName } from './ui.tsx';

type Side = 'home' | 'away' | 'total';
const SIDES: Side[] = ['home', 'away', 'total'];
const pct = (x: number) => (x > 0 && x < 0.001 ? '<0.1%' : x > 0.999 && x < 1 ? '>99.9%' : `${(x * 100).toFixed(1)}%`);
const Role = ({ role }: { role: string }) => <span className={`chip ${role === 'champion' ? 's-collected' : 's-pending'}`}>{role === 'champion' ? 'Champion' : 'Challenger'}</span>;

const useInfo = () => useQuery({ queryKey: ['kairos-models'], queryFn: () => api('/api/kairos/models') });

/** The bars of the shared chart, without the long tail of counts that practically never happen. */
const bars = (s: any) => {
  let n = s.pmf.length;
  while (n > 1 && s.pmf[n - 1] < 5e-4) n--;
  return { interval80: s.interval80, distribution: { from: 0, p: s.pmf.slice(0, n) } };
};

function Outputs({ sides, f }: { sides: any; f: any }) {
  const name = { home: f.home, away: f.away, total: 'Match total' };
  return (
    <div className="grid g3">
      {SIDES.map((s) => (
        <div key={s} data-side={s}>
          <h3>{name[s]}</h3>
          <div className="mu-exp">{sides[s].expected.toFixed(2)} offsides</div>
          <div className="mu-int">80% {sides[s].interval80.join('–')} · 95% {sides[s].interval95.join('–')}</div>
          <Distribution f={bars(sides[s])} side={s} unit="" />
          <table className="dense">
            <thead><tr><th>Line</th><th className="n">Over</th><th className="n">Under</th></tr></thead>
            <tbody>{sides[s].over.map((o: any) => <tr key={o.line}><td>{o.line}</td><td className="n">{pct(o.over)}</td><td className="n">{pct(o.under)}</td></tr>)}</tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

function Clubs({ m, f }: { m: any; f: any }) {
  const x = (v: number, sd: number) => <td className="n" title={`Plausible range ${(v * Math.exp(-1.28 * sd)).toFixed(2)}–${(v * Math.exp(1.28 * sd)).toFixed(2)} (80%)`}>× {v.toFixed(2)}</td>;
  return (
    <div className="table-wrap">
      <table className="dense">
        <thead><tr><th>Club</th><th className="n">Caught offside</th><th className="n">Catches opponents</th><th>Manager in the last imported match</th></tr></thead>
        <tbody>{(['home', 'away'] as const).map((s) => m.clubs[s] && (
          <tr key={s}><td><b>{f[s]}</b></td>{x(m.clubs[s].attack, m.clubs[s].attackSd)}{x(m.clubs[s].defence, m.clubs[s].defenceSd)}<td>{m.clubs[s].manager ?? '—'}</td></tr>
        ))}</tbody>
      </table>
      <p className="faint mu-note">Compared with an average club of the league (× 1.00), adjusted for the opponents each club has met. A match forecast combines one club’s first number with the other club’s second.</p>
    </div>
  );
}

function Snapshots({ rows, f, actual }: { rows: any[]; f: any; actual: any }) {
  return (
    <Panel title="Archived forecasts of this match" pad={false}>
      <div className="table-wrap"><table className="dense">
        <thead><tr><th>Model</th><th>Role then</th><th>Archived</th><th className="n">Matches learned</th><th className="n">{f.home}</th><th className="n">{f.away}</th><th className="n">Match total</th><th className="n">Total over 2.5</th></tr></thead>
        <tbody>
          {[...rows].reverse().map((r) => (
            <tr key={`${r.sha256}`}><td><b>Kairon {r.generation}</b> <span className="mono faint">{r.version}</span></td><td><Role role={r.role} /></td>
              <td>{fmtDate(r.predictedAt)}{r.preMatch !== true && <span className="prov" title="The known kickoff times disagree, so this forecast is not scored.">kickoff unclear</span>}</td><td className="n">{r.learnedMatches}</td>
              {SIDES.map((s) => <td className="n" key={s}><b>{r.sides[s].expected.toFixed(2)}</b> <span className="faint">{r.sides[s].interval80.join('–')}</span></td>)}<td className="n">{pct(r.sides.total.over.find((o: any) => o.line === 2.5).over)}</td></tr>
          ))}
          {actual && <tr className="vx-actual"><td colSpan={4}><b>Actual result</b></td>{SIDES.map((s) => <td className="n" key={s}><b>{actual[s]}</b></td>)}<td /></tr>}
        </tbody>
      </table></div>
    </Panel>
  );
}

function Forecast({ id }: { id: string }) {
  const [gen, setGen] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['kairos-forecast', id], queryFn: () => api(`/api/kairos/forecast${qs({ matchId: id })}`) });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data, f = d.fixture, m = d.models.find((x: any) => x.generation === gen) ?? d.models.find((x: any) => x.role === 'champion') ?? d.models[0];
  return (
    <>
      {d.status !== 'available' ? <Panel title={`${f.home} – ${f.away}`}><Empty>{d.status === 'unavailable' ? <><b>No forecast.</b> {d.reason}</> : d.reason}</Empty></Panel> : (
        <Panel title={`${f.home} – ${f.away}`} right={<span className="muted">{fmtDate(f.kickoff_at)}</span>}>
          <div className="vx-go" style={{ marginBottom: 12 }}>
            <div className="tabs" role="group" aria-label="Model">{d.models.map((x: any) => <button key={x.generation} className={x === m ? 'on' : ''} aria-pressed={x === m} onClick={() => setGen(x.generation)}>{modelName(x.name)}</button>)}</div>
            <Role role={m.role} />
            <span className="muted">Learned from {m.learnedMatches} matches of this league this season, up to {fmtDate(m.learnedThrough, false)}. {m.archivedAt ? `Archived ${fmtDate(m.archivedAt)}.` : `Preview: archived automatically from ${d.archiveDays} days before kickoff.`}</span>
          </div>
          {d.notImported > 0 && <div className="notice warn" style={{ marginBottom: 12 }}>{d.notImported} earlier {d.notImported === 1 ? 'match' : 'matches'} of these clubs {d.notImported === 1 ? 'is' : 'are'} not imported or not verified, so the forecast does not know {d.notImported === 1 ? 'it' : 'them'}.</div>}
          <Outputs sides={m.sides} f={f} />
          <h3 style={{ marginTop: 18 }}>What the model knows about both clubs</h3>
          <Clubs m={m} f={f} />
        </Panel>
      )}
      {d.status === 'available' && <SavePanel key={m.snapshot} market="offsides" f={f} model={modelName(m.name)} snapshot={m.snapshot} sides={m.sides} opensAt={m.archivedAt ? null : new Date(Date.parse(f.kickoff_at) - d.archiveDays * 86_400_000)} />}
      <SavedForMatch id={f.id} />
      <KairosValue key={f.id} d={d} />
      {d.archived.length > 0 && <Snapshots rows={d.archived} f={f} actual={d.actual} />}
    </>
  );
}

function About({ info }: { info: any }) {
  return (
    <Panel title="The two models" pad={false}>
      <div className="table-wrap"><table className="dense">
        <thead><tr><th>Model</th><th>Role</th><th className="n">Test matches</th><th className="n" title="Average distance between the forecast distribution and the result; lower is better">Team CRPS</th><th className="n">Total CRPS</th><th className="n">Total: in 80% / promised</th><th className="n">v team average</th><th className="n">v this season only</th></tr></thead>
        <tbody>{info.models.map((m: any) => (
          <tr key={m.modelId}><td><b>{modelName(m.name)}</b> <span className="mono faint">{m.version}</span></td><td><Role role={m.role} /></td><td className="n">{m.test.matches}</td><td className="n">{((m.test.home.crps + m.test.away.crps) / 2).toFixed(3)}</td><td className="n">{m.test.total.crps.toFixed(3)}</td>
            <td className="n">{pct(m.test.total.coverage['80'].observed)} / {pct(m.test.total.coverage['80'].promised)}</td><td className="n">{m.test.vs['team average'].pct.toFixed(1)}%</td><td className="n">{m.test.vs['current season only'].pct.toFixed(1)}%</td></tr>
        ))}</tbody>
      </table></div>
      <div className="panel-b">
        {info.models.map((m: any) => <p key={m.modelId} className="mu-note"><b>{modelName(m.name)}</b>: {modelName(m.about)}</p>)}
        <p className="faint mu-note">Tested once on matches from 3 November 2026 that neither model had seen. The last two columns compare the joint forecast error (log score); negative is better. Line-ups, injuries and the referee are not considered.</p>
      </div>
    </Panel>
  );
}

function Record({ league }: { league: string }) {
  const q = useQuery({ queryKey: ['kairos-record', league], queryFn: () => api(`/api/kairos/record${qs({ competitionId: league })}`) });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data;
  if (!d.archivedMatches) return <Panel><Empty>No forecast has been archived yet.</Empty></Panel>;
  return (
    <>
      <Panel title={`Live record: ${d.scored} of ${d.archivedMatches} archived matches have a result`} pad={!d.scored}>
        {!d.scored ? <Empty>Scores appear once an archived match has been played and imported.</Empty> : (
          <div className="table-wrap"><table className="dense">
            <thead><tr><th>Model</th><th>Role</th><th>Forecast</th><th className="n">Results</th><th className="n">CRPS</th><th className="n">NLL</th><th className="n">MAE</th><th className="n">Bias</th><th className="n">In 80% / promised</th></tr></thead>
            <tbody>{d.scores.flatMap((m: any) => SIDES.map((s) => (
              <tr key={m.name + s}><td>{s === 'home' && <b>{modelName(m.name)}</b>}</td><td>{s === 'home' && <Role role={m.role} />}</td><td>{{ home: 'Home', away: 'Away', total: 'Match total' }[s]}</td><td className="n">{m[s].n}</td>
                {['crps', 'nll', 'mae'].map((k) => <td className="n" key={k}>{m[s][k].toFixed(3)}</td>)}<td className="n">{m[s].bias > 0 ? '+' : ''}{m[s].bias.toFixed(2)}</td><td className="n">{pct(m[s].coverage[80].observed)} / {pct(m[s].coverage[80].promised)}</td></tr>
            )))}</tbody>
          </table></div>
        )}
      </Panel>
      <Panel title="Last forecast before kickoff" right={<span className="faint">expected home / away / total</span>} pad={false}>
        <div className="table-wrap"><table className="dense">
          <thead><tr><th>Kickoff</th><th>Match</th><th className="n">Kairon I</th><th className="n">Kairon II</th><th className="n">Actual</th><th className="n">Snapshots</th></tr></thead>
          <tbody>{d.matches.map((m: any) => (
            <tr key={m.id}><td>{fmtDate(m.kickoff_at)}</td><td>{m.home} – {m.away}</td>
              {['I', 'II'].map((g) => <td className="n" key={g}>{m.expected[g] ? SIDES.map((s) => m.expected[g][s].toFixed(1)).join(' / ') : '—'}</td>)}<td className="n"><b>{m.actual ? SIDES.map((s) => m.actual[s]).join(' / ') : '—'}</b></td><td className="n">{m.snapshots}</td></tr>
          ))}</tbody>
        </table></div>
      </Panel>
    </>
  );
}

export default function Kairos() {
  // League, match and view are in the address, so a forecast can be linked to and survives a reload.
  const info = useInfo(), [params, setParams] = useSearchParams(), league = params.get('league') ?? '', match = params.get('match') ?? '', asked = params.get('view'), view = asked === 'record' || asked === 'saved' ? asked : 'forecast';
  const go = (next: Record<string, string>) => setParams(Object.fromEntries(Object.entries({ tab: 'kairos', view: view === 'forecast' ? '' : view, league, match, ...next }).filter(([, v]) => v)), { replace: true });
  const fixtures = useQuery({ queryKey: ['kairos-fixtures', league], enabled: !!league, queryFn: () => api(`/api/kairos/fixtures${qs({ competitionId: league })}`) });
  if (info.isLoading) return <Loading />;
  if (info.error) return <ErrorBox error={info.error} />;
  if (!info.data.models.length) return <Panel><Empty>No Kairon model is available on this server.</Empty></Panel>;
  const list = fixtures.data?.fixtures ?? [];
  return (
    <>
      <div className="tabs"><button className={view === 'forecast' ? 'on' : ''} onClick={() => go({ view: '' })}>Forecast</button><button className={view === 'saved' ? 'on' : ''} onClick={() => go({ view: 'saved' })}>Saved</button><button className={view === 'record' ? 'on' : ''} onClick={() => go({ view: 'record' })}>Record</button></div>
      {view === 'saved' ? <Results market="offsides" /> : <><Panel>
        <div className="mu-form">
          <div className="field"><label htmlFor="ka-league">League</label>
            <select id="ka-league" value={league} onChange={(e) => go({ league: e.target.value, match: '' })}>
              <option value="">{view === 'record' ? 'All' : 'Select…'}</option>{info.data.competitions.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
          {view === 'forecast' && <div className="field"><label htmlFor="ka-match">Upcoming match</label>
            <select id="ka-match" value={match} disabled={!list.length} onChange={(e) => go({ match: e.target.value })} style={{ width: 340, maxWidth: '100%' }}>
              <option value="">{!league ? 'Select a league first' : fixtures.isLoading ? 'Loading…' : list.length ? 'Select…' : 'No upcoming matches in the calendar'}</option>
              {match && list.length > 0 && !list.some((x: any) => String(x.id) === match) && <option value={match}>Match {match}</option>}
              {list.map((x: any) => <option key={x.id} value={x.id}>{fmtDate(x.kickoff_at)} · {x.home} – {x.away}</option>)}
            </select></div>}
        </div>
        {fixtures.error && <ErrorBox error={fixtures.error} />}
      </Panel>
      {view === 'record' ? <Record league={league} /> : <>{match && <Forecast key={match} id={match} />}<About info={info.data} /></>}</>}
    </>
  );
}
