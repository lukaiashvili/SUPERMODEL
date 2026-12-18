// npm run audit -- <sourceMatchId> [outFile]   (read-only end-to-end audit of one match)
import { writeFileSync } from 'node:fs';
import { getPool, closePool } from '@fa/db';
import { auditMatch } from '../audit.ts';

const id = Number(process.argv[2]);
if (!Number.isInteger(id) || id <= 0) { console.error('usage: npm run audit -- <sourceMatchId> [outFile]'); process.exit(2); }
const res = await auditMatch(getPool(), id);
const out = process.argv[3];
if (out) writeFileSync(out, JSON.stringify(res, null, 2));
console.log(JSON.stringify({ verdict: res.verdict, errors: res.errors, warnings: res.warnings, counts: res.counts, findings: res.findings }, null, 2));
await closePool();
process.exit(res.verdict === 'PASS' ? 0 : 1);
