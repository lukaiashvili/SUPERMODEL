import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Empty, ErrorBox, Loading, Panel, Status, fmtDate } from '../components/ui.tsx';

const INTEGRITY: [string, string][] = [
  ['duplicate_matches', 'Duplicate matches'], ['duplicate_players', 'Duplicate players (same source ID)'], ['duplicate_events', 'Duplicate events'],
  ['matches_without_lineups', 'Imported matches without lineups'], ['matches_without_team_stats', 'Imported matches without team statistics'],
  ['finished_without_events', 'Finished matches without events'], ['played_without_stats', 'Players who played but have no statistics'],
  ['events_without_player', 'Player events with unknown player'], ['imported_without_raw', 'Imported matches without raw payload'],
];

export default function DataQuality() {
  const q = useQuery({ queryKey: ['quality'], queryFn: () => api('/api/quality') });
  if (q.isLoading) return <><TopBar title="Data Quality" /><Loading /></>;
  if (q.error) return <><TopBar title="Data Quality" /><ErrorBox error={q.error} /></>;
  const d = q.data;
  const checks = [...new Set(d.byCheck.map((r: any) => r.check_key))] as string[];
  const cell = (k: string, s: string) => d.byCheck.find((r: any) => r.check_key === k && r.status === s)?.n ?? 0;
  const ms = Object.fromEntries(d.matches.map((r: any) => [r.import_status, r.n]));
  return (
    <>
      <TopBar title="Data Quality" crumbs="Validation of what was actually stored" />
      <div className="page">
        <div className="legend">
          <span><Status s="collected" /> data was found in the source and stored</span>
          <span><Status s="unavailable" /> the source does not provide it</span>
          <span><Status s="failed" /> the source had it, but it was not stored correctly</span>
          <span><Status s="not_processed" /> not imported yet</span>
        </div>
        <p className="muted" style={{ margin: '0 0 14px' }}>
          Completeness of a match = checks collected ÷ (checks collected + checks failed). Data the source does not provide (unavailable) is left out,
          so it never counts as an extraction failure; anything the source had but was not stored is a failed check and lowers it.
          The <span className="mono">source_fidelity</span> check compares every stored event, player, lineup field and statistic with the raw source payload.
        </p>
        <div className="kpis">
          {['imported', 'partial', 'failed', 'pending'].map((s) => <div className="kpi" key={s}><div className="l"><Status s={s} /></div><div className="v">{ms[s] ?? 0}</div><div className="s">matches</div></div>)}
        </div>
        <div className="grid g2">
          <Panel title="Checks by status (all matches)" pad={false}>
            {!checks.length ? <Empty>No validation has run yet.</Empty> : (
              <table className="dense">
                <thead><tr><th>Check</th><th className="n">Collected</th><th className="n">Unavailable</th><th className="n">Failed</th><th className="n">Not processed</th></tr></thead>
                <tbody>{checks.map((k) => <tr key={k}><td className="mono">{k}</td>
                  <td className="n" style={{ color: cell(k, 'collected') ? 'var(--ok)' : undefined }}>{cell(k, 'collected')}</td>
                  <td className="n muted">{cell(k, 'unavailable')}</td>
                  <td className="n" style={{ color: cell(k, 'failed') ? 'var(--bad)' : undefined }}>{cell(k, 'failed')}</td>
                  <td className="n">{cell(k, 'not_processed')}</td></tr>)}</tbody>
              </table>
            )}
          </Panel>
          <Panel title="Integrity probes (expected 0)" pad={false}>
            <table className="dense"><tbody>{INTEGRITY.map(([k, l]) => (
              <tr key={k}><td>{l}</td><td className="n" style={{ color: d.integrity[k] ? 'var(--bad)' : 'var(--ok)', fontWeight: 600 }}>{d.integrity[k]}</td></tr>
            ))}</tbody></table>
          </Panel>
        </div>
        <Panel title={`Issues and unavailable data (${d.issues.length})`} pad={false}>
          {!d.issues.length ? <Empty>No issues recorded.</Empty> : (
            <table className="dense">
              <thead><tr><th>Match</th><th>Date</th><th>Check</th><th>Status</th><th>Detail</th></tr></thead>
              <tbody>{d.issues.map((i: any, n: number) => <tr key={n}><td><Link className="link" to={`/matches/${i.match_id}`}>{i.home_team} v {i.away_team}</Link> <span className="faint mono">#{i.source_id}</span></td><td>{fmtDate(i.kickoff_at, false)}</td><td className="mono">{i.check_key}</td><td><Status s={i.status} /></td><td style={{ whiteSpace: 'normal' }}>{i.message}</td></tr>)}</tbody>
            </table>
          )}
        </Panel>
        <div className="grid g2">
          <Panel title={`Not yet processed (${d.notProcessed.length})`} pad={false}>
            {!d.notProcessed.length ? <Empty>No known fixtures are waiting. (The season fixture list has not been captured yet.)</Empty> : (
              <table className="dense"><tbody>{d.notProcessed.map((m: any) => <tr key={m.id}><td>{fmtDate(m.kickoff_at)}</td><td>{m.home_team} v {m.away_team}</td><td className="mono">{m.source_id}</td></tr>)}</tbody></table>
            )}
          </Panel>
          <Panel title={`Failed import jobs (${d.failedJobs.length})`} pad={false}>
            {!d.failedJobs.length ? <Empty>No failed jobs.</Empty> : (
              <table className="dense"><tbody>{d.failedJobs.map((j: any) => <tr key={j.id}><td>#{j.id}</td><td className="mono">{j.source_match_id}</td><td>{fmtDate(j.finished_at)}</td><td style={{ whiteSpace: 'normal', color: 'var(--bad)' }}>{j.error}</td></tr>)}</tbody></table>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
