import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { createArchive, openAndVerify, sha256Sums, INNER_NAME } from '../src/zip.mjs';

const PASSWORD = 'throw-away password for tests only';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-zip-'));

async function build(dir, bytes = 3_000_000) {
  const file = path.join(dir, 'a.zip');
  const big = crypto.randomBytes(bytes);
  const a = createArchive(file, PASSWORD);
  await a.add('README.txt', 'hello SECRET-MARKER ქართული');
  await a.add('database/big.dump', Readable.from((function* () { for (let i = 0; i < big.length; i += 65536) yield big.subarray(i, i + 65536); })()), { compress: false });
  await a.add('SHA256SUMS', sha256Sums(a.files));
  return { file, big, ...(await a.close()) };
}

test('round trip, and no name or content is visible without the password', async () => {
  const dir = tmp();
  try {
    const b = await build(dir);
    const v = await openAndVerify(b.file, PASSWORD, b);
    assert.equal(v.files, 2);
    assert.ok((await v.read('database/big.dump')).equals(b.big));
    const raw = fs.readFileSync(b.file);
    for (const s of ['SECRET-MARKER', 'big.dump', 'README.txt']) assert.equal(raw.includes(s), false, s);
    assert.ok(raw.includes(INNER_NAME));
    assert.equal(raw.readUInt16LE(8), 99, 'compression method 99 = WinZip AES');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wrong password, a flipped byte and a truncated file are all refused', async () => {
  const dir = tmp();
  try {
    const b = await build(dir);
    await assert.rejects(openAndVerify(b.file, PASSWORD + 'x', b));
    const raw = fs.readFileSync(b.file);
    const bad = path.join(dir, 'bad.zip');
    const flipped = Buffer.from(raw); flipped[raw.length >> 1] ^= 1;
    fs.writeFileSync(bad, flipped);
    await assert.rejects(openAndVerify(bad, PASSWORD, b));
    fs.writeFileSync(bad, raw.subarray(0, raw.length - 5000));
    await assert.rejects(openAndVerify(bad, PASSWORD, b));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an existing file is never replaced, and abort leaves nothing behind', async () => {
  const dir = tmp();
  try {
    const kept = path.join(dir, 'kept.zip');
    fs.writeFileSync(kept, 'older backup');
    const a = createArchive(kept, PASSWORD);
    await assert.rejects(a.add('x', 'y'));
    await a.abort();
    assert.equal(fs.readFileSync(kept, 'utf8'), 'older backup');
    const f = path.join(dir, 'new.zip');
    const b = createArchive(f, PASSWORD);
    await b.add('x', 'y');
    await b.abort();
    assert.equal(fs.existsSync(f), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the tar.exe built into Windows opens both layers', { skip: process.platform !== 'win32' }, async () => {
  const dir = tmp();
  try {
    const b = await build(dir);
    const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
    const run = (...args) => { const r = spawnSync(tar, args, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    run('-xf', b.file, '--passphrase', PASSWORD);
    run('-xf', INNER_NAME);
    assert.ok(fs.readFileSync(path.join(dir, 'database', 'big.dump')).equals(b.big));
    assert.match(fs.readFileSync(path.join(dir, 'README.txt'), 'utf8'), /ქართული/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
