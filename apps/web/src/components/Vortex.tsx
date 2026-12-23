import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getToken, qs } from '../api.ts';
import { Distribution } from './Matchup.tsx';
import { Experimental, JointInfo, JointNotice } from './VortexJoint.tsx';
import { JointTeamPredict, KindTag } from './VortexPlayer.tsx';
import { Empty, ErrorBox, Loading, Pager, Panel, fmtDate, fmtNum } from './ui.tsx';

// Nothing here picks, ranks or recommends a model: runs are listed by code, none is preselected, and no score is highlighted as best.
type Side = 'home' | 'away' | 'total';
const SIDES: Side[] = ['home', 'away', 'total'];
const pct = (x: number) => `${fmtNum(x * 100, 1)}%`;
const short = (id: string) => id.slice(0, 12);
const STATUS: Record<string, [string, string]> = {
  waiting: ['s-pending', 'Waiting'],
  scored: ['s-collected', 'Result attached'],
  unverified: ['s-partial', 'Result not verified'],
  kickoff_unclear: ['s-partial', 'Not provably before kickoff'],
};
const ROLE: Record<string, string> = { baseline: 'Baseline', challenger: 'Challenger', research: 'Research' };

const useModels = () => useQuery({ queryKey: ['vortex-models'], queryFn: () => api('/api/vortex/models') });

function RunInfo({ r }: { r: any }) {
  const t = r.test;
  return (
    <div className="mu-detail">
      <p style={{ margin: 0 }}>{r.about}</p>
      <div className="grid g2">
        <div>
          <h3>Training</h3>
          <table className="dense"><tbody>
            <tr><td>Run ID</td><td className="mono vx-id">{r.runId}</td></tr>
            <tr><td>Data snapshot</td><td className="mono vx-id">{r.training.snapshot}</td></tr>
            <tr><td>Seasons</td><td>{r.training.seasons.join(', ')}</td></tr>
            <tr><td>Matches</td><td>{r.training.competitions.map((c: any) => `${c.name} ${c.matches}`).join(' · ')}</td></tr>
            <tr><td>Last match seen</td><td>{fmtDate(r.training.trainedUntil)}</td></tr>
            <tr><td>Trained</td><td>{fmtDate(r.createdAt)}</td></tr>
          </tbody></table>
        </div>
        <div>
          <h3>Test before release ({t.matches} past matches)</h3>
          <table className="dense">
            <thead><tr><th>Forecast</th><th className="n">CRPS</th><th className="n">NLL</th><th className="n">MAE</th><th className="n">RMSE</th><th className="n">80% in / prom.</th></tr></thead>
            <tbody>{(['team', 'total'] as const).map((k) => (
              <tr key={k}><td>{k === 'team' ? 'Team' : 'Match total'}</td><td className="n">{t[k].crps.toFixed(3)}</td><td className="n">{t[k].nll.toFixed(3)}</td><td className="n">{t[k].mae.toFixed(3)}</td>
                <td className="n">{t[k].rmse.toFixed(3)}</td><td className="n">{pct(t[k].coverage['80'].observed)} / {pct(t[k].coverage['80'].promised)}</td></tr>
            ))}</tbody>
          </table>
          <p className="faint mu-note">Measured on earlier fits of the same recipe, in time order. No model was proven better than the baseline B2 in this test.</p>
        </div>
      </div>
    </div>
  );
}

