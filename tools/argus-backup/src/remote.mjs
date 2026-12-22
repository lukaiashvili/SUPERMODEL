// Production access, read-only: the Railway CLI for service variables, and SSH into the Postgres service for one
// pg_dump. The database keeps having no public address. No value read here is ever printed or logged.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { run } from '../restore/lib/localpg.mjs';
import { SESSION_SQL, INVENTORY_SQL, parseInventory } from '../restore/lib/inventory.mjs';

const SSH = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : 'ssh';
const MARK = 'ARGUS-DUMP-BEGIN';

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

/** What runs inside the Postgres service. One read-only snapshot: the inventory and the dump describe the same moment. */
export function remoteScript(psqlArgs = '-U postgres -d "${PGDATABASE:-railway}"', dumpArgs = psqlArgs) {
  return `set -euo pipefail
export ARGUS_DUMP='set -o pipefail; exec 4> >(sha256sum 4>&- | sed "s/^/ARGUS-SHA256 /" >&2); h=$!; nice -n 10 pg_dump ${dumpArgs} -Fc -Z zstd:9 --no-password --lock-wait-timeout=15s --snapshot="$ARGUS_SNAP" 4>&- | tee /dev/fd/4; s=$?; exec 4>&-; wait $h; exit $s'
psql -X -q -A -t -v ON_ERROR_STOP=1 ${psqlArgs} <<'ARGUS_SQL'
${SESSION_SQL}
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS snap \\gset
\\setenv ARGUS_SNAP :snap
${INVENTORY_SQL}
\\echo ${MARK}
\\! bash -c "$ARGUS_DUMP"
\\if :SHELL_ERROR
\\warn ARGUS-DUMP-FAILED
\\else
\\warn ARGUS-DUMP-OK
\\endif
COMMIT;
ARGUS_SQL
`;
}

/** Splits "<inventory lines>\nMARK\n<dump bytes>" and checks the dump against the checksum computed on the server. */
export function readDump(child, { onInventory, onBytes = () => {} }) {
  const dump = new PassThrough({ highWaterMark: 1 << 20 });
  const mark = Buffer.from(`\n${MARK}\n`);
  const hash = crypto.createHash('sha256');
  let head = Buffer.alloc(0), started = false, bytes = 0, err = '';
  const fail = (m) => dump.destroy(m instanceof Error ? m : new Error(m));
  const push = (b) => {
    if (!b.length) return;
    hash.update(b); bytes += b.length; onBytes(bytes);
    if (!dump.write(b)) { child.stdout.pause(); dump.once('drain', () => child.stdout.resume()); }
  };
  child.stdout.on('data', (d) => {
    if (started) return push(d);
    head = Buffer.concat([head, d]);
    const i = head.indexOf(mark);
    if (i < 0) return;
    started = true;
    try { onInventory(parseInventory(head.subarray(0, i).toString('utf8'))); } catch (e) { fail(e); child.kill(); return; }
    push(head.subarray(i + mark.length));
  });
  child.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
  child.once('error', fail);
  child.once('close', (code) => {
    const want = /ARGUS-SHA256 ([0-9a-f]{64})/.exec(err)?.[1];
    if (dump.destroyed) return;
    if (!started || code !== 0) fail(`The connection to the Production database ended early (code ${code})`);
    else if (!/ARGUS-DUMP-OK/.test(err)) fail('pg_dump did not finish on the server');
    else if (!want) fail('The server sent no checksum for the database');
    else if (want !== hash.digest('hex')) fail('The database arrived damaged: its checksum differs from the one on the server');
    else dump.end();
  });
  dump.once('close', () => { if (child.exitCode === null) child.kill(); });
  return dump;
}

export async function openProductionDump(cfg, handlers, signal) {
  const target = await sshUser(cfg, signal);
  const script = Buffer.from(remoteScript()).toString('base64');
  const child = spawn(SSH, ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
    '-i', cfg.sshKey, target, `echo ${script} | base64 -d | bash`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
  return readDump(child, handlers);
}
