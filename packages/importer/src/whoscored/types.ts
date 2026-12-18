// Loose shapes of the WhoScored match-centre payload. Only fields we normalize are typed;
// everything else is still preserved verbatim in raw_match_data.payload.

export type PerMinute = Record<string, number>;

export interface WsQualifier { type: { value: number; displayName: string }; value?: string }

export interface WsEvent {
  id: number;
  eventId?: number;
  minute?: number;
  second?: number;
  teamId?: number;
  playerId?: number;
  relatedEventId?: number;
  relatedPlayerId?: number;
  x?: number; y?: number; endX?: number; endY?: number;
  goalMouthY?: number; goalMouthZ?: number; blockedX?: number; blockedY?: number;
  expandedMinute?: number;
  period?: { value: number; displayName: string };
  type: { value: number; displayName: string };
  outcomeType?: { value: number; displayName: string };
  qualifiers?: WsQualifier[];
  satisfiedEventsTypes?: number[];
  isTouch?: boolean;
  isShot?: boolean;
  isGoal?: boolean;
  isOwnGoal?: boolean;
  cardType?: { value: number; displayName: string };
  [k: string]: unknown;
}

export interface WsPlayer {
  playerId: number;
  shirtNo?: number;
  name: string;
  position?: string;
  height?: number;
  weight?: number;
  age?: number;
  isFirstEleven?: boolean;
  isManOfTheMatch?: boolean;
  field?: string;
  stats?: Record<string, PerMinute>;
  subbedInPlayerId?: number;
  subbedOutPlayerId?: number;
  subbedInExpandedMinute?: number;
  subbedOutExpandedMinute?: number;
  subbedInPeriod?: { value: number; displayName: string };
  subbedOutPeriod?: { value: number; displayName: string };
  [k: string]: unknown;
}

export interface WsFormation {
  formationId?: number;
  formationName?: string;
  captainPlayerId?: number;
  period?: number;
  startMinuteExpanded?: number;
  endMinuteExpanded?: number;
  jerseyNumbers?: number[];
  formationSlots?: number[];
  playerIds?: number[];
  formationPositions?: unknown[];
  subOnPlayerId?: number;
  subOffPlayerId?: number;
}

export interface WsTeam {
  teamId: number;
  name: string;
  countryName?: string;
  managerName?: string;
  averageAge?: number;
  formations?: WsFormation[];
  stats?: Record<string, PerMinute>;
  players?: WsPlayer[];
  scores?: { halftime?: number; fulltime?: number; running?: number; extratime?: number; penalty?: number };
  field?: string;
  [k: string]: unknown;
}

export interface WsMatchCentre {
  playerIdNameDictionary?: Record<string, string>;
  attendance?: number;
  venueName?: string;
  referee?: { officialId?: number; firstName?: string; lastName?: string; name?: string };
  weatherCode?: string;
  elapsed?: string;
  startTime?: string;
  startDate?: string;
  score?: string;
  htScore?: string;
  ftScore?: string;
  etScore?: string;
  pkScore?: string;
  statusCode?: number;
  periodCode?: number;
  home: WsTeam;
  away: WsTeam;
  maxMinute?: number;
  expandedMaxMinute?: number;
  events?: WsEvent[];
  [k: string]: unknown;
}

/** What the browser capture sends: the page's args object plus page metadata. */
export interface CapturePayload {
  matchId: number;
  matchCentreData: WsMatchCentre | null;
  [k: string]: unknown;
}

export interface PageMeta {
  url?: string;
  title?: string;
  breadcrumb?: { text: string; href: string }[];
  regionId?: number;
  tournamentId?: number;
  seasonId?: number;
  stageId?: number;
  competitionName?: string;
  seasonName?: string;
  headerText?: string;
  capturedAt?: string;
  [k: string]: unknown;
}
