import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getToken, qs } from '../api.ts';
import { GROUP_NAME } from '../../../../packages/analytics/src/formations.ts';
import LineupBuilder, { emptyDraft, problems, type Draft, type Side } from './LineupBuilder.tsx';
import { Distribution } from './Matchup.tsx';
import { Experimental, JointInfo, JointNotice, JointTeams } from './VortexJoint.tsx';
import { Empty, ErrorBox, Loading, Pager, Panel, fmtDate, fmtNum } from './ui.tsx';

// As in VORTEX Team, nothing here picks or recommends a model. The team forecast that is divided among the players is a second, separate choice.
const SIDES: Side[] = ['home', 'away'];
const LINES = [0.5, 1.5, 2.5, 3.5, 4.5];
const pct = (x: number) => `${fmtNum(x * 100, 1)}%`;
const pctShort = (x: number) => `${(x * 100).toFixed(0)}%`;
const short = (id: string) => id.slice(0, 12);
const signed = (x: number, d = 2) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(d)}`;
const over = (pmf: number[], line: number) => Math.max(0, 1 - pmf.slice(0, Math.floor(line) + 1).reduce((a, b) => a + b, 0));
const STATUS: Record<string, [string, string]> = {
  waiting: ['s-pending', 'Waiting'], scored: ['s-collected', 'Result attached'], unverified: ['s-partial', 'Result not verified'], kickoff_unclear: ['s-partial', 'Not provably before kickoff'],
};
const BASIS: Record<string, [string, string]> = {
  none: ['No data', 'No appearance in the training data: only the average of the position, with a wide distribution'],
  few: ['Few starts', 'Fewer than 5 starts in the training data: pulled strongly toward the average of the position'],
};
const useModels = () => useQuery({ queryKey: ['vp-models'], queryFn: () => api('/api/vortex-player/models') });
const bars = (s: any) => { const n = s.pmf.reduce((m: number, p: number, k: number) => (p >= 1e-3 ? k : m), 0); return { interval80: s.interval80, distribution: { from: 0, p: s.pmf.slice(0, n + 1) } }; };

// ---------------------------------------------------------------- forecast tables
function Players({ side, f, line, before, actual }: { side: Side; f: any; line: number; before?: Map<number, number>; actual?: Record<string, any> | null }) {
  const [open, setOpen] = useState<number | null>(null), wide = 8 + (before ? 1 : 0) + (actual ? 1 : 0);
  return (
    <div className="table-wrap">
      <table className="dense vp-table" data-side={side}>
        <thead><tr><th>Player</th><th>Position</th><th className="n" title="Minutes he usually plays when he starts, pulled toward his position's average">Exp. min</th><th className="n">Predicted</th>
          {before && <th className="n" title="Against the forecast before your last change">Change</th>}<th className="n">80%</th><th className="n">95%</th><th className="n">Over {line}</th><th className="n">Under {line}</th>{actual && <th className="n">Actual</th>}</tr></thead>
        <tbody>{f.players.flatMap((p: any) => {
          const o = over(p.pmf, line), was = before?.get(p.playerId), a = actual?.[p.playerId];
          return [
            <tr key={p.playerId} data-player={p.playerId}>
              <td><button className="mu-toggle" aria-expanded={open === p.playerId} onClick={() => setOpen(open === p.playerId ? null : p.playerId)}>{open === p.playerId ? '▾' : '▸'} {p.name}</button>
                {BASIS[p.history] && <span className="prov" title={BASIS[p.history][1]}>{BASIS[p.history][0]}</span>}</td>
              <td>{p.position}{p.outOfPosition && <span className="prov" title={p.positionUsed ? 'The model moves his forecast half-way toward this position' : 'This model does not use the changed position'}>usually {GROUP_NAME[p.usual as keyof typeof GROUP_NAME].toLowerCase()}{p.positionUsed ? '' : ', not used'}</span>}</td>
              <td className="n">{p.minutes.toFixed(0)}</td><td className="n"><b>{p.expected.toFixed(2)}</b></td>
              {before && <td className="n">{was === undefined ? <span className="faint">new</span> : Math.abs(p.expected - was) < 0.005 ? <span className="faint">0</span> : signed(p.expected - was)}</td>}
              <td className="n">{p.interval80.join('–')}</td><td className="n">{p.interval95.join('–')}</td><td className="n">{pct(o)}</td><td className="n">{pct(1 - o)}</td>
              {actual && <td className="n">{a?.started ? a.shots === null ? 'unknown' : <b>{a.shots}</b> : <span className="faint" title="He did not start, so this forecast is not scored">did not start</span>}</td>}
            </tr>,
            open === p.playerId && <tr key={`${p.playerId}-d`} className="mu-open"><td colSpan={wide}><div className="mu-detail grid g2">
              <div><h3>Distribution of shots</h3><Distribution f={bars(p)} side={side} unit="" /></div>
              <table className="dense"><thead><tr><th>Line</th><th className="n">Over</th><th className="n">Under</th></tr></thead><tbody>{LINES.map((l) => <tr key={l}><td>{l}</td><td className="n">{pct(over(p.pmf, l))}</td><td className="n">{pct(1 - over(p.pmf, l))}</td></tr>)}
                <tr><td colSpan={3} className="faint">{p.starts} starts, {p.appearances} appearances in the training data{p.role ? ` · your note: ${p.role} (not used)` : ''}</td></tr></tbody></table>
            </div></td></tr>,
          ];
        })}</tbody>
      </table>
    </div>
  );
}

function TeamSum({ side, name, f, actual, share, joint }: { side: Side; name: string; f: any; actual?: number | null; share: boolean; joint: boolean }) {
  return (
    <div className="vp-sum" data-sum={side}>
      <h3><span className={`${side}-c`}>{name}</span></h3>
      <table className="dense"><tbody>
        <tr><td>Eleven starters</td><td className="n">{f.starters.toFixed(2)}</td></tr>
        <tr><td>All substitutes together</td><td className="n">{f.substitutes.toFixed(2)} <span className="faint">({pctShort(f.substitutes / f.total)})</span></td></tr>
        <tr><td><b>Players in total</b></td><td className="n"><b>{f.total.toFixed(2)}</b></td></tr>
        {joint ? <tr><td title="Players and team are one forecast, so they always add up">Team forecast, 80%</td><td className="n">{f.team.interval80.join('–')}</td></tr> : <>
          <tr><td>VORTEX Team forecast</td><td className="n">{f.team.expected.toFixed(2)} <span className="faint">80% {f.team.interval80.join('–')}</span></td></tr>
          <tr><td>Difference</td><td className="n">{signed(f.difference)}</td></tr></>}
        {joint && <tr><td title="Strength of this eleven divided by the usual strength of the team's elevens. Above 1.00 the team is expected to shoot more than usual.">This eleven against the usual one</td><td className="n">{f.ratio.toFixed(2)}</td></tr>}
        {share && <tr><td title="Usual share of the team's shots of this eleven and the substitutes. 1.00 is the team's normal level.">Strength of this eleven</td><td className="n">{f.strength.toFixed(2)}</td></tr>}
        {actual != null && <tr className="vx-actual"><td><b>Actual team shots</b></td><td className="n"><b>{actual}</b></td></tr>}
      </tbody></table>
    </div>
  );
}

const LinePick = ({ line, onChange }: { line: number; onChange: (n: number) => void }) => (
  <div className="field"><label htmlFor="vp-line">Line</label><select id="vp-line" value={line} onChange={(e) => onChange(Number(e.target.value))}>{[...LINES, 5.5, 6.5].map((l) => <option key={l} value={l}>{l}</option>)}</select></div>
);

export function Forecast({ f, home, away, line, before, actual, actualTeam }: { f: any; home: string; away: string; line: number; before?: Map<number, number>; actual?: any; actualTeam?: any }) {
  const name = { home, away };
  return (
    <>
      {f.joint && <JointTeams f={f} home={home} away={away} actual={actualTeam} />}
      <div className="grid g2">{SIDES.map((s) => <TeamSum key={s} side={s} name={name[s]} f={f[s]} actual={actualTeam?.[s]} share={f[s].strength !== null} joint={!!f.joint} />)}</div>
      {SIDES.map((s) => <div key={s}><h3 style={{ margin: '16px 0 6px' }}><span className={`${s}-c`}>{name[s]}</span></h3><Players side={s} f={f[s]} line={line} before={before} actual={actual} /></div>)}
    </>
  );
}

// ---------------------------------------------------------------- model choice
function RunInfo({ r }: { r: any }) {
  const t = r.test, s = t.scores;
  return (
    <div className="mu-detail">
      <p style={{ margin: 0 }}>{r.about}</p>
      <div className="grid g2">
        <div><h3>Test on {t.matches} past matches, in time order</h3>
          <table className="dense"><tbody>
            <tr><td>Starters forecast</td><td className="n">{s.n}</td></tr><tr><td>CRPS</td><td className="n">{s.crps.toFixed(4)}</td></tr><tr><td>MAE</td><td className="n">{s.mae.toFixed(3)}</td></tr><tr><td>Bias</td><td className="n">{signed(s.bias, 3)}</td></tr>
            {['80', '95'].map((l) => <tr key={l}><td>{l}% interval: inside / promised</td><td className="n">{pct(s.coverage[l].observed)} / {pct(s.coverage[l].promised)}</td></tr>)}
            <tr><td>CRPS against P1, the simple baseline</td><td className="n">{t.vs_P1 ? `${signed(t.vs_P1.crps_pct, 1)}% (95% ${t.vs_P1.ci.map((x: number) => signed(x, 1)).join(' to ')})` : 'this is P1'}</td></tr>
          </tbody></table>
          <p className="faint mu-note">The actual starting eleven was assumed known before kickoff. Lower CRPS and MAE are better.</p>
        </div>
        <div><h3>By position and league</h3>
          <table className="dense"><thead><tr><th /><th className="n">Starters</th><th className="n">CRPS</th><th className="n">MAE</th></tr></thead><tbody>
            {Object.entries(t.by_position).map(([k, v]: any) => <tr key={k}><td>{GROUP_NAME[k as keyof typeof GROUP_NAME]}</td><td className="n">{v.n}</td><td className="n">{v.crps.toFixed(3)}</td><td className="n">{v.mae.toFixed(3)}</td></tr>)}
            {Object.entries(t.by_league).map(([k, v]: any) => <tr key={`l${k}`}><td>{r.leagues[k] ?? k}</td><td className="n">{v.n}</td><td className="n">{v.crps.toFixed(3)}</td><td className="n">{v.mae.toFixed(3)}</td></tr>)}
          </tbody></table>
        </div>
      </div>
      <p className="faint mu-note">Run <span className="mono vx-id">{r.runId}</span> · {r.training.matches} matches of {r.training.seasons.join(', ')}, last one {fmtDate(r.training.trained_until)} · data <span className="mono">{short(r.training.snapshot)}</span></p>
    </div>
  );
}

function PlayerModels({ runs, joint, value, onChange }: { runs: any[]; joint: any[]; value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="table-wrap"><table className="dense vx-models">
      <thead><tr><th>Player model</th><th /><th>Version</th><th>Uses the team forecast</th><th>Trained on</th><th>Run</th></tr></thead>
      <tbody>{runs.flatMap((r) => [
        <tr key={r.runId} className={`clickable ${value === r.runId ? 'vx-on' : ''}`} onClick={() => onChange(r.runId)}>
          <td><label className="vx-pick" onClick={(e) => e.stopPropagation()}><input type="radio" name="vp-run" value={r.runId} checked={value === r.runId} onChange={() => onChange(r.runId)} /> <b>{r.model}</b> {r.name}</label></td>
          <td><button className="mu-toggle" aria-expanded={open === r.runId} onClick={(e) => { e.stopPropagation(); setOpen(open === r.runId ? null : r.runId); }}>{open === r.runId ? '▾' : '▸'} Details</button></td>
          <td className="mono">{r.version}</td><td>{r.mode === 'share' ? 'yes' : 'no, shown for comparison only'}</td><td>{r.training.matches} matches to {fmtDate(r.training.trained_until, false)}</td><td className="mono">{short(r.runId)}</td>
        </tr>,
        open === r.runId && <tr key={`${r.runId}-d`} className="mu-open"><td colSpan={6}><RunInfo r={r} /></td></tr>,
      ])}{joint.flatMap((r) => [
        <tr key={r.runId} className={`clickable ${value === r.runId ? 'vx-on' : ''}`} onClick={() => onChange(r.runId)}>
          <td><label className="vx-pick" onClick={(e) => e.stopPropagation()}><input type="radio" name="vp-run" value={r.runId} checked={value === r.runId} onChange={() => onChange(r.runId)} /> <b>{r.model}</b> {r.name}</label> <Experimental /></td>
          <td><button className="mu-toggle" aria-expanded={open === r.runId} onClick={(e) => { e.stopPropagation(); setOpen(open === r.runId ? null : r.runId); }}>{open === r.runId ? '▾' : '▸'} Details</button></td>
          <td className="mono">{r.version}</td><td>no, it forecasts the teams itself</td><td>{r.training.matches} matches to {fmtDate(r.training.trained_until, false)}</td><td className="mono">{short(r.runId)}</td>
        </tr>,
        open === r.runId && <tr key={`${r.runId}-d`} className="mu-open"><td colSpan={6}><JointInfo r={r} /></td></tr>,
      ])}</tbody>
    </table></div>
  );
}

// ---------------------------------------------------------------- new prediction
type Kind = 'TEST' | 'REAL';
const KIND: Record<Kind, string> = { TEST: 'Only trying something out. Can be deleted at any time.', REAL: 'Counts as a forecast. Can be deleted only until kickoff.' };
export const KindTag = ({ kind }: { kind: Kind }) => <span className={`vp-kind vp-${kind.toLowerCase()}`} title={KIND[kind]}>{kind}</span>;

/** Every list that a new or deleted prediction can change, on both VORTEX pages. */
const refresh = (client: ReturnType<typeof useQueryClient>) => { for (const k of ['vp-saved', 'vp-comparison', 'vortex-saved', 'vortex-comparison']) client.invalidateQueries({ queryKey: [k] }); };

/** Save always asks for the type. Neither is preselected, because it cannot be changed later. */
function SaveDialog({ match, onClose, onSave }: { match: string; onClose: () => void; onSave: (kind: Kind) => void }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => { box.current?.showModal(); }, []);
  return (
    <dialog ref={box} className="vp-dialog" aria-labelledby="vp-save-title" onClose={onClose}>
      <h2 id="vp-save-title">Save this forecast as</h2>
      <p>{match}. The type cannot be changed later.</p>
      <div className="vp-kinds">{(Object.keys(KIND) as Kind[]).map((k) => <button key={k} aria-label={`Save as ${k}`} onClick={() => onSave(k)}><KindTag kind={k} /><span>{KIND[k]}</span></button>)}</div>
      <footer><button autoFocus onClick={() => box.current?.close()}>Cancel</button></footer>
    </dialog>
  );
}
const toLineup = (d: Draft) => ({ formation: d.formation, starters: d.places.map((p, slot) => ({ playerId: p.player!.playerId, slot, position: p.position, role: p.player!.role })) });

function Predict({ models }: { models: any }) {
  const client = useQueryClient();
  const [league, setLeague] = useState(''), [match, setMatch] = useState(''), [run, setRun] = useState(''), [chosenTeam, setTeam] = useState(''), [line, setLine] = useState(1.5), [choosing, setChoosing] = useState(false);
  const [drafts, setDrafts] = useState<Record<Side, Draft>>({ home: emptyDraft(), away: emptyDraft() });
  // C5.0 forecasts the teams itself, so it is the team model as well.
  const joint = models.joint.some((r: any) => r.runId === run), team = joint ? run : chosenTeam;
  const fixtures = useQuery({ queryKey: ['vp-fixtures', league], enabled: !!league, queryFn: () => api(`/api/vortex-player/fixtures${qs({ competitionId: league })}`) });
  const fx = fixtures.data?.fixtures.find((f: any) => String(f.id) === match);
  const todo = SIDES.flatMap((s) => (problems(drafts[s]).length ? [`the ${s} line-up`] : []));
  const missing = [!fx && 'a match', ...(fx ? todo : []), !run && 'a player model', !team && 'a team model'].filter(Boolean) as string[];
  const body = missing.length ? null : { sourceMatchId: fx.id, runId: run, teamRunId: team, lineups: { home: toLineup(drafts.home), away: toLineup(drafts.away) } };
  // Every change of a line-up or model is another question to the server; a forecast on screen always belongs to what is selected above it.
  const q = useQuery({ queryKey: ['vp-forecast', body], enabled: !!body, retry: false, placeholderData: keepPreviousData, queryFn: () => api('/api/vortex-player/forecast', { method: 'POST', body }) });
  const now = body && !q.error && !q.isPlaceholderData ? q.data : null;
  const context = `${match}/${run}/${team}`, last = useRef<{ context: string; data: any; before: any }>({ context: '', data: null, before: null });
  if (now && last.current.data !== now) last.current = { context, data: now, before: last.current.context === context ? last.current.data : null };
  const prev = now ? last.current.before : null;
  const before = prev ? new Map<number, number>(SIDES.flatMap((s) => prev.forecast[s].players.map((p: any) => [p.playerId, p.expected]))) : undefined;
  const save = useMutation({
    mutationFn: (b: any) => api('/api/admin/vortex-player/predictions', { method: 'POST', admin: true, body: b }),
    onSuccess: () => refresh(client),
  });
  const key = JSON.stringify(body);
  useEffect(() => { save.reset(); setChoosing(false); }, [key]);    // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (id: string) => { setMatch(id); setDrafts({ home: emptyDraft(), away: emptyDraft() }); };
  const ids = (s: Side) => new Set(drafts[s].places.flatMap((p) => (p.player ? [p.player.playerId] : [])));
  return (
    <>
      <Panel title="1. Match">
        <div className="mu-form">
          <div className="field"><label htmlFor="vp-league">League</label><select id="vp-league" value={league} onChange={(e) => { setLeague(e.target.value); pick(''); }}>
            <option value="">Select…</option>{models.competitions.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
          <div className="field"><label htmlFor="vp-match">Upcoming match</label><select id="vp-match" value={match} disabled={!fixtures.data?.fixtures.length} onChange={(e) => pick(e.target.value)} style={{ width: 340, maxWidth: '100%' }}>
            <option value="">{!league ? 'Select a league first' : fixtures.isLoading ? 'Loading…' : fixtures.data?.fixtures.length ? 'Select…' : 'No upcoming matches in the calendar'}</option>
            {(fixtures.data?.fixtures ?? []).map((x: any) => <option key={x.id} value={x.id}>{fmtDate(x.kickoff_at)} · {x.home} – {x.away}</option>)}</select></div>
        </div>
        {fixtures.error && <ErrorBox error={fixtures.error} />}
      </Panel>
      <Panel title="2. Line-ups" right={<span className="faint">Another match starts with empty line-ups</span>}>
        {!fx ? <Empty>Select a match to build both line-ups.</Empty> : <div className="vp-two">{SIDES.map((s) => (
          <LineupBuilder key={`${fx.id}-${s}`} side={s} teamId={fx[`${s}_id`]} team={fx[s]} draft={drafts[s]} taken={ids(s === 'home' ? 'away' : 'home')} onChange={(d) => setDrafts((x) => ({ ...x, [s]: d }))} />
        ))}</div>}
      </Panel>
      <Panel title="3. Models" right={<span className="faint">Listed by code, not by quality</span>} pad={false}>
        <PlayerModels runs={models.runs} joint={models.joint} value={run} onChange={setRun} />
        {joint ? <div className="vp-team"><JointNotice /></div> : <div className="vp-team"><div className="field"><label htmlFor="vp-team">Team forecast to divide among the players (VORTEX Team)</label>
          <select id="vp-team" value={team} onChange={(e) => setTeam(e.target.value)}><option value="">Select…</option>{models.teamRuns.map((r: any) => <option key={r.runId} value={r.runId}>{r.model} {r.name} · {r.version} · {short(r.runId)}</option>)}</select></div></div>}
      </Panel>
      <Panel title="4. Prediction" right={<LinePick line={line} onChange={setLine} />}>
        <div className="vx-go">
          <button className="primary" disabled={!now || save.isPending || !getToken()} onClick={() => setChoosing(true)}>{save.isPending ? 'Saving…' : 'Save…'}</button>
          <span className="muted">{missing.length ? `Select ${missing.join(', ')}.` : !getToken() ? <>The forecast below is not saved. Saving needs the admin token. Enter it in <Link className="link" to="/settings">Settings</Link>.</>
            : 'The forecast follows every change above and is not stored. Save asks for TEST or REAL and stores it with both line-ups; neither can be changed afterwards.'}</span>
        </div>
        {choosing && now && <SaveDialog match={`${fx.home} – ${fx.away}`} onClose={() => setChoosing(false)} onSave={(kind) => { setChoosing(false); save.mutate({ ...body, kind }); }} />}
        {save.error && <div style={{ marginTop: 12 }}><ErrorBox error={save.error} /></div>}
        {save.data && <div className="notice" style={{ marginTop: 12 }}>{save.data.created ? `Saved as ${save.data.prediction.kind} prediction ${save.data.id} on ${fmtDate(save.data.prediction.predictedAt)}.` : `This exact prediction was already saved as ${save.data.prediction.kind} number ${save.data.id}. Nothing new was stored.${save.variables?.kind !== save.data.prediction.kind ? ` To save it as ${save.variables?.kind}, delete that one first.` : ''}`}</div>}
        {body && q.error && <div style={{ marginTop: 12 }}><ErrorBox error={q.error} /></div>}
        {body && !q.error && !now && <Loading />}
        {now && (
          <div style={{ marginTop: 14 }}>
            {prev && <div className="notice" style={{ marginBottom: 14 }} data-change>After your last change: {SIDES.map((s) => `${fx[s]} ${prev.forecast[s].total.toFixed(2)} → ${now.forecast[s].total.toFixed(2)}`).join(' · ')} shots.</div>}
            <Forecast f={now.forecast} home={fx.home} away={fx.away} line={line} before={before} />
            <p className="faint mu-note">Model output: predicted shots, intervals, probabilities. Estimated from past starts: expected minutes and the substitutes' share. Not available and not considered: confirmed line-ups, injuries, fitness, tactical roles, penalty and set-piece takers. Shots on target are not forecast.</p>
          </div>
        )}
      </Panel>
    </>
  );
}

// ---------------------------------------------------------------- saved
/** Asks before one saved prediction is deleted. It stays open on an error, so a refusal is never mistaken for a deletion. */
function DeleteDialog({ p, onClose, onDeleted }: { p: any; onClose: () => void; onDeleted: (id: number) => void }) {
  const box = useRef<HTMLDialogElement>(null), client = useQueryClient();
  const del = useMutation({
    mutationFn: () => api(`/api/admin/vortex-player/predictions/${p.id}`, { method: 'DELETE', admin: true }),
    onSuccess: () => onDeleted(p.id),
    onSettled: () => refresh(client),
  });
  useEffect(() => { box.current?.showModal(); }, []);
  return (
    <dialog ref={box} className="vp-dialog" aria-labelledby="vp-delete-title" onClose={onClose} onCancel={(e) => { if (del.isPending) e.preventDefault(); }}>
      <h2 id="vp-delete-title">Delete prediction {p.id}?</h2>
      <p>Only this prediction is deleted, from the database. This cannot be undone. Its number, type and the time are kept in the deletion log.</p>
      <table className="dense"><tbody>
        <tr><td>Type</td><td><KindTag kind={p.kind} /></td></tr><tr><td>Match</td><td><b>{p.home} – {p.away}</b></td></tr><tr><td>Kickoff</td><td>{fmtDate(p.kickoffAt)}</td></tr>
        <tr><td>Models</td><td>{p.model.model} {p.model.name}{p.model.runId !== p.teamModel.runId && ` + ${p.teamModel.model} ${p.teamModel.name}`}</td></tr><tr><td>Saved</td><td>{fmtDate(p.predictedAt)}</td></tr>
      </tbody></table>
      {p.status === 'scored' && <p>Its result is known, so deleting it also changes the {p.kind} scores in Compare models.</p>}
      {del.error && <ErrorBox error={del.error} />}
      <footer><button autoFocus disabled={del.isPending} onClick={() => box.current?.close()}>Cancel</button>
        <button className="vp-danger" disabled={del.isPending} onClick={() => del.mutate()}>{del.isPending ? 'Deleting…' : 'Delete prediction'}</button></footer>
    </dialog>
  );
}

const LeagueFilter = ({ models, value, onChange }: { models: any; value: string; onChange: (v: string) => void }) => (
  <div className="field"><label htmlFor="vp-filter">League</label><select id="vp-filter" value={value} onChange={(e) => onChange(e.target.value)}><option value="">All</option>{models.competitions.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
);

function Saved({ models }: { models: any }) {
  const [league, setLeague] = useState(''), [page, setPage] = useState(1), [open, setOpen] = useState<number | null>(null), [line, setLine] = useState(1.5);
  const [asking, setAsking] = useState<any>(null), [deleted, setDeleted] = useState<number | null>(null), admin = !!getToken();
  const q = useQuery({ queryKey: ['vp-saved', league, page], queryFn: () => api(`/api/vortex-player/predictions${qs({ competitionId: league, page })}`) });
  // Deleting the only row of the last page leaves that page empty: go back one page.
  const empty = q.data?.predictions.length === 0;
  useEffect(() => { if (empty && page > 1) setPage(page - 1); }, [empty, page]);
  return (
    <>
      <div className="filters"><LeagueFilter models={models} value={league} onChange={(v) => { setLeague(v); setPage(1); }} /><LinePick line={line} onChange={setLine} /></div>
      {asking && <DeleteDialog key={asking.id} p={asking} onClose={() => setAsking(null)} onDeleted={(id) => { setAsking(null); setDeleted(id); if (open === id) setOpen(null); }} />}
      {deleted !== null && <div className="notice" role="status">Prediction {deleted} was deleted.</div>}
      {!admin && <div className="notice">Deleting needs the admin token. Enter it in <Link className="link" to="/settings">Settings</Link>.</div>}
      {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : !q.data.predictions.length ? <Panel><Empty>No saved player predictions yet.</Empty></Panel> : (
        <Panel pad={false}>
          <div className="table-wrap"><table className="dense">
            <thead><tr><th>No.</th><th>Type</th><th>Kickoff</th><th>Match</th><th>Formations</th><th>Player model</th><th>Team model</th><th>Saved</th><th className="n">Players in total</th><th className="n">Team forecast</th><th className="n">Actual</th><th>Status</th><th /><th /></tr></thead>
            <tbody>{q.data.predictions.flatMap((p: any) => [
              <tr key={p.id} data-prediction={p.id}><td>{p.id}</td><td><KindTag kind={p.kind} /></td><td>{fmtDate(p.kickoffAt)}</td><td>{p.home} – {p.away}</td><td>{p.lineups.home.formation} / {p.lineups.away.formation}</td>
                <td title={p.model.runId}><b>{p.model.model}</b> {p.model.name}{!p.model.available && <span className="prov">retired</span>}{p.forecast.joint && <> <Experimental /></>}</td><td title={p.teamModel.runId}>{p.forecast.joint ? <span className="faint">the same model</span> : <><b>{p.teamModel.model}</b> {p.teamModel.name}</>}</td><td>{fmtDate(p.predictedAt)}</td>
                <td className="n">{SIDES.map((s) => p.forecast[s].total.toFixed(1)).join(' / ')}</td><td className="n">{SIDES.map((s) => p.forecast[s].team.expected.toFixed(1)).join(' / ')}</td><td className="n">{p.actualTeam ? SIDES.map((s) => p.actualTeam[s]).join(' / ') : '—'}</td>
                <td><span className={`chip ${STATUS[p.status][0]}`}>{STATUS[p.status][1]}</span></td>
                <td><button className="mu-toggle" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>{open === p.id ? '▾' : '▸'} Players</button></td>
                <td><button className="vp-delete" aria-label={`Delete prediction ${p.id}`} disabled={!admin || !p.deletable} title={!p.deletable ? 'Protected: a REAL prediction whose match has started' : admin ? undefined : 'Needs the admin token'} onClick={() => { setDeleted(null); setAsking(p); }}>Delete</button></td></tr>,
              open === p.id && <tr key={`${p.id}-d`} className="mu-open"><td colSpan={14}><div className="mu-detail">
                <p className="vx-by" style={{ margin: 0 }}><span className="mono">{p.model.version}</span> run <span className="mono">{short(p.model.runId)}</span> · <span className="mono">{p.teamModel.version}</span> run <span className="mono">{short(p.teamModel.runId)}</span> · line-ups <span className="mono">{short(p.lineupsSha256)}</span></p>
                <Forecast f={p.forecast} home={p.home} away={p.away} line={line} actual={p.actual} actualTeam={p.actualTeam} /></div></td></tr>,
            ])}</tbody>
          </table></div>
          <Pager page={q.data.page} pageSize={q.data.pageSize} total={q.data.total} onPage={setPage} />
        </Panel>
      )}
    </>
  );
}

// ---------------------------------------------------------------- comparison
function Compare({ models }: { models: any }) {
  const [league, setLeague] = useState(''), [picked, setPicked] = useState<string[]>([]), [kind, setKind] = useState<Kind>('REAL');
  const q = useQuery({ queryKey: ['vp-comparison', kind, league, picked], placeholderData: keepPreviousData, queryFn: () => api(`/api/vortex-player/comparison${qs({ pairs: [...picked].sort().join(','), competitionId: league, kind })}`) });
  if (q.error) return <ErrorBox error={q.error} />;
  // While the other type loads, the numbers of the first one are not shown under its name.
  if (q.isLoading || q.data.kind !== kind) return <Loading />;
  const d = q.data, label = (p: any) => p.model.runId === p.teamModel.runId ? `${p.model.model} ${p.model.name} (experimental)` : `${p.model.model} + ${p.teamModel.model}`, of = (k: string) => d.pairs.find((p: any) => p.key === k);
  const scores = d.pairs.flatMap((p: any) => d.scores.filter((s: any) => s.key === p.key && s.players));
  return (
    <>
      <div className="filters"><div className="field"><label>Predictions</label><div className="tabs" role="group" aria-label="Type of predictions">{(['REAL', 'TEST'] as const).map((k) => <button key={k} className={kind === k ? 'on' : ''} aria-pressed={kind === k} onClick={() => { setKind(k); setPicked([]); }}>{k}</button>)}</div></div>
        <LeagueFilter models={models} value={league} onChange={setLeague} /></div>
      <div className={`notice ${kind === 'TEST' ? 'warn' : ''}`} data-mode={kind}><KindTag kind={kind} /> {kind === 'REAL' ? 'Only REAL predictions are compared. TEST ones are left out.' : 'Test mode: only TEST predictions are compared. They say nothing about the REAL ones.'}</div>
      <Panel title={`Saved ${kind} predictions by model`} right={<span className="faint">Listed by code, not by quality</span>} pad={false}>
        {!d.pairs.length ? <Empty>No saved {kind} predictions yet.</Empty> : <div className="table-wrap"><table className="dense">
          <thead><tr><th>Compare</th><th>Player model</th><th>Team model</th><th className="n">Saved matches</th><th className="n">With result</th></tr></thead>
          <tbody>{d.pairs.map((p: any) => <tr key={p.key}><td><label className="vx-pick"><input type="checkbox" checked={picked.includes(p.key)} onChange={() => setPicked((x) => (x.includes(p.key) ? x.filter((k) => k !== p.key) : [...x, p.key]))} /> <b>{label(p)}</b></label></td>
            <td className="mono">{p.model.version} · {short(p.model.runId)}</td><td className="mono">{p.teamModel.version} · {short(p.teamModel.runId)}</td><td className="n">{p.matches}</td><td className="n">{p.scored}</td></tr>)}</tbody>
        </table></div>}
      </Panel>
      {!picked.length ? <Panel><Empty>Select the models to compare.</Empty></Panel> : !d.commonPlayers ? <Panel><Empty>There is no finished match with a verified result in which all selected models forecast the same starters.</Empty></Panel> : (
        <Panel title={`Shots per starter, ${kind} predictions`} pad={false}>
          <div className="notice" style={{ margin: 12 }}>Based on <b>{d.commonPlayers}</b> starters in <b>{d.commonMatches}</b> {d.commonMatches === 1 ? 'match' : 'matches'} that every selected model forecast before kickoff. Selected players who did not start are left out.
            {d.commonMatches < 100 && ' With this few matches the differences are mostly chance.'} The page does not choose a model.</div>
          <div className="table-wrap"><table className="dense">
            <thead><tr><th>Models</th><th className="n">Starters</th>{['CRPS', 'NLL', 'MAE', 'RMSE', 'Bias', '80% in / prom.', '95% in / prom.'].map((h) => <th className="n" key={h}>{h}</th>)}</tr></thead>
            <tbody>{scores.map(({ key, players: s }: any) => <tr key={key}><td><b>{label(of(key))}</b></td><td className="n">{s.n}</td>{['crps', 'nll', 'mae', 'rmse'].map((k) => <td className="n" key={k}>{s[k].toFixed(3)}</td>)}<td className="n">{signed(s.bias)}</td>
              {[80, 95].map((l) => <td className="n" key={l}>{pct(s.coverage[l].observed)} / {pct(s.coverage[l].promised)}</td>)}</tr>)}</tbody>
          </table></div>
        </Panel>
      )}
    </>
  );
}

/** VORTEX Team with C5.0: the line-ups it needs, its forecast and saving. Without both line-ups there is no forecast. */
export function JointTeamPredict({ fx, run }: { fx: any; run: any }) {
  const client = useQueryClient(), [drafts, setDrafts] = useState<Record<Side, Draft>>({ home: emptyDraft(), away: emptyDraft() }), [choosing, setChoosing] = useState(false), [line, setLine] = useState(1.5);
  const todo = SIDES.filter((s) => problems(drafts[s]).length), ids = (s: Side) => new Set(drafts[s].places.flatMap((p) => (p.player ? [p.player.playerId] : [])));
  const body = todo.length ? null : { sourceMatchId: fx.id, runId: run.runId, teamRunId: run.runId, lineups: { home: toLineup(drafts.home), away: toLineup(drafts.away) } };
  const q = useQuery({ queryKey: ['vp-forecast', body], enabled: !!body, retry: false, queryFn: () => api('/api/vortex-player/forecast', { method: 'POST', body }) }), now = body && !q.error ? q.data : null;
  const save = useMutation({ mutationFn: (b: any) => api('/api/admin/vortex-player/predictions', { method: 'POST', admin: true, body: b }), onSuccess: () => refresh(client) }), key = JSON.stringify(body);
  useEffect(() => { save.reset(); setChoosing(false); }, [key]);    // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <Panel title="3. Line-ups" right={<span className="faint">Both are required by C5.0 Joint</span>}>
        <div className="vp-two">{SIDES.map((s) => <LineupBuilder key={s} side={s} teamId={fx[`${s}_id`]} team={fx[s]} draft={drafts[s]} taken={ids(s === 'home' ? 'away' : 'home')} onChange={(d) => setDrafts((x) => ({ ...x, [s]: d }))} />)}</div>
      </Panel>
      <Panel title="4. Prediction" right={<LinePick line={line} onChange={setLine} />}>
        <div className="vx-go">
          <button className="primary" disabled={!now || save.isPending || !getToken()} onClick={() => setChoosing(true)}>{save.isPending ? 'Saving…' : 'Save…'}</button>
          <span className="muted">{todo.length ? `Complete ${todo.map((s) => `the ${s} line-up`).join(' and ')}. Without both there is no forecast.` : !getToken() ? <>The forecast below is not saved. Saving needs the admin token. Enter it in <Link className="link" to="/settings">Settings</Link>.</>
            : 'Save asks for TEST or REAL and stores the forecast with both line-ups; neither can be changed afterwards.'}</span>
        </div>
        {choosing && now && <SaveDialog match={`${fx.home} – ${fx.away}`} onClose={() => setChoosing(false)} onSave={(kind) => { setChoosing(false); save.mutate({ ...body, kind }); }} />}
        {save.error && <div style={{ marginTop: 12 }}><ErrorBox error={save.error} /></div>}
        {save.data && <div className="notice" style={{ marginTop: 12 }}>{save.data.created ? `Saved as ${save.data.prediction.kind} prediction ${save.data.id}. It is listed here and under Shots, Players.` : `This exact prediction was already saved as ${save.data.prediction.kind} number ${save.data.id}. Nothing new was stored.`}</div>}
        {body && q.error && <div style={{ marginTop: 12 }}><ErrorBox error={q.error} /></div>}
        {body && !q.error && !now && <Loading />}
        {now && <div style={{ marginTop: 14 }}><Forecast f={now.forecast} home={fx.home} away={fx.away} line={line} /></div>}
      </Panel>
    </>
  );
}

const VIEWS = { predict: 'New prediction', saved: 'Saved predictions', compare: 'Compare models' } as const;

export default function VortexPlayer() {
  const [view, setView] = useState<keyof typeof VIEWS>('predict'), q = useModels();
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data.runs.length) return <Panel><Empty>No trained VORTEX Player model is available on this server.</Empty></Panel>;
  const leagues = Object.fromEntries(q.data.competitions.map((c: any) => [c.id, c.name])), models = { ...q.data, runs: q.data.runs.map((r: any) => ({ ...r, leagues })) };
  return (
    <>
      <div className="notice">VORTEX Player forecasts the total shots of each starter in the two line-ups you build. You choose the models; there is no default and no recommended one. C5.0 Joint is one model for teams and players and needs no second choice. All models are preliminary and trained on 2026/27 only.</div>
      <div className="tabs">{(Object.keys(VIEWS) as (keyof typeof VIEWS)[]).map((k) => <button key={k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>{VIEWS[k]}</button>)}</div>
      {/* Kept while another view is open, so that a half-built line-up is not lost. */}
      <div className="vp-keep" hidden={view !== 'predict'}><Predict models={models} /></div>
      {view === 'saved' && <Saved models={models} />}
      {view === 'compare' && <Compare models={models} />}
    </>
  );
}
