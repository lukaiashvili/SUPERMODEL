import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.ts';
import { TopBar } from '../App.tsx';
import { Empty, ErrorBox, Loading, Panel, fmtNum } from '../components/ui.tsx';

export default function Teams() {
  const q = useQuery({ queryKey: ['teams'], queryFn: () => api('/api/teams') });
  const nav = useNavigate();
  return (
    <>
      <TopBar title="Teams" crumbs="Team profiles built from imported matches" />
      <div className="page">
        <Panel pad={false}>
          {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : !q.data.rows.length ? <Empty>No teams yet.</Empty> : (
            <table>
              <thead><tr><th>Team</th><th className="n">Played</th><th className="n">W</th><th className="n">D</th><th className="n">L</th><th className="n">GF</th><th className="n">GA</th><th className="n">GD</th><th className="n">Shots / match</th><th className="n">Corners / match</th><th className="n">Possession %</th><th className="n">WhoScored ID</th></tr></thead>
              <tbody>{q.data.rows.map((t: any) => (
                <tr key={t.id} className="clickable" onClick={() => nav(`/teams/${t.id}`)}>
                  <td><b>{t.name}</b></td><td className="n">{t.played}</td><td className="n">{t.won}</td><td className="n">{t.drawn}</td><td className="n">{t.lost}</td>
                  <td className="n">{fmtNum(t.gf)}</td><td className="n">{fmtNum(t.ga)}</td><td className="n">{t.gf === null ? '—' : fmtNum(t.gf - t.ga)}</td>
                  <td className="n">{fmtNum(t.shots_avg)}</td><td className="n">{fmtNum(t.corners_avg)}</td><td className="n">{fmtNum(t.possession_avg)}</td><td className="n mono faint">{t.source_id}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </Panel>
      </div>
    </>
  );
}
