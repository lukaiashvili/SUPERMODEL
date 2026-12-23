// VORTEX Team. Reading is public like the rest of the site; making a prediction writes to the archive and needs the admin token.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { archiveTeamsSoon, availableRuns, compareRuns, createPrediction, openFixtures, previewPrediction, savedPredictions } from '../vortex.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);
const runId = z.string().regex(/^[0-9a-f]{64}$/, 'must be a full model run ID');

export async function vortexRoutes(app: FastifyInstance) {
  app.get('/vortex/models', async () => availableRuns());
  app.get('/vortex/fixtures', async (req) => openFixtures(z.object({ competitionId: id }).parse(req.query).competitionId));
  app.get('/vortex/forecast', async (req) => { const q = z.object({ matchId: id, runId }).parse(req.query); return previewPrediction(q.matchId, q.runId); });
  app.get('/vortex/predictions', async (req) =>
    savedPredictions(z.object({ matchId: id.optional(), competitionId: id.optional(), page: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(req.query)));
  app.get('/vortex/comparison', async (req) => {
    const q = z.object({ runs: z.string().max(2000).optional(), competitionId: id.optional() }).parse(req.query);
    return compareRuns(q.runs ? z.array(runId).max(20).parse([...new Set(q.runs.split(','))]) : null, q.competitionId);
  });
}

/** As for KAIROS and MAXIMUS: the archive follows an accepted import. Registered on the root, because imports have several routes. */
export function archiveTeamsAfterImports(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'POST' && reply.statusCode < 300 && /ingest|capture\/|reprocess|retry/.test(req.routeOptions.url ?? '')) archiveTeamsSoon();
  });
}

/** Registered inside the admin routes, which check the token. The run must be named: there is no default. */
export async function vortexAdminRoutes(app: FastifyInstance) {
  app.post('/vortex/predictions', async (req, reply) => {
    const q = z.object({ sourceMatchId: id, runId }).strict().parse(req.body);
    const r = await createPrediction(q.sourceMatchId, q.runId);
    return reply.status(r.created ? 201 : 200).send(r);
  });
}
