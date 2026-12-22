import { Distribution } from './Matchup.tsx';
import { fmtDate } from './ui.tsx';

// What both VORTEX pages show about C5.0 Joint. It is listed next to the other models and never put before them.
const short = (id: string) => id.slice(0, 12);

export const Experimental = () => <span className="prov" title="Not confirmed on real matches">Experimental</span>;

export const JointNotice = () => (
  <div className="notice warn" data-joint-notice><b>C5.0 Joint is experimental.</b> It has not been confirmed on real matches that it is better than C4 or any other model. It needs both starting line-ups; without them it makes no forecast, and no other model is used instead.</div>
);

export function JointInfo({ r }: { r: any }) {
  const s = r.summary, row = (name: string, [m, sd]: [number, number], digits = 2) => <tr><td>{name}</td><td className="n">{m.toFixed(digits)} <span className="faint">± {sd.toFixed(digits)}</span></td></tr>;
  return (
    <div className="mu-detail">
      <p style={{ margin: 0 }}>{r.about}</p>
      <div className="grid g2">
        <div><h3>What it learned</h3>
          <table className="dense"><tbody>
            {row('Effect of the line-up on team shots (0 none, 1 full)', s.e)}{row('Spread from match to match', s.sigma, 3)}{row('Link between the two teams (−1 to 1)', s.rho)}
            <tr><td>Concentration of the players' shares</td><td className="n">{s.phi.toFixed(0)}</td></tr>
          </tbody></table>
        </div>
        <div><h3>Test on past matches</h3>
          <p className="muted" style={{ margin: 0 }}>None that could be compared with the other models. It was checked only on 100 made-up seasons, where it found the values that had been put in.</p></div>
      </div>
      <p className="faint mu-note">Run <span className="mono vx-id">{r.runId}</span> · parameters <span className="mono">{short(r.parametersSha256)}</span> · {r.training.matches} matches of {r.training.seasons.join(', ')}, last one {fmtDate(r.training.trained_until)} · data <span className="mono">{short(r.training.snapshot)}</span></p>
    </div>
  );
}

const bars = (s: any) => {
  const seen = s.pmf.map((p: number, k: number) => (p >= 5e-4 ? k : -1)).filter((k: number) => k >= 0), from = seen[0] ?? 0;
  return { interval80: s.interval80, distribution: { from, p: s.pmf.slice(from, (seen[seen.length - 1] ?? 0) + 1) } };
};

/** Both teams and the match total with their whole distributions. */
export function JointTeams({ f, home, away, actual }: { f: any; home: string; away: string; actual?: Record<'home' | 'away', number | null> | null }) {
  const known = actual && actual.home != null && actual.away != null ? { ...actual, total: actual.home + actual.away } : null;
  return (
    <div className="grid g3" data-joint-teams>
      {([['home', home, f.home.team], ['away', away, f.away.team], ['total', 'Match total', f.joint.total]] as const).map(([s, name, x]) => (
        <div key={s}>
          <h3>{name}</h3>
          <div className="mu-exp">{x.expected.toFixed(1)} shots</div>
          <div className="mu-int">80% {x.interval80.join('–')} · 95% {x.interval95.join('–')}{known && <> · actual <b>{known[s]}</b></>}</div>
          <Distribution f={bars(x)} side={s} unit="" />
        </div>
      ))}
    </div>
  );
}
