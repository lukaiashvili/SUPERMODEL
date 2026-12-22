import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api.ts';
import { FORMATIONS, GROUP_NAME, POSITIONS, ROLES, type Group, type Position } from '../../../../packages/analytics/src/formations.ts';
import { ErrorBox, Loading, fmtDate } from './ui.tsx';

export type Side = 'home' | 'away';
export interface Chosen { playerId: number; name: string; usual: Group | null; role: string | null }
/** Eleven places in the order of the formation. The position belongs to the place, the role to the player. */
export interface Draft { formation: string; places: { position: Position; player: Chosen | null }[] }

const places = (formation: string) => FORMATIONS[formation].map(([position]) => ({ position, player: null as Chosen | null }));
export const emptyDraft = (formation = '4-3-3'): Draft => ({ formation, places: places(formation) });
export const filled = (d: Draft) => d.places.filter((p) => p.player).length;
/** What still has to be done before a forecast, in words; empty when the line-up is complete. */
export const problems = (d: Draft): string[] => {
  const n = filled(d), ids = d.places.flatMap((p) => (p.player ? [p.player.playerId] : [])), keepers = d.places.filter((p) => p.position === 'GK').length;
  return [n < 11 && `${11 - n} more ${n === 10 ? 'player' : 'players'}`, new Set(ids).size !== ids.length && 'a player is selected twice', keepers !== 1 && 'exactly one goalkeeper'].filter(Boolean) as string[];
};

/** A new formation keeps every selected player: first where his place exists again, then in a place of the same kind, then wherever is free. */
function reshape(d: Draft, formation: string): Draft {
  const next = places(formation), left = d.places.filter((p) => p.player);
  for (const fits of [(a: Position, b: Position) => a === b, (a: Position, b: Position) => POSITIONS[a] === POSITIONS[b], () => true])
    for (const p of next) {
      const i = p.player ? -1 : left.findIndex((x) => fits(x.position, p.position));
      if (i >= 0) p.player = left.splice(i, 1)[0].player;
    }
  return { formation, places: next };
}

const group = (position: string | null): Group | null => (position && position in POSITIONS ? POSITIONS[position as Position] : null);
const lastName = (n: string) => n.split(' ').slice(-1)[0];

