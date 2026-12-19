import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Completeness, Empty, ErrorBox, Kpi, Loading, Panel, Score, Status, ago, fmtDate, fmtNum } from '../components/ui.tsx';

const ICONS = {
  matches: 'M4 5h16M4 12h16M4 19h16',
  teams: 'M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z',
  players: 'M12 12a4 4 0 100-8 4 4 0 000 8zm-8 9a8 8 0 0116 0',
  perf: 'M4 20V10m6 10V4m6 16v-7m6 7V8',
  events: 'M13 2L4 14h7l-1 8 9-12h-7z',
  shots: 'M12 3v3m0 12v3M3 12h3m12 0h3M12 8a4 4 0 100 8 4 4 0 000-8z',
  quality: 'M9 12l2 2 4-4M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z',
  alert: 'M12 9v4m0 4h.01M10.3 3.9L2.4 18a2 2 0 001.7 3h15.8a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z',
};
const Ico = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;

function StatCard({ tone, icon, label, value, sub }: { tone?: string; icon: string; label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className={`stat-card ${tone ?? ''}`}>
      <div className="top"><span className="l">{label}</span><span className="ico"><Ico d={icon} /></span></div>
      <div className="v">{value}</div>
      {sub && <div className="s">{sub}</div>}
    </div>
  );
}

const AUDIT_ORDER = ['collected', 'unavailable', 'failed', 'not_processed'] as const;
const AUDIT_COLOR: Record<string, string> = { collected: '#3ddc97', unavailable: '#8a94a0', failed: '#ff5d6c', not_processed: '#7c8cff' };

function QualityDonut({ audit }: { audit: Record<string, number> }) {
  const total = AUDIT_ORDER.reduce((n, k) => n + (audit[k] ?? 0), 0);
  const C = 2 * Math.PI * 52;
  let acc = 0;
  const segs = AUDIT_ORDER.map((k) => {
    const n = audit[k] ?? 0;
    const len = total ? (n / total) * C : 0;
    const seg = { k, n, len, offset: -acc };
    acc += len;
    return seg;
  });
  const collectedPct = total ? ((audit.collected ?? 0) / total) * 100 : 0;
  return (
    <div className="quality-wrap">
      <div className="donut" role="img" aria-label={`Data quality checks: ${total} total`}>
        <svg viewBox="0 0 128 128">
          <circle cx="64" cy="64" r="52" fill="none" stroke="var(--line)" strokeWidth="15" />
          {segs.filter((s) => s.n > 0).map((s) => (
            <circle key={s.k} cx="64" cy="64" r="52" fill="none" stroke={AUDIT_COLOR[s.k]} strokeWidth="15"
              strokeDasharray={`${s.len} ${C - s.len}`} strokeDashoffset={s.offset} strokeLinecap="butt" />
          ))}
        </svg>
        <div className="center"><div><b>{fmtNum(collectedPct, 0)}%</b><span>collected</span></div></div>
      </div>
      <div className="quality-legend">
        {AUDIT_ORDER.map((k) => (
          <div className="row" key={k}>
            <span className="lbl"><i className="dot" style={{ background: AUDIT_COLOR[k] }} /><Status s={k} /></span>
            <b>{fmtNum(audit[k] ?? 0)}</b>
          </div>
        ))}
        <div className="row" style={{ borderTop: '1px solid var(--line)', paddingTop: 9 }}>
          <span className="lbl">Total audit checks</span><b>{fmtNum(total)}</b>
        </div>
      </div>
    </div>
  );
}

function FixtureList({ rows, onOpen }: { rows: any[]; onOpen: (id: number) => void }) {
  return (
    <div className="fixture-list">
      {rows.map((m) => {
        const dt = m.kickoff_at ? new Date(m.kickoff_at) : null;
        const day = dt ? dt.toLocaleDateString('en-GB', { day: '2-digit' }) : '—';
        const mon = dt ? dt.toLocaleDateString('en-GB', { month: 'short' }) : '';
        const time = dt ? dt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '';
        const played = m.home_score !== null && m.away_score !== null;
        return (
          <div className="fixture-row" key={m.id} onClick={() => onOpen(m.id)} role="link" tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter') onOpen(m.id); }}>
            <div className="date"><b>{day}</b><span>{mon}{!played && time ? ` · ${time}` : ''}</span></div>
            <div className="home home-c">{m.home_team}</div>
            <div className={`score ${played ? '' : 'vs'}`}>{played ? `${m.home_score} – ${m.away_score}` : 'vs'}</div>
            <div className="away away-c">{m.away_team}</div>
            <div className="comp"><b>{m.competition ?? '—'}</b>{m.round ?? m.season ?? ''}</div>
          </div>
        );
      })}
    </div>
  );
}

