// API smoke test: node scripts/api-smoke.mjs <baseUrl>
// Calls every public endpoint plus error cases, and checks SPA deep-link refreshes. Read-only.
const base = (process.argv[2] ?? 'http://localhost:4000').replace(/\/$/, '');
const results = [];
async function hit(path, expect, check) {
  const t = Date.now();
  let status = 0, body = null, note = '';
  try {
    const r = await fetch(base + path);
    status = r.status;
    const ct = r.headers.get('content-type') ?? '';
    body = ct.includes('json') ? await r.json() : await r.text();
    if (check && status === expect) note = check(body) ?? '';
  } catch (e) { note = String(e); }
  const ok = status === expect && !note.startsWith('FAIL');
  results.push({ ok, path, status, expect, ms: Date.now() - t, note });
  return body;
}

const health = await hit('/api/health', 200, (b) => (b.ok && b.db === 'up' ? `db ${b.dbLatencyMs}ms` : 'FAIL db not up'));
const list = await hit('/api/matches?pageSize=50', 200, (b) => `${b.total ?? b.rows?.length} matches`);
const m = (list?.rows ?? list?.matches ?? [])[0];
const id = m?.id;
await hit('/api/dashboard', 200);
await hit('/api/filters', 200);
await hit(`/api/matches/${id}`, 200, (b) => `events ${b.events.length}, shots ${b.shots.length}, lineups ${b.lineups.length}, teamStats ${b.teamStats.length}, audit ${b.audit.length}`);
await hit('/api/matches?search=Arsenal', 200, (b) => `${b.total ?? b.rows?.length} found`);
await hit(`/api/matches?search=${m?.source_id}`, 200, (b) => `${b.total ?? b.rows?.length} found`);
const teams = await hit('/api/teams', 200, (b) => `${(b.rows ?? b).length} teams`);
const t = (teams?.rows ?? teams ?? [])[0];
await hit(`/api/teams/${t?.id}`, 200);
const players = await hit('/api/players?pageSize=100', 200, (b) => `${b.total ?? (b.rows ?? b).length} players`);
const p = (players?.rows ?? players ?? [])[0];
await hit(`/api/players/${p?.id}`, 200);
await hit('/api/stats/keys', 200);
await hit('/api/stats?scope=team&statKey=shotsTotal', 200);
await hit('/api/stats?scope=team&statKey=shotsTotal&format=csv', 200, (b) => (typeof b === 'string' && b.includes(',') ? 'csv ok' : 'FAIL not csv'));
await hit('/api/quality', 200);
await hit(`/api/predictions/team?teamId=${t?.id}&statKey=shotsTotal&line=12.5`, 200);
await hit(`/api/stats?scope=player&statKey=passesTotal`, 200);
await hit('/api/system', 200);
// error handling
await hit('/api/matches/999999', 404);
await hit('/api/matches/abc', 400);
await hit('/api/teams/999999', 404);
await hit('/api/players/999999', 404);
await hit('/api/matches?pageSize=100000', 400);
await hit('/api/does-not-exist', 404);
await hit('/api/admin/jobs', 401);
await hit('/api/admin/audit/1983546', 401);
// SPA deep links must serve the app (page refresh)
for (const path of ['/', '/matches', `/matches/${id}`, '/teams', `/teams/${t?.id}`, '/players', `/players/${p?.id}`, '/statistics', '/import', '/quality', '/predictions', '/settings', '/no-such-page'])
  await hit(path, 200, (b) => (typeof b === 'string' && b.includes('<div id="root">') ? '' : 'FAIL not the app shell'));
await hit('/assets/missing.js', 404);

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${String(r.status).padEnd(3)} (exp ${r.expect})  ${String(r.ms).padStart(4)}ms  ${r.path}  ${r.note}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
