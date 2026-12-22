import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api.ts';
import { Empty, ErrorBox, Loading, Panel, fmtDate, fmtNum } from './ui.tsx';

type Status = 'validated' | 'preliminary' | 'unavailable';
type Side = 'home' | 'away' | 'total';

const CHIP: Record<Status, string> = { validated: 's-collected', preliminary: 's-partial', unavailable: 's-unavailable' };
const Badge = ({ s }: { s: Status }) => <span className={`chip ${CHIP[s]}`}>{s[0].toUpperCase() + s.slice(1)}</span>;

const REASON: Record<string, string> = {
  gain_not_proven: 'Better than simple averages in the test, but 150 matches are too few to prove it.',
  simple_average_as_good: 'Better than the league average, but the two teams’ plain average was just as good.',
  no_better_than_league: 'No better than the league average in the test.',
  worse_than_simple_average: 'Worse than a simple average in the test.',
  intervals_unreliable: 'The intervals did not hold the share of results they should.',
  too_rare: 'Too few events this season.',
};
const BASELINE: Record<string, string> = {
  league_mean: 'league average', league_venue: 'league average by venue', season_avg: 'team season average', last5: 'team last 5', home_away: 'team average at this venue',
  total_league: 'league average total', total_teams: 'average total of the two teams', sum_league_mean: 'league average, summed', sum_season_avg: 'season averages, summed',
  sum_last5: 'last 5 averages, summed', sum_home_away: 'venue averages, summed',
};
const GROUPS: [string, string[]][] = [
  ['Shooting', ['shots', 'shots_on_target', 'shots_off_target', 'shots_blocked', 'saves']],
  ['Passing and possession', ['passes', 'passes_accurate', 'pass_accuracy', 'possession']],
  ['Set pieces and discipline', ['corners', 'offsides', 'fouls', 'yellow_cards', 'red_cards']],
  ['Duels and defending', ['tackles', 'tackles_won', 'interceptions', 'clearances', 'aerials_won', 'dribbles_won', 'dribbles_attempted']],
];
const pct = (p: number) => (p > 0 && p < 0.001 ? '<0.1%' : `${fmtNum(p * 100, 1)}%`);

function Cell({ f, unit }: { f: any; unit: string }) {
  if (!f) return <td className="n faint">not applicable</td>;
  if (f.status === 'unavailable') return <td className="n"><span title={f.reasons.map((r: string) => REASON[r]).join(' ')} className="faint">Unavailable</span></td>;
  return (
    <td className="n">
      <div className="mu-exp">{fmtNum(f.expected, f.expected >= 100 ? 0 : 1)}{unit}</div>
      <div className="mu-int">80% {f.interval80[0]}–{f.interval80[1]}{unit}</div>
      <div className="mu-int faint">95% {f.interval95[0]}–{f.interval95[1]}{unit}</div>
    </td>
  );
}

/** Full distribution; values are grouped when there are too many to draw one bar each. Bars inside the 80% interval are solid. */
export function Distribution({ f, side, unit }: { f: any; side: Side; unit: string }) {
  const { from, p } = f.distribution as { from: number; p: number[] };
  const step = Math.ceil(p.length / 36);
  const bars = Array.from({ length: Math.ceil(p.length / step) }, (_, i) => {
    const lo = from + i * step, hi = Math.min(lo + step, from + p.length) - 1;
    return { lo, hi, p: p.slice(i * step, (i + 1) * step).reduce((s, x) => s + x, 0) };
  });
  const max = Math.max(...bars.map((b) => b.p));
  return (
    <div>
      <div className={`mu-dist mu-${side}`} role="img" aria-label={`Distribution from ${from} to ${from + p.length - 1}, 80% interval ${f.interval80[0]} to ${f.interval80[1]}`}>
        {bars.map((b) => (
          <span key={b.lo} title={`${b.lo === b.hi ? b.lo : `${b.lo}–${b.hi}`}${unit}: ${pct(b.p)}`}>
            <i className={b.hi >= f.interval80[0] && b.lo <= f.interval80[1] ? '' : 'out'} style={{ height: `${(b.p / max) * 100}%` }} />
          </span>
        ))}
      </div>
      <div className="mu-axis"><span>{from}{unit}</span><span>{from + p.length - 1}{unit}</span></div>
    </div>
  );
}

const overLine = (f: any, line: number) => {
  const { from, p } = f.distribution as { from: number; p: number[] };
  return p.reduce((s, x, i) => (from + i > line ? s + x : s), 0);
};

