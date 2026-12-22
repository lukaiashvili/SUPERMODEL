import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Pitch, px, py } from '../components/Pitch.tsx';
import { Completeness, Empty, ErrorBox, Loading, Panel, Status, fmtDate, fmtNum } from '../components/ui.tsx';

const TABS = ['Overview', 'Team stats', 'Lineups', 'Player stats', 'Events', 'Shots', 'Data quality'] as const;

export default function MatchCenter() {
  const { id } = useParams();
  const [tab, setTab] = useState<(typeof TABS)[number]>('Overview');
  const q = useQuery({ queryKey: ['match', id], queryFn: () => api(`/api/matches/${id}`) });
  if (q.isLoading) return <><TopBar title="Match Center" /><Loading /></>;
  if (q.error) return <><TopBar title="Match Center" /><ErrorBox error={q.error} /></>;
  const d = q.data;
  const m = d.match;
  return (
    <>
      <TopBar
        title="Match Center"
        crumbs={<><Link to="/matches">Matches</Link> / {m.competition ?? '—'} {m.season ?? ''}{m.round ? ` / ${m.round}` : ''} / #{m.source_id}</>}
        right={<span style={{ display: 'flex', gap: 10, alignItems: 'center' }}><Status s={m.import_status} /><Completeness v={m.completeness} /></span>}
      />
      <div className="page">
        <section className="panel">
          <div className="scoreboard">
            <div className="team">
              <span className="role">HOME</span>
              <div className="team-id">
                <span className="team-badge home lg">{abbr(m.home_team)}</span>
                <b className="home-c"><Link to={`/teams/${m.home_team_id}`}>{m.home_team}</Link></b>
              </div>
              <span className="muted" style={{ fontSize: 12 }}>{m.home_manager ?? 'Manager —'}</span>
            </div>
            <div>
              <div className="score">{m.home_score ?? '–'} <span className="faint">:</span> {m.away_score ?? '–'}</div>
              <div className="ht">{m.ht_home_score !== null ? `HT ${m.ht_home_score}–${m.ht_away_score}` : 'HT —'}{m.elapsed ? ` · ${m.elapsed}` : ''}</div>
            </div>
            <div className="team away">
              <span className="role">AWAY</span>
              <div className="team-id">
                <span className="team-badge away lg">{abbr(m.away_team)}</span>
                <b className="away-c"><Link to={`/teams/${m.away_team_id}`}>{m.away_team}</Link></b>
              </div>
              <span className="muted" style={{ fontSize: 12 }}>{m.away_manager ?? 'Manager —'}</span>
            </div>
          </div>
          <dl className="meta-grid" style={{ margin: 0 }}>
            <Meta k="Match ID (WhoScored)" v={<span className="mono">{m.source_id}</span>} />
            <Meta k="Competition" v={m.competition} />
            <Meta k="Season" v={m.season} />
            <Meta k="Round" v={m.round} />
            <Meta k="Kickoff (your time)" v={fmtDate(m.kickoff_at)} />
            <Meta k="Kickoff (source)" v={m.source_start_time} />
            <Meta k="Venue" v={m.venue_name} />
            <Meta k="Attendance" v={m.attendance !== null ? fmtNum(m.attendance) : null} />
            <Meta k="Referee" v={m.referee} />
            <Meta k="Status" v={m.status} />
            <Meta k="Formations" v={formationSummary(d)} />
            <Meta k="Last import" v={fmtDate(m.last_imported_at)} />
          </dl>
        </section>

        <div className="tabs">{TABS.map((t) => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t}{t === 'Events' ? ` (${d.events.length})` : t === 'Shots' ? ` (${d.shots.length})` : ''}</button>)}</div>
        {tab === 'Overview' && <Overview d={d} />}
        {tab === 'Team stats' && <TeamStats d={d} />}
        {tab === 'Lineups' && <Lineups d={d} />}
        {tab === 'Player stats' && <PlayerStats d={d} />}
        {tab === 'Events' && <Events d={d} />}
        {tab === 'Shots' && <Shots d={d} />}
        {tab === 'Data quality' && <Quality d={d} />}
      </div>
    </>
  );
}

