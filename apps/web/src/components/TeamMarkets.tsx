import { useState } from 'react';
import { Panel } from './ui.tsx';

/** The five competitions covered by the betting-market expansion. */
export const MARKET_COMPETITIONS = ['Premier League', 'La Liga', 'Serie A', 'Bundesliga', 'Ligue 1'] as const;

/**
 * Phase 1 — team betting markets, UI structure only.
 * No values are connected yet, so every market renders an honest "Not connected" state.
 * Data wiring (existing team_match_stats / matchup model) is Phase 2.
 */
const TEAM_MARKETS: { name: string; description: string }[] = [
  { name: 'Total Shots', description: 'All shots attempted by the team in a match, including blocked shots.' },
  { name: 'Shots on Target', description: 'Shots from the team that are on target.' },
  { name: 'Throw Ins', description: 'Throw-ins taken by the team in a match.' },
  { name: 'Offsides', description: 'Offsides given against the team in a match.' },
  { name: 'Fouls', description: 'Fouls committed by the team in a match.' },
  { name: 'Saves', description: 'Saves made by the team’s goalkeeper.' },
  { name: 'Goal Kicks', description: 'Goal kicks taken by the team in a match.' },
  { name: 'Corners', description: 'Corners won by the team in a match.' },
  { name: 'Yellow Cards', description: 'Yellow cards shown to the team in a match.' },
];

export default function TeamMarkets() {
  const [competition, setCompetition] = useState<(typeof MARKET_COMPETITIONS)[number]>(MARKET_COMPETITIONS[0]);

  return (
    <>
      <div className="notice">
        Team betting markets are being introduced in stages. The nine markets below are the Phase 1 structure and are available for all five competitions;
        live values and probabilities are not connected yet, so every market shows <b>Not connected</b>. Player markets follow in Phase 2.
      </div>
      <Panel title="Team markets" right={<span className="mk-count">{TEAM_MARKETS.length} markets · {competition}</span>}>
        <div className="field mk-comp">
          <label id="mk-comp-label">Competition</label>
          <div className="tabs" role="tablist" aria-labelledby="mk-comp-label">
            {MARKET_COMPETITIONS.map((c) => (
              <button key={c} type="button" role="tab" aria-selected={c === competition} className={c === competition ? 'on' : ''} onClick={() => setCompetition(c)}>
                {c}
              </button>
            ))}
          </div>
        </div>
        <div className="mk-grid">
          {TEAM_MARKETS.map((m, i) => (
            <article key={m.name} className="mk-card" aria-label={`${m.name} — not connected`}>
              <div className="mk-top">
                <span className="mk-num">{String(i + 1).padStart(2, '0')}</span>
                <span className="chip s-unavailable">Not connected</span>
              </div>
              <h4>{m.name}</h4>
              <p>{m.description}</p>
              <div className="mk-foot">Data unavailable — {competition} · awaiting connection</div>
            </article>
          ))}
        </div>
      </Panel>
    </>
  );
}
