// One AES-256 ZIP holding one inner archive, so the outer file shows no file names, only "ARGUS_BACKUP_CONTENTS.zip".
// Everything is streamed: nothing that goes into the archive is written to disk unencrypted.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { configure, ZipWriter, ZipReader, Reader, Uint8ArrayReader } from '@zip.js/zip.js';

configure({ useWebWorkers: false });

export const INNER_NAME = 'ARGUS_BACKUP_CONTENTS.zip';
const MAX_IN_MEMORY = 3 * 1024 ** 3;

const tap = (onChunk) => new TransformStream({ transform(chunk, ctl) { onChunk(chunk); ctl.enqueue(chunk); } });
const toWeb = (source) => {
  if (typeof source === 'string') source = Buffer.from(source, 'utf8');
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) return new Blob([source]).stream();
  return source instanceof Readable ? Readable.toWeb(source) : source;
};

/**
 * Opens a new encrypted archive. Refuses to replace an existing file.
 * add(name, source) stores one file (Buffer, string or stream) and records its SHA-256; close() finishes the archive.
 */
export function createArchive(file, password) {
  const out = fs.createWriteStream(file, { flags: 'wx' });
  let created = false; // false while a file of that name belongs to someone else
  out.once('open', () => { created = true; });
  const outer = new ZipWriter(Writable.toWeb(out), { level: 0, password, encryptionStrength: 3, zipCrypto: false, bufferedWrite: false });
  const innerHash = crypto.createHash('sha256');
  let innerBytes = 0;
  const pipe = tap((c) => { innerHash.update(c); innerBytes += c.length; });
  const outerDone = outer.add(INNER_NAME, pipe.readable);
  outerDone.catch(() => undefined); // reported by add()/close(); this only keeps an abort from being "unhandled"
  const inner = new ZipWriter(pipe.writable, { bufferedWrite: false });
  const files = [];

  return {
    files,
    async add(name, source, { compress = true } = {}) {
      const h = crypto.createHash('sha256');
      let bytes = 0;
      const body = toWeb(source).pipeThrough(tap((c) => { h.update(c); bytes += c.length; }));
      // If the outer file fails (disk full), the inner write would wait forever: stop on whichever ends first.
      await Promise.race([inner.add(name, body, { level: compress ? 6 : 0 }), outerDone.then(() => { throw new Error('archive closed too early'); })]);
      const rec = { path: name, bytes, sha256: h.digest('hex') };
      files.push(rec);
      return rec;
    },
    async close() {
      await Promise.race([inner.close(), outerDone]);
      await outerDone;
      await outer.close();
      return { innerSha256: innerHash.digest('hex'), innerBytes };
    },
    async abort() {
      out.destroy();
      await new Promise((r) => (out.closed ? r() : out.once('close', r)));
      if (created) fs.rmSync(file, { force: true });
    },
  };
}

class FileReader extends Reader {
  constructor(file) { super(file); this.file = file; }
  async init() { super.init?.(); this.handle = await fs.promises.open(this.file, 'r'); this.size = (await this.handle.stat()).size; }
  async readUint8Array(offset, length) {
    const buf = Buffer.alloc(Math.min(length, this.size - offset));
    let n = 0;
    while (n < buf.length) { const r = await this.handle.read(buf, n, buf.length - n, offset + n); if (!r.bytesRead) break; n += r.bytesRead; }
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  }
  async close() { await this.handle?.close(); }
}

/**
 * Reopens a finished archive from disk with the password and reads all of it. zip.js checks the AES authentication code;
 * this also compares the inner archive's SHA-256 and every file in it with the recorded checksums.
 * Returns an accessor for the contents, so that the restore test uses what is really in the ZIP.
 */
export async function openAndVerify(file, password, expected = {}, onProgress = () => {}) {
  const source = new FileReader(file);
  try {
    const entries = await new ZipReader(source).getEntries();
    if (entries.length !== 1 || entries[0].filename !== INNER_NAME) throw new Error('The archive does not have the expected layout');
    if (!entries[0].encrypted || entries[0].zipCrypto) throw new Error('The archive is not AES encrypted');
    const size = entries[0].uncompressedSize;
    if (size > MAX_IN_MEMORY) throw new Error('The archive is over 3 GB; verification needs an update for this size');
    const buf = Buffer.allocUnsafe(size);
    let n = 0;
    await entries[0].getData(new WritableStream({ write(c) { buf.set(c, n); n += c.length; onProgress(n, size); } }), { password, checkSignature: true });
    if (n !== size) throw new Error('The archive is incomplete');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    if (expected.innerSha256 && sha !== expected.innerSha256) throw new Error('The archive content differs from what was written');

    const inner = new Map((await new ZipReader(new Uint8ArrayReader(buf)).getEntries()).filter((e) => !e.directory).map((e) => [e.filename, e]));
    const open = (name) => {
      const e = inner.get(name);
      if (!e) throw new Error(`Missing in the archive: ${name}`);
      const t = new TransformStream();
      const done = e.getData(t.writable, { checkSignature: true });
      done.catch(() => undefined);
      return Readable.fromWeb(t.readable);
    };
    const read = async (name) => Buffer.concat(await open(name).toArray());
    const sums = (await read('SHA256SUMS')).toString('utf8').trim().split('\n').map((l) => [l.slice(66), l.slice(0, 64)]);
    if (sums.length !== inner.size - 1) throw new Error('SHA256SUMS does not list every file in the archive');
    for (const [name, want] of sums) {
      const h = crypto.createHash('sha256');
      for await (const c of open(name)) h.update(c);
      if (h.digest('hex') !== want) throw new Error(`Checksum mismatch: ${name}`);
    }
    return { files: sums.length, innerSha256: sha, names: [...inner.keys()], open, read };
  } finally { await source.close(); }
}

export const sha256Sums = (files) => files.map((f) => `${f.sha256}  ${f.path}`).join('\n') + '\n';
