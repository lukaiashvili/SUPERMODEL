import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { loadMatchupModel } from '../src/matchup.ts';

// The identity of matchup-1 in the prediction archive (matchup_models.sha256), computed as in apps/api/src/matchup-archive.ts.
// Any change to matchup.ts, index.ts or matchup-model.json is a new model whose forecasts are archived separately. If that is
// intended, update the hash here; if not, undo the change.
const ARCHIVED = '72651c36fc05c3115bfae9fd1548f34a3bc69fcb529881a77982eee77993df95';

test('the archived Matchup model is unchanged', () => {
  const code = ['matchup.ts', 'index.ts'].map((f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')).join('\n');
  assert.equal(crypto.createHash('sha256').update(`${JSON.stringify(loadMatchupModel())}\n${code}`).digest('hex'), ARCHIVED);
});
