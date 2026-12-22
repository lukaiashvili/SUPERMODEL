import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, getToken, TOKEN_KEY } from '../api.ts';
import { TopBar } from '../App.tsx';
import { FullBackup } from '../components/FullBackup.tsx';
import { ErrorBox, Loading, Panel, Status, fmtDate, fmtNum } from '../components/ui.tsx';

export default function Settings() {
  const [token, setToken] = useState(getToken());
  const [msg, setMsg] = useState<string | null>(null);
  const sys = useQuery({ queryKey: ['system'], queryFn: () => api('/api/system') });
  const save = async () => {
    localStorage.setItem(TOKEN_KEY, token.trim());
    try { await api('/api/admin/check', { admin: true }); setMsg('Token accepted — admin features unlocked in this browser.'); }
    catch (e) { setMsg(`Token rejected: ${(e as Error).message}`); }
  };
  return (
    <>
      <TopBar title="Settings" />
      <div className="page">
        <div className="grid g2">
          <Panel title="Admin access">
            <p style={{ marginTop: 0 }} className="muted">Import management needs the server's <span className="mono">ADMIN_TOKEN</span>. It is stored only in this browser (localStorage) and sent as a Bearer header.</p>
            <div className="filters">
              <div className="field" style={{ flex: 1 }}><label>Admin token</label><input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" /></div>
              <button className="primary" onClick={save}>Save & test</button>
              <button onClick={() => { localStorage.removeItem(TOKEN_KEY); setToken(''); setMsg('Token removed from this browser.'); }}>Forget</button>
            </div>
            {msg && <p>{msg}</p>}
          </Panel>
          <FullBackup />
          <Panel title="System">
            {sys.isLoading ? <Loading /> : sys.error ? <ErrorBox error={sys.error} /> : (
              <table className="dense"><tbody>
                <tr><td>Database</td><td>{sys.data.database.version}</td></tr>
                <tr><td>Database size</td><td>{sys.data.database.size}</td></tr>
                <tr><td>Raw payloads stored</td><td>{sys.data.raw.n} ({fmtNum(sys.data.raw.bytes / 1048576, 1)} MB)</td></tr>
                <tr><td>Admin token configured on server</td><td><Status s={sys.data.adminConfigured ? 'collected' : 'failed'} short /></td></tr>
                <tr><td>Node.js</td><td>{sys.data.node}</td></tr>
                {sys.data.migrations.map((m: any) => <tr key={m.name}><td className="mono">{m.name}</td><td>{fmtDate(m.applied_at)}</td></tr>)}
              </tbody></table>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