function Probabilities({ f, unit }: { f: any; unit: string }) {
  const [own, setOwn] = useState('');
  const line = own === '' ? NaN : Number(own);
  return (
    <table className="dense">
      <thead><tr><th>Line</th><th className="n">Over</th><th className="n">Under</th></tr></thead>
      <tbody>
        {f.over.map((o: any) => <tr key={o.line}><td>{o.line}{unit}</td><td className="n">{pct(o.p)}</td><td className="n">{pct(1 - o.p)}</td></tr>)}
        <tr>
          <td><input type="number" step="1" placeholder="own line, e.g. 9.5" aria-label="Own line" value={own} onChange={(e) => setOwn(e.target.value)} style={{ width: 140 }} /></td>
          {Number.isFinite(line) && line % 1 !== 0
            ? <><td className="n">{pct(Math.min(1, overLine(f, line)))}</td><td className="n">{pct(Math.max(0, 1 - overLine(f, line)))}</td></>
            : <td colSpan={2} className="n faint">{own === '' ? '' : 'use a half line (x.5)'}</td>}
        </tr>
      </tbody>
    </table>
  );
}

function Calculation({ m, home, away }: { m: any; home: string; away: string }) {
  const share = m.kind === 'share';
  const row = (who: string, vs: string, c: any, inp: any, opp: any, venue: 'home' | 'away') => {
    const term = (x: number) => (share ? `${x >= 0 ? '+' : '−'}${fmtNum(Math.abs(x), 1)}` : `× ${x.toFixed(2)}`);
    const own = venue === 'home' ? inp.homeFor : inp.awayFor, allowed = venue === 'home' ? opp.awayAllowed : opp.homeAllowed;
    return (
      <tr>
        <td><b>{who}</b> ({venue})</td>
        <td className="n">{fmtNum(c.level, 1)}</td>
        <td className="n">{term(c.attack)}</td>
        <td className="n" title={`What ${vs} allows compared with the league`}>{term(c.opponent)}</td>
        <td className="n"><b>{fmtNum(c.mean, 1)}</b></td>
        <td className="n">{fmtNum(own, 1)}</td>
        <td className="n">{fmtNum(allowed, 1)}</td>
        <td className="n">{[3, 5, 10].map((n) => fmtNum(inp[`last${n}For`], 1)).join(' / ')}</td>
      </tr>
    );
  };
  return (
    <div className="table-wrap">
      <table className="dense">
        <thead>
          <tr><th>Team</th><th className="n">League level</th><th className="n">Own strength</th><th className="n">Opponent allows</th><th className="n">Expected</th>
            <th className="n">Own avg here</th><th className="n">Opponent allowed avg</th><th className="n">Last 3 / 5 / 10</th></tr>
        </thead>
        <tbody>
          {row(home, away, m.calculation.home, m.inputs.home, m.inputs.away, 'home')}
          {row(away, home, m.calculation.away, m.inputs.away, m.inputs.home, 'away')}
        </tbody>
      </table>
      <p className="faint mu-note">The four middle columns are the calculation. The last three are raw averages for comparison: recent form and separate home/away strengths were tested and did not improve the forecasts, so they are not used.</p>
    </div>
  );
}

function Evidence({ f, label, unit }: { f: any; label: string; unit: string }) {
  const e = f.evidence;
  return (
    <tr>
      <td>{label}</td><td><Badge s={f.status} /></td>
      <td className="n">{fmtNum(e.mae, 2)}{unit}</td><td className="n">{fmtNum(e.baselineMae, 2)}{unit}</td><td>{BASELINE[e.baseline] ?? e.baseline}</td>
      <td className="n">{e.crpsGainPct >= 0 ? '+' : '−'}{fmtNum(Math.abs(e.crpsGainPct), 1)}%</td>
      <td className="n">{pct(e.coverage80.observed)} / {pct(e.coverage80.expected)}</td><td className="n">{pct(e.coverage95.observed)} / {pct(e.coverage95.expected)}</td>
    </tr>
  );
}

function Detail({ m, home, away }: { m: any; home: string; away: string }) {
  const unit = m.kind === 'share' ? '%' : '';
  const sides: [Side, string][] = [['home', home], ['away', away], ['total', 'Match total']];
  return (
    <div className="mu-detail">
      <div className="grid g3">
        {sides.filter(([s]) => m[s]).map(([s, name]) => (
          <div key={s}>
            <h3>{name}</h3>
            {m[s].status === 'unavailable' ? <p className="muted">Unavailable. {m[s].reasons.map((r: string) => REASON[r]).join(' ')}</p> : <><Distribution f={m[s]} side={s} unit={unit} /><Probabilities f={m[s]} unit={unit} /></>}
          </div>
        ))}
      </div>
      {m.calculation && <><h3>How the expected values are calculated</h3><Calculation m={m} home={home} away={away} /></>}
      <h3>Test on matches the model had not seen</h3>
      <div className="table-wrap">
        <table className="dense">
          <thead><tr><th>Forecast</th><th>Status</th><th className="n">Mean error</th><th className="n">Baseline error</th><th>Best simple baseline</th><th className="n">Accuracy gain</th><th className="n">In 80% / expected</th><th className="n">In 95% / expected</th></tr></thead>
          <tbody>
            <Evidence f={m.home} label="Team" unit={unit} />
            {m.total && <Evidence f={m.total} label="Match total" unit="" />}
          </tbody>
        </table>
      </div>
      <p className="faint mu-note">{[...new Set([...m.home.reasons.map((r: string) => `Team: ${REASON[r]}`), ...(m.total?.reasons ?? []).map((r: string) => `Match total: ${REASON[r]}`)])].join(' ')} Accuracy gain compares whole distributions (CRPS).</p>
    </div>
  );
}

