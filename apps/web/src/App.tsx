import { NavLink, Route, Routes } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from './api.ts';
import Dashboard from './pages/Dashboard.tsx';
import Matches from './pages/Matches.tsx';
import MatchCenter from './pages/MatchCenter.tsx';
import Standings from './pages/Standings.tsx';
import Teams from './pages/Teams.tsx';
import TeamDetail from './pages/TeamDetail.tsx';
import Players from './pages/Players.tsx';
import PlayerDetail from './pages/PlayerDetail.tsx';
import Statistics from './pages/Statistics.tsx';
import DataImport from './pages/DataImport.tsx';
import DataQuality from './pages/DataQuality.tsx';
import Predictions from './pages/Predictions.tsx';
import Settings from './pages/Settings.tsx';
import ThemeSwitch from './components/ThemeSwitch.tsx';

const I = (d: string) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;
const NAV: [string, string, string, string][] = [
  ['Analysis', '/', 'Dashboard', 'M3 13h7V3H3zm11 8h7V11h-7zM3 21h7v-5H3zm11-13h7V3h-7z'],
  ['Analysis', '/matches', 'Matches', 'M4 5h16M4 12h16M4 19h16'],
  ['Analysis', '/standings', 'Standings', 'M4 6h2m3 0h11M4 12h2m3 0h11M4 18h2m3 0h11'],
  ['Analysis', '/teams', 'Teams', 'M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z'],
  ['Analysis', '/players', 'Players', 'M12 12a4 4 0 100-8 4 4 0 000 8zm-8 9a8 8 0 0116 0'],
  ['Analysis', '/statistics', 'Statistics', 'M4 20V10m6 10V4m6 16v-7m6 7V8'],
  ['Analysis', '/predictions', 'Predictions', 'M3 17l6-6 4 4 8-8M15 7h6v6'],
  ['Data', '/import', 'Data Import', 'M12 3v12m0 0l-4-4m4 4l4-4M4 21h16'],
  ['Data', '/quality', 'Data Quality', 'M9 12l2 2 4-4M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z'],
  ['Data', '/settings', 'Settings', 'M12 15a3 3 0 100-6 3 3 0 000 6zM4 12h2m12 0h2M12 4v2m0 12v2'],
];

const BRAND_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 20V13M12 20V5M19 20v-9" />
  </svg>
);

export default function App() {
  const health = useQuery({ queryKey: ['health'], queryFn: () => api('/api/health'), refetchInterval: 60_000 });
  let group = '';
  const online = health.isSuccess, offline = health.isError;
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">
          <div className="brand-mark">{BRAND_ICON}</div>
          <div><b>Football Analytics</b><span>2026/27 · Match intelligence</span></div>
        </div>
        <nav className="nav">
          {NAV.map(([g, to, label, d]) => (
            <div key={to} style={{ display: 'contents' }}>
              {g !== group && (group = g) && <div className="nav-group">{g}</div>}
              <NavLink to={to} end={to === '/'}>{I(d)}{label}</NavLink>
            </div>
          ))}
        </nav>
        <ThemeSwitch />
        <div className="side-status">
          <div className="row">
            <b>System</b>
            <span className={`pulse ${online ? '' : offline ? 'off' : 'wait'}`}>{online ? 'API online' : offline ? 'API offline' : 'Checking…'}</span>
          </div>
          {health.data && <div className="row"><span>Database latency</span><b>{health.data.dbLatencyMs} ms</b></div>}
        </div>
      </aside>
      <main className="main">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/matches" element={<Matches />} />
          <Route path="/matches/:id" element={<MatchCenter />} />
          <Route path="/standings" element={<Standings />} />
          <Route path="/teams" element={<Teams />} />
          <Route path="/teams/:id" element={<TeamDetail />} />
          <Route path="/players" element={<Players />} />
          <Route path="/players/:id" element={<PlayerDetail />} />
          <Route path="/statistics" element={<Statistics />} />
          <Route path="/predictions" element={<Predictions />} />
          <Route path="/import" element={<DataImport />} />
          <Route path="/quality" element={<DataQuality />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<div className="page"><h1>Not found</h1></div>} />
        </Routes>
      </main>
    </div>
  );
}

export function TopBar({ title, crumbs, right }: { title: React.ReactNode; crumbs?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="topbar">
      <div>{crumbs && <div className="crumbs">{crumbs}</div>}<h1>{title}</h1></div>
      <div>{right}</div>
    </div>
  );
}
