// NEMESIS card forecasts. Everything here only reads; the archive is written by the scheduled task and after an import.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { archiveNemesisSoon, nemesisFixtures, nemesisForecast, nemesisInfo, nemesisRecord } from '../nemesis.ts';

const id = z.coerce.number().int().positive().max(2_147_483_647);

export async function nemesisRoutes(app: FastifyInstance) {
  app.get('/nemesis/model', async () => nemesisInfo());
  app.get('/nemesis/fixtures', async (req) => nemesisFixtures(z.object({ competitionId: id }).parse(req.query).competitionId));
  app.get('/nemesis/forecast', async (req) => nemesisForecast(z.object({ matchId: id }).parse(req.query).matchId));
  app.get('/nemesis/record', async (req) => nemesisRecord(z.object({ competitionId: id.optional() }).parse(req.query).competitionId));
}

/** An accepted import can bring a new result, so the archive follows it. Registered on the root, because imports have several routes. */
export function archiveNemesisAfterImports(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'POST' && reply.statusCode < 300 && /ingest|capture\/|reprocess|retry/.test(req.routeOptions.url ?? '')) archiveNemesisSoon();
  });
}
