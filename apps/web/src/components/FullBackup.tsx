// "Download Full Backup": starts and follows the ARGUS Backup helper on the owner's own computer (tools/argus-backup).
// The archive is built and encrypted there. This page never receives the password, a secret or the archive itself.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorBox, Panel, fmtNum } from './ui.tsx';

const HELPER = 'http://127.0.0.1:47811';
type HelperState = {
  app: string; stage: string; label: string; percent?: number; bytes?: number; totalBytes?: number; error?: string; folder?: string; startedAt?: string; finishedAt?: string;
  result?: { name: string; bytes: number; filesInside: number; commit: string; migrations: number; seconds: number; warnings: string[]; restoreTest: { status: string; tables?: number; rows?: number } };
};
/** Set while a backup started in this tab is being followed, so a page reload finds it again without asking every visitor. */
const FOLLOW_KEY = 'fa_backup_follow';
const ENDED = ['done', 'failed', 'cancelled'];
const elapsed = (from?: string) => { const t = Math.max(0, Math.round((Date.now() - Date.parse(from ?? '')) / 1000)) || 0; return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const mb = (n: number) => `${fmtNum(n / 1048576, 1)} MB`;

/** Chrome asks once whether this site may reach a program on this computer; targetAddressSpace tells it what the request is. */
async function helper(path: string, post = false): Promise<HelperState> {
  const init = { method: post ? 'POST' : 'GET', targetAddressSpace: 'loopback', cache: 'no-store', ...(post ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}) } as RequestInit;
  const r = await fetch(HELPER + path, init);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j;
}

export function FullBackup() {
  const [state, setState] = useState<HelperState | null>(null);
  const [phase, setPhase] = useState<'idle' | 'opening' | 'linked' | 'missing' | 'lost'>('idle');
  const openedAt = useRef(0);
  const asking = useRef(false);

  const poll = useCallback(async () => {
    if (asking.current) return; // one request at a time, also while Chrome waits for the owner's answer
    asking.current = true;
    try {
      const s = await helper('/status');
      if (s.app !== 'argus-backup') throw new Error('not the helper');
      // The result of an earlier backup is not the answer to this press of the button.
      if (openedAt.current && ENDED.includes(s.stage) && Date.parse(s.finishedAt ?? '') < openedAt.current) return;
      setState(s); setPhase('linked');
      if (ENDED.includes(s.stage)) sessionStorage.removeItem(FOLLOW_KEY);
    } catch {
      setPhase((p) => (p === 'opening' && Date.now() - openedAt.current > 45_000 ? 'missing' : p === 'linked' ? 'lost' : p));
    } finally { asking.current = false; }
  }, []);

  useEffect(() => { if (sessionStorage.getItem(FOLLOW_KEY)) void poll(); }, [poll]);
  const watching = phase === 'opening' || phase === 'missing' || phase === 'lost' || (phase === 'linked' && !ENDED.includes(state?.stage ?? ''));
  useEffect(() => {
    if (!watching) return;
    const t = setInterval(poll, 1000);
    return () => clearInterval(t);
  }, [watching, poll]);

  const start = () => {
    openedAt.current = Date.now();
    sessionStorage.setItem(FOLLOW_KEY, '1');
    setState(null); setPhase('opening');
    window.location.href = 'argus-backup://start';
  };
  const running = phase === 'linked' && !!state && state.stage !== 'waiting' && !ENDED.includes(state.stage);
  const r = state?.result;

  return (
    <Panel title="Full backup">
      <p style={{ marginTop: 0 }} className="muted">
        One AES-256 encrypted ZIP with the whole Production database, code and Git history, migrations, configuration and secrets.
        It is made on your computer, and you type its password there, so the password never reaches this site.
      </p>
      <div className="filters">
        <button className="primary" onClick={start} disabled={running || phase === 'opening'}>Download Full Backup</button>
        {running && <button onClick={() => helper('/cancel', true).catch(() => undefined)}>Cancel</button>}
        {phase === 'linked' && state?.stage === 'done' && <button onClick={() => helper('/reveal', true).catch(() => undefined)}>Show in folder</button>}
      </div>
      <div role="status">
        {phase === 'opening' && <p>Opening ARGUS Backup on this computer. Allow it if the browser asks.</p>}
        {phase === 'linked' && state?.stage === 'waiting' && <p>Type the ZIP password in the ARGUS Backup window. Progress will appear here.</p>}
        {running && (
          <>
            <p>{state!.label}</p>
            <progress max={100} value={state!.percent ?? 0} style={{ width: '100%' }} aria-label="Backup progress" />
            <p className="muted">About {Math.floor(state!.percent ?? 0)}%, running for {elapsed(state!.startedAt)}{state!.bytes ? `, ${mb(state!.bytes)} of about ${mb(state!.totalBytes ?? state!.bytes)}` : ''}</p>
          </>
        )}
        {phase === 'linked' && state?.stage === 'done' && r && (
          <>
            <p><b>Backup complete.</b> <span className="mono">{r.name}</span>, {mb(r.bytes)}</p>
            <table className="dense"><tbody>
              <tr><td>Saved in</td><td className="mono">{state.folder}</td></tr>
              <tr><td>Integrity</td><td>{r.filesInside} files, every checksum matches</td></tr>
              <tr><td>Restore test</td><td>{r.restoreTest.status === 'passed' ? `Passed: ${r.restoreTest.tables} tables, ${fmtNum(r.restoreTest.rows ?? 0)} rows identical to Production` : 'Skipped'}</td></tr>
              <tr><td>Code</td><td className="mono">{r.commit.slice(0, 7)}, {r.migrations} migrations</td></tr>
            </tbody></table>
            <p>To open the ZIP, double-click <span className="mono">OPEN-BACKUP.cmd</span> in the same folder and type the password. "Extract All" in Windows Explorer cannot open AES-256 files.</p>
            {r.warnings.map((w) => <p key={w} className="muted">{w}</p>)}
          </>
        )}
        {phase === 'linked' && state?.stage === 'cancelled' && <p>Backup cancelled. Nothing was saved.</p>}
      </div>
      {phase === 'linked' && state?.stage === 'failed' && <ErrorBox error={new Error(`Backup failed: ${state.error}`)} />}
      {phase === 'lost' && <ErrorBox error={new Error('The connection to ARGUS Backup was lost. If the computer was restarted, start the backup again.')} />}
      {phase === 'missing' && <ErrorBox error={new Error('ARGUS Backup did not answer. It works only on the computer where it is installed (tools/argus-backup/install.ps1). If the browser asked about access to apps on this device, it needs Allow: click the icon left of the site address to change the answer.')} />}
    </Panel>
  );
}
