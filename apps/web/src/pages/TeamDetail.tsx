import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { ErrorBox, Loading, Panel, fmtNum, Empty } from '../components/ui.tsx';
import { MatchTable } from './Dashboard.tsx';
import { useFilters } from './Matches.tsx';

export default function TeamDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const [seasonId, setSeasonId] = useState('');
  const [filter, setFilter] = useState('');
  const f = useFilters();
  const q = useQuery({ queryKey: ['team', id, seasonId], queryFn: () => api(`/api/teams/${id}${qs({ seasonId })}`) });
  if (q.isLoading) return <><TopBar title="Team" /><Loading /></>;
  if (q.error) return <><TopBar title="Team" /><ErrorBox error={q.error} /></>;
  const d = q.data;
  const cell = (o: any) => (o ? <span title={`n=${o.n}, total=${fmtNum(o.total)}, min=${fmtNum(o.min)}, max=${fmtNum(o.max)}`}>{fmtNum(o.avg)}</span> : <span className="faint">—</span>);
  const stats = d.stats.filter((s: any) => !filter || s.label.toLowerCase().includes(filter.toLowerCase()));
  return (
    <>
      <TopBar title={d.team.name} crumbs={<><Link to="/teams">Teams</Link> / WhoScored ID {d.team.source_id}</>}
        right={<select value={seasonId} onChange={(e) => setSeasonId(e.target.value)}><option value="">All seasons</option>{(f.data?.seasons ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>} />
      <div className="page">
        <div className="kpis">
          <div className="kpi"><div className="l">Matches</div><div className="v">{d.history.filter((h: any) => h.home_score !== null).length}</div></div>
          <div className="kpi"><div className="l">Recent form</div><div className="v" style={{ fontSize: 14, paddingTop: 6 }}>{d.form.length ? d.form.map((r: any) => <Link key={r.matchId} to={`/matches/${r.matchId}`} className={`form-badge form-${r.result}`} title={r.score}>{r.result}</Link>) : '—'}</div></div>
          <div className="kpi"><div className="l">Players used</div><div className="v">{d.squad.filter((p: any) => p.apps > 0).length}</div></div>
        </div>
        <Panel title="Statistics per match — for and against, home / away" right={<input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />} pad={false}>
          {!stats.length ? <Empty>No statistics yet.</Empty> : (
            <div className="table-wrap" style={{ maxHeight: 560 }}>
              <table className="dense">
                <thead><tr><th>Statistic (average per match)</th><th className="n">For · home</th><th className="n">For · away</th><th className="n">Against · home</th><th className="n">Against · away</th></tr></thead>
                <tbody>{stats.map((s: any) => <tr key={s.key}><td>{s.label}</td><td className="n">{cell(s.for_home)}</td><td className="n">{cell(s.for_away)}</td><td className="n">{cell(s.against_home)}</td><td className="n">{cell(s.against_away)}</td></tr>)}</tbody>
              </table>
            </div>
          )}
        </Panel>
        <div className="grid g2">
          <Panel title="Match history" pad={false}><MatchTable rows={d.history} onOpen={(mid) => nav(`/matches/${mid}`)} /></Panel>
          <Panel title="Squad usage" pad={false}>
            <table className="dense">
              <thead><tr><th>Player</th><th>Pos</th><th className="n">Apps</th><th className="n">Starts</th><th className="n">Minutes</th></tr></thead>
              <tbody>{d.squad.map((p: any) => <tr key={p.id}><td><Link className="link" to={`/players/${p.id}`}>{p.name}</Link></td><td className="mono">{p.position ?? '—'}</td><td className="n">{p.apps}</td><td className="n">{p.starts}</td><td className="n">{fmtNum(p.minutes)}</td></tr>)}</tbody>
            </table>
          </Panel>
        </div>
      </div>
    </>
  );
}
