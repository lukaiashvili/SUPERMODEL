// Pure transformation: WhoScored raw payload -> normalized records keyed by SOURCE ids.
// No database access here, so it is unit-testable and can be re-run over stored raw data.
// Rules: missing -> null (never 0), nothing is invented, source values/units are kept.
import type { CapturePayload, PageMeta, PerMinute, WsEvent, WsMatchCentre, WsPlayer, WsTeam } from './types.ts';

export interface NStat { key: string; value: number | null; provenance: 'source' | 'derived'; byMinute: PerMinute | null; aggregation: 'sum' | 'last' | 'avg' }

export interface NTeamSide {
  sourceId: number; name: string; country: string | null; manager: string | null;
  averageAge: number | null; isHome: boolean; stats: NStat[];
}

export interface NLineup {
  playerSourceId: number; teamSourceId: number; name: string; shirtNo: number | null; position: string | null;
  isStarter: boolean; isCaptain: boolean | null; isManOfMatch: boolean | null;
  subbedInMinute: number | null; subbedOutMinute: number | null; minutesPlayed: number | null; played: boolean;
  age: number | null; heightCm: number | null; weightKg: number | null; formationSlot: number | null;
  stats: NStat[]; sourceAttributes: Record<string, unknown>;
}

export interface NEvent {
  sourceEventId: number; teamEventId: number | null; teamSourceId: number | null; playerSourceId: number | null;
  relatedEventId: number | null; relatedPlayerSourceId: number | null;
  period: number | null; periodName: string | null; minute: number | null; second: number | null; expandedMinute: number | null;
  typeId: number | null; typeName: string; outcome: string | null;
  x: number | null; y: number | null; endX: number | null; endY: number | null;
  goalMouthY: number | null; goalMouthZ: number | null; blockedX: number | null; blockedY: number | null;
  isTouch: boolean | null; isShot: boolean | null; isGoal: boolean | null; isOwnGoal: boolean | null;
  cardType: string | null; qualifiers: unknown[] | null; satisfiedTypes: number[] | null;
}

export interface NShot {
  sourceEventId: number; teamSourceId: number | null; playerSourceId: number | null;
  period: number | null; minute: number | null; second: number | null;
  outcome: 'goal' | 'saved' | 'missed' | 'post' | 'blocked'; sourceTypeName: string;
  x: number | null; y: number | null; goalMouthY: number | null; goalMouthZ: number | null;
  blockedX: number | null; blockedY: number | null;
  bodyPart: string | null; situation: string | null; isBigChance: boolean; isPenalty: boolean; isOwnGoal: boolean;
  isOnTarget: boolean; inBox: boolean | null; assistEventSourceId: number | null; assistPlayerSourceId: number | null;
  xg: number | null;
}

export interface NSubstitution {
  teamSourceId: number; playerOffSourceId: number | null; playerOnSourceId: number;
  period: number | null; minute: number | null; expandedMinute: number | null;
  sourceEventOff: number | null; sourceEventOn: number | null;
}

export interface NFormation {
  teamSourceId: number; seq: number; sourceFormationId: number | null; name: string | null; period: number | null;
  startMinuteExpanded: number | null; endMinuteExpanded: number | null; captainSourceId: number | null;
  playerSourceIds: number[] | null; jerseyNumbers: number[] | null; formationSlots: number[] | null;
  formationPositions: unknown[] | null; subOn: number | null; subOff: number | null;
}

export interface NormalizedMatch {
  sourceMatchId: number;
  competition: { sourceId: number | null; regionSourceId: number | null; name: string | null; country: string | null };
  season: { name: string | null; sourceId: number | null; stageSourceId: number | null };
  round: string | null;
  match: {
    sourceStartTime: string | null; kickoffAt: string | null; venue: string | null; attendance: number | null;
    referee: { sourceId: number; name: string; firstName: string | null; lastName: string | null } | null;
    homeScore: number | null; awayScore: number | null; htHome: number | null; htAway: number | null;
    etHome: number | null; etAway: number | null; pkHome: number | null; pkAway: number | null;
    statusCode: number | null; status: string; elapsed: string | null; maxMinute: number | null; weatherCode: string | null;
    sourceUrl: string | null;
  };
  home: NTeamSide;
  away: NTeamSide;
  lineups: NLineup[];
  formations: NFormation[];
  events: NEvent[];
  shots: NShot[];
  substitutions: NSubstitution[];
  /** Things the source did not contain — reported by the validator as 'unavailable'. */
  notes: string[];
}

