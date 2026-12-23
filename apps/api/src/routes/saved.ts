// Forecasts saved by hand, in every market. Reading is public like the rest of the site; saving writes to the archive and needs the admin token.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MARKETS, saveForecast, savedForecasts, type Market } from '../saved.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);
const pick = z.object({ line: z.number().positive().max(200).refine((x) => Math.abs(x % 1) === 0.5, 'must be a half line such as 2.5'), bet: z.enum(['over', 'under']) }).strict();

export async function savedRoutes(app: FastifyInstance) {
  app.get('/saved', async (req) => savedForecasts(z.object({ matchId: id.optional(), competitionId: id.optional() }).parse(req.query)));
}

/** Registered inside the admin routes, which check the token. There is no route to change or delete what was saved. */
export async function savedAdminRoutes(app: FastifyInstance) {
  app.post('/saved', { bodyLimit: 8 * 1024 }, async (req, reply) => {
    // The type and the forecast on the user's screen are named with every save: there is no default for either.
    const q = z.object({ market: z.enum(Object.keys(MARKETS) as [Market, ...Market[]]), matchId: id, snapshot: z.string().regex(/^[0-9a-f]{64}$/), kind: z.enum(['REAL', 'TEST']),
      picks: z.object({ home: pick.optional(), away: pick.optional(), total: pick.optional() }).strict().default({}) }).strict().parse(req.body);
    const r = await saveForecast(q);
    return reply.status(r.created ? 201 : 200).send(r);
  });
}