function ModelPicker({ runs, joint, value, onChange }: { runs: any[]; joint: any[]; value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="table-wrap">
      <table className="dense vx-models">
        <thead><tr><th>Model</th><th /><th>Version</th><th>Model type</th><th>Research role</th><th>Trained on</th><th>Run</th></tr></thead>
        <tbody>
          {runs.flatMap((r) => [
            <tr key={r.runId} className={`clickable ${value === r.runId ? 'vx-on' : ''}`} onClick={() => onChange(r.runId)}>
              <td><label className="vx-pick" onClick={(e) => e.stopPropagation()}><input type="radio" name="vortex-run" value={r.runId} checked={value === r.runId} onChange={() => onChange(r.runId)} /> <b>{r.model}</b> {r.name}</label></td>
              <td><button className="mu-toggle" aria-expanded={open === r.runId} aria-label={`Details of ${r.model}`} onClick={(e) => { e.stopPropagation(); setOpen(open === r.runId ? null : r.runId); }}>{open === r.runId ? '▾' : '▸'} Details</button></td>
              <td className="mono">{r.version}</td><td>{r.type}</td><td>{ROLE[r.role] ?? r.role}</td>
              <td>{r.training.matches} matches to {fmtDate(r.training.trainedUntil, false)}</td><td className="mono">{short(r.runId)}</td>
            </tr>,
            open === r.runId && <tr key={`${r.runId}-d`} className="mu-open"><td colSpan={7}><RunInfo r={r} /></td></tr>,
          ])}
          {joint.flatMap((r) => [
            <tr key={r.runId} className={`clickable ${value === r.runId ? 'vx-on' : ''}`} onClick={() => onChange(r.runId)}>
              <td><label className="vx-pick" onClick={(e) => e.stopPropagation()}><input type="radio" name="vortex-run" value={r.runId} checked={value === r.runId} onChange={() => onChange(r.runId)} /> <b>{r.model}</b> {r.name}</label> <Experimental /></td>
              <td><button className="mu-toggle" aria-expanded={open === r.runId} aria-label={`Details of ${r.model}`} onClick={(e) => { e.stopPropagation(); setOpen(open === r.runId ? null : r.runId); }}>{open === r.runId ? '▾' : '▸'} Details</button></td>
              <td className="mono">{r.version}</td><td>Joint model, needs both line-ups</td><td>Experimental</td>
              <td>{r.training.matches} matches to {fmtDate(r.training.trained_until, false)}</td><td className="mono">{short(r.runId)}</td>
            </tr>,
            open === r.runId && <tr key={`${r.runId}-d`} className="mu-open"><td colSpan={7}><JointInfo r={r} /></td></tr>,
          ])}
        </tbody>
      </table>
    </div>
  );
}

/** The bars of the shared chart, without the long tail of values that practically never happen. */
const bars = (s: any) => {
  const seen = s.pmf.map((p: number, k: number) => (p >= 5e-4 ? k : -1)).filter((k: number) => k >= 0);
  const from = seen[0] ?? 0;
  return { interval80: s.interval80, distribution: { from, p: s.pmf.slice(from, (seen[seen.length - 1] ?? 0) + 1) } };
};

function Prediction({ p, f }: { p: any; f: any }) {
  const name = { home: f.home, away: f.away, total: 'Match total' };
  return (
    <>
      <p className="vx-by">Generated by <b>{p.model} {p.name}</b> <span className="muted">({p.type})</span> · <span className="mono">{p.version}</span> · run <span className="mono">{short(p.runId)}</span> · saved {fmtDate(p.predictedAt)}</p>
      <div className="grid g3">
        {SIDES.map((s) => (
          <div key={s}>
            <h3>{name[s]}</h3>
            <div className="mu-exp">{p.sides[s].expected.toFixed(1)} shots</div>
            <div className="mu-int">80% {p.sides[s].interval80.join('–')} · 95% {p.sides[s].interval95.join('–')}</div>
            <Distribution f={bars(p.sides[s])} side={s} unit="" />
          </div>
        ))}
      </div>
    </>
  );
}

function PredictionRows({ f }: { f: any }) {
  const [open, setOpen] = useState<string | null>(null), id = (p: any) => (p.joint ? `joint-${p.joint.id}` : p.runId);
  const cell = (p: any, s: Side) => (
    <td className="n" key={s}><b>{p.sides[s].expected.toFixed(1)}</b> <span className="faint">{p.sides[s].interval80.join('–')}</span></td>
  );
  return (
    <div className="table-wrap">
      <table className="dense">
        <thead><tr><th>Model</th><th>Version</th><th>Run</th><th>Saved</th><th className="n">{f.home}</th><th className="n">{f.away}</th><th className="n">Match total</th><th>Status</th><th /></tr></thead>
        <tbody>
          {f.predictions.flatMap((p: any) => [
            <tr key={id(p)}>
              <td><b>{p.model}</b> {p.name}{p.joint && <> <Experimental /> <KindTag kind={p.joint.kind} /> <span className="faint" title="Number of the prediction under Shots, Players, where its players are">no. {p.joint.id}</span></>}{!p.available && <span className="prov" title="This run is no longer offered for new predictions. Its saved predictions stay.">retired</span>}</td>
              <td className="mono">{p.version}</td><td className="mono">{short(p.runId)}</td><td>{fmtDate(p.predictedAt)}</td>
              {SIDES.map((s) => cell(p, s))}
              <td><span className={`chip ${STATUS[p.status][0]}`}>{STATUS[p.status][1]}</span></td>
              <td><button className="mu-toggle" aria-expanded={open === id(p)} onClick={() => setOpen(open === id(p) ? null : id(p))}>{open === id(p) ? '▾' : '▸'} Chart</button></td>
            </tr>,
            open === id(p) && <tr key={`${id(p)}-d`} className="mu-open"><td colSpan={9}><div className="mu-detail"><Prediction p={p} f={f} /></div></td></tr>,
          ])}
          {f.actual && <tr className="vx-actual"><td colSpan={4}><b>Actual result</b></td>{SIDES.map((s) => <td className="n" key={s}><b>{f.actual[s]}</b></td>)}<td colSpan={2} /></tr>}
        </tbody>
      </table>
    </div>
  );
}