// ---------------------------------------------------------------------------------------------
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** "2 : 1" -> [2, 1]; "" / undefined -> [null, null] */
export function parseScore(s: unknown): [number | null, number | null] {
  if (typeof s !== 'string') return [null, null];
  const m = s.match(/(\d+)\s*:\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2])] : [null, null];
}

/** Stats whose per-minute values are running values (take the latest), not increments. */
const LAST_VALUE_STATS = new Set(['ratings']);
/** Stats whose per-minute values are shares (average them). (None confirmed in WhoScored data so far.) */
const AVG_STATS = new Set<string>();
/**
 * Percentage stats: WhoScored gives a per-minute percentage, which cannot be summed or averaged
 * correctly. The match value is recomputed from the summed source counts (numerator/denominator).
 * Verified against match 1983546's payload structure.
 */
export const RATIO_STATS: Record<string, [string, string]> = {
  passSuccess: ['passesAccurate', 'passesTotal'],
  aerialSuccess: ['aerialsWon', 'aerialsTotal'],
  tackleSuccess: ['tackleSuccessful', 'tacklesTotal'],
  dribbleSuccess: ['dribblesWon', 'dribblesAttempted'],
  throwInAccuracy: ['throwInsAccurate', 'throwInsTotal'],
};

/** Replace per-minute-summed percentage stats by the ratio of their summed counts. */
export function fixRatios(stats: NStat[]): NStat[] {
  const by = new Map(stats.map((s) => [s.key, s]));
  for (const [key, [numK, denK]] of Object.entries(RATIO_STATS)) {
    const s = by.get(key);
    if (!s) continue;
    const n = by.get(numK)?.value;
    const d = by.get(denK)?.value;
    s.aggregation = 'avg';
    s.provenance = 'derived'; // recomputed from source counts; by_minute keeps the source values
    s.value = n != null && d ? round((n / d) * 100, 2) : null;
  }
  return stats;
}

/**
 * WhoScored's team `possession` per-minute values are counts (not %). The share of the two
 * teams' summed counts is the possession percentage WhoScored displays.
 */
export function possessionPct(own: NStat[], opp: NStat[]): NStat | null {
  const a = own.find((s) => s.key === 'possession')?.value;
  const b = opp.find((s) => s.key === 'possession')?.value;
  if (a == null || b == null || a + b === 0) return null;
  return { key: 'derived:possessionPct', value: round((a / (a + b)) * 100, 1), provenance: 'derived', byMinute: null, aggregation: 'avg' };
}

