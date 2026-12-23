// HECTOR: fouls committed by the home side, the away side and both together, from one joint table.
//
// The calculation is that of MAXIMUS (maximus.ts) with settings and states of its own: log mean = level + home advantage + what the team commits +
// what its opponent draws. The model file (hector/models, written by services/ml/fa_ml/hector/release.py) holds the tested settings and what was
// known about every club at the end of the last finished season. Settings never change here: only the state follows the results.
// The Python code (services/ml/fa_ml/hector) is the reference; test/hector.test.ts compares both.
//
// This file and maximus.ts are stored with every archived forecast. A change in either makes new forecasts a new model (see the hashes in the test).
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as M from './maximus.ts';

export const HECTOR_MARKET = 'team_fouls';
export type HectorSide = M.MaximusSide;
export const HECTOR_SIDES = M.MAXIMUS_SIDES;
export type HectorParams = M.MaximusParams;
export type HectorState = M.MaximusState;
export type HectorNumbers = M.MaximusNumbers;
export type HectorForecast = M.MaximusForecast;
/** A finished match with proven counts of fouls committed. Clubs are WhoScored ids. */
export type HectorResult = M.MaximusResult;
export type HectorModelFile = Omit<M.MaximusModelFile, 'engine'> & { engine: 'hector' };
export interface HectorModel { modelId: string; file: HectorModelFile }

/** The model of this version of the site. A damaged or misnamed file is an error, never replaced by another. */
export function loadHector(dir: URL = new URL('../hector/models/', import.meta.url)): HectorModel {
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (names.length !== 1) throw new Error(`Hector: one model file expected, found ${names.length}`);
  const text = fs.readFileSync(new URL(names[0], dir), 'utf8'), modelId = crypto.createHash('sha256').update(text).digest('hex'), file = JSON.parse(text) as HectorModelFile;
  if (names[0] !== `${file.version}-${modelId.slice(0, 12)}.json`) throw new Error('Hector: the content does not match the model ID in the file name');
  if (file.engine !== 'hector' || file.market !== HECTOR_MARKET) throw new Error('not a Hector model');
  return { modelId, file };
}

/** State of one league after every given result, in any order. null when nothing at all is known about the league. */
export function learn(file: HectorModelFile, competition: number, results: HectorResult[]): HectorState | null {
  for (const x of results) if (![x.yh, x.ya].every((v) => Number.isInteger(v) && v >= 0)) throw new Error(`Hector: match ${x.id} has no proven fouls`);
  return M.learn({ ...file, engine: 'maximus' }, competition, results);
}

/** Forecast of one fixture from the state of its league. */
export const forecast = (params: HectorParams, state: HectorState, fixture: { season: string; kickoff: string | Date; home: number; away: number }): HectorForecast => M.forecast(params, state, fixture);

/** What is known about a club before a match of the given season, relative to an average club of its league (1 = average). */
export function profile(params: HectorParams, state: HectorState, fixture: { season: string; kickoff: string | Date }, club: number) {
  const { takes, concedes, takesSd, concedesSd } = M.profile(params, state, fixture, club);
  return { commits: takes, draws: concedes, commitsSd: takesSd, drawsSd: concedesSd };
}
