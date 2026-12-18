import { useState } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Empty, ErrorBox, Loading, Panel, fmtDate, fmtNum } from '../components/ui.tsx';
import { useFilters } from './Matches.tsx';

export default function Statistics() {
  const [p, setP] = useState<Record<string, string>>({ scope: 'team', statKey: 'shotsTotal', venue: 'all', starter: 'all' });
  const f = useFilters();
  const keys = useQuery({ queryKey: ['statkeys', p.scope], queryFn: () => api(`/api/stats/keys?scope=${p.scope}`) });
  const q = useQuery({ queryKey: ['stats', p], queryFn: () => api(`/api/stats${qs(p)}`), placeholderData: keepPreviousData });
  const set = (k: string, v: string) => setP((o) => ({ ...o, [k]: v }));
  const fd = f.data ?? { competitions: [], seasons: [], teams: [] };
  const maxCount = q.data ? Math.max(1, ...q.data.distribution.map((x: any) => x.count)) : 1;
  return (
    <>
      <TopBar title="Statistics" crumbs="Flexible analysis over every stored statistic" right={<a href={`/api/stats${qs({ ...p, format: 'csv' })}`}><button>Export CSV</button></a>} />
      <div className="page">
        <div className="filters">
          <div className="field"><label>Scope</label><select value={p.scope} onChange={(e) => setP({ ...p, scope: e.target.value, statKey: 'shotsTotal' })}><option value="team">Teams</option><option value="player">Players</option></select></div>
          <div className="field"><label>Statistic</label><select value={p.statKey} onChange={(e) => set('statKey', e.target.value)}>{(keys.data?.rows ?? []).map((k: any) => <option key={k.stat_key} value={k.stat_key}>{k.label}{k.category === 'derived' ? ' (events)' : ''}</option>)}</select></div>
          <div className="field"><label>Competition</label><select value={p.competitionId ?? ''} onChange={(e) => set('competitionId', e.target.value)}><option value="">All</option>{fd.competitions.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
          <div className="field"><label>Season</label><select value={p.seasonId ?? ''} onChange={(e) => set('seasonId', e.target.value)}><option value="">All</option>{fd.seasons.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
          <div className="field"><label>Team</label><select value={p.teamId ?? ''} onChange={(e) => set('teamId', e.target.value)}><option value="">All</option>{fd.teams.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
          <div className="field"><label>Venue</label><select value={p.venue} onChange={(e) => set('venue', e.target.value)}><option value="all">Home + away</option><option value="home">Home</option><option value="away">Away</option></select></div>
          {p.scope === 'player' && <>
            <div className="field"><label>Starting status</label><select value={p.starter} onChange={(e) => set('starter', e.target.value)}><option value="all">All</option><option value="starter">Starters</option><option value="sub">Substitutes</option></select></div>
            <div className="field"><label>Position</label><input style={{ width: 80 }} placeholder="e.g. DC" value={p.position ?? ''} onChange={(e) => set('position', e.target.value.toUpperCase())} /></div>
            <div className="field"><label>Min. minutes</label><input style={{ width: 80 }} type="number" value={p.minMinutes ?? ''} onChange={(e) => set('minMinutes', e.target.value)} /></div>
          </>}
          <div className="field"><label>From</label><input type="date" value={p.dateFrom ?? ''} onChange={(e) => set('dateFrom', e.target.value)} /></div>
          <div className="field"><label>To</label><input type="date" value={p.dateTo ?? ''} onChange={(e) => set('dateTo', e.target.value)} /></div>
        </div>
        {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : q.data.observations === 0 ? <Panel><Empty>No observations for this selection.</Empty></Panel> : (
          <>
            <div className="kpis">
              <div className="kpi"><div className="l">Observations</div><div className="v">{q.data.observations}</div></div>
              <div className="kpi"><div className="l">Mean</div><div className="v">{fmtNum(q.data.overall.mean)}</div></div>
              <div className="kpi"><div className="l">Variance</div><div className="v">{fmtNum(q.data.overall.variance)}</div></div>
              <div className="kpi"><div className="l">Dispersion (var/mean)</div><div className="v">{fmtNum(q.data.overall.dispersion)}</div><div className="s">&gt;1 suggests over-dispersion (Negative Binomial)</div></div>
            </div>
            <div className="grid g2">
              <Panel title={`Distribution — ${q.data.label}`}>
                <div className="spark">{q.data.distribution.map((b: any) => <i key={b.value} title={`${b.value}: ${b.count}`} style={{ height: `${(b.count / maxCount) * 100}%` }} />)}</div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }} className="faint mono"><span>{q.data.distribution[0]?.value}</span><span>{q.data.distribution.at(-1)?.value}</span></div>
              </Panel>
              <Panel title="Ranking (by mean)" pad={false}>
                <div className="table-wrap" style={{ maxHeight: 300 }}>
                  <table className="dense">
                    <thead><tr><th>{p.scope === 'team' ? 'Team' : 'Player'}</th><th className="n">n</th><th className="n">Total</th><th className="n">Mean</th><th className="n">SD</th><th className="n">Min</th><th className="n">Max</th></tr></thead>
                    <tbody>{q.data.summary.map((s: any) => <tr key={s.entityId}><td><Link className="link" to={`/${p.scope === 'team' ? 'teams' : 'players'}/${s.entityId}`}>{s.entity}</Link></td><td className="n">{s.n}</td><td className="n">{fmtNum(s.total)}</td><td className="n">{fmtNum(s.mean)}</td><td className="n">{fmtNum(s.sd)}</td><td className="n">{fmtNum(s.min)}</td><td className="n">{fmtNum(s.max)}</td></tr>)}</tbody>
                  </table>
                </div>
              </Panel>
            </div>
            <Panel title="Per-match observations (trend, first 500)" pad={false}>
              <div className="table-wrap" style={{ maxHeight: 420 }}>
                <table className="dense">
                  <thead><tr><th>Date</th><th>{p.scope === 'team' ? 'Team' : 'Player'}</th>{p.scope === 'team' ? <th>Opponent</th> : <><th>Team</th><th>Pos</th><th>Start</th><th className="n">Min</th></>}<th>Venue</th><th className="n">Value</th></tr></thead>
                  <tbody>{q.data.rows.map((r: any, i: number) => (
                    <tr key={i}><td><Link className="link" to={`/matches/${r.match_id}`}>{fmtDate(r.kickoff_at, false)}</Link></td><td>{r.entity}</td>
                      {p.scope === 'team' ? <td>{r.opponent}</td> : <><td>{r.team}</td><td className="mono">{r.position}</td><td>{r.is_starter ? 'XI' : 'sub'}</td><td className="n">{fmtNum(r.minutes_played)}</td></>}
                      <td>{r.is_home ? 'home' : 'away'}</td><td className="n">{fmtNum(r.value)}</td></tr>
                  ))}</tbody>
                </table>
              </div>
            </Panel>
          </>
        )}
      </div>
    </>
  );
}
