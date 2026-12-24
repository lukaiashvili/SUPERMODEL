import { useSearchParams } from 'react-router-dom';
import { TopBar } from '../App.tsx';
import Corners from '../components/Corners.tsx';
import Hector from '../components/Hector.tsx';
import Kairos from '../components/Kairos.tsx';
import Maximus from '../components/Maximus.tsx';
import Matchup from '../components/Matchup.tsx';
import Nemesis from '../components/Nemesis.tsx';
import Results from '../components/Saved.tsx';
import Vortex from '../components/Vortex.tsx';
import VortexPlayer from '../components/VortexPlayer.tsx';

/** By the value of ?tab=, which keeps the model's name so that older links still open. Shots has two: teams and players. */
const VIEWS = {
  matchup: ['Match-specific forecasts, adjusted for the opponent', Matchup],
  vortex: ['Team total shots in five leagues, with the model you choose', Vortex],
  'vortex-player': ['Shots of every starter in the line-ups you build', VortexPlayer],
  kairos: ['Offsides of both teams and the match in five leagues', Kairos],
  maximus: ['Throw-ins of both teams and the match in five leagues', Maximus],
  hector: ['Fouls of both teams and the match in five leagues', Hector],
  nemesis: ['Cards of both teams and the match in five leagues', Nemesis],
  corners: ['Corners of both teams and the match, and shots with corners on one slip', Corners],
  results: ['Every forecast you saved, in all markets, and how it turned out', () => <Results />],
} as const;
type View = keyof typeof VIEWS;
const TABS: [View, string][] = [['matchup', 'Matchup'], ['vortex', 'Shots'], ['corners', 'Corners'], ['kairos', 'Offsides'], ['maximus', 'Throw Ins'], ['hector', 'Fouls'], ['nemesis', 'Cards'], ['results', 'Results']];
const SHOTS: [View, string][] = [['vortex', 'Team'], ['vortex-player', 'Players']];

export default function Predictions() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab') ?? '', view = (Object.keys(VIEWS) as View[]).find((k) => k === requested) ?? 'matchup';
  const open = (next: View) => setParams(next === 'matchup' ? {} : { tab: next }, { replace: true });
  const [crumb, Content] = VIEWS[view], shots = view === 'vortex' || view === 'vortex-player', tab = shots ? 'vortex' : view;
  return (
    <>
      <TopBar title="Predictions" crumbs={crumb} />
      <div className="page">
        <div className="tabs">{TABS.map(([k, name]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => open(k)}>{name}</button>)}</div>
        {shots && <div className="tabs" role="group" aria-label="Shots of">{SHOTS.map(([k, name]) => <button key={k} className={view === k ? 'on' : ''} aria-pressed={view === k} onClick={() => open(k)}>{name}</button>)}</div>}
        <Content />
      </div>
    </>
  );
}