/** Minute label as WhoScored shows it: clock minute + 1, stoppage time as 45+N / 90+N (checked against the source's own minuteString labels). */
export function matchMinute(minute: number | null, period: number | null): string {
  if (minute === null || minute === undefined) return '—';
  if (period === 1 && minute > 45) return `45+${minute - 45}`;
  if (period === 2 && minute > 90) return `90+${minute - 90}`;
  return String(minute + 1);
}

/** Substitution minute in match-minute form; falls back to the source's expanded minute (e.g. a red card) when no substitution event exists. */
function subMinute(sub: any, expanded: number) {
  return sub && sub.minute !== null ? `${matchMinute(sub.minute, sub.period)}'` : `${expanded}' (expanded)`;
}

const Meta = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div><dt>{k}</dt><dd>{v === null || v === undefined || v === '' ? <span className="faint" title="Not provided by the source">not available</span> : v}</dd></div>
);

function abbr(name: string | null | undefined) {
  if (!name) return '—';
  const words = name.trim().split(/\s+/);
  return (words.length > 1 ? words.map((w) => w[0]).join('') : name.slice(0, 3)).slice(0, 3).toUpperCase();
}

function formationSummary(d: any) {
  const first = (teamId: number) => d.formations.find((f: any) => f.team_id === teamId)?.formation_name;
  const h = first(d.match.home_team_id), a = first(d.match.away_team_id);
  return h || a ? `${h ?? '—'} / ${a ?? '—'}` : null;
}

const KEY_STATS = ['derived:possessionPct', 'shotsTotal', 'shotsOnTarget', 'shotsOffTarget', 'shotsBlocked', 'derived:shotsInsideBox', 'derived:shotsOutsideBox', 'derived:bigChances', 'cornersTotal', 'offsidesCaught', 'foulsCommited', 'derived:goalkeeperSaves',
  'passesTotal', 'passesAccurate', 'passesKey', 'passSuccess', 'tackleSuccessful', 'interceptions', 'clearances', 'aerialsWon', 'derived:yellowCards', 'derived:redCards'];

function Duel({ label, h, a, prov }: { label: string; h: number | null; a: number | null; prov?: string }) {
  const tot = (h ?? 0) + (a ?? 0);
  return (
    <div className="duel">
      <div className="lbl"><span>{label}{prov === 'derived' && <span className="prov" title="Computed from WhoScored's own data (event counts or source totals), not a separate source figure">derived</span>}</span></div>
      <span className="h num">{fmtNum(h)}</span>
      <div className="duel-bar">
        <i style={{ flex: tot ? (h ?? 0) / tot : 0.5, background: 'var(--home)' }} />
        <i style={{ flex: tot ? (a ?? 0) / tot : 0.5, background: 'var(--away)' }} />
      </div>
      <span className="a num">{fmtNum(a)}</span>
    </div>
  );
}

const PULSE_STATS = ['derived:possessionPct', 'shotsTotal', 'shotsOnTarget', 'derived:bigChances'];

