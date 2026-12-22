// C5.0 Joint on the site: one experimental model that forecasts both teams and their starters together, from two chosen elevens.
//
// Its forecasts are saved with those of VORTEX Player (vortex_player_predictions, migrations 014 and 015), because they belong to a pair of
// line-ups; the same rules hold for them: fixed after saving, TEST or REAL, a REAL one is protected after kickoff. C5.0 is both the player
// model and the team model of such a row. VORTEX Team reads the team part of the same rows. Nothing is ever forecast by another model instead.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadJointRuns, type JointRun, type Shots } from '@fa/analytics/src/vortex-joint.ts';
import { getPool } from '@fa/db';

export const JOINT_CODE = ['vortex-joint.ts', 'formations.ts'].map((f) => fs.readFileSync(fileURLToPath(import.meta.resolve(`@fa/analytics/src/${f}`)), 'utf8').replace(/\r\n/g, '\n')).join('\n');
const { runs, broken } = loadJointRuns();
export const JOINT_RUNS: readonly JointRun[] = runs;
for (const b of broken) console.error(`[vortex-joint] run file ${b.file} is not offered: ${b.error}`);

/** Parameters and code together: the identity of the model in the archive. */
export const jointIdentity = (r: JointRun) => crypto.createHash('sha256').update(`${r.text}\n${JOINT_CODE}`).digest('hex');

export const availableJointRuns = () => JOINT_RUNS.map(({ runId, run: r }) => ({
  runId, model: r.model, version: r.version, name: r.name, status: r.status, about: r.about, training: r.training, summary: r.summary, createdAt: r.provenance.created_at,
  parametersSha256: r.provenance.fit_sha256, numbersSha256: r.numbers.sha256,
}));

/** SQL for "this archived model is a joint one". */
const JOINT = (m: string) => `${m}.params->>'engine' = 'vortex-joint'`;

export interface JointTeamRow {
  id: string; source_match_id: number; predicted_at: Date; kickoff_at: Date; pre_match: boolean | null; kind: 'REAL' | 'TEST'; home: Shots; away: Shots; total: Shots;
  run_id: string; model: string; version: string; name: string; available: boolean;
  /** Counts in the comparison of VORTEX Team: the last REAL one of this run for the match, as in the comparison of VORTEX Player. */
  counts: boolean;
}

/** Team part of the saved joint forecasts. `where` uses p (the forecast) and f (season_fixtures). */
export async function jointTeamRows(where: string, params: unknown[]): Promise<JointTeamRow[]> {
  const rows = (await getPool().query(`WITH joint AS MATERIALIZED (SELECT m.sha256, encode(sha256(convert_to(m.params::text, 'UTF8')), 'hex') AS run_id, m.version, m.params->>'model' AS model, m.params->>'name' AS name FROM matchup_models m WHERE ${JOINT('m')})
    SELECT p.id, p.source_match_id, p.predicted_at, p.kickoff_at, p.pre_match, p.kind, p.forecast #> '{home,team}' AS home, p.forecast #> '{away,team}' AS away, p.forecast #> '{joint,total}' AS total, j.run_id, j.model, j.version, j.name
    FROM vortex_player_predictions_checked p JOIN joint j ON j.sha256 = p.model_sha256 JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
    WHERE p.source = 'whoscored' AND ${where} ORDER BY p.id`, params)).rows;
  const last = new Map<string, string>();
  for (const r of rows) if (r.kind === 'REAL' && r.pre_match !== false) last.set(`${r.source_match_id}/${r.run_id}`, r.id);
  return rows.map((r) => ({ ...r, available: JOINT_RUNS.some((x) => x.runId === r.run_id), counts: last.get(`${r.source_match_id}/${r.run_id}`) === r.id }));
}

/** Matches that have a saved joint forecast, for the list of VORTEX Team. */
export const JOINT_MATCHES = `SELECT p.source, p.source_match_id FROM vortex_player_predictions p JOIN matchup_models m ON m.sha256 = p.model_sha256 WHERE p.source = 'whoscored' AND ${JOINT('m')}`;