export default function Dashboard() {
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api('/api/dashboard'), refetchInterval: 30_000 });
  const nav = useNavigate();
  if (q.isLoading) return <><TopBar title="Dashboard" /><Loading /></>;
  if (q.error) return <><TopBar title="Dashboard" /><ErrorBox error={q.error} /></>;
  const d = q.data;
  const t = d.totals;
  const audit = Object.fromEntries(d.auditSummary.map((r: any) => [r.status, r.n]));
  const completedSeasons = d.seasons.filter((s: any) => (s.imported + s.partial) > 0).length;
  const lastDay = t.last_successful_import ? new Date(t.last_successful_import).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : null;
  return (
    <>
      <TopBar title="Dashboard" crumbs="Live overview of the collected football database" right={<Link to="/matches"><button>Browse matches</button></Link>} />
      <div className="page">
        <section className="hero">
          <div>
            <span className="eyebrow">● 2026/27 Season · Live database</span>
            <h2>Match intelligence, at a glance.</h2>
            <p>Track imported fixtures, team and player output, and source quality across the season. Every figure below is a live count from the database.</p>
            <div className="hero-actions">
              <Link className="primary-link" to="/matches">Explore matches →</Link>
              <Link to="/players">Players</Link>
              <Link to="/statistics">Statistics</Link>
              <Link to="/predictions">Predictions</Link>
            </div>
          </div>
          <div className="hero-stats">
            <div className="hero-stat">
              <div className="v">{fmtNum(t.imported_matches)}</div>
              <div className="l">Matches imported</div>
              <div className="s">{fmtNum(t.known_matches)} known fixtures</div>
            </div>
            <div className="hero-stat">
              <div className="v">{fmtNum(t.player_performances)}</div>
              <div className="l">Player performances</div>
              <div className="s">{fmtNum(t.player_stat_values)} stat values</div>
            </div>
            <div className="hero-stat">
              <div className="v">{t.avg_completeness === null ? '—' : `${fmtNum(t.avg_completeness, 1)}%`}</div>
              <div className="l">Avg. completeness</div>
              <div className="s">{completedSeasons} competitions with data</div>
            </div>
          </div>
        </section>

        <div className="stat-grid">
          <StatCard tone="home" icon={ICONS.matches} label="Imported matches" value={fmtNum(t.imported_matches)} sub={`${fmtNum(t.known_matches)} matches known`} />
          <StatCard icon={ICONS.teams} label="Teams" value={fmtNum(t.teams)} sub="Club profiles stored" />
          <StatCard icon={ICONS.players} label="Players" value={fmtNum(t.players)} sub="Identified by source ID" />
          <StatCard tone="accent" icon={ICONS.perf} label="Player performances" value={fmtNum(t.player_performances)} sub={`${fmtNum(t.player_stat_values)} stat values`} />
          <StatCard icon={ICONS.events} label="Match events" value={fmtNum(t.events)} sub="Passes, shots, duels & more" />
          <StatCard icon={ICONS.shots} label="Shot events" value={fmtNum(t.shots)} sub="Including xG where sourced" />
          <StatCard tone="accent" icon={ICONS.quality} label="Data completeness" value={t.avg_completeness === null ? '—' : `${fmtNum(t.avg_completeness, 1)}%`} sub="Avg. of collected checks" />
          <StatCard tone={t.failed_matches + t.failed_jobs ? 'bad' : ''} icon={ICONS.alert} label="Failed imports" value={fmtNum(t.failed_matches)} sub={`${fmtNum(t.failed_jobs)} failed jobs · ${fmtNum(t.active_jobs)} active`} />
        </div>

        <div className="grid g2">
          <Panel title="Season import progress" right={<span className="faint" style={{ fontSize: 11.5 }}>Last import {ago(t.last_successful_import)}{lastDay ? ` · ${lastDay}` : ''}</span>}>
            {d.seasons.length === 0 ? <Empty>No season has been imported yet.</Empty> : (
              <div className="season-list">
                {d.seasons.map((s: any) => {
                  const denom = s.expected_matches ?? s.known;
                  const pct = denom ? ((s.imported + s.partial) / denom) * 100 : 0;
                  return (
                    <div className="season-card" key={s.id}>
                      <div className="name">{s.competition}<span>{s.name}</span></div>
                      <div className="pct">{fmtNum(pct, 0)}%</div>
                      <div className="bar"><span style={{ width: `${Math.min(100, pct)}%` }} /></div>
                      <div className="meta">
                        <span className="ok">Imported <b>{fmtNum(s.imported)}</b> / {s.expected_matches ?? 'unknown'}</span>
                        {s.partial > 0 && <span className="warn">Incomplete <b>{s.partial}</b></span>}
                        {s.failed > 0 && <span className="bad">Failed <b>{s.failed}</b></span>}
                        <span>Pending <b>{fmtNum(s.pending)}</b></span>
                        <span>Known <b>{fmtNum(s.known)}</b></span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>
          <Panel title="Data quality checks" right={<Link className="link" to="/quality">Open report →</Link>}>
            <QualityDonut audit={audit} />
          </Panel>
        </div>

        <div className="grid g2">
          <Panel title="Recent matches" right={<Link className="link" to="/matches">All matches →</Link>} pad={false}>
            {d.recent.length === 0 ? <Empty>No matches imported yet. Use <Link className="link" to="/import">Data Import</Link> to capture the first match.</Empty> : (
              <FixtureList rows={d.recent} onOpen={(id) => nav(`/matches/${id}`)} />
            )}
          </Panel>
          <Panel title="Upcoming fixtures" right={<Link className="link" to="/matches">Fixtures →</Link>} pad={false}>
            {d.upcoming.length === 0 ? <Empty>No upcoming fixtures stored. Fixtures appear here once the season fixture list has been captured from the source.</Empty> : (
              <FixtureList rows={d.upcoming} onOpen={(id) => nav(`/matches/${id}`)} />
            )}
          </Panel>
        </div>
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
