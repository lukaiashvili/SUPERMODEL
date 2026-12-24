// Corner forecasts and their combinations with shots. Everything here only reads; the archive is written by the scheduled task and after an import.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readCombos } from '../combos.ts';
import { archiveCornersSoon, cornersFixtures, cornersForecast, cornersInfo, cornersRecord } from '../corners.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);

export async function cornersRoutes(app: FastifyInstance) {
  app.get('/corners/model', async () => cornersInfo());
  app.get('/corners/fixtures', async (req) => cornersFixtures(z.object({ competitionId: id }).parse(req.query).competitionId));
  app.get('/corners/forecast', async (req) => cornersForecast(z.object({ matchId: id }).parse(req.query).matchId));
  app.get('/corners/record', async (req) => cornersRecord(z.object({ competitionId: id.optional() }).parse(req.query).competitionId));
  app.get('/corners/combos', async (req) => readCombos(z.object({ matchId: id.optional(), competitionId: id.optional() }).parse(req.query)));
}

/** An accepted import can bring a new result, so the archive follows it. Registered on the root, because imports have several routes. */
export function archiveCornersAfterImports(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'POST' && reply.statusCode < 300 && /ingest|capture\/|reprocess|retry/.test(req.routeOptions.url ?? '')) archiveCornersSoon();
  });
}
