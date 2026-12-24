import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { ErrorBox, Loading, Panel, ago } from '../components/ui.tsx';

const LEAGUES: [string, string][] = [['2', 'Premier League'], ['4', 'LaLiga'], ['5', 'Serie A'], ['3', 'Bundesliga'], ['22', 'Ligue 1']];
const CRITERIA: Record<string, string> = { gd: 'goal difference', gf: 'goals scored', won: 'wins', awayWon: 'away wins', awayGf: 'away goals',
  h2hPoints: 'head-to-head points', h2hGd: 'head-to-head goal difference', h2hAwayGf: 'head-to-head away goals' };
const WHY: Record<string, string> = { no_result: 'no result stored yet', sources_differ: 'two stored results differ, so neither is counted', postponed: 'postponed' };
/** Days are UTC on this page, like the date field: a late match must not move to the next day. */
const fmtDay = (v: string | null) => (v ? new Date(v).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—');
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

export default function Standings() {
  const [sp, setSp] = useSearchParams();
  const league = LEAGUES.some(([id]) => id === sp.get('league')) ? sp.get('league')! : '2';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(sp.get('date') ?? '') && !Number.isNaN(Date.parse(sp.get('date')!)) ? sp.get('date')! : '';
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const q = useQuery({ queryKey: ['standings', league, day], queryFn: () => api(`/api/standings${qs({ league, at: day && `${day}T23:59:59Z` })}`), placeholderData: keepPreviousData });
  const d = q.data, missing = d?.gaps.filter((g: any) => g.why !== 'postponed') ?? [], postponed = d?.gaps.filter((g: any) => g.why === 'postponed') ?? [];
  const list = (gs: any[]) => gs.map((g) => `${g.home} – ${g.away} (${fmtDay(g.kickoffAt)}, ${WHY[g.why]})`).join('; ');
  return (
    <>
      <TopBar title="Standings" crumbs="Calculated from stored results" />
      <div className="page">
        <div className="tabs">{LEAGUES.map(([id, name]) => <button key={id} className={league === id ? 'on' : ''} aria-pressed={league === id} onClick={() => set('league', id)}>{name}</button>)}</div>
        <div className="filters">
          <div className="field"><label htmlFor="table-day">Table at the end of (UTC day)</label><input id="table-day" type="date" value={day} onChange={(e) => set('date', e.target.value)} /></div>
          {day && <button onClick={() => set('date', '')}>Show current table</button>}
        </div>
        {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : (
          <>
            {missing.length > 0 && <div className="notice warn" role="status"><b>This table is not complete.</b> {missing.length === 1 ? 'One match that should be over is' : `${missing.length} matches that should be over are`} not counted: {list(missing)}.</div>}
            {postponed.length > 0 && <div className="notice">Postponed: {list(postponed)}.</div>}
            <Panel title={`${d.league.name} ${d.season.name ?? ''}`} right={<span className="faint">{d.results} of {d.fixtures} matches · last counted {fmtDay(d.lastResultAt)} · calendar updated {ago(d.calendarUpdatedAt)}</span>} pad={false}>
              <div className="table-wrap" style={{ opacity: q.isPlaceholderData ? 0.5 : 1 }}>
                <table>
                  <thead><tr><th className="n">#</th><th>Team</th><th className="n">Played</th><th className="n">W</th><th className="n">D</th><th className="n">L</th><th className="n">GF</th><th className="n">GA</th><th className="n">GD</th><th className="n">Points</th><th>Last five</th></tr></thead>
                  <tbody>{d.rows.map((r: any) => (
                    <tr key={r.teamId}>
                      <td className="n" title={r.shared ? 'Shared place' : undefined}>{r.shared ? '=' : ''}{r.position}</td>
                      <td>{r.teamDbId ? <Link className="link" to={`/teams/${r.teamDbId}`}>{r.team}</Link> : <b>{r.team}</b>}{r.headToHead && <span className="faint" title="Place among clubs level on points decided by head-to-head"> H2H</span>}</td>
                      <td className="n">{r.played}</td><td className="n">{r.won}</td><td className="n">{r.drawn}</td><td className="n">{r.lost}</td><td className="n">{r.gf}</td><td className="n">{r.ga}</td><td className="n">{signed(r.gd)}</td>
                      <td className="n"><b>{r.points}</b>{r.adjustment !== 0 && <span className="faint"> ({signed(r.adjustment)})</span>}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.form.map((x: string, i: number) => <span key={i} className={`form-badge form-${x}`}>{x}</span>)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </Panel>
            <div className="faint">
              Level on points: {d.rules.criteria.map((c: string) => CRITERIA[c]).join(', ')}. {d.rules.criteria.some((c: string) => c.startsWith('h2h')) && 'Head-to-head counts only once all matches between the level clubs are played. '}
              Still level (marked =): {d.rules.open}. The latest result is on the right. Points deductions do not come with the results and are entered by hand; there was none on 24 Dec 2026.
            </div>
          </>
        )}
      </div>
    </>
  );
}
