import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api.ts';
import { Distribution } from './Matchup.tsx';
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
          <div className="mu-exp">{sides[s].expected.toFixed(2)} cards</div>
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

function Clubs({ clubs, match, f }: { clubs: any; match: any; f: any }) {
  const x = (v: number, sd: number) => <td className="n" title={`Plausible range ${(v * Math.exp(-1.28 * sd)).toFixed(2)}–${(v * Math.exp(1.28 * sd)).toFixed(2)} (80%)`}>× {v.toFixed(2)}</td>;
  return (
    <>
      <div className="table-wrap">
        <table className="dense">
          <thead><tr><th>Club</th><th className="n">Gets</th><th className="n">Opponents get against it</th></tr></thead>
          <tbody>{(['home', 'away'] as const).map((s) => (
            <tr key={s}><td><b>{f[s]}</b></td>{x(clubs[s].gets, clubs[s].getsSd)}{x(clubs[s].induces, clubs[s].inducesSd)}</tr>
          ))}</tbody>
        </table>
      </div>
      <div className="table-wrap" style={{ marginTop: 12 }}>
        <table className="dense" data-match>
          <thead><tr><th>This match</th><th></th><th className="n">Effect on yellow cards of both teams</th></tr></thead>
          <tbody>
            <tr><td><b>Derby</b></td><td>{match.derby ? 'Yes, on the list of derbies' : 'No'}</td><td className="n">× {match.derbyEffect.toFixed(2)}</td></tr>
            <tr><td><b>Difference in strength</b></td><td>{Math.abs(match.gap) < 0.1 ? 'Almost none' : `${match.gap > 0 ? f.home : f.away} stronger`}</td><td className="n">× {match.gapEffect.toFixed(2)}</td></tr>
          </tbody>
        </table>
      </div>
      <p className="faint mu-note">Yellow cards compared with an average club of the league (× 1.00), adjusted for the opponents each club has met. The strength comes from the goals of earlier matches; the more one-sided a match, the fewer cards.</p>
    </>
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
              {SIDES.map((s) => <td className="n" key={s}><b>{r.sides[s].expected.toFixed(2)}</b> <span className="faint">{r.sides[s].interval80.join('–')}</span></td>)}</tr>
          ))}
          {actual && <tr className="vx-actual"><td colSpan={3}><b>Actual result</b></td>{SIDES.map((s) => <td className="n" key={s}><b>{actual[s]}</b></td>)}</tr>}
        </tbody>
      </table></div>
    </Panel>
  );
}

function Forecast({ id }: { id: string }) {
  const q = useQuery({ queryKey: ['nemesis-forecast', id], queryFn: () => api(`/api/nemesis/forecast${qs({ matchId: id })}`) });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data, f = d.fixture, m = d.models[0];
  return (
    <>
      {!m ? <Panel title={`${f.home} – ${f.away}`}><Empty>{d.status === 'closed' ? d.reason : <><b>No forecast.</b> {d.reason}</>}</Empty></Panel> : (
        <Panel title={`${f.home} – ${f.away}`} right={<span className="muted">{fmtDate(f.kickoff_at)}</span>}>
          <p className="muted" style={{ marginTop: 0 }}><span className="mono">{m.version}</span> · Learned from {m.learnedMatches} matches of this league this season, up to {fmtDate(m.learnedThrough, false)}. {m.archivedAt ? `Archived ${fmtDate(m.archivedAt)}.` : `Preview: archived automatically from ${d.archiveDays} days before kickoff.`}</p>
          {d.notImported > 0 && <div className="notice warn" style={{ marginBottom: 12 }}>{d.notImported} earlier {d.notImported === 1 ? 'match' : 'matches'} of these clubs {d.notImported === 1 ? 'is' : 'are'} not imported or not verified, so the forecast does not know {d.notImported === 1 ? 'it' : 'them'}.</div>}
          <Outputs sides={m.sides} f={f} />
          <p className="faint mu-note">Yellow card 1, straight red card 2, yellow and second yellow 3 together. Only cards of players on the pitch count: not of coaches, of substitutes on the bench or of players already taken off.</p>
          <h3 style={{ marginTop: 18 }}>Behind the forecast</h3>
          <Clubs clubs={m.clubs} match={m.match} f={f} />
        </Panel>
      )}
      {m && <SavePanel key={m.snapshot} market="cards" f={f} model={m.name} snapshot={m.snapshot} sides={m.sides} opensAt={m.archivedAt ? null : new Date(Date.parse(f.kickoff_at) - d.archiveDays * 86_400_000)} />}
      <SavedForMatch id={f.id} />
      {d.archived.length > 0 && <Snapshots rows={d.archived} f={f} actual={d.actual} />}
    </>
  );
}

