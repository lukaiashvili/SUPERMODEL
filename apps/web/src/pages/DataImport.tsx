import { Fragment, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, getToken, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Empty, ErrorBox, Kpi, Loading, Pager, Panel, Status, fmtDate, fmtNum } from '../components/ui.tsx';

export default function DataImport() {
  const token = getToken();
  const qc = useQueryClient();
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<number | null>(null);
  const [matchId, setMatchId] = useState('');
  const jobs = useQuery({ queryKey: ['jobs', status, page], enabled: !!token, refetchInterval: 10_000, queryFn: () => api(`/api/admin/jobs${qs({ status, page })}`, { admin: true }) });
  const retry = useMutation({ mutationFn: (id: number) => api(`/api/admin/jobs/${id}/retry`, { method: 'POST', admin: true }), onSettled: () => qc.invalidateQueries() });
  const newToken = useMutation({ mutationFn: () => api('/api/admin/capture-tokens', { method: 'POST', admin: true, body: { label: 'bookmarklet', ttlMinutes: 240 } }) });
  const reprocess = useMutation({ mutationFn: (sid: string) => api(`/api/admin/matches/${sid}/reprocess`, { method: 'POST', admin: true }), onSettled: () => qc.invalidateQueries() });

  if (!token) return <><TopBar title="Data Import" /><div className="page"><div className="notice warn">Import management is protected. Enter the admin token on the <Link className="link" to="/settings">Settings</Link> page.</div></div></>;
  const origin = location.origin;
  // The bookmarklet carries a short-lived, ingest-only capture token, never the admin token.
  const capToken: string | undefined = newToken.data?.token;
  const bookmarklet = capToken ? `javascript:(()=>{window.__FA_ENDPOINT='${origin}/api/capture/ingest';window.__FA_TOKEN=${JSON.stringify(capToken)};var s=document.createElement('script');s.src='${origin}/capture.js?'+Date.now();document.body.appendChild(s);})()` : '';
  const r = jobs.data?.report;
  return (
    <>
      <TopBar title="Data Import" crumbs="WhoScored import jobs — raw payloads are preserved for every capture" />
      <div className="page">
        {r && (
          <div className="kpis">
            <Kpi label="Expected (season)" value={r.expected ?? '—'} sub={r.expected === null ? 'fixture list not captured yet' : undefined} />
            <Kpi label="Imported" value={r.imported} />
            <Kpi label="Incomplete" value={r.incomplete} />
            <Kpi label="Failed" value={r.failed} />
            <Kpi label="Awaiting import" value={r.awaiting} />
            <Kpi label="Avg completeness" value={r.avg_completeness === null ? '—' : `${fmtNum(r.avg_completeness, 1)}%`} />
          </div>
        )}
        <div className="grid g2">
          <Panel title="How matches are captured">
            <p style={{ marginTop: 0 }}>WhoScored blocks automated server requests (Cloudflare). Matches are therefore captured from a normal browser tab where the match page is already open: the capture reads the page's own <span className="mono">matchCentreData</span> and sends it here. Nothing is bypassed — if a “Verify you are human” check appears, a person completes it.</p>
            <ol style={{ paddingLeft: 18, margin: 0 }}>
              <li>{!capToken ? <button className="primary" disabled={newToken.isPending} onClick={() => newToken.mutate()}>{newToken.isPending ? 'Creating…' : 'Create a capture token (valid 4 h, ingest only)'}</button>
                : <>Drag this button to your bookmarks bar: <a href={bookmarklet} className="chip s-collected" onClick={(e) => e.preventDefault()}>⇪ Capture to Football Analytics</a> <span className="muted">(expires {fmtDate(newToken.data.expires_at)}; make a new one after that)</span></>}</li>
              <li>Open a WhoScored match page (…/matches/&lt;id&gt;/live/…).</li>
              <li>Click the bookmark. A box at the bottom-right of the page shows the import result.</li>
            </ol>
          </Panel>
          <Panel title="Re-process a stored match">
            <p style={{ marginTop: 0 }} className="muted">Rebuilds every normalized table for the match from its latest stored raw payload — no new request to the source.</p>
            <div className="filters">
              <div className="field"><label>WhoScored match ID</label><input value={matchId} onChange={(e) => setMatchId(e.target.value.replace(/\D/g, ''))} placeholder="1983546" /></div>
              <button className="primary" disabled={!matchId || reprocess.isPending} onClick={() => reprocess.mutate(matchId)}>{reprocess.isPending ? 'Processing…' : 'Re-process'}</button>
            </div>
            {reprocess.data && <p>Job #{reprocess.data.jobId}: <Status s={reprocess.data.status} /> {reprocess.data.completeness !== undefined && `completeness ${reprocess.data.completeness}%`}</p>}
            {reprocess.error && <ErrorBox error={reprocess.error} />}
          </Panel>
        </div>
        <Panel title="Import jobs" right={<select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}><option value="">All statuses</option>{['queued', 'running', 'succeeded', 'partial', 'failed'].map((s) => <option key={s}>{s}</option>)}</select>} pad={false}>
          {jobs.isLoading ? <Loading /> : jobs.error ? <ErrorBox error={jobs.error} /> : !jobs.data.rows.length ? <Empty>No import jobs yet.</Empty> : (
            <>
              <table className="dense">
                <thead><tr><th className="n">Job</th><th>Type</th><th>Match ID</th><th>Match</th><th>Status</th><th className="n">Attempts</th><th>Started</th><th>Finished</th><th>Records</th><th>Error</th><th></th></tr></thead>
                <tbody>{jobs.data.rows.map((j: any) => (
                  <Fragment key={j.id}>
                    <tr className="clickable" onClick={() => setOpen(open === j.id ? null : j.id)}>
                      <td className="n">#{j.id}</td><td>{j.job_type}</td><td className="mono">{j.source_match_id}</td>
                      <td>{j.match_id ? <Link className="link" to={`/matches/${j.match_id}`} onClick={(e) => e.stopPropagation()}>{j.home_team} v {j.away_team}</Link> : '—'}</td>
                      <td><Status s={j.status} /></td><td className="n">{j.attempts}/{j.max_attempts}</td>
                      <td>{fmtDate(j.started_at)}</td><td>{fmtDate(j.finished_at)}</td>
                      <td className="muted">{j.record_counts ? `${j.record_counts.events ?? 0} ev · ${j.record_counts.lineups ?? 0} pl · ${j.record_counts.player_stats ?? 0} ps` : '—'}</td>
                      <td style={{ maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--bad)' }}>{j.error ?? ''}</td>
                      <td>{['failed', 'partial'].includes(j.status) && <button disabled={retry.isPending} onClick={(e) => { e.stopPropagation(); retry.mutate(j.id); }}>Retry</button>}</td>
                    </tr>
                    {open === j.id && <tr key={`${j.id}-log`}><td colSpan={11} style={{ whiteSpace: 'pre-wrap', background: 'var(--panel-2)' }} className="mono">{(j.log ?? []).map((l: any) => `${l.at}  ${l.msg}`).join('\n')}{j.error ? `\n\nERROR:\n${j.error}` : ''}</td></tr>}
                  </Fragment>
                ))}</tbody>
              </table>
              <Pager page={page} pageSize={jobs.data.pageSize} total={jobs.data.total} onPage={setPage} />
            </>
          )}
        </Panel>
      </div>
    </>
  );
}
