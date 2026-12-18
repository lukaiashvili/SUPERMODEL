// Integration test for capture tokens against a running API.
//   node scripts/capture-token-test.mjs <baseUrl> <sourceMatchId>
// Needs ADMIN_TOKEN in the environment (never printed). Re-submits the already stored raw payload of
// <sourceMatchId>, so no new source data is imported; the import is expected to be idempotent.
const [base, sourceMatchId, mode] = process.argv.slice(2);
// --no-ingest: security checks only, nothing written except two short-lived (then revoked) tokens. Use it on production.
const noIngest = mode === '--no-ingest';
const admin = process.env.ADMIN_TOKEN;
if (!base || !sourceMatchId || !admin) { console.error('usage: ADMIN_TOKEN=… node scripts/capture-token-test.mjs <baseUrl> <sourceMatchId>'); process.exit(2); }
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failed++; };
const call = async (path, { method = 'GET', token, body, origin } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (origin) headers.origin = origin;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, json };
};

const rawList = await call(`/api/admin/raw/${sourceMatchId}`, { token: admin });
const latest = rawList.json?.rows?.[0];
const raw = await call(`/api/admin/raw/${sourceMatchId}/${latest?.id}/download`, { token: admin });
check('admin can read stored raw payload', raw.status === 200 && raw.json?.matchCentreData, `status ${raw.status}`);
const sample = { payload: raw.json, meta: latest.page_meta };

// Token creation is admin-only.
check('create token without admin → 401', (await call('/api/admin/capture-tokens', { method: 'POST', body: {} })).status === 401);
const created = await call('/api/admin/capture-tokens', { method: 'POST', token: admin, body: { label: 'integration-test', ttlMinutes: 5, maxUses: 3 } });
check('admin creates capture token', created.status === 200 && /^fac_/.test(created.json?.token ?? ''));
const tok = created.json.token, id = created.json.id;
const list = await call('/api/admin/capture-tokens', { token: admin });
check('token list never contains secrets', list.status === 200 && !JSON.stringify(list.json).includes(tok) && !JSON.stringify(list.json).includes('sha256'));

// A capture token cannot use admin endpoints.
check('capture token rejected on admin API', (await call('/api/admin/check', { token: tok })).status === 401);
check('admin token rejected on capture API', (await call('/api/capture/ingest', { method: 'POST', token: admin, body: sample })).status === 401);
check('no token → 401', (await call('/api/capture/ingest', { method: 'POST', body: sample })).status === 401);
check('foreign origin → 403', (await call('/api/capture/ingest', { method: 'POST', token: tok, body: sample, origin: 'https://evil.example' })).status === 403);

const bad = await call('/api/capture/ingest', { method: 'POST', token: tok, body: { payload: { matchId: 'x' } } });
check('malformed payload rejected', bad.status === 400, `status ${bad.status}`);
// The rejected request above used one of the three uses (the token was valid). Two uses left.
if (!noIngest) {
const ok = await call('/api/capture/ingest', { method: 'POST', token: tok, body: sample, origin: 'https://www.whoscored.com' });
check('valid capture accepted and imported', ok.status === 200 && ok.json?.status === 'succeeded', JSON.stringify(ok.json));
const again = await call('/api/capture/ingest', { method: 'POST', token: tok, body: sample, origin: 'https://www.whoscored.com' });
check('identical re-submission deduplicated, same match', again.json?.duplicatePayload === true && again.json?.matchId === ok.json?.matchId, JSON.stringify(again.json));
}
else console.log('SKIP  ingest steps (--no-ingest)');
if (!noIngest) check('max uses enforced', (await call('/api/capture/ingest', { method: 'POST', token: tok, body: sample })).status === 401);

const t2 = (await call('/api/admin/capture-tokens', { method: 'POST', token: admin, body: { label: 'integration-test-revoke', ttlMinutes: 5, maxUses: 5 } })).json;
check('revoke', (await call(`/api/admin/capture-tokens/${t2.id}/revoke`, { method: 'POST', token: admin, body: {} })).json?.revoked_at != null);
check('revoked token rejected', (await call('/api/capture/ingest', { method: 'POST', token: t2.token, body: sample })).status === 401);
await call(`/api/admin/capture-tokens/${id}/revoke`, { method: 'POST', token: admin, body: {} });

const audit = await call(`/api/admin/audit/${sourceMatchId}`, { token: admin });
check('match audit still PASS after re-capture', audit.json?.verdict === 'PASS', `errors ${audit.json?.errors?.length}`);
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