export function aggregateStat(key: string, byMinute: PerMinute | null | undefined): NStat {
  const entries = Object.entries(byMinute ?? {})
    .map(([m, v]) => [Number(m), num(v)] as const)
    .filter(([m, v]) => Number.isFinite(m) && v !== null) as [number, number][];
  const aggregation: NStat['aggregation'] = LAST_VALUE_STATS.has(key) ? 'last' : AVG_STATS.has(key) ? 'avg' : 'sum';
  let value: number | null = null;
  if (entries.length) {
    entries.sort((a, b) => a[0] - b[0]);
    if (aggregation === 'last') value = entries[entries.length - 1][1];
    else if (aggregation === 'avg') value = round(entries.reduce((s, [, v]) => s + v, 0) / entries.length, 2);
    else value = round(entries.reduce((s, [, v]) => s + v, 0), 4);
  }
  return { key, value, provenance: 'source', byMinute: byMinute ?? null, aggregation };
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

const qualNames = (e: WsEvent) => new Set((e.qualifiers ?? []).map((q) => q.type?.displayName).filter(Boolean) as string[]);

const BODY_PARTS = ['Head', 'RightFoot', 'LeftFoot', 'OtherBodyPart'];
const SITUATIONS = ['Penalty', 'DirectFreekick', 'FromCorner', 'SetPiece', 'ThrowinSetPiece', 'FastBreak', 'RegularPlay'];

export function classifyShot(e: WsEvent, byId: Map<string, WsEvent>): NShot | null {
  if (!e.isShot) return null;
  const q = qualNames(e);
  const t = e.type.displayName;
  // 'Blocked' qualifier = blocked by an outfield player. blockedX/Y alone also appear on goalkeeper
  // saves (where the ball was stopped), so they do not mean "blocked".
  const blocked = q.has('Blocked');
  let outcome: NShot['outcome'];
  if (t === 'Goal') outcome = 'goal';
  else if (t === 'ShotOnPost') outcome = 'post';
  else if (t === 'MissedShots') outcome = 'missed';
  else if (t === 'SavedShot') outcome = blocked ? 'blocked' : 'saved';
  else return null; // unknown shot type: kept in match_events, not classified
  const isOwnGoal = !!e.isOwnGoal || q.has('OwnGoal');
  // in-box from the source's zone qualifiers first; fall back to coordinates (Opta 0-100 pitch).
  let inBox: boolean | null = null;
  const zones = [...q].filter((n) => /Box/.test(n));
  if (zones.some((z) => /^(SmallBox|Box|DeepBox)/.test(z))) inBox = true;
  else if (zones.some((z) => /^OutOfBox/.test(z))) inBox = false;
  else if (num(e.x) !== null && num(e.y) !== null) inBox = (e.x as number) >= 83 && (e.y as number) >= 21.1 && (e.y as number) <= 78.9;
  const related = e.relatedEventId != null ? byId.get(`${e.teamId}:${e.relatedEventId}`) : undefined;
  return {
    sourceEventId: e.id,
    teamSourceId: num(e.teamId), playerSourceId: num(e.playerId),
    period: e.period?.value ?? null, minute: num(e.minute), second: num(e.second),
    outcome, sourceTypeName: t,
    x: num(e.x), y: num(e.y), goalMouthY: num(e.goalMouthY), goalMouthZ: num(e.goalMouthZ),
    blockedX: num(e.blockedX), blockedY: num(e.blockedY),
    bodyPart: BODY_PARTS.find((b) => q.has(b)) ?? null,
    situation: SITUATIONS.find((s) => q.has(s)) ?? null,
    isBigChance: q.has('BigChance'),
    isPenalty: q.has('Penalty'),
    isOwnGoal,
    // A shot blocked on the line (qualifier SavedOffline) counts as on target in the source's totals.
    isOnTarget: (outcome === 'goal' && !isOwnGoal) || outcome === 'saved' || (outcome === 'blocked' && q.has('SavedOffline')),
    inBox,
    assistEventSourceId: related ? related.id : null,
    assistPlayerSourceId: related ? num(related.playerId) : num(e.relatedPlayerId),
    xg: findXg(e),
  };
}

/** xG only if the source provides an explicit xG-like qualifier/field. Never estimated. */
function findXg(e: WsEvent): number | null {
  for (const k of ['xG', 'xg', 'expectedGoals']) if (num(e[k]) !== null) return num(e[k]);
  const q = (e.qualifiers ?? []).find((x) => /^(xG|ExpectedGoals)$/i.test(x.type?.displayName ?? ''));
  return q ? num(q.value) : null;
}

function cardName(e: WsEvent): string | null {
  return e.cardType?.displayName ?? null;
}

// ---------------------------------------------------------------------------------------------
/** A starter who went off and came on again: possible only when an abandoned match is finished on another day. */
export const cameBack = (p: WsPlayer) => !!p.isFirstEleven && p.subbedOutExpandedMinute != null && p.subbedInExpandedMinute != null && p.subbedInExpandedMinute >= p.subbedOutExpandedMinute;

export function normalize(payload: CapturePayload, meta: PageMeta | null): NormalizedMatch {
  const mc = payload.matchCentreData as WsMatchCentre | null;
  if (!mc || !mc.home || !mc.away) throw new Error('Payload has no matchCentreData (match not available from source)');
  const notes: string[] = [];
  const events = Array.isArray(mc.events) ? mc.events : [];
  if (!Array.isArray(mc.events)) notes.push('events: source payload has no events array');

  // Events are referenced by (teamId, eventId) inside the source (relatedEventId is a per-team id).
  const byTeamEvent = new Map<string, WsEvent>();
  for (const e of events) if (e.eventId != null && e.teamId != null) byTeamEvent.set(`${e.teamId}:${e.eventId}`, e);

  const endMinute = num(mc.expandedMaxMinute) ?? num(mc.maxMinute);

  // Dismissals (red / second yellow) end a player's minutes.
  const sentOff = new Map<number, number>();
  for (const e of events) {
    const c = cardName(e);
    if (e.playerId != null && (c === 'Red' || c === 'SecondYellow') && num(e.expandedMinute) !== null) sentOff.set(e.playerId, e.expandedMinute as number);
  }

  const lineups: NLineup[] = [];
  const formations: NFormation[] = [];
  const substitutions: NSubstitution[] = [];

  const side = (t: WsTeam, isHome: boolean): NTeamSide => {
    const stats = fixRatios(Object.entries(t.stats ?? {}).map(([k, v]) => aggregateStat(k, v)));
    const forms = t.formations ?? [];
    forms.forEach((f, i) =>
      formations.push({
        teamSourceId: t.teamId, seq: i + 1, sourceFormationId: num(f.formationId), name: str(f.formationName),
        period: num(f.period), startMinuteExpanded: num(f.startMinuteExpanded), endMinuteExpanded: num(f.endMinuteExpanded),
        captainSourceId: num(f.captainPlayerId), playerSourceIds: f.playerIds ?? null, jerseyNumbers: f.jerseyNumbers ?? null,
        formationSlots: f.formationSlots ?? null, formationPositions: f.formationPositions ?? null,
        subOn: num(f.subOnPlayerId), subOff: num(f.subOffPlayerId),
      }),
    );
    const first = forms[0];
    const captain = num(first?.captainPlayerId);
    for (const p of t.players ?? []) lineups.push(lineupRow(p, t, first, captain));
    return {
      sourceId: t.teamId, name: t.name, country: str(t.countryName), manager: str(t.managerName),
      averageAge: num(t.averageAge), isHome, stats,
    };
  };

  const lineupRow = (p: WsPlayer, t: WsTeam, first: WsTeam['formations'] extends (infer F)[] | undefined ? F | undefined : never, captain: number | null): NLineup => {
    const isStarter = !!p.isFirstEleven;
    const inMin = num(p.subbedInExpandedMinute);
    const outMin = num(p.subbedOutExpandedMinute) ?? sentOff.get(p.playerId) ?? null;
    const played = isStarter || inMin !== null;
    let minutes: number | null = null;
    if (played && endMinute !== null) {
      const start = isStarter ? 0 : (inMin as number);
      const end = outMin ?? endMinute;
      minutes = Math.max(0, end - start);
      if (cameBack(p)) {
        // The second spell ends with a later substitution or dismissal, otherwise with the match.
        const again = inMin as number, offs = events.filter((e) => e.type?.displayName === 'SubstitutionOff' && e.playerId === p.playerId).map((e) => num(e.expandedMinute));
        const off = [...offs, sentOff.get(p.playerId) ?? null].filter((x): x is number => x !== null && x > again);
        minutes += Math.max(0, Math.min(endMinute, ...off) - again);
      }
    } else if (!played) minutes = 0; // on the bench and never came on: genuinely 0 minutes
    let slot: number | null = null;
    if (first?.playerIds && first.formationSlots) {
      const idx = first.playerIds.indexOf(p.playerId);
      if (idx >= 0) slot = num(first.formationSlots[idx]);
    }
    const stats = fixRatios(Object.entries(p.stats ?? {}).map(([k, v]) => aggregateStat(k, v)));
    if (inMin !== null && (!isStarter || cameBack(p)) && p.subbedOutPlayerId != null) {
      substitutions.push({
        teamSourceId: t.teamId, playerOffSourceId: num(p.subbedOutPlayerId), playerOnSourceId: p.playerId,
        period: p.subbedInPeriod?.value ?? null, minute: null, expandedMinute: inMin, sourceEventOff: null, sourceEventOn: null,
      });
    }
    const { stats: _s, playerId: _i, name: _n, ...rest } = p;
    return {
      playerSourceId: p.playerId, teamSourceId: t.teamId, name: p.name, shirtNo: num(p.shirtNo), position: str(p.position),
      isStarter, isCaptain: captain !== null ? captain === p.playerId : null,
      isManOfMatch: typeof p.isManOfTheMatch === 'boolean' ? p.isManOfTheMatch : null,
      subbedInMinute: inMin, subbedOutMinute: outMin, minutesPlayed: minutes, played,
      age: num(p.age), heightCm: num(p.height), weightKg: num(p.weight), formationSlot: slot, stats,
      sourceAttributes: rest,
    };
  };

  const home = side(mc.home, true);
  const away = side(mc.away, false);
  const possH = possessionPct(home.stats, away.stats);
  const possA = possessionPct(away.stats, home.stats);
  if (possH && possA) { home.stats.push(possH); away.stats.push(possA); }

  // Events --------------------------------------------------------------------------------------
  const nEvents: NEvent[] = events.map((e) => ({
    sourceEventId: e.id, teamEventId: num(e.eventId), teamSourceId: num(e.teamId), playerSourceId: num(e.playerId),
    relatedEventId: num(e.relatedEventId), relatedPlayerSourceId: num(e.relatedPlayerId),
    period: e.period?.value ?? null, periodName: e.period?.displayName ?? null,
    minute: num(e.minute), second: num(e.second), expandedMinute: num(e.expandedMinute),
    typeId: e.type?.value ?? null, typeName: e.type?.displayName ?? 'Unknown', outcome: e.outcomeType?.displayName ?? null,
    x: num(e.x), y: num(e.y), endX: num(e.endX), endY: num(e.endY),
    goalMouthY: num(e.goalMouthY), goalMouthZ: num(e.goalMouthZ), blockedX: num(e.blockedX), blockedY: num(e.blockedY),
    isTouch: typeof e.isTouch === 'boolean' ? e.isTouch : null, isShot: typeof e.isShot === 'boolean' ? e.isShot : null,
    isGoal: typeof e.isGoal === 'boolean' ? e.isGoal : null, isOwnGoal: typeof e.isOwnGoal === 'boolean' ? e.isOwnGoal : null,
    cardType: cardName(e), qualifiers: e.qualifiers ?? null, satisfiedTypes: e.satisfiedEventsTypes ?? null,
  }));

  const shots = events.map((e) => classifyShot(e, byTeamEvent)).filter((s): s is NShot => s !== null);

  // Attach event ids/minutes to substitutions from SubstitutionOff/On events where present.
  for (const sub of substitutions) {
    const on = events.find((e) => e.type?.displayName === 'SubstitutionOn' && e.playerId === sub.playerOnSourceId);
    const off = events.find((e) => e.type?.displayName === 'SubstitutionOff' && e.playerId === sub.playerOffSourceId && e.teamId === sub.teamSourceId);
    if (on) { sub.sourceEventOn = on.id; sub.minute = num(on.minute); sub.period = on.period?.value ?? sub.period; }
    if (off) sub.sourceEventOff = off.id;
  }

  // Derived stats from events (labelled 'derived', never mixed with source keys) -------------------
  if (events.length) {
    const ownGoalFor = (teamId: number) => shots.filter((s) => s.outcome === 'goal' && s.isOwnGoal && s.teamSourceId !== teamId).length;
    const teamDerived = (teamId: number): NStat[] => {
      const ts = shots.filter((s) => s.teamSourceId === teamId && !s.isOwnGoal);
      const cards = events.filter((e) => e.teamId === teamId && e.cardType);
      const d = (key: string, value: number): NStat => ({ key: `derived:${key}`, value, provenance: 'derived', byMinute: null, aggregation: 'sum' });
      const out = [
        d('goals', ts.filter((s) => s.outcome === 'goal').length + ownGoalFor(teamId)),
        d('yellowCards', cards.filter((e) => ['Yellow', 'SecondYellow'].includes(cardName(e) ?? '')).length),
        d('redCards', cards.filter((e) => ['Red', 'SecondYellow'].includes(cardName(e) ?? '')).length),
        d('shotsBlockedEvents', ts.filter((s) => s.outcome === 'blocked').length),
        d('shotsOffTargetEvents', ts.filter((s) => s.outcome === 'missed' || s.outcome === 'post').length),
        d('bigChances', ts.filter((s) => s.isBigChance).length),
        // Goalkeeper saves = opponent shots that were on target and saved (WhoScored team totals have no saves key)
        d('goalkeeperSaves', shots.filter((s) => s.teamSourceId !== teamId && !s.isOwnGoal && s.outcome === 'saved').length),
      ];
      if (ts.every((s) => s.inBox !== null)) {
        out.push(d('shotsInsideBox', ts.filter((s) => s.inBox).length), d('shotsOutsideBox', ts.filter((s) => s.inBox === false).length));
      } else notes.push('shotsInsideBox: some shots have no zone qualifier or coordinates');
      return out;
    };
    home.stats.push(...teamDerived(home.sourceId));
    away.stats.push(...teamDerived(away.sourceId));

    for (const l of lineups) {
      if (!l.played) continue;
      const ps = shots.filter((s) => s.playerSourceId === l.playerSourceId);
      const pc = events.filter((e) => e.playerId === l.playerSourceId && e.cardType);
      const d = (key: string, value: number): NStat => ({ key: `derived:${key}`, value, provenance: 'derived', byMinute: null, aggregation: 'sum' });
      l.stats.push(
        d('goals', ps.filter((s) => s.outcome === 'goal' && !s.isOwnGoal).length),
        d('ownGoals', ps.filter((s) => s.outcome === 'goal' && s.isOwnGoal).length),
        d('assists', shots.filter((s) => s.outcome === 'goal' && !s.isOwnGoal && s.assistPlayerSourceId === l.playerSourceId).length),
        d('yellowCards', pc.filter((e) => ['Yellow', 'SecondYellow'].includes(cardName(e) ?? '')).length),
        d('redCards', pc.filter((e) => ['Red', 'SecondYellow'].includes(cardName(e) ?? '')).length),
        d('bigChances', ps.filter((s) => s.isBigChance).length),
      );
      if (l.minutesPlayed !== null) l.stats.push(d('minutesPlayed', l.minutesPlayed));
    }
  }

  // Match header -------------------------------------------------------------------------------
  const [hs, as] = parseScore(mc.ftScore || mc.score);
  const [hh, ha] = parseScore(mc.htScore);
  const [eh, ea] = parseScore(mc.etScore);
  const [ph, pa] = parseScore(mc.pkScore);
  const finished = !!str(mc.ftScore) || /^FT|AET|PEN/i.test(mc.elapsed ?? '');
  const status = finished ? 'finished' : events.length ? 'live' : 'scheduled';
  const ref = mc.referee && num(mc.referee.officialId) !== null
    ? { sourceId: mc.referee.officialId as number, name: str(mc.referee.name) ?? [mc.referee.firstName, mc.referee.lastName].filter(Boolean).join(' '), firstName: str(mc.referee.firstName), lastName: str(mc.referee.lastName) }
    : null;
  if (!ref) notes.push('referee: not present in source payload');
  if (num(mc.attendance) === null) notes.push('attendance: not present in source payload');

  const comp = competitionFromMeta(meta);
  if (!comp.round) notes.push('round: source payload/page did not expose a round number');

  return {
    sourceMatchId: payload.matchId,
    competition: { sourceId: comp.tournamentId, regionSourceId: comp.regionId, name: comp.competitionName, country: comp.country },
    season: { name: comp.seasonName, sourceId: comp.seasonId, stageSourceId: comp.stageId },
    round: comp.round,
    match: {
      sourceStartTime: str(mc.startTime), kickoffAt: londonToUtc(str(mc.startTime)), venue: str(mc.venueName), attendance: num(mc.attendance),
      referee: ref, homeScore: hs, awayScore: as, htHome: hh, htAway: ha, etHome: eh, etAway: ea, pkHome: ph, pkAway: pa,
      statusCode: num(mc.statusCode), status, elapsed: str(mc.elapsed), maxMinute: num(mc.maxMinute),
      weatherCode: str(mc.weatherCode), sourceUrl: str(meta?.url) ?? null,
    },
    home, away, lineups, formations, events: nEvents, shots, substitutions, notes,
  };
}

/** Competition/season identity from the page breadcrumb and URL (source ids, not names, where possible). */
export function competitionFromMeta(meta: PageMeta | null) {
  const out = {
    regionId: num(meta?.regionId), tournamentId: num(meta?.tournamentId), seasonId: num(meta?.seasonId), stageId: num(meta?.stageId),
    competitionName: str(meta?.competitionName), seasonName: str(meta?.seasonName), country: null as string | null, round: str(meta?.round),
  };
  for (const b of meta?.breadcrumb ?? []) {
    const m = b.href?.match(/Regions\/(\d+)\/Tournaments\/(\d+)(?:\/Seasons\/(\d+))?(?:\/Stages\/(\d+))?/i);
    if (m) {
      out.regionId ??= Number(m[1]);
      out.tournamentId ??= Number(m[2]);
      if (m[3]) out.seasonId ??= Number(m[3]);
      if (m[4]) out.stageId ??= Number(m[4]);
      // Match pages (/matches/<id>/live) link the season as "Ligue 1 - 2026/2027" with /Seasons/<id>/ in the href.
      const sn = m[3] ? b.text?.match(/\b(\d{4})\/(\d{4})\b/) : null;
      if (sn && Number(sn[2]) === Number(sn[1]) + 1) out.seasonName ??= `${sn[1]}/${sn[2]}`;
    }
  }
  const slug = (meta?.url ?? '').match(/\/matches\/\d+\/[^/]+\/([a-z0-9-]+?)-(\d{4})-(\d{4})-/i);
  if (slug) {
    out.seasonName ??= `${slug[2]}/${slug[3]}`;
    if (!out.competitionName) {
      const words = slug[1].split('-');
      out.country = words[0] ? words[0][0].toUpperCase() + words[0].slice(1) : null;
      out.competitionName = words.slice(1).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') || null;
    }
  }
  const known = out.regionId !== null ? KNOWN_COMPETITIONS[`${out.regionId}/${out.tournamentId}`] : undefined;
  if (known) { out.country = known.country; out.competitionName = known.name; }
  else if (out.regionId !== null && REGION_COUNTRY[out.regionId]) out.country = REGION_COUNTRY[out.regionId];
  return out;
}

/** WhoScored region ids of the five target countries (from their own URLs: /Regions/<id>/...). */
export const REGION_COUNTRY: Record<number, string> = { 252: 'England', 206: 'Spain', 108: 'Italy', 81: 'Germany', 74: 'France' };
/** Canonical names for the five target leagues, keyed "<regionId>/<tournamentId>". Each is confirmed by a pilot capture before bulk import. */
export const KNOWN_COMPETITIONS: Record<string, { name: string; country: string }> = {
  '252/2': { name: 'Premier League', country: 'England' },
  '206/4': { name: 'LaLiga', country: 'Spain' },
  '108/5': { name: 'Serie A', country: 'Italy' },
  '81/3': { name: 'Bundesliga', country: 'Germany' },
  '74/22': { name: 'Ligue 1', country: 'France' },
};

/** WhoScored match times are UK local time. Convert "2026-08-22T15:00:00" (Europe/London) to UTC ISO. */
export function londonToUtc(local: string | null): string | null {
  if (!local) return null;
  const m = local.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s || 0);
  // Offset of Europe/London at that instant (0 in GMT, +60 in BST).
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(asUtc)).map((p) => [p.type, p.value]));
  const londonAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute));
  const offset = londonAsUtc - asUtc;
  return new Date(asUtc - offset).toISOString();
}
