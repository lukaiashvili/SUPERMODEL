// Retention test for weekly backups, run against the real bucket but in a separate test folder.
//   BACKUP_* bucket variables + DATABASE_URL (a non-production database) in the environment:
//   node --import tsx packages/db/scripts/retention-test.mts
// Checks: 6 forced runs keep exactly the 4 newest verified copies; a failing run deletes nothing;
// then removes everything it created under the test folder.
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const PREFIX = `test-retention-${Date.now()}/`;
process.env.BACKUP_PREFIX = PREFIX;
process.env.BACKUP_KEEP = '4';
const { runWeeklyBackup, listStored } = await import('../src/backup-store.ts');

let failed = 0;
const report = (ok: boolean, msg: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed++; };
const s3 = new S3Client({ endpoint: process.env.BACKUP_S3_ENDPOINT, region: process.env.BACKUP_S3_REGION ?? 'auto',
  credentials: { accessKeyId: process.env.BACKUP_S3_ACCESS_KEY_ID!, secretAccessKey: process.env.BACKUP_S3_SECRET_ACCESS_KEY! } });

try {
  const created: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const r = await runWeeklyBackup({ force: true, log: () => undefined });
    created.push(r.key!);
    const now = await listStored();
    console.log(`run ${i}: stored ${now.length}, pruned ${r.pruned?.length ?? 0}`);
    await new Promise((res) => setTimeout(res, 1100)); // distinct timestamps in the keys
  }
  const after = await listStored();
  report(after.length === 4 && after.every((b) => b.verified), `after 6 runs exactly 4 verified copies remain (${after.length})`);
  report(JSON.stringify(after.map((b) => b.key)) === JSON.stringify(created.slice(-4).reverse()), 'the 4 kept are the 4 newest');

  const realUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://nobody:wrong@127.0.0.1:1/none';
  let threw = false;
  try { await runWeeklyBackup({ force: true, log: () => undefined }); } catch { threw = true; }
  process.env.DATABASE_URL = realUrl;
  const afterFail = await listStored();
  report(threw && afterFail.length === 4 && afterFail[0].key === after[0].key, 'a failing run stores nothing and deletes nothing');

  const notDue = await runWeeklyBackup({ log: () => undefined });
  report(notDue.status === 'skipped', `without force, a run within the week is skipped (${notDue.reason})`);
} finally {
  const keys: { Key: string }[] = [];
  const r = await s3.send(new ListObjectsV2Command({ Bucket: process.env.BACKUP_BUCKET, Prefix: PREFIX }));
  for (const o of r.Contents ?? []) keys.push({ Key: o.Key! });
  if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket: process.env.BACKUP_BUCKET, Delete: { Objects: keys } }));
  const left = (await s3.send(new ListObjectsV2Command({ Bucket: process.env.BACKUP_BUCKET, Prefix: PREFIX }))).KeyCount ?? 0;
  console.log(`cleaned up test folder: removed ${keys.length} objects, ${left} left`);
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
