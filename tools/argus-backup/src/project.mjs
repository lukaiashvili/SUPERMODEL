// The project side of a backup: Git history, source, migrations, uncommitted work and local .env files.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run } from '../restore/lib/localpg.mjs';

/** Git from the config, from PATH, or the copy inside GitHub Desktop (its folder changes with every update). */
export function findGit(cfg = {}) {
  const candidates = [cfg.gitExe, ...(process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d.replace(/"/g, ''), process.platform === 'win32' ? 'git.exe' : 'git'))];
  const desktop = path.join(process.env.LOCALAPPDATA ?? '', 'GitHubDesktop');
  if (process.env.LOCALAPPDATA && fs.existsSync(desktop)) {
    const v = (s) => s.slice(4).split('.').map(Number);
    const apps = fs.readdirSync(desktop).filter((d) => /^app-\d/.test(d)).sort((a, b) => { const [x, y] = [v(b), v(a)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; });
    candidates.push(...apps.map((d) => path.join(desktop, d, 'resources', 'app', 'git', 'cmd', 'git.exe')));
  }
  const git = candidates.find((f) => f && fs.existsSync(f));
  if (!git) throw new Error('Git was not found. Install Git for Windows or GitHub Desktop.');
  return git;
}

const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/;

/** Collects everything into memory (a few MB). Changes nothing in the working folder; fetch only updates origin/*. */
export async function collectProject(cfg, signal) {
  const git = findGit(cfg);
  const g = (...args) => run(git, ['-c', 'core.quotepath=off', '-c', 'core.fsmonitor=false', ...args], { cwd: cfg.repoDir, signal, env: { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
  const text = async (...args) => (await g(...args)).toString('utf8').trim();
  const list = async (...args) => (await g(...args)).toString('utf8').split('\0').filter(Boolean);
  const warnings = [], files = [];
  try { await g('fetch', '--quiet', 'origin'); } catch (e) {
    if (e.name === 'AbortError') throw e;
    warnings.push('GitHub could not be reached: the code is the newest copy this computer already had.');
  }
  const main = await text('rev-parse', 'refs/remotes/origin/main');
  const status = await list('status', '--porcelain', '-z', '--untracked-files=all');
  const pkg = JSON.parse(await text('show', `${main}:package.json`));

  files.push({ path: 'code/argus.bundle', body: await g('bundle', 'create', '-', '--all'), compress: false });
  files.push({ path: 'code/source.zip', body: await g('archive', '--format=zip', main), compress: false });
  const migrations = (await list('ls-tree', '-r', '-z', '--name-only', main, 'packages/db/migrations/')).filter((f) => f.endsWith('.sql'));
  for (const f of migrations) files.push({ path: `database/migrations/${path.posix.basename(f)}`, body: await g('show', `${main}:${f}`) });

  // Work that is not in Git yet: a patch for tracked files, and new files as they are.
  if (status.length) {
    files.push({ path: 'code/uncommitted/changes.patch', body: await g('diff', '--binary', 'HEAD') });
    for (const f of await list('ls-files', '-z', '--others', '--exclude-standard')) files.push({ path: `code/uncommitted/files/${f}`, body: fs.readFileSync(path.join(cfg.repoDir, f)) });
  }
  // Real .env files are ignored by Git, so they exist only on this computer.
  const ignored = await list('ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', '.env*', ':(glob)**/.env*', ':(exclude,glob)**/node_modules/**');
  const envFiles = ignored.filter((f) => ENV_FILE.test(f));
  for (const f of envFiles) files.push({ path: `secrets/local/${f}`, body: fs.readFileSync(path.join(cfg.repoDir, f)) });
  if (!envFiles.length) warnings.push('No local .env file was found in the project folder.');

  for (const dir of cfg.extraDirs ?? []) {
    if (!fs.existsSync(dir)) { warnings.push(`Extra folder not found: ${dir}`); continue; }
    const top = `${path.basename(path.dirname(dir))}/${path.basename(dir)}`;
    for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const abs = path.join(e.parentPath, e.name);
      if (e.isFile() && !abs.includes(`${path.sep}node_modules${path.sep}`)) files.push({ path: `extras/${top}/${path.relative(dir, abs).replace(/\\/g, '/')}`, body: fs.readFileSync(abs) });
    }
  }
  return {
    files, warnings, version: pkg.version,
    git: { main, checkedOut: await text('rev-parse', 'HEAD'), branch: await text('rev-parse', '--abbrev-ref', 'HEAD'), uncommittedFiles: status.length, commits: Number(await text('rev-list', '--all', '--count')) },
    migrations: migrations.map((f) => path.posix.basename(f)), envFiles,
  };
}

/** Restores the bundle into an empty folder and checks every object: proves the history does not need GitHub. */
export async function checkBundle(cfg, bundle, dir, commit, signal) {
  const git = findGit(cfg);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'argus.bundle');
  fs.writeFileSync(file, bundle);
  const g = (...args) => run(git, args, { cwd: dir, signal });
  await g('init', '--quiet', '--bare', 'repo.git');
  await g('--git-dir=repo.git', 'fetch', '--quiet', file, '+refs/*:refs/backup/*');
  await g('--git-dir=repo.git', 'fsck', '--full', '--strict', '--no-dangling').catch(() => g('--git-dir=repo.git', 'fsck', '--full', '--no-dangling'));
  await g('--git-dir=repo.git', 'cat-file', '-e', `${commit}^{tree}`);
}

export const openInExplorer = (file) => spawn('explorer.exe', [`/select,${file}`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: false }).unref();