function Results({ data }: { data: any }) {
  const [open, setOpen] = useState<string | null>('shots');
  const home = data.home.name, away = data.away.name;
  const by = new Map(data.metrics.map((m: any) => [m.key, m]));
  return (
    <>
      {GROUPS.map(([group, keys]) => (
        <Panel key={group} title={group} pad={false}>
          <div className="table-wrap">
            <table className="mu-table">
              <thead><tr><th>Metric</th><th className="n"><i className="dot mu-dot-home" /> {home}</th><th className="n"><i className="dot mu-dot-away" /> {away}</th><th className="n">Match total</th><th>Status</th></tr></thead>
              <tbody>
                {keys.map((k) => by.get(k) as any).filter(Boolean).flatMap((m): ReactNode[] => {
                  const unit = m.kind === 'share' ? '%' : '', isOpen = open === m.key;
                  return [
                    <tr key={m.key}>
                      <td><button className="mu-toggle" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : m.key)}><span aria-hidden>{isOpen ? '▾' : '▸'}</span> {m.label}</button></td>
                      <Cell f={m.home} unit={unit} /><Cell f={m.away} unit={unit} /><Cell f={m.total} unit={unit} />
                      <td><div className="mu-status"><span><small>Teams</small> <Badge s={m.home.status} /></span>{m.total && <span><small>Total</small> <Badge s={m.total.status} /></span>}</div></td>
                    </tr>,
                    isOpen && <tr key={`${m.key}-d`} className="mu-open"><td colSpan={5}><Detail m={m} home={home} away={away} /></td></tr>,
                  ];
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      ))}
    </>
  );
}

export default function Matchup() {
  const [home, setHome] = useState('');
  const [away, setAway] = useState('');
  const [asked, setAsked] = useState<{ homeTeamId: string; awayTeamId: string } | null>(null);
  const teams = useQuery({ queryKey: ['matchup-teams'], queryFn: () => api('/api/predictions/matchup/teams') });
  const q = useQuery({ queryKey: ['matchup', asked], enabled: !!asked, queryFn: () => api(`/api/predictions/matchup${qs(asked!)}`) });
  const name = (id: string) => teams.data?.teams.find((t: any) => String(t.id) === id)?.name;
  const ready = !!home && !!away && home !== away;
  // A new selection drops the old forecast, so numbers on screen always belong to the teams shown above them.
  const choose = (set: (v: string) => void) => (v: string) => { set(v); setAsked(null); };
  const select = (id: string, label: string, value: string, other: string, set: (v: string) => void) => (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} required value={value} onChange={(e) => choose(set)(e.target.value)}>
        <option value="">Select…</option>
        {(teams.data?.teams ?? []).map((t: any) => <option key={t.id} value={t.id} disabled={String(t.id) === other}>{t.name}</option>)}
      </select>
    </div>
  );
  if (teams.isLoading) return <Loading />;
  if (teams.error) return <ErrorBox error={teams.error} />;
  return (
    <>
      <Panel>
        <form className="mu-form" onSubmit={(e) => { e.preventDefault(); if (ready) setAsked({ homeTeamId: home, awayTeamId: away }); }}>
          {select('mu-home', 'Home team', home, away, setHome)}
          {select('mu-away', 'Away team', away, home, setAway)}
          <button className="primary" type="submit" disabled={!ready || q.isFetching}>Generate Predictions</button>
        </form>
        <div className="mu-fixture" aria-live="polite">
          <div><small>Home</small><b className={home ? 'home-c' : 'faint'}>{name(home) ?? 'Not selected'}</b></div>
          <span className="muted">vs</span>
          <div><small>Away</small><b className={away ? 'away-c' : 'faint'}>{name(away) ?? 'Not selected'}</b></div>
        </div>
      </Panel>
      {!asked ? <Panel><Empty>{ready ? 'Press Generate Predictions.' : 'Select both a home team and an away team.'}</Empty></Panel>
        : q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : (
          <>
            <div className="notice">
              Fitted on {q.data.model.matches} {q.data.model.competition} {q.data.model.season} matches up to {fmtDate(q.data.model.trainedUntil, false)}, tested on {q.data.model.testMatches} of them in time order.{' '}
              <b>Validated</b>: proven better than simple averages. <b>Preliminary</b>: plausible, not proven. <b>Unavailable</b>: failed the test, so no number is shown. Line-ups, injuries and referee are not considered.
            </div>
            <Results key={`${q.data.home.id}-${q.data.away.id}`} data={q.data} />
          </>
        )}
    </>
  );
}
