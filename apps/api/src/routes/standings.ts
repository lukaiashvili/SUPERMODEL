import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { standingsAt, standingsBefore, TABLE_LEAGUES } from '../standings.ts';

const query = z.object({
  league: z.coerce.number().int().positive().default(2),
  /** any past moment; without it, now */
  at: z.string().datetime().optional(),
  /** WhoScored match id: the table as it stood at that kick-off. Replaces league and at. */
  beforeMatch: z.coerce.number().int().positive().max(2_147_483_647).optional(),
});

export async function standingsRoutes(app: FastifyInstance) {
  app.get('/standings', async (req, reply) => {
    const q = query.parse(req.query);
    const table = q.beforeMatch ? await standingsBefore(q.beforeMatch) : await standingsAt(q.league, q.at ? new Date(q.at) : new Date());
    return table ? { leagues: TABLE_LEAGUES, ...table } : reply.status(404).send({ error: q.beforeMatch ? 'Match not found in the season calendar' : 'No season calendar for this league yet' });
  });
}
