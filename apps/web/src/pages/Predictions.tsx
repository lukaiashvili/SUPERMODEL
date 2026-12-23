import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Empty, ErrorBox, Loading, Panel, fmtNum } from '../components/ui.tsx';
import Kairos from '../components/Kairos.tsx';
import Maximus from '../components/Maximus.tsx';
import Matchup from '../components/Matchup.tsx';
import TeamMarkets from '../components/TeamMarkets.tsx';
import Vortex from '../components/Vortex.tsx';
import VortexPlayer from '../components/VortexPlayer.tsx';
import { useFilters } from './Matches.tsx';

const MARKETS = [
  ['shotsTotal', 'Team total shots', 12.5], ['shotsOnTarget', 'Team shots on target', 4.5], ['cornersTotal', 'Corners', 5.5],
  ['offsidesCaught', 'Offsides', 1.5], ['foulsCommited', 'Fouls', 10.5], ['derived:yellowCards', 'Yellow cards', 1.5],
  ['tackleSuccessful', 'Tackles won', 8.5], ['derived:goalkeeperSaves', 'Goalkeeper saves', 2.5],
] as const;

export default function Predictions() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab');
  const tab = requested === 'vortex' || requested === 'vortex-player' || requested === 'kairos' || requested === 'maximus' || requested === 'baseline' || requested === 'markets' ? requested : 'matchup';
  const setTab = (next: typeof tab) => setParams(next === 'matchup' ? {} : { tab: next }, { replace: true });
  const crumb = tab === 'matchup' ? 'Match-specific forecasts, adjusted for the opponent'
    : tab === 'vortex' ? 'Team total shots in five leagues, with the model you choose'
    : tab === 'vortex-player' ? 'Shots of every starter in the line-ups you build'
    : tab === 'kairos' ? 'Offsides of both teams and the match in five leagues'
    : tab === 'maximus' ? 'Throw-ins of both teams and the match in five leagues'
    : tab === 'baseline' ? 'One team against an average opponent (baseline)'
    : 'Team betting markets across the five major leagues';
  return (
    <>
      <TopBar title="Predictions" crumbs={crumb} />
      <div className="page">
        <div className="tabs">
          <button className={tab === 'matchup' ? 'on' : ''} onClick={() => setTab('matchup')}>Matchup</button>
          <button className={tab === 'vortex' ? 'on' : ''} onClick={() => setTab('vortex')}>VORTEX</button>
          <button className={tab === 'vortex-player' ? 'on' : ''} onClick={() => setTab('vortex-player')}>VORTEX Player</button>
          <button className={tab === 'kairos' ? 'on' : ''} onClick={() => setTab('kairos')}>KAIROS Offsides</button>
          <button className={tab === 'maximus' ? 'on' : ''} onClick={() => setTab('maximus')}>MAXIMUS Throw-Ins</button>
          <button className={tab === 'baseline' ? 'on' : ''} onClick={() => setTab('baseline')}>Team baseline</button>
          <button className={tab === 'markets' ? 'on' : ''} onClick={() => setTab('markets')}>Team markets</button>
        </div>
        {tab === 'matchup' ? <Matchup /> : tab === 'vortex' ? <Vortex /> : tab === 'vortex-player' ? <VortexPlayer /> : tab === 'kairos' ? <Kairos /> : tab === 'maximus' ? <Maximus /> : tab === 'baseline' ? <TeamBaseline /> : <TeamMarkets />}
      </div>
    </>
  );
}

function TeamBaseline() {
  const f = useFilters();
  const [teamId, setTeamId] = useState('');
  const [market, setMarket] = useState(0);
  const [line, setLine] = useState<number>(MARKETS[0][2]);
  const [venue, setVenue] = useState('all');
  const [statKey] = [MARKETS[market][0]];
  const q = useQuery({ queryKey: ['pred', teamId, statKey, line, venue], enabled: !!teamId, queryFn: () => api(`/api/predictions/team${qs({ teamId, statKey, line, venue })}`) });
  return (
    <>
        <div className="notice warn">Baseline models only: Poisson and Negative Binomial with shrinkage to the league mean, evaluated walk-forward (each match predicted only from earlier matches). With few imported matches the output is not meaningful. Nothing here is a claim of profitability; bookmaker odds comparison is a later stage (tables already exist).</div>
        <div className="filters">
          <div className="field"><label>Team</label><select value={teamId} onChange={(e) => setTeamId(e.target.value)}><option value="">Select a team…</option>{(f.data?.teams ?? []).map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
          <div className="field"><label>Market</label><select value={market} onChange={(e) => { const i = Number(e.target.value); setMarket(i); setLine(MARKETS[i][2]); }}>{MARKETS.map((m, i) => <option key={m[0]} value={i}>{m[1]}</option>)}</select></div>
          <div className="field"><label>Line (over)</label><input type="number" step="0.5" style={{ width: 90 }} value={line} onChange={(e) => setLine(Number(e.target.value))} /></div>
          <div className="field"><label>Venue</label><select value={venue} onChange={(e) => setVenue(e.target.value)}><option value="all">All</option><option value="home">Home</option><option value="away">Away</option></select></div>
        </div>
        {!teamId ? <Panel><Empty>Choose a team and market.</Empty></Panel> : q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : (
          <>
            <Panel title={`${q.data.team.name} — ${q.data.label}: ${q.data.observations} observations`}>
              {q.data.observations < 4 && <div className="notice" style={{ marginBottom: 12 }}>Only {q.data.observations} match(es) available. Models need at least 3 prior matches to predict and 4 to evaluate.</div>}
              <div className="grid g2">
                {q.data.models.map((m: any) => (
                  <div key={m.model} className="panel" style={{ background: 'var(--panel-2)' }}>
                    <div className="panel-h"><h3>{m.model}</h3></div>
                    <div className="panel-b">
                      {m.next ? <p>Next-match expected value <b>{fmtNum(m.next.mean)}</b> · P(over {line}) = <b>{fmtNum(m.next.probOver * 100, 1)}%</b></p> : <p className="muted">Not enough history to predict.</p>}
                      {m.evaluation.n ? (
                        <table className="dense"><tbody>
                          <tr><td>Evaluated matches</td><td className="n">{m.evaluation.n}</td></tr>
                          <tr><td>MAE</td><td className="n">{fmtNum(m.evaluation.mae, 3)}</td></tr>
                          <tr><td>RMSE</td><td className="n">{fmtNum(m.evaluation.rmse, 3)}</td></tr>
                          <tr><td>Brier (over {line})</td><td className="n">{fmtNum(m.evaluation.brier, 4)}</td></tr>
                          <tr><td>Log loss</td><td className="n">{fmtNum(m.evaluation.logLoss, 4)}</td></tr>
                          <tr><td>80% interval coverage</td><td className="n">{fmtNum(m.evaluation.interval80Coverage * 100, 1)}%</td></tr>
                        </tbody></table>
                      ) : <p className="faint">{m.evaluation.note}</p>}
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
            <Panel title="History used" pad={false}>
              <table className="dense"><thead><tr><th>Kickoff</th><th>Venue</th><th className="n">{q.data.label}</th></tr></thead>
                <tbody>{q.data.history.map((h: any) => <tr key={h.date}><td>{new Date(h.date).toLocaleDateString('en-GB')}</td><td>{h.isHome ? 'home' : 'away'}</td><td className="n">{fmtNum(h.value)}</td></tr>)}</tbody></table>
            </Panel>
          </>
        )}
    </>
  );
}
