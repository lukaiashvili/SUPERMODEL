// Production access, read-only: the Railway CLI for service variables, and SSH into the Postgres service for one
// pg_dump. The database keeps having no public address. No value read here is ever printed or logged.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { run } from '../restore/lib/localpg.mjs';
import { SESSION_SQL, INVENTORY_SQL, parseInventory } from '../restore/lib/inventory.mjs';

const SSH = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : 'ssh';

// The CLI's own message is not passed on: it could quote what it was asked for.
const railway = (cfg, args, signal) => run(cfg.railwayExe, args, { cwd: cfg.repoDir, signal, env: { NO_COLOR: '1' } }).then((b) => b.toString('utf8'), (e) => {
  if (e.name === 'AbortError') throw e;
  throw new Error(`Railway did not answer "railway ${args[0]} ${args[1] ?? ''}". Check the internet connection, or sign in again with "railway login".`);
});

export async function railwayStatus(cfg, signal) {
  return JSON.parse(await railway(cfg, ['status', '--json'], signal));
}
export async function serviceVariables(cfg, service, signal) {
  const vars = JSON.parse(await railway(cfg, ['variables', '--service', service, '--json'], signal));
  if (!Object.keys(vars).length) throw new Error(`Railway returned no variables for ${service}`);
  return vars;
}

/** The SSH user of the running Postgres service; it changes when the service is redeployed, so it is asked each time. */
async function sshUser(cfg, signal) {
  const block = await railway(cfg, ['ssh', 'config', '--service', cfg.postgresService, '--alias', 'argus-backup', '--dry-run'], signal);
  const host = /^\s*HostName\s+(\S+)/m.exec(block)?.[1], user = /^\s*User\s+([\w-]+)/m.exec(block)?.[1];
  if (host !== 'ssh.railway.com' || !user) throw new Error('Railway did not return an SSH address for the Postgres service');
  return `${user}@${host}`;
}

const SPOOL = /^\/tmp\/argus-backup\.[A-Za-z0-9]{10}$/;

/**
 * What runs inside the Postgres service. One read-only snapshot, so the inventory and the dump describe the same moment.
 * The dump goes to a private temporary folder there first: the snapshot is held for under a minute instead of for the
 * whole download, and a broken connection can continue where it stopped. The folder is removed after the download, and
 * by a timer after 6 hours if this computer never comes back.
 */
export function remoteScript(connect = '-U postgres -d "${PGDATABASE:-railway}"') {
  return `set -euo pipefail
umask 077
find /tmp -maxdepth 1 -name 'argus-backup.*' -mmin +360 -exec rm -rf {} + 2>/dev/null || true
export ARGUS_SPOOL=$(mktemp -d /tmp/argus-backup.XXXXXXXXXX)
trap 'rm -rf "$ARGUS_SPOOL"' ERR HUP TERM INT
setsid sh -c 'sleep 21600; rm -rf "$0"' "$ARGUS_SPOOL" </dev/null >/dev/null 2>&1 &
export ARGUS_DUMP='nice -n 10 pg_dump ${connect} -Fc -Z zstd:9 --no-password --lock-wait-timeout=15s --snapshot="$ARGUS_SNAP" -f "$ARGUS_SPOOL/dump" && touch "$ARGUS_SPOOL/ok"'
psql -X -q -A -t -v ON_ERROR_STOP=1 ${connect} <<'ARGUS_SQL'
${SESSION_SQL}
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS snap \\gset
\\setenv ARGUS_SNAP :snap
${INVENTORY_SQL}
\\! bash -c "$ARGUS_DUMP"
COMMIT;
ARGUS_SQL
test -f "$ARGUS_SPOOL/ok"
printf '{"k":"dump","name":"file","v":{"dir":"%s","bytes":%s,"sha256":"%s"}}\\n' "$ARGUS_SPOOL" "$(stat -c %s "$ARGUS_SPOOL/dump")" "$(sha256sum "$ARGUS_SPOOL/dump" | cut -d' ' -f1)"
`;
}

/** Takes the output of remoteScript apart: the inventory, and where the finished dump waits. */
export function parsePrepared(text) {
  const { dump, ...inventory } = parseInventory(text);
  const file = dump?.file;
  if (!file || !SPOOL.test(file.dir) || !Number.isSafeInteger(file.bytes) || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error('pg_dump did not finish on the server');
  return { inventory, dump: file };
}

/**
 * One continuous stream made of as many connections as it takes. open(offset) starts a transfer from that byte.
 * It gives up only after several tries in a row that brought nothing, and ends only if size and SHA-256 are right.
 */
export function resumable({ bytes, sha256, open, onBytes = () => {}, signal, stallMs = 60_000, tries = 8, waitMs = (n) => Math.min(30_000, 1000 * 2 ** n) }) {
  async function* chunks() {
    const hash = crypto.createHash('sha256');
    let offset = 0, empty = 0;
    while (offset < bytes) {
      signal?.throwIfAborted();
      const from = offset, child = open(offset);
      let timer;
      const alive = () => { clearTimeout(timer); timer = setTimeout(() => child.kill(), stallMs); };
      const stop = () => child.kill();
      child.on('error', () => undefined);
      signal?.addEventListener('abort', stop, { once: true });
      try {
        alive();
        for await (const c of child.stdout) {
          const part = offset + c.length > bytes ? c.subarray(0, bytes - offset) : c;
          hash.update(part); offset += part.length; onBytes(offset);
          clearTimeout(timer); // waiting for the disk is not a stalled connection
          yield part;
          alive();
          if (offset >= bytes) break;
        }
      } catch { /* a broken connection: continue below from offset */ } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); child.kill(); }
      if (offset >= bytes) break;
      signal?.throwIfAborted();
      empty = offset > from ? 0 : empty + 1;
      if (empty >= tries) throw new Error('The connection to Railway was lost and did not come back. Check the internet connection and start again.');
      await sleep(waitMs(empty), undefined, { signal });
    }
    if (hash.digest('hex') !== sha256) throw new Error('The database arrived damaged: its checksum differs from the one on the server');
  }
  return Readable.from(chunks(), { objectMode: false, highWaterMark: 1 << 20 });
}

export async function openProductionDump(cfg, { onInventory, onBytes }, signal) {
  const target = await sshUser(cfg, signal);
  const args = (command) => ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-i', cfg.sshKey, target, command];
  const script = Buffer.from(remoteScript()).toString('base64');
  const out = await run(SSH, args(`echo ${script} | base64 -d | bash`), { signal }).catch((e) => {
    throw signal?.aborted ? e : new Error('The Production database could not be read over SSH. Check the internet connection and "railway login", then start again.');
  });
  const { inventory, dump } = parsePrepared(out.toString('utf8'));
  onInventory(inventory, dump.bytes);
  const stream = resumable({ ...dump, onBytes, signal, open: (offset) => spawn(SSH, args(`tail -c +${offset + 1} ${dump.dir}/dump`), { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }) });
  // Finished, failed or cancelled: the copy on the server goes away. The timer there covers a lost connection.
  stream.once('close', () => spawn(SSH, args(`rm -rf ${dump.dir}`), { stdio: 'ignore', windowsHide: true }).on('error', () => undefined));
  return stream;
}