// Restores an unpacked ARGUS backup on this computer:  node restore.mjs [target folder] [--port 5544] [--skip-app]
// Only ever writes to a new folder and to a new PostgreSQL on 127.0.0.1. The Production values in secrets/ are not used:
// the restored project gets its own database address and its own ADMIN_TOKEN, so it cannot change Production.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findPgBin, createCluster, loadDump, inventory, localUrl, run } from './lib/localpg.mjs';
import { compareInventory, countInventory } from './lib/inventory.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const flag = (n) => { const i = args.indexOf(n); return i >= 0 && !!args.splice(i, 1); };
const port = Number(opt('--port', 5544)), skipApp = flag('--skip-app');
const target = path.resolve(args[0] ?? path.join(here, '..', 'ARGUS-restored'));
const step = (m) => console.log(`\n== ${m}`);
const stop = (m) => { console.error(`\nSTOPPED: ${m}`); process.exit(1); };

try {
  step('1/5 Checking the backup files');
  for (const line of fs.readFileSync(path.join(here, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const h = crypto.createHash('sha256'), f = path.join(here, line.slice(66));
    if (!fs.existsSync(f)) stop(`missing file ${line.slice(66)}`);
    for await (const c of fs.createReadStream(f)) h.update(c);
    if (h.digest('hex') !== line.slice(0, 64)) stop(`damaged file ${line.slice(66)}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(here, 'manifest.json'), 'utf8'));
  console.log(`Every checksum matches. Backup of ${manifest.createdAt}, version ${manifest.version}, commit ${manifest.git.main}`);

  step('2/5 Checking this computer');
  if (Number(process.versions.node.split('.')[0]) < 22) stop(`Node.js 22 or newer is needed, this is ${process.version}`);
  const bin = findPgBin();
  if (!bin) stop('PostgreSQL 18 was not found. Install it from https://www.postgresql.org/download/windows/ or set ARGUS_PG_BIN to its bin folder.');
  if (fs.existsSync(target) && fs.readdirSync(target).length) stop(`${target} is not empty. Give another folder: restore.cmd D:\\ARGUS`);
  console.log(`PostgreSQL: ${bin}\nTarget:     ${target}`);

  step('3/5 Restoring the database into a new local PostgreSQL');
  fs.mkdirSync(target, { recursive: true });
  const cluster = await createCluster(bin, path.join(target, 'pgdata'), { port });
  await loadDump(cluster, fs.createReadStream(path.join(here, 'database', 'argus.dump')));
  const want = JSON.parse(fs.readFileSync(path.join(here, 'database', 'inventory.json'), 'utf8'));
  const errors = compareInventory(want, await inventory(cluster));
  if (errors.length) stop(`the restored database differs from the backup:\n${errors.join('\n')}`);
  const n = countInventory(want);
  console.log(`Identical to Production at the time of the backup: ${n.tables} tables, ${n.rows} rows, ${n.sequences} sequences, ${n.indexes} indexes, ${n.constraints} constraints, ${n.views} views, ${n.functions} functions, ${n.triggers} triggers.`);

  step('4/5 Restoring the code');
  const app = path.join(target, 'SUPERMODEL');
  const git = [process.env.ARGUS_GIT, 'git'].find((g) => g && spawnSync(g, ['--version']).status === 0);
  if (git) {
    const g = (...a) => run(git, ['-C', app, ...a]);
    fs.mkdirSync(app);
    await g('init', '--quiet', '--initial-branch=argus-restore');
    // Branches of this computer first; then origin's main wins, because that is the code Production runs from.
    await g('fetch', '--quiet', path.join(here, 'code', 'argus.bundle'), '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*', '+refs/remotes/origin/*:refs/remotes/origin/*');
    await g('branch', '-f', 'main', manifest.git.main);
    await g('checkout', '--quiet', 'main');
    console.log(`Full Git history restored (${(await g('rev-list', '--all', '--count')).toString().trim()} commits), main at ${manifest.git.main}`);
  } else {
    fs.mkdirSync(app);
    await run(path.join(process.env.SystemRoot ?? '', 'System32', 'tar.exe'), ['-xf', path.join(here, 'code', 'source.zip'), '-C', app]);
    console.log('Git is not installed: the source was restored without history. The history stays in code/argus.bundle.');
  }
  if (manifest.git.uncommittedFiles) console.log(`Note: ${manifest.git.uncommittedFiles} uncommitted files are kept apart in code/uncommitted.`);
  fs.writeFileSync(path.join(app, '.env'), [
    '# Local copy made by restore.mjs. Production values are in the secrets folder of the backup.',
    `DATABASE_URL=${localUrl(cluster)}`, 'PGSSLMODE=', 'PORT=4000', `ADMIN_TOKEN=${crypto.randomBytes(24).toString('hex')}`, 'CORS_ORIGINS=http://localhost:5173,https://www.whoscored.com', 'IMPORT_POLL_SECONDS=10', ''].join('\n'));
  const pgctl = path.join(bin, 'pg_ctl.exe');
  // The variables are set here as well, so a DATABASE_URL already set in Windows cannot win over the local one.
  fs.writeFileSync(path.join(target, 'START-ARGUS.cmd'), ['@echo off', 'cd /d "%~dp0SUPERMODEL"', `"${pgctl}" -D "%~dp0pgdata" status >nul 2>&1 || "${pgctl}" -D "%~dp0pgdata" -l "%~dp0pgdata.log" -w start`,
    'for /f "usebackq eol=# tokens=1,* delims==" %%a in (".env") do set "%%a=%%b"', 'echo ARGUS: http://localhost:4000', 'call npm start', ''].join('\r\n'));
  fs.writeFileSync(path.join(target, 'STOP-DATABASE.cmd'), `@echo off\r\n"${pgctl}" -D "%~dp0pgdata" -m fast stop\r\n`);

  step('5/5 Installing packages and building the site');
  if (skipApp) console.log('Skipped (--skip-app).');
  else for (const cmd of ['npm ci', 'npm run build']) {
    const r = spawnSync(cmd, { cwd: app, shell: true, stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) stop(`"${cmd}" failed. The database and the code are restored; run it again in ${app}.`);
  }
  console.log(`\nDONE. Start the restored site with ${path.join(target, 'START-ARGUS.cmd')} and open http://localhost:4000`);
} catch (e) { stop(e.message); }
