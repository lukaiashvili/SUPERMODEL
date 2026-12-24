import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { getPool } from '@fa/db';
import { publicRoutes } from './routes/public.ts';
import { adminRoutes } from './routes/admin.ts';
import { captureRoutes } from './routes/capture.ts';
import { backupDownloadRoutes } from './routes/backups.ts';
import { archiveTeamsAfterImports, vortexRoutes } from './routes/vortex.ts';
import { vortexPlayerRoutes } from './routes/vortex-player.ts';
import { archiveAfterImports, kairosRoutes } from './routes/kairos.ts';
import { kairosValueRoutes } from './routes/kairos-value.ts';
import { archiveMaximusAfterImports, maximusRoutes } from './routes/maximus.ts';
import { archiveHectorAfterImports, hectorRoutes } from './routes/hector.ts';
import { archiveCornersAfterImports, cornersRoutes } from './routes/corners.ts';
import { standingsRoutes } from './routes/standings.ts';
import { archiveNemesisAfterImports, nemesisRoutes } from './routes/nemesis.ts';
import { savedRoutes } from './routes/saved.ts';
import { oddsRoutes } from './routes/odds.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    // Single-use download links carry their secret in the path: never write it to the logs.
    serializers: { req: (req) => ({ method: req.method, url: String(req.url).replace(/(\/backups\/download\/)[^/?#]+/, '$1[redacted]'), remoteAddress: req.ip }) },
  },
  bodyLimit: 40 * 1024 * 1024,
});

const origins = (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
await app.register(cors, { origin: origins.length ? origins : false, methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] });
// Chrome Private Network Access: a public https page (whoscored.com) calling a localhost API needs this header on the preflight.
app.addHook('onSend', async (req, reply) => {
  if (req.method === 'OPTIONS' && req.headers['access-control-request-private-network']) reply.header('Access-Control-Allow-Private-Network', 'true');
});

app.setErrorHandler((err, req, reply) => {
  if (err instanceof ZodError) return reply.status(400).send({ error: 'Invalid query', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
  const status = (err as { statusCode?: number }).statusCode ?? 500;
  if (status >= 500) req.log.error(err);
  reply.status(status).send({ error: status >= 500 ? 'Internal server error' : (err as Error).message });
});

app.get('/api/health', async () => {
  const t0 = Date.now();
  await getPool().query('SELECT 1');
  return { ok: true, db: 'up', dbLatencyMs: Date.now() - t0, time: new Date().toISOString() };
});

// The browser capture script (see packages/importer/src/whoscored/capture.browser.js)
const captureJs = fs.readFileSync(path.resolve(here, '../../../packages/importer/src/whoscored/capture.browser.js'), 'utf8');
app.get('/capture.js', async (_req, reply) => reply.type('application/javascript').header('Cache-Control', 'no-store').send(captureJs));

// Local-only capture endpoint (development on your own PC). Enabled only with LOCAL_CAPTURE=true,
// accepts requests only from the loopback interface AND only from a whoscored.com page origin.
// On Railway leave LOCAL_CAPTURE unset: the token-protected /api/admin/ingest is used instead.
if (process.env.LOCAL_CAPTURE === 'true') {
  const { ingestRaw, claimJob, processJob } = await import('@fa/importer');
  app.post('/api/local/capture', async (req, reply) => {
    const ip = req.socket.remoteAddress ?? '';
    const origin = String(req.headers.origin ?? '');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) return reply.status(403).send({ error: 'loopback only' });
    const selfOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
    if (!/^https:\/\/(www\.)?whoscored\.com$/.test(origin) && !selfOrigins.includes(origin)) return reply.status(403).send({ error: 'origin not allowed' });
    const body = req.body as { payload?: { matchId?: unknown; matchCentreData?: unknown }; meta?: Record<string, unknown> };
    if (!body?.payload || !Number.isInteger(Number(body.payload.matchId)) || typeof body.payload.matchCentreData !== 'object') return reply.status(400).send({ error: 'invalid payload' });
    const { rawId, jobId, duplicatePayload } = await ingestRaw({ payload: body.payload as never, meta: (body.meta ?? null) as never, captureMethod: 'browser-capture', requestedBy: 'local-capture' });
    await claimJob(jobId, 'api');
    const res = await processJob(jobId);
    return { rawId, jobId, duplicatePayload, status: res.status, ...('matchId' in res ? { matchId: res.matchId, completeness: res.completeness, counts: res.counts } : { error: res.error }) };
  });
  // Receiver page: browsers may block a public page from calling localhost (Local Network Access).
  // The capture can instead navigate to this local page with the gzip+base64url payload in the URL
  // #fragment (never sent over the network); this page decodes it and posts it to its own origin.
  app.get('/capture-receiver', async (_req, reply) => reply.type('text/html').send(`<!doctype html><meta charset="utf-8"><title>Capture receiver</title>
<body style="font:14px system-ui;padding:24px;background:#0f1115;color:#e6e6e6"><h3>Football Analytics — capture receiver</h3><pre id="o">decoding…</pre>
<script>
(async () => {
  const o = document.getElementById('o');
  try {
    const h = location.hash.slice(1);
    if (!h) { o.textContent = 'No payload in URL fragment.'; return; }
    const b64 = h.replace(/-/g, '+').replace(/_/g, '/');
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const text = await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    history.replaceState(null, '', location.pathname);
    o.textContent = 'decoded ' + text.length + ' bytes; importing…';
    const r = await fetch('/api/local/capture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text });
    const body = await r.json();
    window.__FA_RESULT = body;
    o.textContent = 'HTTP ' + r.status + '\\n' + JSON.stringify(body, null, 2);
  } catch (e) { o.textContent = 'error: ' + e.message; }
})();
</script>`));
}

archiveAfterImports(app);
archiveMaximusAfterImports(app);
archiveHectorAfterImports(app);
archiveNemesisAfterImports(app);
archiveCornersAfterImports(app);
archiveTeamsAfterImports(app);
await app.register(publicRoutes, { prefix: '/api' });
await app.register(standingsRoutes, { prefix: '/api' });
await app.register(vortexRoutes, { prefix: '/api' });
await app.register(vortexPlayerRoutes, { prefix: '/api' });
await app.register(kairosRoutes, { prefix: '/api' });
await app.register(kairosValueRoutes, { prefix: '/api' });
await app.register(maximusRoutes, { prefix: '/api' });
await app.register(hectorRoutes, { prefix: '/api' });
await app.register(nemesisRoutes, { prefix: '/api' });
await app.register(cornersRoutes, { prefix: '/api' });
await app.register(savedRoutes, { prefix: '/api' });
await app.register(oddsRoutes, { prefix: '/api' });
await app.register(adminRoutes, { prefix: '/api/admin' });
await app.register(captureRoutes, { prefix: '/api' });
await app.register(backupDownloadRoutes, { prefix: '/api' });

// Serve the built web app (production). In development Vite serves it on :5173 with a proxy.
const webDist = path.resolve(here, '../../web/dist');
if (fs.existsSync(webDist)) {
  // wildcard (default) serves files present at request time, so a rebuild never leaves stale asset routes.
  await app.register(fastifyStatic, { root: webDist, index: false });
  app.get('/', (_req, reply) => reply.header('Cache-Control', 'no-cache').sendFile('index.html'));
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || /^\/assets\//.test(req.url)) return reply.status(404).send({ error: 'Not found' });
    // SPA routes get index.html, never cached so new builds load immediately
    return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
  });
}

const port = Number(process.env.PORT ?? 4000);
await app.listen({ port, host: '0.0.0.0' });
