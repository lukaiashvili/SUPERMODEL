// The ARGUS Backup helper. Windows starts it when the site's button opens argus-backup://start.
//
// It listens on 127.0.0.1 only and serves two readers:
//   its own page      where the password is typed. Only this page can start a backup.
//   the ARGUS site    may read progress, cancel, and show the finished file in Explorer. It never sees the password.
// The address in argus-backup://… is ignored, so another website can at most make this page open.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runBackup, passwordProblem, cleanLeftovers } from './job.mjs';
import { openInExplorer } from './project.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PORT = 47811;
const IDLE_MS = 30 * 60 * 1000;

export function createHelper({ cfg, port = PORT, run = runBackup, reveal = openInExplorer, log = () => {} }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const page = fs.readFileSync(path.join(here, 'page.html'), 'utf8');
  const own = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const waiting = { app: 'argus-backup', stage: 'waiting', label: 'Waiting for the password' };
  let state = { ...waiting }, lastFile, abort = null, lastUsed = Date.now();

  async function start(password) {
    abort = new AbortController();
    state = { app: state.app, stage: 'prepare', label: 'Starting', percent: 0, startedAt: new Date().toISOString() };
    log('backup started');
    try {
      const result = await run({ cfg, password, signal: abort.signal, report: (p) => { state = { ...state, ...p }; } });
      const { path: file, ...shown } = result;
      state = { ...state, stage: 'done', label: 'Backup complete', percent: 100, folder: path.dirname(file), result: shown, finishedAt: new Date().toISOString() };
      lastFile = file;
      log(`backup complete: ${result.name}, ${result.bytes} bytes, restore test ${result.restoreTest.status}`);
    } catch (e) {
      state = { ...state, stage: e.cancelled ? 'cancelled' : 'failed', label: e.cancelled ? 'Backup cancelled' : 'Backup failed', error: e.message, finishedAt: new Date().toISOString() };
      log(`${state.label}: ${e.message}`);
    } finally { abort = null; lastUsed = Date.now(); }
  }

  const server = http.createServer(async (req, res) => {
    lastUsed = Date.now();
    const origin = req.headers.origin;
    const send = (code, body, type = 'application/json; charset=utf-8') => { res.writeHead(code, { 'Content-Type': type }); res.end(type.startsWith('application/json') ? JSON.stringify(body) : body); };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // A name that merely resolves to 127.0.0.1 (DNS rebinding) is not this helper.
    if (!own.includes(`http://${req.headers.host}`)) return send(403, { error: 'wrong host' });
    const fromSite = !!origin && cfg.siteOrigins.includes(origin);
    if (origin && !fromSite && !own.includes(origin)) return send(403, { error: 'origin not allowed' });
    if (fromSite) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    if (req.method === 'OPTIONS') {
      if (fromSite) { res.setHeader('Access-Control-Allow-Methods', 'GET, POST'); res.setHeader('Access-Control-Allow-Headers', 'content-type'); res.setHeader('Access-Control-Allow-Private-Network', 'true'); }
      res.writeHead(204); return res.end();
    }
    const { pathname } = new URL(req.url, own[0]);
    if (req.method === 'GET' && pathname === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      res.setHeader('Content-Security-Policy', `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`);
      return send(200, page.replaceAll('{{NONCE}}', nonce).replace('{{TOKEN}}', token).replace('{{FOLDER}}', cfg.outputDir.replace(/[&<>"]/g, '')), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && pathname === '/status') return send(200, state);
    if (req.method !== 'POST') return send(404, { error: 'not found' });

    // JSON only: a plain HTML form of another site cannot send it. The page's own token is needed for the password.
    if (!/^application\/json/.test(req.headers['content-type'] ?? '')) return send(415, { error: 'JSON only' });
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 4096) return send(413, { error: 'too large' }); }
    let body; try { body = JSON.parse(raw || '{}'); } catch { return send(400, { error: 'bad JSON' }); }
    // Sent by a second start of the helper itself (browsers always add an Origin): a new press begins with the password again.
    if (!origin && pathname === '/fresh') { if (!abort) state = { ...waiting }; return send(200, { ok: true }); }
    const ownPage = !!origin && own.includes(origin) && body.token === token;
    if (!ownPage && !fromSite) return send(403, { error: 'not allowed' });

    if (pathname === '/start') {
      if (!ownPage) return send(403, { error: 'the password is accepted only from the helper page' });
      if (abort) return send(409, { error: 'A backup is already running.' });
      const problem = passwordProblem(body.password);
      if (problem) return send(400, { error: problem });
      start(body.password);
      return send(202, { ok: true });
    }
    if (pathname === '/cancel') { abort?.abort(); return send(200, { ok: true }); }
    if (pathname === '/reveal') { if (state.stage !== 'done') return send(409, { error: 'no finished backup' }); reveal(lastFile); return send(200, { ok: true }); }
    return send(404, { error: 'not found' });
  });
  server.idle = () => !abort && Date.now() - lastUsed > IDLE_MS;
  return new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', () => res(server)); });
}

async function main() {
  const root = path.join(here, '..');
  const cfgFile = path.join(root, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
  const log = (m) => fs.appendFileSync(path.join(root, 'helper.log'), `${new Date().toISOString()} ${m}\n`);
  const show = () => { if (process.env.ARGUS_NO_BROWSER !== '1') spawn('rundll32.exe', ['url.dll,FileProtocolHandler', `http://127.0.0.1:${PORT}/`], { detached: true, stdio: 'ignore' }).unref(); };
  let server;
  try {
    server = await createHelper({ cfg, log });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') { log(`could not start: ${e.message}`); throw e; }
    const other = await fetch(`http://127.0.0.1:${PORT}/status`).then((r) => r.json()).catch(() => null);
    if (other?.app === 'argus-backup') { // already running: only bring its page up
      await fetch(`http://127.0.0.1:${PORT}/fresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      return show();
    }
    log(`port ${PORT} is used by another program`);
    process.exit(1);
  }
  await cleanLeftovers(cfg.outputDir).catch((e) => log(`cleanup: ${e.message}`));
  show();
  setInterval(() => { if (server.idle()) process.exit(0); }, 60_000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
