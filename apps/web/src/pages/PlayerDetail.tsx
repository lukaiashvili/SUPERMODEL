import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { ErrorBox, Kpi, Loading, Panel, fmtDate, fmtNum } from '../components/ui.tsx';
import { useFilters } from './Matches.tsx';

const COLS = ['ratings', 'shotsTotal', 'shotsOnTarget', 'derived:goals', 'derived:assists', 'passesKey', 'totalPasses', 'passesAccurate', 'tackleSuccessful', 'interceptions', 'clearances', 'foulsCommited', 'foulsWon', 'aerialsWon', 'dribblesWon', 'dispossessed', 'totalSaves', 'derived:yellowCards', 'derived:redCards'];

function initials(name: string | null | undefined) {
  if (!name) return '—';
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : name.slice(0, 2)).toUpperCase();
}

export default function PlayerDetail() {
  const { id } = useParams();
  const [flt, setFlt] = useState<Record<string, string>>({});
  const f = useFilters();
  const q = useQuery({ queryKey: ['player', id, flt], queryFn: () => api(`/api/players/${id}${qs(flt)}`) });
  if (q.isLoading) return <><TopBar title="Player" /><Loading /></>;
  if (q.error) return <><TopBar title="Player" /><ErrorBox error={q.error} /></>;
  const d = q.data;
  const s = d.summary;
  const upd = (k: string, v: string) => setFlt((o) => ({ ...o, [k]: v }));
  const totals: any[] = d.totals;
  const tot = (key: string) => totals.find((t) => t.key === key);
  const headline = [
    { label: 'Goals', key: 'derived:goals' },
    { label: 'Assists', key: 'derived:assists' },
    { label: 'Key passes', key: 'passesKey' },
    { label: 'Minutes played', key: 'minutes' },
  ].map((h) => ({ ...h, entry: tot(h.key) }));
  return (
    <>
      <TopBar title="Player Profile" crumbs={<><Link to="/players">Players</Link> / WhoScored ID {d.player.source_id} · {d.player.team ?? '—'}</>} />
      <div className="page">
        <section className="player-hero">
          <div className="avatar">{initials(d.player.name)}</div>
          <div style={{ minWidth: 0 }}>
            <div className="name">{d.player.name}</div>
            <div className="sub">
              {d.player.team && <span className="tag accent">{d.player.team}</span>}
              {s.positions.map((p: string) => <span className="tag" key={p}>{p}</span>)}
              <span>WhoScored ID <span className="mono">{d.player.source_id}</span></span>
              <span>·</span>
              <span>{d.player.height_cm ?? '—'} cm / {d.player.weight_kg ?? '—'} kg</span>
            </div>
          </div>
          <div className="rating-badge">
            <b>{s.avgRating === null || s.avgRating === undefined ? '—' : fmtNum(s.avgRating)}</b>
            <span>Avg match rating</span>
          </div>
        </section>

        <div className="mini-stats">
          {headline.map((h) => (
            <div className="mini-stat" key={h.label}>
              <div className="l">{h.label}</div>
              <div className="v">{h.entry ? fmtNum(h.entry.total) : fmtNum((s as any)[h.key])}</div>
              {h.entry && <div className="faint" style={{ fontSize: 11 }}>{fmtNum(h.entry.perMatch)} per match · {h.entry.matches} matches</div>}
            </div>
          ))}
        </div>

        <div className="filters">
          <div className="field"><label>Season</label><select value={flt.seasonId ?? ''} onChange={(e) => upd('seasonId', e.target.value)}><option value="">All</option>{(f.data?.seasons ?? []).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
          <div className="field"><label>Team</label><select value={flt.teamId ?? ''} onChange={(e) => upd('teamId', e.target.value)}><option value="">All</option>{(f.data?.teams ?? []).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
          <div className="field"><label>From</label><input type="date" value={flt.dateFrom ?? ''} onChange={(e) => upd('dateFrom', e.target.value)} /></div>
          <div className="field"><label>To</label><input type="date" value={flt.dateTo ?? ''} onChange={(e) => upd('dateTo', e.target.value)} /></div>
        </div>

        <div className="kpis">
          <Kpi label="Appearances" value={s.appearances} sub={`${s.starts} starts · ${s.subApps} from bench`} />
          <Kpi label="Unused sub" value={s.unusedSub} />
          <Kpi label="Minutes" value={fmtNum(s.minutes)} sub="incl. stoppage time" />
          <Kpi label="Avg rating" value={fmtNum(s.avgRating)} />
          <Kpi label="Positions" value={<span style={{ fontSize: 15 }}>{s.positions.join(', ') || '—'}</span>} />
          <Kpi label="Height / weight" value={<span style={{ fontSize: 15 }}>{d.player.height_cm ?? '—'} cm / {d.player.weight_kg ?? '—'} kg</span>} />
        </div>

        <Panel title="Match log" pad={false}>
          <div className="table-wrap">
            <table className="dense">
              <thead><tr><th>Date</th><th>Match</th><th>Pos</th><th>Role</th><th className="n">Min</th>{COLS.map((c) => <th key={c} className="n">{c.replace('derived:', '')}</th>)}</tr></thead>
              <tbody>{d.matches.map((m: any) => (
                <tr key={m.match_id}>
                  <td>{fmtDate(m.kickoff_at, false)}</td>
                  <td><Link className="link" to={`/matches/${m.match_id}`}>{m.home_team} {m.home_score ?? ''}–{m.away_score ?? ''} {m.away_team}</Link></td>
                  <td className="mono">{m.position ?? '—'}</td><td>{m.is_starter ? 'Starter' : m.played ? 'Sub' : <span className="faint">Unused</span>}</td>
                  <td className="n">{m.played ? fmtNum(m.minutes_played) : '0'}</td>
                  {COLS.map((c) => <td key={c} className="n">{m.stats[c] === undefined ? '' : fmtNum(m.stats[c])}</td>)}
                </tr>
              ))}</tbody>
            </table>
          </div>
        </Panel>

        <Panel title={`Totals — every recorded statistic (${d.totals.length})`} pad={false}>
          <div className="table-wrap" style={{ maxHeight: 520 }}>
            <table className="dense">
              <thead><tr><th>Statistic</th><th className="n">Total</th><th className="n">Matches recorded</th><th className="n">Per match</th></tr></thead>
              <tbody>{d.totals.map((t: any) => <tr key={t.key}><td>{t.label} <span className="mono faint">{t.key}</span></td><td className="n">{fmtNum(t.total)}</td><td className="n">{t.matches}</td><td className="n">{fmtNum(t.perMatch)}</td></tr>)}</tbody>
            </table>
          </div>
        </Panel>
      </div>
    </>
  );
}
