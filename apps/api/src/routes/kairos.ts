// KAIROS offside forecasts. Everything here only reads; the archive is written by the scheduled task and after an import.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { archiveKairosSoon, kairosFixtures, kairosForecast, kairosInfo, kairosRecord } from '../kairos.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);

export async function kairosRoutes(app: FastifyInstance) {
  app.get('/kairos/models', async () => kairosInfo());
  app.get('/kairos/fixtures', async (req) => kairosFixtures(z.object({ competitionId: id }).parse(req.query).competitionId));
  app.get('/kairos/forecast', async (req) => kairosForecast(z.object({ matchId: id }).parse(req.query).matchId));
  app.get('/kairos/record', async (req) => kairosRecord(z.object({ competitionId: id.optional() }).parse(req.query).competitionId));
}

/** An accepted import can bring a new result, so the archive follows it. Registered on the root, because imports have several routes. */
export function archiveAfterImports(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'POST' && reply.statusCode < 300 && /ingest|capture\/|reprocess|retry/.test(req.routeOptions.url ?? '')) archiveKairosSoon();
  });
}