export default function LineupBuilder({ side, teamId, team, draft, onChange, taken }: { side: Side; teamId: number; team: string; draft: Draft; onChange: (d: Draft) => void; taken: Set<number> }) {
  const [active, setActive] = useState<number | null>(0), [text, setText] = useState(''), [everyone, setEveryone] = useState(false);
  const squad = useQuery({ queryKey: ['vp-squad', teamId], queryFn: () => api(`/api/vortex-player/squad${qs({ teamId })}`), staleTime: 300_000 });
  const search = useQuery({ queryKey: ['vp-search', text.trim()], enabled: everyone && text.trim().length >= 2, queryFn: () => api(`/api/vortex-player/players${qs({ q: text.trim() })}`) });
  const mine = new Set(draft.places.flatMap((p) => (p.player ? [p.player.playerId] : [])));
  const place = active === null ? null : draft.places[active], wanted = place ? POSITIONS[place.position] : null;
  const set = (i: number, change: Partial<Draft['places'][number]>) => ({ ...draft, places: draft.places.map((p, j) => (j === i ? { ...p, ...change } : p)) });
  const choose = (p: any) => {
    if (active === null || mine.has(p.id) || taken.has(p.id)) return;
    const d = set(active, { player: { playerId: p.id, name: p.name, usual: group(p.position), role: null } });
    onChange(d);
    const next = [...d.places.keys()].map((k) => (active + 1 + k) % 11).find((k) => !d.places[k].player);
    setActive(next ?? null);
  };
  const players = ((everyone ? search.data?.players : squad.data?.players) ?? []) as any[];
  const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const shown = players.filter((p) => everyone || plain(p.name).includes(plain(text.trim())))
    .map((p, i) => ({ p, i, rank: (p.moved ? 2 : 0) + (wanted && group(p.position) !== wanted ? 1 : 0) })).sort((a, b) => a.rank - b.rank || a.i - b.i).map((x) => x.p);
  const todo = problems(draft);
  return (
    <div className={`vp-builder vp-${side}`} data-side={side}>
      <div className="vp-head">
        <div><div className="faint">{side === 'home' ? 'Home' : 'Away'}</div><b className={`${side}-c`}>{team}</b></div>
        <div className="field"><label htmlFor={`vp-form-${side}`}>Formation</label>
          <select id={`vp-form-${side}`} value={draft.formation} onChange={(e) => onChange(reshape(draft, e.target.value))}>{Object.keys(FORMATIONS).map((f) => <option key={f}>{f}</option>)}</select></div>
        <span className={`chip ${todo.length ? 's-pending' : 's-collected'}`}>{filled(draft)} / 11</span>
        <button onClick={() => { onChange(emptyDraft(draft.formation)); setActive(0); }} disabled={!mine.size}>Clear</button>
      </div>
      <div className="vp-work">
        <div className="vp-pitch" role="group" aria-label={`${team} line-up, ${draft.formation}`}>
          <i className="vp-half" /><i className="vp-circle" /><i className="vp-box" /><i className="vp-box vp-top" />
          {draft.places.map((p, i) => {
            const [, x, y] = FORMATIONS[draft.formation][i];
            return (
              <button key={i} className={`vp-spot ${p.player ? 'on' : ''} ${active === i ? 'active' : ''}`} style={{ left: `${x}%`, top: `${100 - y}%` }} aria-pressed={active === i}
                aria-label={`${p.position}: ${p.player?.name ?? 'empty'}`} title={p.player?.name} onClick={() => setActive(i)}>
                <span>{p.position}</span><b>{p.player ? lastName(p.player.name) : '+'}</b>
              </button>
            );
          })}
        </div>
        <div className="vp-squad">
          <div className="vp-ask">{place ? place.player ? <>Replace <b>{place.player.name}</b> ({place.position}) with…</> : <>Select a player for <b>{place.position}</b></> : 'All eleven places are filled. Click a place on the pitch to change it.'}</div>
          <input aria-label={`Search ${team} players`} placeholder={everyone ? 'Search every player (2+ letters)' : 'Search the squad'} value={text} onChange={(e) => setText(e.target.value)} />
          <label className="vx-pick faint"><input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} /> Search all teams (new signings)</label>
          <div className="vp-list">
            {squad.error || search.error ? <ErrorBox error={squad.error ?? search.error} /> : (everyone ? search.isFetching : squad.isLoading) ? <Loading /> : !shown.length ? <p className="faint">{everyone && text.trim().length < 2 ? 'Type a name.' : 'No player found.'}</p>
              : shown.map((p) => {
                const used = mine.has(p.id) ? 'selected' : taken.has(p.id) ? 'other team' : null;
                return (
                  <button key={p.id} disabled={!!used || active === null} onClick={() => choose(p)} data-player={p.id}>
                    <span className="vp-pos">{p.position ?? '–'}</span>
                    <span className="vp-name"><b>{p.name}</b><small>{p.appearances ? `${p.starts} starts of ${p.appearances} · last played ${fmtDate(p.last_played_at, false)}` : 'has not played this season'}
                      {(p.moved || everyone) && p.last_team && <em> · {everyone ? 'last listed by' : 'since listed by'} {p.last_team}</em>}</small></span>
                    <span className="vp-shots" title="Shots this season in matches of the database">{used ?? `${p.shots}${p.shots_unknown ? '+?' : ''} sh`}</span>
                  </button>
                );
              })}
          </div>
        </div>
      </div>
      <div className="table-wrap">
        <table className="dense vp-eleven">
          <thead><tr><th>Player</th><th>Position</th><th title="Your note. No model uses it.">Role (note only)</th><th /></tr></thead>
          <tbody>{draft.places.map((p, i) => (
            <tr key={i} className={active === i ? 'vx-on' : ''}>
              <td><button className="mu-toggle" onClick={() => setActive(i)}>{p.player?.name ?? <span className="faint">empty</span>}</button>
                {p.player && p.player.usual && p.player.usual !== POSITIONS[p.position] && <span className="prov" title="His most frequent position when starting this season">usually {GROUP_NAME[p.player.usual].toLowerCase()}</span>}</td>
              <td><select aria-label={`Position of place ${i + 1}`} value={p.position} onChange={(e) => onChange(set(i, { position: e.target.value as Position }))}>{(Object.keys(POSITIONS) as Position[]).map((x) => <option key={x}>{x}</option>)}</select></td>
              <td><select aria-label={`Role of place ${i + 1}`} disabled={!p.player} value={p.player?.role ?? ''} onChange={(e) => onChange(set(i, { player: { ...p.player!, role: e.target.value || null } }))}><option value="">–</option>{ROLES.map((r) => <option key={r}>{r}</option>)}</select></td>
              <td><button className="mu-toggle" disabled={!p.player} aria-label={`Remove ${p.player?.name ?? 'nobody'}`} onClick={() => { onChange(set(i, { player: null })); setActive(i); }}>✕</button></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className={todo.length ? 'muted' : 'faint'} style={{ margin: 0 }}>{todo.length ? `Still needed: ${todo.join(', ')}.` : 'The line-up is complete. It is your intended eleven, not a confirmed one.'}</p>
    </div>
  );
}
