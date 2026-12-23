// Bookmaker prices against KAIROS. Reading and calculating are public like the rest of the site; saving needs the admin token.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { calculateValue, saveValue, valueHistory, valueInfo } from '../kairos-value.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);
// Ranges are checked by the calculation, which names the problem of each market without stopping the others.
const entry = z.object({ bookmaker: z.string().trim().max(60).nullable().default(null), line: z.number().nullable(), over: z.number().nullable(), under: z.number().nullable() }).strict();
const saved = entry.extend({ replacesId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() });
const markets = <T extends z.ZodTypeAny>(e: T) => z.object({ home: e.optional(), away: e.optional(), total: e.optional() }).strict();

export async function kairosValueRoutes(app: FastifyInstance) {
  app.get('/kairos/value/info', async () => valueInfo());
  app.get('/kairos/value/snapshots', async (req) => valueHistory(z.object({ matchId: id }).parse(req.query).matchId));
  app.post('/kairos/value/calculate', { bodyLimit: 8 * 1024 }, async (req) => {
    const q = z.object({ matchId: id, markets: markets(entry) }).strict().parse(req.body);
    return calculateValue(q.matchId, q.markets);
  });
}

/** Registered inside the admin routes, which check the token. There is no route to change or delete a saved price. */
export async function kairosValueAdminRoutes(app: FastifyInstance) {
  app.post('/kairos/value/snapshots', { bodyLimit: 8 * 1024 }, async (req, reply) => {
    // The type is named with every save: there is no default for it.
    const q = z.object({ matchId: id, kind: z.enum(['REAL', 'TEST']), snapshot: z.string().regex(/^[0-9a-f]{64}$/), markets: markets(saved) }).strict().parse(req.body);
    return reply.status(201).send(await saveValue(q.matchId, q.kind, q.snapshot, q.markets));
  });
}
