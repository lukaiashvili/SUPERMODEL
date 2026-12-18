import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Completeness, Empty, ErrorBox, Kpi, Loading, Panel, Score, Status, ago, fmtDate, fmtNum } from '../components/ui.tsx';

export default function Dashboard() {
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api('/api/dashboard'), refetchInterval: 30_000 });
  const nav = useNavigate();
  if (q.isLoading) return <><TopBar title="Dashboard" /><Loading /></>;
  if (q.error) return <><TopBar title="Dashboard" /><ErrorBox error={q.error} /></>;
  const d = q.data;
  const t = d.totals;
  const audit = Object.fromEntries(d.auditSummary.map((r: any) => [r.status, r.n]));
  return (
    <>
      <TopBar title="Dashboard" crumbs="Overview of the collected database — every figure is a live database count" />
      <div className="page">
        <div className="kpis">
          <Kpi label="Imported matches" value={fmtNum(t.imported_matches)} sub={`${fmtNum(t.known_matches)} matches known`} />
          <Kpi label="Teams" value={fmtNum(t.teams)} />
          <Kpi label="Players" value={fmtNum(t.players)} />
          <Kpi label="Player performances" value={fmtNum(t.player_performances)} sub={`${fmtNum(t.player_stat_values)} stat values`} />
          <Kpi label="Match events" value={fmtNum(t.events)} />
          <Kpi label="Shot events" value={fmtNum(t.shots)} />
          <Kpi label="Data completeness" value={t.avg_completeness === null ? '—' : `${fmtNum(t.avg_completeness, 1)}%`} sub="avg. of collected / (collected + failed) checks" />
          <Kpi label="Last successful import" value={<span style={{ fontSize: 15 }}>{ago(t.last_successful_import)}</span>} sub={fmtDate(t.last_successful_import)} />
          <Kpi label="Failed imports" value={<span style={{ color: t.failed_matches + t.failed_jobs ? 'var(--bad)' : undefined }}>{fmtNum(t.failed_matches)}</span>} sub={`${fmtNum(t.failed_jobs)} failed jobs · ${fmtNum(t.active_jobs)} active`} />
        </div>

        <div className="grid g2">
          <Panel title="Season import progress" pad={false}>
            {d.seasons.length === 0 ? <Empty>No season has been imported yet.</Empty> : (
              <table>
                <thead><tr><th>Competition</th><th>Season</th><th className="n">Expected</th><th className="n">Imported</th><th className="n">Incomplete</th><th className="n">Failed</th><th className="n">Pending</th><th>Progress</th></tr></thead>
                <tbody>
                  {d.seasons.map((s: any) => {
                    const denom = s.expected_matches ?? s.known;
                    const pct = denom ? ((s.imported + s.partial) / denom) * 100 : 0;
                    return (
                      <tr key={s.id}>
                        <td>{s.competition}</td><td>{s.name}</td>
                        <td className="n">{s.expected_matches ?? <span className="faint" title="Season fixture list not yet discovered">unknown</span>}</td>
                        <td className="n">{s.imported}</td><td className="n">{s.partial}</td><td className="n">{s.failed}</td><td className="n">{s.pending}</td>
                        <td style={{ width: 160 }}><div className="bar"><span style={{ width: `${pct}%` }} /></div><span className="faint" style={{ fontSize: 11 }}>{fmtNum(pct, 1)}% of {denom || '—'}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Panel>
          <Panel title="Data quality checks" right={<Link className="link" to="/quality">Open report →</Link>}>
            <div className="grid g4">
              {(['collected', 'unavailable', 'failed', 'not_processed'] as const).map((s) => (
                <div key={s}><Status s={s} /><div className="kpi" style={{ border: 0, padding: '8px 0 0' }}><div className="v">{fmtNum(audit[s] ?? 0)}</div></div></div>
              ))}
            </div>
          </Panel>
        </div>

        <Panel title="Recent matches" right={<Link className="link" to="/matches">All matches →</Link>} pad={false}>
          {d.recent.length === 0 ? <Empty>No matches imported yet. Use <Link className="link" to="/import">Data Import</Link> to capture the first match.</Empty> : (
            <MatchTable rows={d.recent} onOpen={(id) => nav(`/matches/${id}`)} />
          )}
        </Panel>
        <Panel title="Upcoming matches" pad={false}>
          {d.upcoming.length === 0 ? <Empty>No upcoming fixtures stored. Fixtures appear here once the season fixture list has been captured from the source.</Empty> : <MatchTable rows={d.upcoming} onOpen={(id) => nav(`/matches/${id}`)} />}
        </Panel>
      </div>
    </>
  );
}

export function MatchTable({ rows, onOpen }: { rows: any[]; onOpen: (id: number) => void }) {
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>Date</th><th>Competition</th><th>Season</th><th>Round</th><th style={{ textAlign: 'right' }}>Home</th><th style={{ textAlign: 'center' }}>Score</th><th>Away</th><th>Status</th><th>Import</th><th>Completeness</th></tr></thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.id} className="clickable" onClick={() => onOpen(m.id)}>
              <td>{fmtDate(m.kickoff_at)}</td>
              <td>{m.competition ?? <span className="faint">—</span>}</td>
              <td>{m.season ?? <span className="faint">—</span>}</td>
              <td>{m.round ?? <span className="faint">—</span>}</td>
              <td style={{ textAlign: 'right' }} className="home-c">{m.home_team}</td>
              <td style={{ textAlign: 'center' }}><Score h={m.home_score} a={m.away_score} /></td>
              <td className="away-c">{m.away_team}</td>
              <td className="muted">{m.status ?? '—'}</td>
              <td><Status s={m.import_status} /></td>
              <td><Completeness v={m.completeness} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
