// Persist a NormalizedMatch in ONE transaction. Entities (competition, season, teams, players,
// referee, match) are upserted by source id; per-match child rows are replaced atomically, so a
// re-import never duplicates and never leaves a half-written match.
import type { PoolClient } from 'pg';
import { statLabel } from '@fa/shared';
import type { NormalizedMatch, NStat } from './whoscored/normalize.ts';
import { calendarRound } from './calendar.ts';

const SOURCE = 'whoscored';

export async function insertMany(client: PoolClient, table: string, columns: string[], rows: unknown[][], conflict = ''): Promise<number> {
  if (!rows.length) return 0;
  const per = columns.length;
  const chunkSize = Math.max(1, Math.floor(30000 / per));
  let n = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const params: unknown[] = [];
    const values = chunk.map((r, ri) => `(${r.map((v, ci) => { params.push(v); return `$${ri * per + ci + 1}`; }).join(',')})`);
    const res = await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${values.join(',')} ${conflict}`, params);
    n += res.rowCount ?? 0;
  }
  return n;
}

const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

async function upsertId(client: PoolClient, sql: string, params: unknown[]): Promise<number> {
  const r = await client.query(sql, params);
  return r.rows[0].id as number;
}

async function ensureStatDefs(client: PoolClient, stats: { key: string; aggregation: string }[], scope: 'team' | 'player') {
  const uniq = new Map(stats.map((s) => [s.key, s.aggregation]));
  if (!uniq.size) return;
  await insertMany(
    client, 'stat_definitions', ['stat_key', 'label', 'category', 'scope', 'aggregation'],
    [...uniq].map(([k, agg]) => [k, statLabel(k), k.startsWith('derived:') ? 'derived' : 'source', scope, agg]),
    `ON CONFLICT (stat_key) DO UPDATE SET scope = CASE WHEN stat_definitions.scope = EXCLUDED.scope THEN stat_definitions.scope ELSE 'both' END`,
  );
}

export interface StoreResult { matchId: number; counts: Record<string, number> }

export async function storeMatch(client: PoolClient, n: NormalizedMatch, rawId: number): Promise<StoreResult> {
  const counts: Record<string, number> = {};

  // Competition + season (only when identifiable; never invented)
  let competitionId: number | null = null;
  let seasonId: number | null = null;
  if (n.competition.name || n.competition.sourceId !== null) {
    competitionId = n.competition.sourceId !== null
      ? await upsertId(client, `INSERT INTO competitions (source, source_id, region_source_id, name, country) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (source, source_id) DO UPDATE SET name = COALESCE(EXCLUDED.name, competitions.name),
          region_source_id = COALESCE(EXCLUDED.region_source_id, competitions.region_source_id),
          country = COALESCE(EXCLUDED.country, competitions.country), updated_at = now() RETURNING id`,
          [SOURCE, n.competition.sourceId, n.competition.regionSourceId, n.competition.name ?? `Tournament ${n.competition.sourceId}`, n.competition.country])
      : (await client.query(`SELECT id FROM competitions WHERE source=$1 AND name=$2 LIMIT 1`, [SOURCE, n.competition.name])).rows[0]?.id
        ?? await upsertId(client, `INSERT INTO competitions (source, name, country) VALUES ($1,$2,$3) RETURNING id`, [SOURCE, n.competition.name, n.competition.country]);
    if (n.season.name) {
      seasonId = await upsertId(client, `INSERT INTO seasons (competition_id, name, source_id, stage_source_id) VALUES ($1,$2,$3,$4)
        ON CONFLICT (competition_id, name) DO UPDATE SET source_id = COALESCE(EXCLUDED.source_id, seasons.source_id),
        stage_source_id = COALESCE(EXCLUDED.stage_source_id, seasons.stage_source_id), updated_at = now() RETURNING id`,
        [competitionId, n.season.name, n.season.sourceId, n.season.stageSourceId]);
    }
  }

  // Club, age and name on teams/players describe the LATEST match. A match older than one already stored (a past
  // season, or a reprocessed earlier round) must not turn them back; per-match history lives in match_lineups.
  const kickoff = n.match.kickoffAt;

  // Teams
  const teamIds = new Map<number, number>();
  for (const t of [n.home, n.away]) {
    teamIds.set(t.sourceId, await upsertId(client, `INSERT INTO teams (source, source_id, name, country) VALUES ($1,$2,$3,$4)
      ON CONFLICT (source, source_id) DO UPDATE SET name = CASE WHEN EXISTS (SELECT 1 FROM matches lm WHERE (lm.home_team_id = teams.id OR lm.away_team_id = teams.id)
        AND ($5::timestamptz IS NULL OR lm.kickoff_at > $5::timestamptz)) THEN teams.name ELSE EXCLUDED.name END, country = COALESCE(EXCLUDED.country, teams.country), updated_at = now() RETURNING id`,
      [SOURCE, t.sourceId, t.name, t.country, kickoff]));
  }

  // Players (identified by source id)
  const playerIds = new Map<number, number>();
  for (const l of n.lineups) {
    playerIds.set(l.playerSourceId, await upsertId(client, `INSERT INTO players (source, source_id, name, height_cm, weight_kg, last_known_age, last_team_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (source, source_id) DO UPDATE SET
      (name, height_cm, weight_kg, last_known_age, last_team_id, updated_at) = (
        SELECT CASE WHEN x.newer THEN players.name ELSE EXCLUDED.name END,
          CASE WHEN x.newer THEN COALESCE(players.height_cm, EXCLUDED.height_cm) ELSE COALESCE(EXCLUDED.height_cm, players.height_cm) END,
          CASE WHEN x.newer THEN COALESCE(players.weight_kg, EXCLUDED.weight_kg) ELSE COALESCE(EXCLUDED.weight_kg, players.weight_kg) END,
          CASE WHEN x.newer THEN COALESCE(players.last_known_age, EXCLUDED.last_known_age) ELSE COALESCE(EXCLUDED.last_known_age, players.last_known_age) END,
          CASE WHEN x.newer THEN COALESCE(players.last_team_id, EXCLUDED.last_team_id) ELSE EXCLUDED.last_team_id END, now()
        FROM (SELECT EXISTS (SELECT 1 FROM match_lineups ll JOIN matches lm ON lm.id = ll.match_id WHERE ll.player_id = players.id AND ($8::timestamptz IS NULL OR lm.kickoff_at > $8::timestamptz)) AS newer) x)
      RETURNING id`,
      [SOURCE, l.playerSourceId, l.name, l.heightCm, l.weightKg, l.age, teamIds.get(l.teamSourceId), kickoff]));
  }
  counts.players = playerIds.size;
  const pid = (s: number | null) => (s === null ? null : playerIds.get(s) ?? null);
  const tid = (s: number | null) => (s === null ? null : teamIds.get(s) ?? null);

  // Referee
  let refereeId: number | null = null;
  if (n.match.referee) {
    refereeId = await upsertId(client, `INSERT INTO referees (source, source_id, name, first_name, last_name) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (source, source_id) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [SOURCE, n.match.referee.sourceId, n.match.referee.name, n.match.referee.firstName, n.match.referee.lastName]);
  }

  // Round: only from the captured WhoScored season calendar (both teams' ordinals agree); otherwise NULL with a reason.
  const cal = await calendarRound(client, n.sourceMatchId);
  const round = cal ? (cal.round === null ? null : String(cal.round)) : n.round;
  const roundReason = cal ? cal.reason : n.round ? 'source' : 'calendar_not_captured';

  // Match
  const m = n.match;
  const matchId = await upsertId(client, `INSERT INTO matches (source, source_id, source_url, competition_id, season_id, round, home_team_id, away_team_id,
      kickoff_at, source_start_time, venue_name, attendance, referee_id, home_manager, away_manager, home_score, away_score,
      ht_home_score, ht_away_score, et_home_score, et_away_score, pk_home_score, pk_away_score, source_status_code, status, elapsed,
      max_minute, weather_code, home_average_age, away_average_age, last_raw_id, round_reason, last_imported_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32, now())
    ON CONFLICT (source, source_id) DO UPDATE SET source_url = COALESCE(EXCLUDED.source_url, matches.source_url),
      competition_id = COALESCE(EXCLUDED.competition_id, matches.competition_id), season_id = COALESCE(EXCLUDED.season_id, matches.season_id),
      round = CASE WHEN EXCLUDED.round_reason = 'calendar_not_captured' THEN matches.round ELSE EXCLUDED.round END,
      round_reason = CASE WHEN EXCLUDED.round_reason = 'calendar_not_captured' AND matches.round_reason IS NOT NULL THEN matches.round_reason ELSE EXCLUDED.round_reason END, home_team_id = EXCLUDED.home_team_id, away_team_id = EXCLUDED.away_team_id,
      kickoff_at = EXCLUDED.kickoff_at, source_start_time = EXCLUDED.source_start_time, venue_name = EXCLUDED.venue_name,
      attendance = EXCLUDED.attendance, referee_id = EXCLUDED.referee_id, home_manager = EXCLUDED.home_manager, away_manager = EXCLUDED.away_manager,
      home_score = EXCLUDED.home_score, away_score = EXCLUDED.away_score, ht_home_score = EXCLUDED.ht_home_score, ht_away_score = EXCLUDED.ht_away_score,
      et_home_score = EXCLUDED.et_home_score, et_away_score = EXCLUDED.et_away_score, pk_home_score = EXCLUDED.pk_home_score, pk_away_score = EXCLUDED.pk_away_score,
      source_status_code = EXCLUDED.source_status_code, status = EXCLUDED.status, elapsed = EXCLUDED.elapsed, max_minute = EXCLUDED.max_minute,
      weather_code = EXCLUDED.weather_code, home_average_age = EXCLUDED.home_average_age, away_average_age = EXCLUDED.away_average_age,
      last_raw_id = EXCLUDED.last_raw_id, last_imported_at = now(), updated_at = now()
    RETURNING id`,
    [SOURCE, n.sourceMatchId, m.sourceUrl, competitionId, seasonId, round, tid(n.home.sourceId), tid(n.away.sourceId), m.kickoffAt, m.sourceStartTime,
      m.venue, m.attendance, refereeId, n.home.manager, n.away.manager, m.homeScore, m.awayScore, m.htHome, m.htAway, m.etHome, m.etAway, m.pkHome, m.pkAway,
      m.statusCode, m.status, m.elapsed, m.maxMinute, m.weatherCode, n.home.averageAge, n.away.averageAge, rawId, roundReason]);

  // Replace per-match children atomically (order respects FKs).
  for (const t of ['shot_events', 'substitutions', 'match_events', 'player_match_stats', 'match_formations', 'match_lineups', 'team_match_stats']) {
    await client.query(`DELETE FROM ${t} WHERE match_id = $1`, [matchId]);
  }

  // Team stats
  await ensureStatDefs(client, [...n.home.stats, ...n.away.stats], 'team');
  const teamStatRows = (side: typeof n.home) => side.stats.map((s: NStat) => [matchId, tid(side.sourceId), s.key, s.value, s.provenance, json(s.byMinute)]);
  counts.team_stats = await insertMany(client, 'team_match_stats', ['match_id', 'team_id', 'stat_key', 'value', 'provenance', 'by_minute'], [...teamStatRows(n.home), ...teamStatRows(n.away)]);

  // Lineups
  const captainBySource = new Set(n.lineups.filter((l) => l.isCaptain).map((l) => l.playerSourceId));
  counts.lineups = await insertMany(client, 'match_lineups',
    ['match_id', 'team_id', 'player_id', 'shirt_no', 'position', 'formation_slot', 'is_starter', 'is_captain', 'is_man_of_match', 'subbed_in_minute',
      'subbed_out_minute', 'minutes_played', 'played', 'age', 'height_cm', 'weight_kg', 'source_attributes'],
    n.lineups.map((l) => [matchId, tid(l.teamSourceId), pid(l.playerSourceId), l.shirtNo, l.position, l.formationSlot, l.isStarter,
      l.isCaptain === null ? null : captainBySource.has(l.playerSourceId), l.isManOfMatch, l.subbedInMinute, l.subbedOutMinute, l.minutesPlayed,
      l.played, l.age, l.heightCm, l.weightKg, json(l.sourceAttributes)]));

  // Player stats
  await ensureStatDefs(client, n.lineups.flatMap((l) => l.stats), 'player');
  counts.player_stats = await insertMany(client, 'player_match_stats', ['match_id', 'player_id', 'team_id', 'stat_key', 'value', 'provenance', 'by_minute'],
    n.lineups.flatMap((l) => l.stats.map((s) => [matchId, pid(l.playerSourceId), tid(l.teamSourceId), s.key, s.value, s.provenance, json(s.byMinute)])));

  // Formations
  counts.formations = await insertMany(client, 'match_formations',
    ['match_id', 'team_id', 'seq', 'source_formation_id', 'formation_name', 'period', 'start_minute_expanded', 'end_minute_expanded', 'captain_player_id',
      'player_source_ids', 'jersey_numbers', 'formation_slots', 'formation_positions', 'sub_on_player_source_id', 'sub_off_player_source_id'],
    n.formations.map((f) => [matchId, tid(f.teamSourceId), f.seq, f.sourceFormationId, f.name, f.period, f.startMinuteExpanded, f.endMinuteExpanded,
      pid(f.captainSourceId), f.playerSourceIds, f.jerseyNumbers, f.formationSlots, json(f.formationPositions), f.subOn, f.subOff]));

  // Events — players referenced by events but not in the lineup (rare) are kept as NULL player with the
  // source id still visible in the raw payload; we never create players from a name.
  const evCols = ['match_id', 'source_event_id', 'team_event_id', 'team_id', 'player_id', 'related_event_id', 'related_player_id', 'period', 'period_name',
    'minute', 'second', 'expanded_minute', 'type_id', 'type_name', 'outcome', 'x', 'y', 'end_x', 'end_y', 'goal_mouth_y', 'goal_mouth_z', 'blocked_x',
    'blocked_y', 'is_touch', 'is_shot', 'is_goal', 'is_own_goal', 'card_type', 'qualifiers', 'satisfied_event_types'];
  counts.events = await insertMany(client, 'match_events', evCols,
    n.events.map((e) => [matchId, e.sourceEventId, e.teamEventId, tid(e.teamSourceId), pid(e.playerSourceId), e.relatedEventId, pid(e.relatedPlayerSourceId),
      e.period, e.periodName, e.minute, e.second, e.expandedMinute, e.typeId, e.typeName, e.outcome, e.x, e.y, e.endX, e.endY, e.goalMouthY, e.goalMouthZ,
      e.blockedX, e.blockedY, e.isTouch, e.isShot, e.isGoal, e.isOwnGoal, e.cardType, json(e.qualifiers), e.satisfiedTypes]),
    'ON CONFLICT ON CONSTRAINT match_events_identity DO NOTHING');

  // WhoScored can reuse a global event id inside one match, so events are looked up by (id, team).
  const evKey = (sourceEventId: number, teamId: number | null) => `${sourceEventId}:${teamId}`;
  const evIds = new Map<string, number>(
    (await client.query('SELECT id, source_event_id, team_id FROM match_events WHERE match_id = $1', [matchId])).rows
      .map((r) => [evKey(Number(r.source_event_id), r.team_id == null ? null : Number(r.team_id)), Number(r.id)]),
  );
  counts.shots = await insertMany(client, 'shot_events',
    ['event_id', 'match_id', 'team_id', 'player_id', 'period', 'minute', 'second', 'outcome', 'source_type_name', 'x', 'y', 'goal_mouth_y', 'goal_mouth_z',
      'blocked_x', 'blocked_y', 'body_part', 'situation', 'is_big_chance', 'is_penalty', 'is_own_goal', 'is_on_target', 'in_box', 'assist_event_source_id',
      'assist_player_id', 'xg'],
    n.shots.filter((s) => evIds.has(evKey(s.sourceEventId, tid(s.teamSourceId)))).map((s) => [evIds.get(evKey(s.sourceEventId, tid(s.teamSourceId))), matchId, tid(s.teamSourceId), pid(s.playerSourceId), s.period,
      s.minute, s.second, s.outcome, s.sourceTypeName, s.x, s.y, s.goalMouthY, s.goalMouthZ, s.blockedX, s.blockedY, s.bodyPart, s.situation, s.isBigChance,
      s.isPenalty, s.isOwnGoal, s.isOnTarget, s.inBox, s.assistEventSourceId, pid(s.assistPlayerSourceId), s.xg]));

  counts.substitutions = await insertMany(client, 'substitutions',
    ['match_id', 'team_id', 'player_off_id', 'player_on_id', 'period', 'minute', 'expanded_minute', 'source_event_off', 'source_event_on'],
    n.substitutions.filter((s) => pid(s.playerOnSourceId) !== null).map((s) => [matchId, tid(s.teamSourceId), pid(s.playerOffSourceId), pid(s.playerOnSourceId),
      s.period, s.minute, s.expandedMinute, s.sourceEventOff, s.sourceEventOn]),
    'ON CONFLICT DO NOTHING');

  return { matchId, counts };
}
