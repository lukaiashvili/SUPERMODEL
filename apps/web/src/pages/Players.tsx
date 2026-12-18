import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Empty, ErrorBox, Loading, Pager, Panel, fmtNum } from '../components/ui.tsx';
import { useFilters } from './Matches.tsx';

const POSITIONS = ['GK', 'DC', 'DL', 'DR', 'DMC', 'MC', 'ML', 'MR', 'AMC', 'AML', 'AMR', 'FW', 'FWL', 'FWR'];

export default function Players() {
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const params = Object.fromEntries(sp.entries());
  const f = useFilters();
  const q = useQuery({ queryKey: ['players', params], queryFn: () => api(`/api/players${qs(params)}`), placeholderData: keepPreviousData });
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); if (k !== 'page') n.delete('page'); setSp(n); };
  return (
    <>
      <TopBar title="Players" crumbs="Identified by WhoScored player ID — never by name" />
      <div className="page">
        <div className="filters">
          <div className="field"><label>Search</label><input placeholder="Player name" defaultValue={params.q ?? ''} onKeyDown={(e) => e.key === 'Enter' && set('q', (e.target as HTMLInputElement).value)} /></div>
          <div className="field"><label>Team</label><select value={params.teamId ?? ''} onChange={(e) => set('teamId', e.target.value)}><option value="">All</option>{(f.data?.teams ?? []).map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
          <div className="field"><label>Season</label><select value={params.seasonId ?? ''} onChange={(e) => set('seasonId', e.target.value)}><option value="">All</option>{(f.data?.seasons ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
          <div className="field"><label>Position</label><select value={params.position ?? ''} onChange={(e) => set('position', e.target.value)}><option value="">All</option>{POSITIONS.map((p) => <option key={p}>{p}</option>)}</select></div>
        </div>
        <Panel pad={false}>
          {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : !q.data.rows.length ? <Empty>No players found.</Empty> : (
            <>
              <table>
                <thead><tr><th>Player</th><th>Team</th><th>Position</th><th className="n">Apps</th><th className="n">Starts</th><th className="n">Sub apps</th><th className="n">Minutes</th><th className="n">Goals</th><th className="n">Assists</th><th className="n">Shots</th><th className="n">WhoScored ID</th></tr></thead>
                <tbody>{q.data.rows.map((p: any) => (
                  <tr key={p.id} className="clickable" onClick={() => nav(`/players/${p.id}`)}>
                    <td><b>{p.name}</b></td><td>{p.team ?? '—'}</td><td className="mono">{p.position ?? '—'}</td><td className="n">{p.apps}</td><td className="n">{p.starts}</td><td className="n">{p.sub_apps}</td>
                    <td className="n">{fmtNum(p.minutes)}</td><td className="n">{fmtNum(p.goals)}</td><td className="n">{fmtNum(p.assists)}</td><td className="n">{fmtNum(p.shots)}</td><td className="n mono faint">{p.source_id}</td>
                  </tr>
                ))}</tbody>
              </table>
              <Pager page={Number(params.page ?? 1)} pageSize={q.data.pageSize} total={q.data.total} onPage={(p) => set('page', String(p))} />
            </>
          )}
        </Panel>
      </div>
    </>
  );
}
