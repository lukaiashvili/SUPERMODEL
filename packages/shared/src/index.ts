// Shared constants, labels and validation schemas used by the API, importer and (by copy of
// the type shapes) the web client.
import { z } from 'zod';

export const AUDIT_STATUSES = ['collected', 'unavailable', 'failed', 'not_processed'] as const;
export type AuditStatus = (typeof AUDIT_STATUSES)[number];

export const IMPORT_STATUSES = ['pending', 'imported', 'partial', 'failed'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'partial', 'failed', 'cancelled'] as const;

/** Human labels for WhoScored stat keys. Unknown keys are shown with a generated label. */
export const STAT_LABELS: Record<string, string> = {
  possession: 'Possession (source count units)',
  'derived:possessionPct': 'Possession %',
  passesTotal: 'Total passes',
  minutesWithStats: 'Minutes with stats',
  ratings: 'Rating',
  shotsTotal: 'Total shots',
  shotsOnTarget: 'Shots on target',
  shotsOffTarget: 'Shots off target',
  shotsBlocked: 'Shots blocked',
  shotsOnPost: 'Shots on post',
  totalPasses: 'Total passes',
  passesAccurate: 'Accurate passes',
  passSuccess: 'Pass success %',
  passesKey: 'Key passes',
  passCrossTotal: 'Crosses',
  passCrossAccurate: 'Accurate crosses',
  passLongBallTotal: 'Long balls',
  passLongBallAccurate: 'Accurate long balls',
  passThroughBallTotal: 'Through balls',
  passThroughBallAccurate: 'Accurate through balls',
  cornersTotal: 'Corners',
  cornersAccurate: 'Accurate corners',
  offsidesCaught: 'Offsides',
  foulsCommited: 'Fouls committed',
  foulsWon: 'Fouls won',
  tackleSuccessful: 'Tackles won',
  tackleUnsuccesful: 'Tackles lost',
  tacklesTotal: 'Tackles attempted',
  tackleSuccess: 'Tackle success %',
  interceptions: 'Interceptions',
  clearances: 'Clearances',
  totalSaves: 'Saves',
  aerialsTotal: 'Aerial duels',
  aerialsWon: 'Aerial duels won',
  aerialSuccess: 'Aerial success %',
  defensiveAerials: 'Defensive aerials',
  offensiveAerials: 'Offensive aerials',
  dribblesAttempted: 'Dribbles attempted',
  dribblesWon: 'Dribbles won',
  dribblesLost: 'Dribbles lost',
  dribbleSuccess: 'Dribble success %',
  dribbledPast: 'Dribbled past',
  dispossessed: 'Dispossessed',
  errors: 'Errors',
  touches: 'Touches',
  possessionLost: 'Possession lost',
  throwInsTotal: 'Throw-ins',
  throwInsAccurate: 'Accurate throw-ins',
  throwInAccuracy: 'Throw-in accuracy %',
  collected: 'Collected',
  parriedSafe: 'Parried safe',
  parriedDanger: 'Parried danger',
  claimsHigh: 'High claims',
  'derived:goals': 'Goals (events)',
  'derived:ownGoals': 'Own goals (events)',
  'derived:assists': 'Assists (events)',
  'derived:yellowCards': 'Yellow cards',
  'derived:redCards': 'Red cards',
  'derived:shotsInsideBox': 'Shots inside box',
  'derived:shotsOutsideBox': 'Shots outside box',
  'derived:shotsBlockedEvents': 'Shots blocked (events)',
  'derived:shotsOffTargetEvents': 'Shots off target (events)',
  'derived:bigChances': 'Big chances',
  'derived:goalkeeperSaves': 'Goalkeeper saves (opp. saved shots)',
  'derived:minutesPlayed': 'Minutes played (incl. stoppage)',
};

export function statLabel(key: string): string {
  if (STAT_LABELS[key]) return STAT_LABELS[key];
  const bare = key.replace(/^derived:/, '');
  const words = bare.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ---- API query validation -------------------------------------------------------------------
export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

export const matchListQuery = paginationSchema.extend({
  q: z.string().trim().max(80).optional(),
  competitionId: z.coerce.number().int().optional(),
  seasonId: z.coerce.number().int().optional(),
  round: z.string().max(40).optional(),
  teamId: z.coerce.number().int().optional(),
  homeTeamId: z.coerce.number().int().optional(),
  awayTeamId: z.coerce.number().int().optional(),
  status: z.string().max(20).optional(),
  importStatus: z.enum(IMPORT_STATUSES).optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sort: z.enum(['kickoff_asc', 'kickoff_desc']).default('kickoff_desc'),
});

export const statsQuery = z.object({
  scope: z.enum(['team', 'player']).default('team'),
  statKey: z.string().max(80).default('shotsTotal'),
  seasonId: z.coerce.number().int().optional(),
  competitionId: z.coerce.number().int().optional(),
  teamId: z.coerce.number().int().optional(),
  playerId: z.coerce.number().int().optional(),
  venue: z.enum(['all', 'home', 'away']).default('all'),
  starter: z.enum(['all', 'starter', 'sub']).default('all'),
  position: z.string().max(10).optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  minMinutes: z.coerce.number().int().min(0).max(130).optional(),
  format: z.enum(['json', 'csv']).default('json'),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});
