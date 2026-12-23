// MAXIMUS throw-in forecasts. Everything here only reads; the archive is written by the scheduled task and after an import.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { archiveMaximusSoon, maximusFixtures, maximusForecast, maximusInfo, maximusRecord } from '../maximus.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);

export async function maximusRoutes(app: FastifyInstance) {
  app.get('/maximus/model', async () => maximusInfo());
  app.get('/maximus/fixtures', async (req) => maximusFixtures(z.object({ competitionId: id }).parse(req.query).competitionId));
  app.get('/maximus/forecast', async (req) => maximusForecast(z.object({ matchId: id }).parse(req.query).matchId));
  app.get('/maximus/record', async (req) => maximusRecord(z.object({ competitionId: id.optional() }).parse(req.query).competitionId));
}

/** An accepted import can bring a new result, so the archive follows it. Registered on the root, because imports have several routes. */
export function archiveMaximusAfterImports(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'POST' && reply.statusCode < 300 && /ingest|capture\/|reprocess|retry/.test(req.routeOptions.url ?? '')) archiveMaximusSoon();
  });
}