function Predict() {
  const models = useModels(), client = useQueryClient();
  const [league, setLeague] = useState(''), [match, setMatch] = useState(''), [run, setRun] = useState('');
  const fixtures = useQuery({ queryKey: ['vortex-fixtures', league], enabled: !!league, queryFn: () => api(`/api/vortex/fixtures${qs({ competitionId: league })}`) });
  const saved = useQuery({ queryKey: ['vortex-saved', 'match', match], enabled: !!match, queryFn: () => api(`/api/vortex/predictions${qs({ matchId: match })}`) });
  const make = useMutation({
    mutationFn: (q: { sourceMatchId: number; runId: string }) => api('/api/admin/vortex/predictions', { method: 'POST', admin: true, body: q }),
    onSuccess: () => { client.invalidateQueries({ queryKey: ['vortex-saved'] }); client.invalidateQueries({ queryKey: ['vortex-comparison'] }); },
  });
  if (models.isLoading) return <Loading />;
  if (models.error) return <ErrorBox error={models.error} />;
  const runs = models.data.runs as any[];
  if (!runs.length) return <Panel><Empty>No trained VORTEX model is available on this server.</Empty></Panel>;
  // A new selection drops the previous answer, so a forecast on screen always belongs to the match and model selected above it.
  const change = (set: (v: string) => void) => (v: string) => { set(v); make.reset(); };
  const chosen = runs.find((r) => r.runId === run), f = saved.data?.fixtures[0], made = make.data, joint = models.data.joint.find((r: any) => r.runId === run), fx = fixtures.data?.fixtures.find((x: any) => String(x.id) === match);
  const missing = [!match && 'a match', !run && 'a model'].filter(Boolean).join(' and ');
  return (
    <>
      <Panel title="1. Match">
        <div className="mu-form">
          <div className="field"><label htmlFor="vx-league">League</label>
            <select id="vx-league" value={league} onChange={(e) => { change(setLeague)(e.target.value); setMatch(''); }}>
              <option value="">Select…</option>{models.data.competitions.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
          <div className="field"><label htmlFor="vx-match">Upcoming match</label>
            <select id="vx-match" value={match} disabled={!fixtures.data?.fixtures.length} onChange={(e) => change(setMatch)(e.target.value)} style={{ width: 340, maxWidth: '100%' }}>
              <option value="">{!league ? 'Select a league first' : fixtures.isLoading ? 'Loading…' : fixtures.data?.fixtures.length ? 'Select…' : 'No upcoming matches in the calendar'}</option>
              {(fixtures.data?.fixtures ?? []).map((x: any) => <option key={x.id} value={x.id}>{fmtDate(x.kickoff_at)} · {x.home} – {x.away}</option>)}
            </select></div>
        </div>
        {fixtures.error && <ErrorBox error={fixtures.error} />}
      </Panel>
      <Panel title="2. Model" right={<span className="faint">Listed by code, not by quality</span>} pad={false}><ModelPicker runs={runs} joint={models.data.joint} value={run} onChange={change(setRun)} /></Panel>
      {joint && <JointNotice />}
      {joint && (fx ? <JointTeamPredict key={fx.id} fx={fx} run={joint} /> : <Panel title="3. Line-ups"><Empty>Select a match to build both line-ups.</Empty></Panel>)}
      {!joint && <Panel title="3. Prediction">
        <div className="vx-go">
          <button className="primary" disabled={!match || !run || make.isPending || !getToken()} onClick={() => make.mutate({ sourceMatchId: Number(match), runId: run })}>
            {make.isPending ? 'Generating…' : chosen ? `Generate and save with ${chosen.model}` : 'Generate and save'}
          </button>
          <span className="muted">{!getToken() ? <>Saving predictions needs the admin token. Enter it in <Link className="link" to="/settings">Settings</Link>.</>
            : missing ? `Select ${missing}.` : 'The prediction is stored before kickoff and cannot be changed afterwards.'}</span>
        </div>
        {make.error && <div style={{ marginTop: 12 }}><ErrorBox error={make.error} /></div>}
        {made && (
          <div style={{ marginTop: 14 }}>
            {!made.created && <div className="notice">This model had already predicted this match. The saved prediction is shown; nothing new was stored.</div>}
            <Prediction p={made.fixture.predictions.find((p: any) => p.runId === made.runId)} f={made.fixture} />
          </div>
        )}
      </Panel>}
      {f && <Panel title={`Saved for this match: ${f.home} – ${f.away}`} pad={false}><PredictionRows f={f} /></Panel>}
    </>
  );
}

const LeagueFilter = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => {
  const models = useModels();
  return (
    <div className="field"><label htmlFor="vx-filter">League</label>
      <select id="vx-filter" value={value} onChange={(e) => onChange(e.target.value)}><option value="">All</option>{(models.data?.competitions ?? []).map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
  );
};

function Saved() {
  const [league, setLeague] = useState(''), [page, setPage] = useState(1);
  const q = useQuery({ queryKey: ['vortex-saved', league, page], queryFn: () => api(`/api/vortex/predictions${qs({ competitionId: league, page })}`) });
  return (
    <>
      <div className="filters"><LeagueFilter value={league} onChange={(v) => { setLeague(v); setPage(1); }} /></div>
      {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : !q.data.fixtures.length ? <Panel><Empty>No saved predictions yet.</Empty></Panel> : (
        <>
          {q.data.fixtures.map((f: any) => <Panel key={f.id} title={`${f.home} – ${f.away}`} right={<span className="muted">{fmtDate(f.kickoff_at)}</span>} pad={false}><PredictionRows f={f} /></Panel>)}
          <Pager page={q.data.page} pageSize={q.data.pageSize} total={q.data.total} onPage={setPage} />
        </>
      )}
    </>
  );
}

function Scores({ title, rows, of }: { title: string; rows: any[]; of: (id: string) => any }) {
  return (
    <Panel title={title} pad={false}>
      <div className="table-wrap">
        <table className="dense">
          <thead><tr><th>Model</th><th>Run</th><th className="n">Results</th><th className="n">CRPS</th><th className="n">NLL</th><th className="n">MAE</th><th className="n">RMSE</th><th className="n">Bias</th>
            {[50, 80, 95].map((l) => <th className="n" key={l} title={`Share of results inside the ${l}% interval / share the forecasts promised`}>{l}% in / prom.</th>)}<th className="n" title="Share of results in each fifth of the forecast distribution, lowest to highest. A calibrated model has 20% in each.">Fifths</th></tr></thead>
          <tbody>{rows.map(({ runId, s }) => (
            <tr key={runId}><td><b>{of(runId).model}</b> {of(runId).name}</td><td className="mono">{short(runId)}</td><td className="n">{s.n}</td>
              {['crps', 'nll', 'mae', 'rmse'].map((k) => <td className="n" key={k}>{s[k].toFixed(3)}</td>)}<td className="n">{s.bias > 0 ? '+' : ''}{s.bias.toFixed(2)}</td>
              {[50, 80, 95].map((l) => <td className="n" key={l}>{pct(s.coverage[l].observed)} / {pct(s.coverage[l].promised)}</td>)}
              <td className="n">{s.pit.map((x: number) => Math.round(x * 100)).join(' · ')}</td></tr>
          ))}</tbody>
        </table>
      </div>
    </Panel>
  );
}

function Compare() {
  const [league, setLeague] = useState(''), [picked, setPicked] = useState<string[]>([]);
  const q = useQuery({ queryKey: ['vortex-comparison', league, picked], placeholderData: (old: any) => old, queryFn: () => api(`/api/vortex/comparison${qs({ runs: [...picked].sort().join(','), competitionId: league })}`) });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data, of = (id: string) => d.runs.find((r: any) => r.runId === id) ?? { model: '?', name: short(id) };
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const order = d.runs.map((r: any) => r.runId), scores = [...d.scores].sort((a: any, b: any) => order.indexOf(a.runId) - order.indexOf(b.runId));
  return (
    <>
      <div className="filters"><LeagueFilter value={league} onChange={setLeague} /></div>
      <Panel title="Models with saved predictions" right={<span className="faint">Listed by code, not by quality</span>} pad={false}>
        {!d.runs.length ? <Empty>No saved predictions yet.</Empty> : (
          <div className="table-wrap"><table className="dense">
            <thead><tr><th>Compare</th><th>Version</th><th>Model type</th><th>Run</th><th className="n">Saved matches</th><th className="n">With result</th></tr></thead>
            <tbody>{d.runs.map((r: any) => (
              <tr key={r.runId}><td><label className="vx-pick"><input type="checkbox" checked={picked.includes(r.runId)} onChange={() => toggle(r.runId)} /> <b>{r.model}</b> {r.name}</label></td>
                <td className="mono">{r.version}</td><td>{r.type}</td><td className="mono">{short(r.runId)}</td><td className="n">{r.saved}</td><td className="n">{r.scored}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Panel>
      {d.runs.some((r: any) => r.type.startsWith('Joint')) && <div className="notice">Of C5.0 Joint (experimental) only REAL predictions count here, and of several line-ups for a match the last one saved.</div>}
      {!picked.length ? <Panel><Empty>Select the models to compare.</Empty></Panel> : !d.commonMatches ? <Panel><Empty>There is no finished match with a verified result that all selected models predicted.</Empty></Panel> : (
        <>
          <div className="notice">
            Based on <b>{d.commonMatches}</b> {d.commonMatches === 1 ? 'match' : 'matches'} that every selected model predicted before kickoff. Lower CRPS, NLL, MAE and RMSE mean smaller errors; coverage should be close to what was promised.
            {d.commonMatches < 100 && <> With this few matches the differences are mostly chance.</>} The page does not choose a model.
          </div>
          <Scores title="Team shots" rows={scores.map((s: any) => ({ runId: s.runId, s: s.team }))} of={of} />
          <Scores title="Match total" rows={scores.map((s: any) => ({ runId: s.runId, s: s.total }))} of={of} />
          <Panel title="Match by match" right={<span className="faint">Expected shots, home / away / total</span>} pad={false}>
            <div className="table-wrap"><table className="dense">
              <thead><tr><th>Kickoff</th><th>Match</th><th className="n">Actual</th>{scores.map((s: any) => <th className="n" key={s.runId} title={`${of(s.runId).version}, run ${short(s.runId)}`}>{of(s.runId).model} · {s.runId.slice(0, 6)}</th>)}</tr></thead>
              <tbody>{d.matches.map((m: any) => (
                <tr key={m.id}><td>{fmtDate(m.kickoff_at)}</td><td>{m.home} – {m.away}</td><td className="n"><b>{SIDES.map((s) => m.actual[s]).join(' / ')}</b></td>
                  {scores.map((s: any) => <td className="n" key={s.runId}>{SIDES.map((x) => m.expected[s.runId]?.[x].toFixed(1) ?? '—').join(' / ')}</td>)}</tr>
              ))}</tbody>
            </table></div>
          </Panel>
        </>
      )}
    </>
  );
}

const VIEWS = { predict: ['New prediction', Predict], saved: ['Saved predictions', Saved], compare: ['Compare models', Compare] } as const;

export default function Vortex() {
  const [view, setView] = useState<keyof typeof VIEWS>('predict');
  const View = VIEWS[view][1];
  return (
    <>
      <div className="notice">VORTEX Team forecasts total shots of each team and of the match. You choose the model; there is no default and no recommended one. All models are preliminary: injuries and referee are not considered, and only C5.0 Joint, which is experimental, uses line-ups.</div>
      <div className="tabs">{(Object.keys(VIEWS) as (keyof typeof VIEWS)[]).map((k) => <button key={k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>{VIEWS[k][0]}</button>)}</div>
      <View />
    </>
  );
}
