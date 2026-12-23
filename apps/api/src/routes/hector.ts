// HECTOR foul forecasts. Everything here only reads; the archive is written by the scheduled task and after an import.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { archiveHectorSoon, hectorFixtures, hectorForecast, hectorInfo, hectorRecord } from '../hector.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);

export async function hectorRoutes(app: FastifyInstance) {
  app.get('/hector/model', async () => hectorInfo());
  app.get('/hector/fixtures', async (req) => hectorFixtures(z.object({ competitionId: id }).parse(req.query).competitionId));
  app.get('/hector/forecast', async (req) => hectorForecast(z.object({ matchId: id }).parse(req.query).matchId));
  app.get('/hector/record', async (req) => hectorRecord(z.object({ competitionId: id.optional() }).parse(req.query).competitionId));
}

/** An accepted import can bring a new result, so the archive follows it. Registered on the root, because imports have several routes. */
export function archiveHectorAfterImports(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'POST' && reply.statusCode < 300 && /ingest|capture\/|reprocess|retry/.test(req.routeOptions.url ?? '')) archiveHectorSoon();
  });
}