function Overview({ d }: { d: any }) {
  const by = new Map(d.teamStats.map((s: any) => [s.key, s]));
  const keyEvents = d.events.filter((e: any) => e.is_goal || e.card_type || e.type_name === 'SubstitutionOn');
  const pulse = PULSE_STATS.map((k) => by.get(k)).filter(Boolean) as any[];
  return (
    <>
      {pulse.length > 0 && (
        <div className="mini-stats">
          {pulse.map((s) => {
            const h = s.home ?? 0, a = s.away ?? 0, tot = h + a;
            return (
              <div className="mini-stat" key={s.key}>
                <div className="l" style={{ textAlign: 'center' }}>{s.label}{s.provenance === 'derived' && <span className="prov" title="Computed from WhoScored's own data">derived</span>}</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginTop: 4 }}>
                  <span className="v home-c">{fmtNum(s.home)}</span>
                  <span className="v away-c">{fmtNum(s.away)}</span>
                </div>
                <div className="duel-bar" style={{ marginTop: 6 }}>
                  <i style={{ flex: tot ? h / tot : 0.5, background: 'var(--chart-home)' }} />
                  <i style={{ flex: tot ? a / tot : 0.5, background: 'var(--chart-away)' }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
      <div className="grid g2">
      <Panel title="Key statistics">
        {KEY_STATS.filter((k) => by.has(k)).map((k) => { const s: any = by.get(k); return <Duel key={k} label={s.label} h={s.home} a={s.away} prov={s.provenance} />; })}
        {!d.teamStats.length && <Empty>No team statistics stored.</Empty>}
      </Panel>
      <Panel title="Key moments">
        {keyEvents.length === 0 ? <Empty>No goals, cards or substitutions in the event data.</Empty> : (
          <div className="timeline">
            {keyEvents.map((e: any) => {
              const home = e.team_id === d.match.home_team_id;
              const label = <span>{icon(e)}{e.player ?? '—'}{e.type_name === 'SubstitutionOn' && e.related_player ? <span className="faint"> ↔ {e.related_player}</span> : ''}{e.is_own_goal ? <span className="faint"> (OG)</span> : ''}</span>;
              return (
                <div className="tl-row" key={e.id}>
                  <div className="l">{home ? label : ''}</div>
                  <div className="min" title={`match clock ${e.minute}:${String(e.second ?? 0).padStart(2, '0')}`}>{matchMinute(e.minute, e.period)}'</div>
                  <div>{!home ? label : ''}</div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>
      </div>
    </>
  );
}

function icon(e: any) {
  if (e.is_goal) return <span className="ev-ico" style={{ background: 'var(--accent)', borderRadius: '50%', width: 10, height: 10 }} />;
  if (e.card_type === 'Yellow') return <span className="ev-ico" style={{ background: 'var(--yellow-card)' }} />;
  if (e.card_type === 'Red' || e.card_type === 'SecondYellow') return <span className="ev-ico" style={{ background: 'var(--bad)' }} />;
  if (e.type_name === 'SubstitutionOn') return <span className="ev-ico" style={{ background: 'none', color: 'var(--accent)', width: 'auto' }}>⇄</span>;
  return null;
}

function TeamStats({ d }: { d: any }) {
  const [filter, setFilter] = useState('');
  const rows = d.teamStats.filter((s: any) => !filter || s.label.toLowerCase().includes(filter.toLowerCase()) || s.key.toLowerCase().includes(filter.toLowerCase()));
  return (
    <Panel title={`All team statistics (${d.teamStats.length})`} right={<input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />} pad={false}>
      <div className="notice" style={{ margin: 12 }}>Every statistic the source returned is listed. <b>source</b> = value from WhoScored's team totals; <b>derived</b> = computed from WhoScored's own data (event counts, or a percentage recomputed from the source's summed counts). Empty values are shown as “—”, never as 0.</div>
      <table className="dense">
        <thead><tr><th>Statistic</th><th>Key</th><th className="n home-c">{d.match.home_team}</th><th className="n away-c">{d.match.away_team}</th><th>Origin</th></tr></thead>
        <tbody>{rows.map((s: any) => (
          <tr key={s.key}><td>{s.label}</td><td className="mono faint">{s.key}</td><td className="n">{fmtNum(s.home)}</td><td className="n">{fmtNum(s.away)}</td><td className="muted">{s.provenance === 'derived' ? 'derived' : 'source'}</td></tr>
        ))}</tbody>
      </table>
    </Panel>
  );
}

function Lineups({ d }: { d: any }) {
  const side = (teamId: number, cls: string) => {
    const players = d.lineups.filter((l: any) => l.team_id === teamId);
    const forms = d.formations.filter((f: any) => f.team_id === teamId);
    const subs = d.substitutions.filter((s: any) => s.team_id === teamId);
    const table = (rows: any[]) => (
      <table className="dense">
        <thead><tr><th className="n">#</th><th>Player</th><th>Pos</th><th className="n" title="Derived: minutes on the pitch including stoppage time, from the source's expanded minutes">Min</th><th className="n">Rating</th><th>Notes</th><th className="n">Player ID</th></tr></thead>
        <tbody>{rows.map((l: any) => (
          <tr key={l.player_id}>
            <td className="n">{l.shirt_no ?? '—'}</td>
            <td><Link className="link" to={`/players/${l.player_id}`}>{l.name}</Link>{l.is_captain && <span className="prov">C</span>}{l.is_man_of_match && <span className="prov" title="Man of the match">MOTM</span>}</td>
            <td className="mono">{l.position ?? '—'}</td>
            <td className="n">{l.played ? fmtNum(l.minutes_played) : <span className="faint">unused</span>}</td>
            <td className="n">{fmtNum(l.stats?.ratings)}</td>
            <td className="muted">{l.subbed_in_minute !== null ? `on ${subMinute(subs.find((s: any) => s.player_on_id === l.player_id), l.subbed_in_minute)}` : ''}{l.subbed_out_minute !== null ? ` off ${subMinute(subs.find((s: any) => s.player_off_id === l.player_id), l.subbed_out_minute)}` : ''}</td>
            <td className="n mono faint">{l.player_source_id}</td>
          </tr>
        ))}</tbody>
      </table>
    );
    return (
      <Panel title={<span className={cls}>{teamId === d.match.home_team_id ? d.match.home_team : d.match.away_team} · {forms[0]?.formation_name ?? 'formation —'}</span>} pad={false}>
        <h3 style={{ padding: '10px 12px 0' }}>Starting XI</h3>{table(players.filter((l: any) => l.is_starter))}
        <h3 style={{ padding: '14px 12px 0' }}>Substitutes</h3>{table(players.filter((l: any) => !l.is_starter))}
        <h3 style={{ padding: '14px 12px 0' }}>Substitutions</h3>
        {subs.length === 0 ? <Empty>None recorded.</Empty> : (
          <table className="dense"><tbody>{subs.map((s: any) => <tr key={s.player_on_id}><td className="n mono" style={{ width: 50 }}>{s.minute !== null ? `${matchMinute(s.minute, s.period)}'` : `${s.expanded_minute}' (expanded)`}</td><td><span style={{ color: 'var(--ok)' }}>▲</span> {s.player_on}</td><td><span style={{ color: 'var(--bad)' }}>▼</span> {s.player_off ?? '—'}</td></tr>)}</tbody></table>
        )}
        {forms.length > 1 && <><h3 style={{ padding: '14px 12px 0' }}>Formation changes</h3>
          <table className="dense"><tbody>{forms.map((f: any) => <tr key={f.seq}><td className="mono" title="Source expanded minutes (stoppage time counted continuously)">{f.start_minute_expanded}'–{f.end_minute_expanded}' <span className="faint">exp.</span></td><td>{f.formation_name}</td></tr>)}</tbody></table></>}
      </Panel>
    );
  };
  return <div className="grid g2">{side(d.match.home_team_id, 'home-c')}{side(d.match.away_team_id, 'away-c')}</div>;
}

function PlayerStats({ d }: { d: any }) {
  const [team, setTeam] = useState<'all' | 'home' | 'away'>('all');
  const [sortKey, setSortKey] = useState('ratings');
  const keys: { key: string; label: string }[] = d.playerStatKeys;
  const rows = d.lineups.filter((l: any) => l.played && (team === 'all' || (team === 'home') === (l.team_id === d.match.home_team_id)))
    .sort((a: any, b: any) => (b.stats[sortKey] ?? -Infinity) - (a.stats[sortKey] ?? -Infinity));
  return (
    <Panel title={`Individual player statistics — ${keys.length} stats`} right={
      <select value={team} onChange={(e) => setTeam(e.target.value as any)}><option value="all">Both teams</option><option value="home">{d.match.home_team}</option><option value="away">{d.match.away_team}</option></select>
    } pad={false}>
      <div className="notice" style={{ margin: 12 }}>Only players who played are listed (unused substitutes have no statistics). A blank cell means the source recorded nothing for that stat for that player. Click a header to sort.</div>
      <div className="table-wrap" style={{ maxHeight: 640 }}>
        <table className="dense">
          <thead><tr><th>Player</th><th>Pos</th><th className="n">Min</th><th>Start</th>{keys.map((k) => <th key={k.key} className="n" style={{ cursor: 'pointer', color: sortKey === k.key ? 'var(--accent)' : undefined }} title={k.key} onClick={() => setSortKey(k.key)}>{k.label}</th>)}</tr></thead>
          <tbody>{rows.map((l: any) => (
            <tr key={l.player_id}>
              <td className={l.team_id === d.match.home_team_id ? 'home-c' : 'away-c'}><Link to={`/players/${l.player_id}`}>{l.name}</Link></td>
              <td className="mono">{l.position}</td><td className="n">{fmtNum(l.minutes_played)}</td><td>{l.is_starter ? 'XI' : 'sub'}</td>
              {keys.map((k) => <td key={k.key} className={`n ${l.stats[k.key] === undefined ? 'null' : ''}`}>{l.stats[k.key] === undefined ? '' : fmtNum(l.stats[k.key])}</td>)}
            </tr>
          ))}</tbody>
        </table>
      </div>
    </Panel>
  );
}

function Events({ d }: { d: any }) {
  const types = useMemo(() => [...new Set(d.events.map((e: any) => e.type_name))].sort() as string[], [d]);
  const [type, setType] = useState('');
  const [team, setTeam] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const rows = d.events.filter((e: any) => (!type || e.type_name === type) && (!team || String(e.team_id) === team));
  return (
    <Panel title={`Match events — ${rows.length} of ${d.events.length}`} right={
      <span style={{ display: 'flex', gap: 8 }}>
        <select value={type} onChange={(e) => setType(e.target.value)}><option value="">All types</option>{types.map((t) => <option key={t}>{t}</option>)}</select>
        <select value={team} onChange={(e) => setTeam(e.target.value)}><option value="">Both teams</option><option value={d.match.home_team_id}>{d.match.home_team}</option><option value={d.match.away_team_id}>{d.match.away_team}</option></select>
      </span>} pad={false}>
      <div className="table-wrap" style={{ maxHeight: 680 }}>
        <table className="dense">
          <thead><tr><th>Period</th><th className="n">Min</th><th>Team</th><th>Player</th><th>Type</th><th>Outcome</th><th className="n">x</th><th className="n">y</th><th className="n">end x</th><th className="n">end y</th><th>Qualifiers</th><th className="n">Event ID</th></tr></thead>
          <tbody>{rows.slice(0, 3000).map((e: any) => (
            <tr key={e.id} className="clickable" onClick={() => setOpen(open === e.id ? null : e.id)}>
              <td className="muted">{e.period_name}</td>
              <td className="n mono">{e.minute}:{String(e.second ?? 0).padStart(2, '0')}</td>
              <td className={e.team_id === d.match.home_team_id ? 'home-c' : 'away-c'}>{e.team_id === d.match.home_team_id ? d.match.home_team : e.team_id ? d.match.away_team : '—'}</td>
              <td>{e.player ?? <span className="faint">—</span>}</td>
              <td>{icon(e)}{e.type_name}{e.card_type ? ` (${e.card_type})` : ''}</td>
              <td className="muted">{e.outcome ?? '—'}</td>
              <td className="n">{fmtNum(e.x, 1)}</td><td className="n">{fmtNum(e.y, 1)}</td><td className="n">{fmtNum(e.end_x, 1)}</td><td className="n">{fmtNum(e.end_y, 1)}</td>
              <td className="muted" style={{ maxWidth: 360, whiteSpace: open === e.id ? 'normal' : 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {(e.qualifiers ?? []).map((q: any) => q.type?.displayName + (q.value !== undefined ? `=${q.value}` : '')).join(', ')}
              </td>
              <td className="n mono faint">{e.source_event_id}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </Panel>
  );
}

const OUTCOME_COLOR: Record<string, string> = { goal: 'var(--ok)', saved: 'var(--warn)', missed: 'var(--na)', post: 'var(--shot-post)', blocked: 'var(--bad)' };

function Shots({ d }: { d: any }) {
  const [hover, setHover] = useState<any>(null);
  if (!d.shots.length) return <Panel><Empty>No shot events in the source data for this match.</Empty></Panel>;
  const isHome = (s: any) => s.team_id === d.match.home_team_id;
  return (
    <div className="grid g-shots">
      <Panel title="Shot map" right={<div className="legend">{Object.entries(OUTCOME_COLOR).map(([k, c]) => <span key={k}><i className="dot" style={{ background: c }} />{k}</span>)}</div>}>
        <div className="legend" style={{ marginBottom: 8 }}><span className="away-c">← {d.match.away_team} attacking</span><span style={{ marginLeft: 'auto' }} className="home-c">{d.match.home_team} attacking →</span></div>
        <Pitch height={380}>
          {d.shots.filter((s: any) => s.x !== null).map((s: any) => {
            const x = isHome(s) ? s.x : 100 - s.x;
            const y = isHome(s) ? s.y : 100 - s.y;
            const r = s.is_big_chance ? 1.5 : 1.05;
            return <circle key={s.event_id} cx={px(x)} cy={py(y)} r={r} fill={OUTCOME_COLOR[s.outcome]} fillOpacity={s.outcome === 'goal' ? 1 : 0.75}
              stroke={isHome(s) ? 'var(--home)' : 'var(--away)'} strokeWidth={0.35} onMouseEnter={() => setHover(s)} onMouseLeave={() => setHover(null)} style={{ cursor: 'pointer' }} />;
          })}
        </Pitch>
        <div className="muted" style={{ minHeight: 22, marginTop: 8 }}>
          {hover ? <>{matchMinute(hover.minute, hover.period)}' <b>{hover.player}</b> — {hover.outcome}, {hover.body_part ?? 'body part n/a'}, {hover.situation ?? 'situation n/a'}{hover.is_big_chance ? ', big chance' : ''}{hover.assist_player ? `, assisted by ${hover.assist_player}` : ''}</> : 'Hover a shot for details. Larger dots = big chances. Coordinates are WhoScored’s own (0–100 pitch).'}
        </div>
      </Panel>
      <Panel title={`Shots (${d.shots.length})`} pad={false}>
        <div className="table-wrap" style={{ maxHeight: 520 }}>
          <table className="dense">
            <thead><tr><th className="n">Min</th><th>Player</th><th>Outcome</th><th>Body</th><th>Situation</th><th>Box</th><th className="n">xG</th><th>Assist</th></tr></thead>
            <tbody>{d.shots.map((s: any) => (
              <tr key={s.event_id} onMouseEnter={() => setHover(s)} onMouseLeave={() => setHover(null)}>
                <td className="n mono">{matchMinute(s.minute, s.period)}'</td>
                <td className={isHome(s) ? 'home-c' : 'away-c'}>{s.player ?? '—'}{s.is_own_goal ? ' (OG)' : ''}</td>
                <td><span style={{ color: OUTCOME_COLOR[s.outcome] }}>●</span> {s.outcome}{s.is_penalty ? ' (pen)' : ''}</td>
                <td className="muted">{s.body_part ?? '—'}</td><td className="muted">{s.situation ?? '—'}</td>
                <td className="muted">{s.in_box === null ? '—' : s.in_box ? 'inside' : 'outside'}</td>
                <td className="n">{s.xg === null ? <span className="faint" title="Not provided by the source">n/a</span> : fmtNum(s.xg, 3)}</td>
                <td className="muted">{s.assist_player ?? '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}

function Quality({ d }: { d: any }) {
  return (
    <div className="grid g2">
      <Panel title="Validation checks" pad={false}>
        <table className="dense">
          <thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead>
          <tbody>{d.audit.map((a: any) => <tr key={a.check_key}><td className="mono">{a.check_key}</td><td><Status s={a.status} /></td><td style={{ whiteSpace: 'normal' }}>{a.message}</td></tr>)}</tbody>
        </table>
      </Panel>
      <Panel title="Raw source payloads (preserved)" pad={false}>
        <table className="dense">
          <thead><tr><th className="n">Raw #</th><th>Captured</th><th>Method</th><th className="n">Size</th><th>SHA-256</th></tr></thead>
          <tbody>{d.raw.map((r: any) => <tr key={r.id}><td className="n">{r.id}</td><td>{fmtDate(r.captured_at)}</td><td>{r.capture_method}</td><td className="n">{fmtNum(r.payload_bytes / 1024, 0)} KB</td><td className="mono faint">{r.payload_sha256.slice(0, 16)}…</td></tr>)}</tbody>
        </table>
        <div className="muted" style={{ padding: 12 }}>Normalized tables can be rebuilt from these payloads at any time (Data Import → Re-process) without contacting the source again.</div>
      </Panel>
    </div>
  );
}