function Fixtures({ rows, league, match }: { rows: any[]; league: string; match: string }) {
  return (
    <Panel title="Upcoming matches" right={<span className="faint">expected cards</span>} pad={false}>
      <div className="table-wrap" style={{ maxHeight: 420, overflowY: 'auto' }}><table className="dense">
        <thead><tr><th>Kickoff</th><th>Match</th><th className="n">Home</th><th className="n">Away</th><th className="n">Match total</th><th className="n">Total, 80%</th></tr></thead>
        <tbody>{rows.map((x) => (
          <tr key={x.id} className={String(x.id) === match ? 'vx-actual' : ''}><td>{fmtDate(x.kickoff_at)}</td><td><Link className="link" to={`?tab=nemesis&league=${league}&match=${x.id}`}>{x.home} – {x.away}</Link></td>
            {SIDES.map((s) => <td className="n" key={s}>{x.expected ? <b>{x.expected[s].toFixed(2)}</b> : '—'}</td>)}<td className="n">{x.interval80?.join('–') ?? '—'}</td></tr>
        ))}</tbody>
      </table></div>
    </Panel>
  );
}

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
        <div className="notice warn">Cards are hard to forecast: even a good forecast is only slightly better than an average. For the match total {m.name} is better than the league average. Against a club's own average and the average of both clubs its lead is small and not proven: it could be chance, and for the away team there is none against the average of both clubs. Looked back on {t.matches} matches of {t.season}. The settings come from earlier seasons only, but these matches had already been used in research, so this is not an independent proof. The Record tab will show how the archived forecasts do on matches that had not been played.</div>
        <div className="table-wrap" style={{ marginTop: 12 }}><table className="dense">
          <thead><tr><th>League</th><th className="n">Matches learned this season</th><th className="n">Not proven, left out</th><th className="n">Matches of earlier seasons</th><th className="n">CRPS of the total</th><th className="n">Average of both clubs</th></tr></thead>
          <tbody>{info.competitions.map((c: any) => { const x = t.by_league[c.name]; return <tr key={c.id}><td>{c.name}</td><td className="n">{c.proven}</td><td className="n">{c.notProven}</td><td className="n">{m.history.matches[c.name] || 'none'}</td><td className="n">{x?.total.crps.toFixed(2) ?? '—'}</td><td className="n">{x?.twoTeamAverage.crps.toFixed(2) ?? '—'}</td></tr>; })}</tbody>
        </table></div>
        <p className="faint mu-note">A card after the final whistle counts when the player was on the pitch until then; a bookmaker may settle that differently. The referee is not considered: it helps a little to know who that is, but WhoScored did not name one days before the match. The league situation (title, Europe, relegation) was tested and did not improve the forecast. Line-ups, suspensions and injuries are not considered.</p>
      </div>
    </Panel>
  );
}

function Record({ league }: { league: string }) {
  const q = useQuery({ queryKey: ['nemesis-record', league], queryFn: () => api(`/api/nemesis/record${qs({ competitionId: league })}`) });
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
            <tr key={m.id}><td>{fmtDate(m.kickoff_at)}</td><td>{m.home} – {m.away}</td><td className="n">{m.expected ? SIDES.map((s) => m.expected[s].toFixed(2)).join(' / ') : '—'}</td><td className="n">{m.interval80?.join('–') ?? '—'}</td>
              <td className="n"><b>{m.actual ? SIDES.map((s) => m.actual[s]).join(' / ') : '—'}</b></td><td className="n">{m.snapshots}</td></tr>
          ))}</tbody>
        </table></div>
      </Panel>
    </>
  );
}

export default function Nemesis() {
  // League, match and view are in the address, so a forecast can be linked to and survives a reload.
  const info = useQuery({ queryKey: ['nemesis-model'], queryFn: () => api('/api/nemesis/model') });
  const [params, setParams] = useSearchParams(), league = params.get('league') ?? '', match = params.get('match') ?? '', asked = params.get('view'), view = asked === 'record' || asked === 'saved' ? asked : 'forecast';
  const go = (next: Record<string, string>) => setParams(Object.fromEntries(Object.entries({ tab: 'nemesis', view: view === 'forecast' ? '' : view, league, match, ...next }).filter(([, v]) => v)), { replace: true });
  const fixtures = useQuery({ queryKey: ['nemesis-fixtures', league], enabled: !!league && view === 'forecast', queryFn: () => api(`/api/nemesis/fixtures${qs({ competitionId: league })}`) });
  if (info.isLoading) return <Loading />;
  if (info.error) return <ErrorBox error={info.error} />;
  const list = fixtures.data?.fixtures ?? [];
  return (
    <>
      <div className="tabs">{([['forecast', 'Forecast'], ['saved', 'Saved'], ['record', 'Record']] as const).map(([k, name]) => <button key={k} className={view === k ? 'on' : ''} onClick={() => go({ view: k === 'forecast' ? '' : k })}>{name}</button>)}</div>
      {view === 'saved' ? <Results market="cards" /> : <><Panel>
        <div className="mu-form">
          <div className="field"><label htmlFor="nm-league">League</label>
            <select id="nm-league" value={league} onChange={(e) => go({ league: e.target.value, match: '' })}>
              <option value="">{view === 'record' ? 'All' : 'Select…'}</option>{info.data.competitions.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
        </div>
      </Panel>
      {view === 'record' ? <Record league={league} /> : (
        <>
          {match && <Forecast key={match} id={match} />}
          {league && (fixtures.isLoading ? <Loading /> : fixtures.error ? <ErrorBox error={fixtures.error} /> : list.length ? <Fixtures rows={list} league={league} match={match} /> : <Panel><Empty>No upcoming matches in the calendar.</Empty></Panel>)}
          <About info={info.data} />
        </>
      )}</>}
    </>
  );
}
