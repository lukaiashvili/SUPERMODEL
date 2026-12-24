import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api.ts';
import { Distribution } from './Matchup.tsx';
import { Combos, CombosNote, CombosRecord, SavedCombos, together } from './Combos.tsx';
import { noBetter, OddsPanel, OddsRecord } from './Odds.tsx';
import Results, { SavedForMatch, SavePanel } from './Saved.tsx';
import { Empty, ErrorBox, Loading, Panel, fmtDate } from './ui.tsx';

type Side = 'home' | 'away' | 'total';
const SIDES: Side[] = ['home', 'away', 'total'];
const NAME = { home: 'Home', away: 'Away', total: 'Match total' };
const pct = (x: number) => (x > 0 && x < 0.001 ? '<0.1%' : x > 0.999 && x < 1 ? '>99.9%' : `${(x * 100).toFixed(1)}%`);

/** The bars of the shared chart, without both long tails of counts that practically never happen. */
const bars = (s: any) => {
  let from = 0, to = s.pmf.length;
  while (from < to - 1 && s.pmf[from] < 1e-3) from++;
  while (to > from + 1 && s.pmf[to - 1] < 1e-3) to--;
  return { interval80: s.interval80, distribution: { from, p: s.pmf.slice(from, to) } };
};

function Outputs({ sides, f }: { sides: any; f: any }) {
  const name = { home: f.home, away: f.away, total: 'Match total' };
  return (
    <div className="grid g3">
      {SIDES.map((s) => (
        <div key={s} data-side={s}>
          <h3>{name[s]}</h3>
          <div className="mu-exp">{sides[s].expected.toFixed(1)} corners</div>
          <div className="mu-int">80% {sides[s].interval80.join('–')} · 95% {sides[s].interval95.join('–')}</div>
          <Distribution f={bars(sides[s])} side={s} unit="" />
          <table className="dense">
            <thead><tr><th>Line</th><th className="n">Over</th><th className="n">Under</th></tr></thead>
            <tbody>{sides[s].over.map((o: any) => <tr key={o.line}><td>{o.line}</td><td className="n">{pct(o.over)}</td><td className="n">{pct(o.under)}</td></tr>)}</tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

function Clubs({ clubs, f }: { clubs: any; f: any }) {
  const x = (v: number, sd?: number) => <td className="n" title={sd && `Plausible range ${(v * Math.exp(-1.28 * sd)).toFixed(2)}–${(v * Math.exp(1.28 * sd)).toFixed(2)} (80%)` || undefined}>× {v.toFixed(2)}</td>;
  return (
    <div className="table-wrap">
      <table className="dense">
        <thead><tr><th>Club</th><th className="n">Corners won</th><th className="n">Corners conceded</th><th className="n">Shots taken</th><th className="n">Shots allowed</th></tr></thead>
        <tbody>{(['home', 'away'] as const).map((s) => (
          <tr key={s}><td><b>{f[s]}</b></td>{x(clubs[s].wins, clubs[s].winsSd)}{x(clubs[s].concedes, clubs[s].concedesSd)}{x(clubs[s].shots)}{x(clubs[s].shotsAgainst)}</tr>
        ))}</tbody>
      </table>
      <p className="faint mu-note">Compared with an average club of the league (× 1.00), adjusted for the opponents each club has met. The forecast of corners uses both, corners somewhat more than shots.</p>
    </div>
  );
}

function Snapshots({ rows, f, actual }: { rows: any[]; f: any; actual: any }) {
  return (
    <Panel title="Archived forecasts of this match" pad={false}>
      <div className="table-wrap"><table className="dense">
        <thead><tr><th>Model</th><th>Archived</th><th className="n">Matches learned</th><th className="n">{f.home}</th><th className="n">{f.away}</th><th className="n">Match total</th></tr></thead>
        <tbody>
          {[...rows].reverse().map((r) => (
            <tr key={r.sha256}><td title={r.version}>{r.name}</td><td>{fmtDate(r.predictedAt)}{r.preMatch !== true && <span className="prov" title="The known kickoff times disagree, so this forecast is not scored.">kickoff unclear</span>}</td><td className="n">{r.learnedMatches}</td>
              {SIDES.map((s) => <td className="n" key={s}><b>{r.sides[s].expected.toFixed(1)}</b> <span className="faint">{r.sides[s].interval80.join('–')}</span></td>)}</tr>
          ))}
          {actual && <tr className="vx-actual"><td colSpan={3}><b>Actual result</b></td>{SIDES.map((s) => <td className="n" key={s}><b>{actual[s]}</b></td>)}</tr>}
        </tbody>
      </table></div>
    </Panel>
  );
}

function Forecast({ id, info }: { id: string; info: any }) {
  const q = useQuery({ queryKey: ['corners-forecast', id], queryFn: () => api(`/api/corners/forecast${qs({ matchId: id })}`) });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data, f = d.fixture, m = d.models[0], league = info.competitions.find((c: any) => c.id === f.competition_id)?.name, t = info.model.test.by_league[league], shots = d.shots?.model ? d.shots : null;
  return (
    <>
      {!m ? <Panel title={`${f.home} – ${f.away}`}><Empty>{d.status === 'closed' ? d.reason : <><b>No forecast.</b> {d.reason}</>}</Empty></Panel> : (
        <Panel title={`${f.home} – ${f.away}`} right={<span className="muted">{fmtDate(f.kickoff_at)}</span>}>
          <p className="muted" style={{ marginTop: 0 }}><span className="mono">{m.version}</span> · Learned from {m.learnedMatches} matches of this league this season, up to {fmtDate(m.learnedThrough, false)}. {m.archivedAt ? `Archived ${fmtDate(m.archivedAt)}.` : `Preview: archived automatically from ${d.archiveDays} days before kickoff.`}</p>
          {d.notImported > 0 && <div className="notice warn" style={{ marginBottom: 12 }}>{d.notImported} earlier {d.notImported === 1 ? 'match' : 'matches'} of these clubs {d.notImported === 1 ? 'is' : 'are'} not imported or not verified, so the forecast does not know {d.notImported === 1 ? 'it' : 'them'}.</div>}
          <Outputs sides={m.sides} f={f} />
          <h3 style={{ marginTop: 18 }}>What the model knows about both clubs</h3>
          <Clubs clubs={m.clubs} f={f} />
        </Panel>
      )}
      {m && <SavePanel key={m.snapshot} market="corners" f={f} model={m.name} snapshot={m.snapshot} sides={m.sides} opensAt={m.archivedAt ? null : new Date(Date.parse(f.kickoff_at) - d.archiveDays * 86_400_000)} />}
      {m && !shots && <div className="notice warn">No forecast of shots for this match, so there are no combinations. {d.shots.reason}</div>}
      <OddsPanel key={f.id} parts={[{ market: 'shots', models: shots ? [shots.model] : [] }, { market: 'corners', models: d.models }]} f={f} limits={t && noBetter(t.total.crps, t.twoTeamAverage.crps) ? `In ${league} the corners model was no better than a simple average of both clubs.` : null} opensAt={!m || m.archivedAt ? null : new Date(Date.parse(f.kickoff_at) - d.archiveDays * 86_400_000)} 
        extra={shots ? (prices) => <><Combos rows={together(shots.tables, prices)} f={f} title="Shots and corners on one slip (experimental)" /><CombosNote /></> : undefined} />
      <SavedCombos f={f} />
      <SavedForMatch id={f.id} />
      {d.archived.length > 0 && <Snapshots rows={d.archived} f={f} actual={d.actual} />}
    </>
  );
}

function Fixtures({ rows, league, match }: { rows: any[]; league: string; match: string }) {
  return (
    <Panel title="Upcoming matches" right={<span className="faint">expected corners</span>} pad={false}>
      <div className="table-wrap" style={{ maxHeight: 420, overflowY: 'auto' }}><table className="dense">
        <thead><tr><th>Kickoff</th><th>Match</th><th className="n">Home</th><th className="n">Away</th><th className="n">Match total</th><th className="n">Total, 80%</th></tr></thead>
        <tbody>{rows.map((x) => (
          <tr key={x.id} className={String(x.id) === match ? 'vx-actual' : ''}><td>{fmtDate(x.kickoff_at)}</td><td><Link className="link" to={`?tab=corners&league=${league}&match=${x.id}`}>{x.home} – {x.away}</Link></td>
            {SIDES.map((s) => <td className="n" key={s}>{x.expected ? <b>{x.expected[s].toFixed(1)}</b> : '—'}</td>)}<td className="n">{x.interval80?.join('–') ?? '—'}</td></tr>
        ))}</tbody>
      </table></div>
    </Panel>
  );
}

const LINKS: [string, string][] = [['total', 'All shots + all corners'], ['own', "A team's shots + its own corners"], ['cross', "A team's shots + corners of the opponent"], ['team_total', "A team's shots + all corners"], ['total_team', "All shots + a team's corners"]];
const AVERAGES: [string, string][] = [['League average', 'the league average'], ['Team average', "the club's own average"], ['Two-team average', 'the average of both clubs']];

function About({ info }: { info: any }) {
  const m = info.model, t = m.test, less = (x: number) => `${Math.abs(x).toFixed(1)}% ${x < 0 ? 'less' : 'more'}`;
  return (
    <Panel title={`${m.name} · ${m.version}`} pad={false}>
      <div className="table-wrap"><table className="dense">
        <thead><tr><th>Forecast</th><th className="n" title="Average distance between the expected value and the result">MAE</th><th className="n" title="Error of the whole distribution; lower is better">CRPS</th>{AVERAGES.map(([k, name]) => <th className="n" key={k} title="Error of the whole distribution (CRPS) compared with this average">Against {name}</th>)}<th className="n">Results in 80% / promised</th></tr></thead>
        <tbody>{SIDES.map((s) => (
          <tr key={s}><td>{NAME[s]}</td><td className="n"><b>{t[s].mae.toFixed(2)}</b></td><td className="n"><b>{t[s].crps.toFixed(3)}</b></td>{AVERAGES.map(([k]) => <td className="n" key={k}>{less(t.versus[k][s].percent)}</td>)}<td className="n">{pct(t[s].coverage['80'].observed)} / {pct(t[s].coverage['80'].promised)}</td></tr>
        ))}</tbody>
      </table></div>
      <div className="panel-b">
        <p className="mu-note">{m.about}</p>
        <div className="notice warn">Corners are hard to forecast. The error of the match total is {less(t.versus['League average'].total.percent)} than with the league average and {less(t.versus['Two-team average'].total.percent)} than with the average of both clubs; for single teams the gain is larger. Looked back on {t.matches} matches of {t.season}. The settings come from earlier seasons only, but these matches had already been looked at, so this is not an independent proof. The Record tab will show how the archived forecasts do on matches that had not been played.</div>
        <div className="table-wrap" style={{ marginTop: 12 }}><table className="dense">
          <thead><tr><th>League</th><th className="n">Matches learned this season</th><th className="n">Not proven, left out</th><th className="n">Matches of earlier seasons</th><th className="n">CRPS of the total</th><th className="n">Average of both clubs</th></tr></thead>
          <tbody>{info.competitions.map((c: any) => { const x = t.by_league[c.name]; return <tr key={c.id}><td>{c.name}</td><td className="n">{c.proven}</td><td className="n">{c.notProven}</td><td className="n">{m.history.matches[c.name] || 'none'}</td><td className="n">{x?.total.crps.toFixed(2) ?? '—'}</td><td className="n">{x?.twoTeamAverage.crps.toFixed(2) ?? '—'}</td></tr>; })}</tbody>
        </table></div>
        <h3 style={{ marginTop: 18 }}>Shots and corners together</h3>
        <div className="table-wrap" style={{ marginTop: 8 }} data-links><table className="dense">
          <thead><tr><th>Both over their middle line</th><th className="n">Multiplied chances</th><th className="n">Model with the link</th><th className="n">It happened</th></tr></thead>
          <tbody>{LINKS.map(([k, name]) => <tr key={k}><td>{name}</td>{(['product', 'promised', 'observed'] as const).map((x) => <td className="n" key={x}>{pct(t.links[k][x].over_over)}</td>)}</tr>)}</tbody>
        </table></div>
        <p className="mu-note">Teams that shoot more also win more corners in the same match, so both go Over together more often than multiplied odds assume, and the corners of the opponent less often. The link was measured on {(1368).toLocaleString('en')} matches of the two earlier seasons and checked on {t.links.matches} matches of {t.season}, where it was, if anything, a little stronger. Shots come from VORTEX C4: one model for all five leagues, and the one this link was measured with. That is no verdict on the other shot models.</p>
        <p className="faint mu-note">Shots and corners are counted as WhoScored does; a bookmaker may settle by another source. Line-ups, injuries and the importance of a match are not considered.</p>
      </div>
    </Panel>
  );
}

function Record({ league }: { league: string }) {
  const q = useQuery({ queryKey: ['corners-record', league], queryFn: () => api(`/api/corners/record${qs({ competitionId: league })}`) });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data;
  if (!d.archivedMatches) return <Panel><Empty>No forecast of {d.name} has been archived yet.</Empty></Panel>;
  return (
    <>
      <Panel title={`Live record of ${d.name}: ${d.scored} of ${d.archivedMatches} archived matches have a result`} pad={!d.scores}>
        {!d.scores ? <Empty>Scores appear once an archived match has been played and imported.</Empty> : (
          <div className="table-wrap"><table className="dense">
            <thead><tr><th>Forecast</th><th className="n">Results</th><th className="n">MAE</th><th className="n">Bias</th><th className="n">NLL</th><th className="n">CRPS</th><th className="n">In 80% / promised</th></tr></thead>
            <tbody>{SIDES.map((s) => (
              <tr key={s}><td>{NAME[s]}</td><td className="n">{d.scores[s].n}</td><td className="n">{d.scores[s].mae.toFixed(2)}</td><td className="n">{d.scores[s].bias > 0 ? '+' : ''}{d.scores[s].bias.toFixed(2)}</td><td className="n">{d.scores[s].nll.toFixed(3)}</td><td className="n">{d.scores[s].crps.toFixed(3)}</td>
                <td className="n">{pct(d.scores[s].coverage[80].observed)} / {pct(d.scores[s].coverage[80].promised)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Panel>
      <Panel title="Last forecast before kickoff" right={<span className="faint">home / away / total</span>} pad={false}>
        <div className="table-wrap"><table className="dense">
          <thead><tr><th>Kickoff</th><th>Match</th><th className="n">Expected</th><th className="n">Total, 80%</th><th className="n">Actual</th><th className="n">Snapshots</th></tr></thead>
          <tbody>{d.matches.map((m: any) => (
            <tr key={m.id}><td>{fmtDate(m.kickoff_at)}</td><td>{m.home} – {m.away}</td><td className="n">{m.expected ? SIDES.map((s) => m.expected[s].toFixed(1)).join(' / ') : '—'}</td><td className="n">{m.interval80?.join('–') ?? '—'}</td>
              <td className="n"><b>{m.actual ? SIDES.map((s) => m.actual[s]).join(' / ') : '—'}</b></td><td className="n">{m.snapshots}</td></tr>
          ))}</tbody>
        </table></div>
      </Panel>
    </>
  );
}

export default function Corners() {
  // League, match and view are in the address, so a forecast can be linked to and survives a reload.
  const info = useQuery({ queryKey: ['corners-model'], queryFn: () => api('/api/corners/model') });
  const [params, setParams] = useSearchParams(), league = params.get('league') ?? '', match = params.get('match') ?? '', asked = params.get('view'), view = asked === 'record' || asked === 'saved' ? asked : 'forecast';
  const go = (next: Record<string, string>) => setParams(Object.fromEntries(Object.entries({ tab: 'corners', view: view === 'forecast' ? '' : view, league, match, ...next }).filter(([, v]) => v)), { replace: true });
  const fixtures = useQuery({ queryKey: ['corners-fixtures', league], enabled: !!league && view === 'forecast', queryFn: () => api(`/api/corners/fixtures${qs({ competitionId: league })}`) });
  if (info.isLoading) return <Loading />;
  if (info.error) return <ErrorBox error={info.error} />;
  const list = fixtures.data?.fixtures ?? [];
  return (
    <>
      <div className="tabs">{([['forecast', 'Forecast'], ['saved', 'Saved'], ['record', 'Record']] as const).map(([k, name]) => <button key={k} className={view === k ? 'on' : ''} onClick={() => go({ view: k === 'forecast' ? '' : k })}>{name}</button>)}</div>
      {view === 'saved' ? <Results market="corners" /> : <><Panel>
        <div className="mu-form">
          <div className="field"><label htmlFor="co-league">League</label>
            <select id="co-league" value={league} onChange={(e) => go({ league: e.target.value, match: '' })}>
              <option value="">{view === 'record' ? 'All' : 'Select…'}</option>{info.data.competitions.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
        </div>
      </Panel>
      {view === 'record' ? <><Record league={league} /><CombosRecord league={league} /><OddsRecord market="corners" league={league} title="Corners against the bookmaker" /><OddsRecord market="shots" league={league} title="Shots against the bookmaker" /></> : (
        <>
          {match && <Forecast key={match} id={match} info={info.data} />}
          {league && (fixtures.isLoading ? <Loading /> : fixtures.error ? <ErrorBox error={fixtures.error} /> : list.length ? <Fixtures rows={list} league={league} match={match} /> : <Panel><Empty>No upcoming matches in the calendar.</Empty></Panel>)}
          <About info={info.data} />
        </>
      )}</>}
    </>
  );
}
