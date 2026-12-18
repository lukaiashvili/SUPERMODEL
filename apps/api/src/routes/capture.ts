// Browser capture with short-lived, ingest-only tokens.
// The WhoScored page never sees the ADMIN_TOKEN: an admin creates a capture token (shown once,
// only its SHA-256 is stored), and the capture script sends that token to POST /api/capture/ingest.
// A capture token can do exactly two things: submit a match payload, or a month of a league's season calendar.
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getPool } from '@fa/db';
import { ingestRaw, claimJob, processJob, ingestCalendar, calendarStatus } from '@fa/importer';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
/** Pages allowed to submit captures (CORS already restricts browsers; this also rejects other callers that send an Origin). */
const ALLOWED_ORIGIN = /^https:\/\/(www\.)?whoscored\.com$/;

/** Admin-side: create / list / revoke capture tokens. Registered under the admin prefix (Bearer ADMIN_TOKEN). */
export async function captureTokenAdminRoutes(app: FastifyInstance) {
  const db = getPool();
  app.post('/capture-tokens', async (req) => {
    const b = z.object({
      label: z.string().max(80).optional(),
      ttlMinutes: z.coerce.number().int().min(5).max(24 * 60).default(240),
      maxUses: z.coerce.number().int().min(1).max(5000).default(500),
    }).parse(req.body ?? {});
    const token = `fac_${crypto.randomBytes(24).toString('base64url')}`;
    const r = await db.query(`INSERT INTO capture_tokens (token_sha256, label, expires_at, max_uses) VALUES ($1,$2, now() + ($3 || ' minutes')::interval, $4)
      RETURNING id, label, expires_at, max_uses`, [sha256(token), b.label ?? null, String(b.ttlMinutes), b.maxUses]);
    return { ...r.rows[0], token, note: 'Shown once. Ingest-only; expires automatically.' };
  });
  app.get('/capture-tokens', async () => ({
    rows: (await db.query(`SELECT id, label, scope, expires_at, max_uses, used_count, last_used_at, revoked_at, created_at,
      (revoked_at IS NULL AND expires_at > now() AND used_count < max_uses) AS active FROM capture_tokens ORDER BY id DESC LIMIT 100`)).rows,
  }));
  app.get('/calendar', async () => ({ rows: await calendarStatus() }));
  app.post('/capture-tokens/:id/revoke', async (req) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const r = await db.query('UPDATE capture_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE id=$1 RETURNING id, revoked_at', [id]);
    return r.rows[0] ?? { error: 'not found' };
  });
}

/** Atomically checks a capture token and counts one use. Returns its id, or null if invalid/expired/used up/revoked. */
async function useCaptureToken(req: FastifyRequest): Promise<number | null> {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer fac_')) return null;
  const r = await getPool().query(`UPDATE capture_tokens SET used_count = used_count + 1, last_used_at = now()
    WHERE token_sha256 = $1 AND revoked_at IS NULL AND expires_at > now() AND used_count < max_uses RETURNING id`, [sha256(h.slice(7))]);
  return r.rows.length ? Number(r.rows[0].id) : null;
}

/** Public-side ingest for the capture script (Bearer capture token). */
export async function captureRoutes(app: FastifyInstance) {
  app.post('/capture/ingest', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGIN.test(origin)) return reply.status(403).send({ error: 'origin not allowed' });
    const tokenId = await useCaptureToken(req);
    if (tokenId === null) return reply.status(401).send({ error: 'Capture token missing, invalid, expired or used up' });
    const body = z.object({
      payload: z.object({ matchId: z.coerce.number().int().positive(), matchCentreData: z.record(z.unknown()) }).passthrough(),
      meta: z.record(z.unknown()).nullable().optional(),
    }).parse(req.body);
    const { rawId, jobId, duplicatePayload } = await ingestRaw({
      payload: body.payload as never, meta: (body.meta ?? null) as never, captureMethod: 'browser-capture',
      requestedBy: `capture-token:${tokenId}`, captureTokenId: tokenId,
    });
    if (!(await claimJob(jobId, 'api'))) return reply.status(202).send({ rawId, jobId, status: 'queued' });
    const res = await processJob(jobId);
    return { rawId, jobId, duplicatePayload, status: res.status, ...('matchId' in res ? { matchId: res.matchId, completeness: res.completeness } : { error: res.error }) };
  });

  // One month of a league's fixtures, exactly as WhoScored's own fixtures page loads it
  // (/tournaments/<stageId>/data/?d=YYYYMM). Used only to derive round numbers.
  app.post('/capture/calendar', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGIN.test(origin)) return reply.status(403).send({ error: 'origin not allowed' });
    const tokenId = await useCaptureToken(req);
    if (tokenId === null) return reply.status(401).send({ error: 'Capture token missing, invalid, expired or used up' });
    const body = z.object({
      stageId: z.coerce.number().int().positive(),
      month: z.string().regex(/^\d{6}$/),
      payload: z.object({ tournaments: z.array(z.record(z.unknown())) }).passthrough(),
    }).parse(req.body);
    try {
      return await ingestCalendar({ stageId: body.stageId, month: body.month, payload: body.payload as never, captureMethod: 'browser-capture',
        requestedBy: `capture-token:${tokenId}`, captureTokenId: tokenId });
    } catch (e) {
      return reply.status(422).send({ error: (e as Error).message });
    }
  });
}