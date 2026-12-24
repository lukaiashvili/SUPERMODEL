// Bookmaker prices entered by hand. Reading is public like the rest of the site; saving and marking a mistake need the admin token.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { bookmakers, markMistake, ODDS_MARKETS, readOdds, saveOdds } from '../odds.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647), market = z.enum(ODDS_MARKETS);

export async function oddsRoutes(app: FastifyInstance) {
  app.get('/odds', async (req) => readOdds(z.object({ market, matchId: id.optional(), competitionId: id.optional() }).parse(req.query)));
  app.get('/odds/bookmakers', async () => bookmakers());
}

/** Registered inside the admin routes, which check the token. There is no route to change or delete a saved price. */
export async function oddsAdminRoutes(app: FastifyInstance) {
  app.post('/odds', { bodyLimit: 16 * 1024 }, async (req, reply) => {
    // The type is named with every save: there is no default for it.
    const q = z.object({ market, matchId: id, kind: z.enum(['REAL', 'TEST']), bookmaker: z.string().trim().min(1).max(60), snapshots: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(10),
      prices: z.array(z.object({ side: z.enum(['home', 'away', 'total']), line: z.number(), over: z.number(), under: z.number() }).strict()).min(1).max(60) }).strict().parse(req.body);
    return reply.status(201).send(await saveOdds(q));
  });
  app.post('/odds/:id/mistake', async (req) => markMistake(z.object({ id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).parse(req.params).id));
}
