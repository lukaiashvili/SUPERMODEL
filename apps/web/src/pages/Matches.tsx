import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Empty, ErrorBox, Loading, Pager, Panel } from '../components/ui.tsx';
import { MatchTable } from './Dashboard.tsx';

export function useFilters() {
  return useQuery({ queryKey: ['filters'], queryFn: () => api('/api/filters') });
}

export default function Matches() {
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const params = Object.fromEntries(sp.entries());
  const page = Number(params.page ?? 1);
  const f = useFilters();
  const q = useQuery({ queryKey: ['matches', params], queryFn: () => api(`/api/matches${qs({ ...params, pageSize: 50 })}`), placeholderData: keepPreviousData });
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); if (k !== 'page') n.delete('page'); setSp(n); };
  const sel = (k: string, label: string, opts: { v: string | number; l: string }[]) => (
    <div className="field"><label>{label}</label>
      <select value={params[k] ?? ''} onChange={(e) => set(k, e.target.value)}>
        <option value="">All</option>{opts.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
      </select>
    </div>
  );
  const fd = f.data ?? { competitions: [], seasons: [], teams: [], rounds: [] };
  return (
    <>
      <TopBar title="Matches" crumbs="Searchable match database" />
      <div className="page">
        <div className="filters">
          <div className="field"><label>Search</label><input placeholder="Team or WhoScored ID" defaultValue={params.q ?? ''} onKeyDown={(e) => e.key === 'Enter' && set('q', (e.target as HTMLInputElement).value)} /></div>
          {sel('competitionId', 'Competition', fd.competitions.map((c: any) => ({ v: c.id, l: c.name })))}
          {sel('seasonId', 'Season', fd.seasons.map((s: any) => ({ v: s.id, l: s.name })))}
          {sel('round', 'Round', fd.rounds.map((r: string) => ({ v: r, l: r })))}
          {sel('homeTeamId', 'Home team', fd.teams.map((t: any) => ({ v: t.id, l: t.name })))}
          {sel('awayTeamId', 'Away team', fd.teams.map((t: any) => ({ v: t.id, l: t.name })))}
          {sel('status', 'Match status', ['finished', 'live', 'scheduled', 'postponed'].map((s) => ({ v: s, l: s })))}
          {sel('importStatus', 'Import', ['imported', 'partial', 'failed', 'pending'].map((s) => ({ v: s, l: s })))}
          <div className="field"><label>From</label><input type="date" value={params.dateFrom ?? ''} onChange={(e) => set('dateFrom', e.target.value)} /></div>
          <div className="field"><label>To</label><input type="date" value={params.dateTo ?? ''} onChange={(e) => set('dateTo', e.target.value)} /></div>
          <div className="field"><label>Sort</label>
            <select value={params.sort ?? ''} onChange={(e) => set('sort', e.target.value)}>
              <option value="">Newest first</option><option value="kickoff_desc">Newest first</option><option value="kickoff_asc">Oldest first</option>
            </select>
          </div>
          {sp.size > 0 && <button onClick={() => setSp(new URLSearchParams())}>Reset</button>}
        </div>
        <Panel pad={false}>
          {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : q.data.rows.length === 0 ? <Empty>No matches match these filters.</Empty> : (
            <>
              <MatchTable rows={q.data.rows} onOpen={(id) => nav(`/matches/${id}`)} />
              <Pager page={page} pageSize={q.data.pageSize} total={q.data.total} onPage={(p) => set('page', String(p))} />
            </>
          )}
        </Panel>
      </div>
    </>
  );
}
