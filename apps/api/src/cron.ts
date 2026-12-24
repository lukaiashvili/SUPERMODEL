// Cron service entry point: Railway starts this on a schedule, it runs what is due, records each task in
// ops_runs, and exits. Nothing runs (or costs) between runs.
//
//   import-monitor   recover jobs whose lease expired, process due retries, summarize the queue
//   matchup-archive  store the Matchup forecast of every match that has not started (once per fitted model)
//   kairos-archive   store the KAIROS offside forecasts of the next days, again whenever new results were imported
//   maximus-archive  the same for the throw-in forecasts of MAXIMUS and Achilles
//   hector-archive   the same for the foul forecasts of Hector
//   nemesis-archive  the same for the card forecasts of Nemesis
//   corners-archive  the same for the corner forecasts
//   vortex-archive   the VORTEX Team shot forecasts of B2, C4 and C5 for the same days, once per match
//   weekly-backup    full backup to the private bucket when the newest verified copy is a week old (keeps 4)
//
// Model retraining is added here once the ML service exists; it is not part of this file yet.
import os from 'node:os';
import { getPool, closePool } from '@fa/db';
import { runWeeklyBackup, storeConfigured } from '@fa/db/src/backup-store.ts';
import { claimNextJob, processJob, recoverExpiredLeases } from '@fa/importer';
import { archiveCorners } from './corners.ts';
import { archiveHector } from './hector.ts';
import { archiveKairos } from './kairos.ts';
import { archiveMaximus } from './maximus.ts';
import { archiveNemesis } from './nemesis.ts';
import { archiveTeams } from './vortex.ts';
import { archiveMatchup } from './matchup-archive.ts';

const workerId = `cron:${os.hostname()}:${process.pid}`;
const MAX_JOBS_PER_RUN = Number(process.env.CRON_MAX_JOBS ?? 50);

type TaskResult = { status: 'succeeded' | 'skipped'; detail: unknown };

async function importMonitor(): Promise<TaskResult> {
  const recovered = await recoverExpiredLeases();
  const processed: { id: number; status: string }[] = [];
  for (let i = 0; i < MAX_JOBS_PER_RUN; i++) {
    const id = await claimNextJob(workerId);
    if (id === null) break;
    const r = await processJob(id);
    processed.push({ id, status: r.status });
  }
  const q = (await getPool().query(`SELECT status, count(*)::int AS n FROM data_import_jobs GROUP BY 1`)).rows;
  const exhausted = (await getPool().query(`SELECT count(*)::int AS n FROM data_import_jobs WHERE status='failed' AND finished_at > now() - interval '7 days'`)).rows[0].n;
  return { status: processed.length || recovered.requeued || recovered.failed ? 'succeeded' : 'skipped', detail: { recovered, processed, queue: Object.fromEntries(q.map((r) => [r.status, r.n])), failedLast7Days: exhausted } };
}

async function matchupArchive(): Promise<TaskResult> {
  const r = await archiveMatchup();
  return { status: r.predictions ? 'succeeded' : 'skipped', detail: r };
}

async function kairosArchive(): Promise<TaskResult> {
  const r = await archiveKairos();
  return { status: r.predictions ? 'succeeded' : 'skipped', detail: r };
}

async function maximusArchive(): Promise<TaskResult> {
  const r = await archiveMaximus();
  return { status: r.predictions ? 'succeeded' : 'skipped', detail: r };
}

async function hectorArchive(): Promise<TaskResult> {
  const r = await archiveHector();
  return { status: r.predictions ? 'succeeded' : 'skipped', detail: r };
}

async function nemesisArchive(): Promise<TaskResult> {
  const r = await archiveNemesis();
  return { status: r.predictions ? 'succeeded' : 'skipped', detail: r };
}

async function cornersArchive(): Promise<TaskResult> {
  const r = await archiveCorners();
  return { status: r.predictions ? 'succeeded' : 'skipped', detail: r };
}

async function vortexArchive(): Promise<TaskResult> {
  const r = await archiveTeams();
  return { status: r.predictions ? 'succeeded' : 'skipped', detail: r };
}

async function weeklyBackup(): Promise<TaskResult> {
  if (!storeConfigured()) return { status: 'skipped', detail: { reason: 'backup bucket not configured' } };
  const r = await runWeeklyBackup({ force: process.env.CRON_FORCE_BACKUP === '1' });
  return { status: r.status === 'created' ? 'succeeded' : 'skipped', detail: r };
}

const tasks: Record<string, () => Promise<TaskResult>> = { 'import-monitor': importMonitor, 'matchup-archive': matchupArchive, 'kairos-archive': kairosArchive, 'maximus-archive': maximusArchive, 'hector-archive': hectorArchive, 'nemesis-archive': nemesisArchive, 'corners-archive': cornersArchive, 'vortex-archive': vortexArchive, 'weekly-backup': weeklyBackup };

async function run() {
  const only = process.argv[2];
  let failures = 0;
  for (const [name, fn] of Object.entries(tasks)) {
    if (only && only !== name) continue;
    const id = Number((await getPool().query(`INSERT INTO ops_runs (task, status) VALUES ($1,'running') RETURNING id`, [name])).rows[0].id);
    try {
      const r = await fn();
      await getPool().query(`UPDATE ops_runs SET status=$2, finished_at=now(), detail=$3::jsonb WHERE id=$1`, [id, r.status, JSON.stringify(r.detail)]);
      console.log(`[cron] ${name}: ${r.status} ${JSON.stringify(r.detail)}`);
    } catch (e) {
      failures++;
      const msg = (e as Error).message.replace(/postgres(ql)?:\/\/\S+/gi, '[db url]');
      await getPool().query(`UPDATE ops_runs SET status='failed', finished_at=now(), error=$2 WHERE id=$1`, [id, msg]);
      console.error(`[cron] ${name}: FAILED ${msg}`);
    }
  }
  await closePool();
  process.exit(failures ? 1 : 0);
}

run().catch(async (e) => { console.error('[cron] fatal', (e as Error).message); await closePool().catch(() => undefined); process.exit(1); });
