// Minimal POSIX ustar writer (regular files and folders only), so a backup folder can be downloaded as one file
// and unpacked with the `tar` built into Windows, macOS and Linux. No dependency needed.
import fs from 'node:fs';
import path from 'node:path';

function header(name: string, size: number, type: '0' | '5', mtime: number): Buffer {
  const b = Buffer.alloc(512, 0);
  let prefix = '', base = name;
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 155);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`Path too long for tar: ${name}`);
    prefix = name.slice(0, cut); base = name.slice(cut + 1);
  }
  const put = (s: string, off: number, len: number) => b.write(s, off, len, 'utf8');
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(base, 0, 100);
  put(oct(type === '5' ? 0o755 : 0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(mtime / 1000), 12), 136, 12);
  b.fill(' ', 148, 156);
  put(type, 156, 1);
  put('ustar\0', 257, 6); put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0; for (const x of b) sum += x;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return b;
}

/** Writes srcDir (with its folder name as the top level) to tarFile. */
export async function writeTar(srcDir: string, tarFile: string) {
  const out = fs.createWriteStream(tarFile);
  const write = (buf: Buffer) => new Promise<void>((res) => { if (out.write(buf)) res(); else out.once('drain', res); });
  const top = path.basename(srcDir);
  const walk = async (abs: string, rel: string) => {
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      await write(header(rel + '/', 0, '5', st.mtimeMs));
      for (const e of fs.readdirSync(abs).sort()) await walk(path.join(abs, e), `${rel}/${e}`);
    } else {
      await write(header(rel, st.size, '0', st.mtimeMs));
      const fd = fs.openSync(abs, 'r');
      const chunk = Buffer.alloc(1 << 20);
      try {
        for (;;) { const n = fs.readSync(fd, chunk, 0, chunk.length, null); if (!n) break; await write(Buffer.from(chunk.subarray(0, n))); }
      } finally { fs.closeSync(fd); }
      const pad = (512 - (st.size % 512)) % 512;
      if (pad) await write(Buffer.alloc(pad, 0));
    }
  };
  await walk(srcDir, top);
  await write(Buffer.alloc(1024, 0));
  await new Promise<void>((res, rej) => { out.on('finish', res); out.on('error', rej); out.end(); });
}
