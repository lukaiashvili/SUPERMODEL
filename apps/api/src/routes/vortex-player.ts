// VORTEX Player. Reading and calculating are public like the rest of the site; saving to and deleting from the archive need the admin token.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { POSITIONS, type Position } from '@fa/analytics/src/formations.ts';
import { availablePlayerRuns, comparePlayers, deletePlayers, playerFixtures, previewPlayers, savedPlayers, savePlayers, searchPlayers, squad } from '../vortex-player.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);
const runId = z.string().regex(/^[0-9a-f]{64}$/, 'must be a full model run ID');
const lineup = z.object({
  formation: z.string().max(12),
  starters: z.array(z.object({
    playerId: z.number().int().positive().max(2_147_483_647), slot: z.number().int().min(0).max(10),
    position: z.enum(Object.keys(POSITIONS) as [Position, ...Position[]]), role: z.string().trim().min(1).max(40).nullable().default(null),
  }).strict()).max(11),
}).strict();
// Both runs must be named: there is no default.
const request = z.object({ sourceMatchId: id, runId, teamRunId: runId, lineups: z.object({ home: lineup, away: lineup }).strict() }).strict();
// The type is named with every save: there is no default for it either.
const saving = request.extend({ kind: z.enum(['REAL', 'TEST']) });

export async function vortexPlayerRoutes(app: FastifyInstance) {
  app.get('/vortex-player/models', async () => availablePlayerRuns());
  app.get('/vortex-player/fixtures', async (req) => playerFixtures(z.object({ competitionId: id }).parse(req.query).competitionId));
  app.get('/vortex-player/squad', async (req) => squad(z.object({ teamId: id }).parse(req.query).teamId));
  app.get('/vortex-player/players', async (req) => searchPlayers(z.object({ q: z.string().trim().min(2).max(60) }).parse(req.query).q));
  app.post('/vortex-player/forecast', { bodyLimit: 32 * 1024 }, async (req) => previewPlayers(request.parse(req.body)));
  app.get('/vortex-player/predictions', async (req) =>
    savedPlayers(z.object({ id: id.optional(), matchId: id.optional(), competitionId: id.optional(), page: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(req.query)));
  app.get('/vortex-player/comparison', async (req) => {
    const q = z.object({ pairs: z.string().max(4000).optional(), competitionId: id.optional(), kind: z.enum(['REAL', 'TEST']).default('REAL') }).parse(req.query);
    return comparePlayers(q.pairs ? z.array(z.string().regex(/^[0-9a-f]{64}:[0-9a-f]{64}$/)).max(20).parse([...new Set(q.pairs.split(','))]) : [], q.kind, q.competitionId);
  });
}

/** Registered inside the admin routes, which check the token. */
export async function vortexPlayerAdminRoutes(app: FastifyInstance) {
  app.post('/vortex-player/predictions', { bodyLimit: 32 * 1024 }, async (req, reply) => {
    const r = await savePlayers(saving.parse(req.body));
    return reply.status(r.created ? 201 : 200).send(r);
  });
  // One prediction per request, named by its number. There is no route for several.
  app.delete('/vortex-player/predictions/:id', async (req) => deletePlayers(z.object({ id }).parse(req.params).id));
}
