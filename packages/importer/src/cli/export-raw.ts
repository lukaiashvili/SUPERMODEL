// Export stored raw payloads to files ({payload, meta}) so they can be imported into another
// database (e.g. local -> Railway) with `import:file`, without contacting the source again.
//   npx tsx packages/importer/src/cli/export-raw.ts 1983546 [outDir]
import fs from 'node:fs';
import path from 'node:path';
import { getPool, closePool } from '@fa/db';

const id = Number(process.argv[2]);
const outDir = process.argv[3] ?? 'data/raw';
const rows = (await getPool().query(`SELECT id, payload, page_meta, capture_method, captured_at FROM raw_match_data WHERE source='whoscored' AND source_match_id=$1 ORDER BY id`, [id])).rows;
fs.mkdirSync(outDir, { recursive: true });
for (const r of rows) {
  const file = path.join(outDir, `whoscored-${id}-raw${r.id}.json`);
  fs.writeFileSync(file, JSON.stringify({ payload: r.payload, meta: { ...(r.page_meta ?? {}), exportedFrom: { rawId: r.id, captureMethod: r.capture_method, capturedAt: r.captured_at } } }));
  console.log(file, fs.statSync(file).size, 'bytes');
}
await closePool();
