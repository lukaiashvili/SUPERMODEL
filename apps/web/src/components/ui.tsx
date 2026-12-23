import type { ReactNode } from 'react';

export const fmtNum = (v: unknown, d = 2): string => {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return Number.isInteger(n) ? n.toLocaleString('en-GB') : n.toLocaleString('en-GB', { maximumFractionDigits: d });
};

export const fmtDate = (v: string | null | undefined, withTime = true) => {
  if (!v) return '—';
  const d = new Date(v);
  return withTime
    ? d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};

/** The offside models were KAIROS I and II at first. That name stays in the archive, in saved forecasts and in the model files; people see this one. */
export const modelName = (s: string) => s.replace(/KAIROS/g, 'Kairon');

export const ago = (v: string | null | undefined) => {
  if (!v) return 'never';
  const s = (Date.now() - new Date(v).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};

const STATUS_TEXT: Record<string, string> = {
  collected: 'Collected', unavailable: 'Unavailable from source', failed: 'Failed', not_processed: 'Not yet processed',
  imported: 'Imported', partial: 'Incomplete', pending: 'Not yet processed', queued: 'Queued', running: 'Running', succeeded: 'Succeeded', cancelled: 'Cancelled',
};
export function Status({ s, short }: { s: string | null | undefined; short?: boolean }) {
  if (!s) return <span className="faint">—</span>;
  return <span className={`chip s-${s}`}>{short ? s.replace('_', ' ') : STATUS_TEXT[s] ?? s}</span>;
}

export function Panel({ title, right, children, pad = true }: { title?: ReactNode; right?: ReactNode; children: ReactNode; pad?: boolean }) {
  return (
    <section className="panel">
      {(title || right) && <div className="panel-h"><h3>{title}</h3><div>{right}</div></div>}
      <div className={pad ? 'panel-b' : ''}>{children}</div>
    </section>
  );
}

export function Kpi({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return <div className="kpi"><div className="l">{label}</div><div className="v">{value}</div>{sub && <div className="s">{sub}</div>}</div>;
}

export function Loading() { return <div className="empty">Loading…</div>; }
export function ErrorBox({ error }: { error: unknown }) { return <div className="err">Error: {(error as Error)?.message ?? String(error)}</div>; }
export function Empty({ children }: { children: ReactNode }) { return <div className="empty">{children}</div>; }

export function Completeness({ v }: { v: number | null | undefined }) {
  if (v === null || v === undefined) return <span className="faint">—</span>;
  const color = v >= 95 ? 'var(--ok)' : v >= 75 ? 'var(--warn)' : 'var(--bad)';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <span className="bar" style={{ width: 54 }}><span style={{ width: `${Math.min(100, v)}%`, background: color }} /></span>
      <span className="num">{fmtNum(v, 1)}%</span>
    </span>
  );
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="pager">
      <span>{total.toLocaleString('en-GB')} rows · page {page} / {pages}</span>
      <button disabled={page <= 1} onClick={() => onPage(page - 1)}>Prev</button>
      <button disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</button>
    </div>
  );
}

export function Score({ h, a }: { h: number | null; a: number | null }) {
  return h === null || a === null ? <span className="faint">vs</span> : <b className="num">{h} – {a}</b>;
}
