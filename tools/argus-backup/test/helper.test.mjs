import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHelper } from '../src/server.mjs';
import { passwordProblem, backupName, redactor } from '../src/job.mjs';

const SITE = 'https://argus.example', GOOD = 'throw-away test password 1';
const port = 47000 + (process.pid % 700);
const base = `http://127.0.0.1:${port}`;

/** fetch hides Host and Origin, so requests are made by hand. */
const call = (method, url, { headers = {}, body } = {}) => new Promise((res, rej) => {
  const r = http.request(base + url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (m) => { let t = ''; m.on('data', (d) => (t += d)); m.on('end', () => res({ status: m.statusCode, headers: m.headers, text: t, json: () => JSON.parse(t) })); });
  r.on('error', rej); r.end(body ? JSON.stringify(body) : undefined);
});

test('only the helper page can start a backup; the site can only follow it; others get nothing', async (t) => {
  let seen, finish;
  const run = ({ password, signal, report }) => { seen = password; report({ stage: 'database', percent: 10 }); return new Promise((res, rej) => { finish = () => res({ name: 'x.zip', path: 'C:\\out\\x.zip', bytes: 1, restoreTest: { status: 'passed' }, warnings: [] }); signal.addEventListener('abort', () => rej(Object.assign(new Error('Cancelled.'), { cancelled: true }))); }); };
  const revealed = [], logs = [];
  const server = await createHelper({ cfg: { siteOrigins: [SITE], outputDir: 'C:\\out' }, port, run, reveal: (f) => revealed.push(f), log: (m) => logs.push(m) });
  t.after(() => server.close());
  assert.equal(server.address().address, '127.0.0.1');

  const page = await call('GET', '/');
  const token = /const TOKEN = '([\w-]{40,})'/.exec(page.text)[1];
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['access-control-allow-origin'], undefined);
  assert.equal((await call('GET', '/', { headers: { origin: SITE } })).text.includes('{{'), false);

  const start = (origin, body) => call('POST', '/start', { headers: { origin }, body });
  assert.equal((await start('https://evil.example', { password: GOOD, token })).status, 403);
  assert.equal((await start(SITE, { password: GOOD, token })).status, 403);
  assert.equal((await start(base, { password: GOOD, token: 'wrong' })).status, 403);
  assert.equal((await call('GET', '/status', { headers: { host: `evil.example:${port}` } })).status, 403);
  assert.equal((await call('GET', '/status', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call('POST', '/start', { headers: { origin: base, 'content-type': 'text/plain' }, body: { password: GOOD, token } })).status, 415);
  assert.equal((await start(base, { password: 'short', token })).status, 400);
  assert.equal(seen, undefined);

  assert.equal((await start(base, { password: GOOD, token })).status, 202);
  assert.equal(seen, GOOD);
  assert.equal((await start(base, { password: GOOD, token })).status, 409);
  const s = await call('GET', '/status', { headers: { origin: SITE } });
  assert.equal(s.headers['access-control-allow-origin'], SITE);
  assert.equal(s.json().stage, 'database');
  assert.equal(s.text.includes(GOOD) || s.text.includes(token), false);

  assert.equal((await call('POST', '/cancel', { headers: { origin: SITE }, body: {} })).status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await call('GET', '/status')).json().stage, 'cancelled');
  assert.equal((await call('POST', '/fresh', { body: {} })).status, 200);
  assert.equal((await call('GET', '/status')).json().stage, 'waiting');

  await start(base, { password: GOOD, token }); finish(); await new Promise((r) => setTimeout(r, 20));
  assert.equal((await call('GET', '/status')).json().stage, 'done');
  await call('POST', '/reveal', { headers: { origin: SITE }, body: {} });
  assert.deepEqual(revealed, ['C:\\out\\x.zip']);
  assert.equal(logs.join().includes(GOOD), false);
});

test('password rules', () => {
  assert.equal(passwordProblem(GOOD), null);
  for (const bad of ['short', 'a'.repeat(30), 'ქართული პაროლი საკმარისად გრძელი', ' leading space in the password', undefined]) assert.ok(passwordProblem(bad), String(bad));
});

test('file name, and a second backup of the same day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-name-')), day = new Date(2026, 11, 5, 23, 30);
  try {
    assert.equal(backupName(dir, '0.1.0', day), 'ARGUS_BACKUP_2026-12-05_v0.1.0.zip');
    fs.writeFileSync(path.join(dir, 'ARGUS_BACKUP_2026-12-05_v0.1.0.zip'), '');
    assert.equal(backupName(dir, '0.1.0', day), 'ARGUS_BACKUP_2026-12-05_v0.1.0_2.zip');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('messages lose secrets and database addresses', () => {
  const m = redactor(['hunter2hunter2', 'abc'])('failed for postgres://u:p4ss@host/db with hunter2hunter2 abc');
  assert.equal(m, 'failed for [address] with [secret] abc');
});
