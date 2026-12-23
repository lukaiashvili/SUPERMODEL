// End-to-end audit of one imported match: runs read-only SQL against the database and compares
// every stored record, field by field, with the ORIGINAL raw source payload kept in raw_match_data.
// It never writes. Used by `npm run audit -- <sourceMatchId>` and GET /api/admin/audit/:sourceMatchId.
import type { Pool, PoolClient } from 'pg';
import { aggregateStat, cameBack, RATIO_STATS } from './whoscored/normalize.ts';
import type { WsEvent, WsMatchCentre, WsPlayer, WsTeam } from './whoscored/types.ts';

type Row = Record<string, unknown>;
export interface SqlEvidence { name: string; sql: string; rows: Row[] }
export interface Finding { area: string; severity: 'error' | 'warning' | 'info'; message: string; examples?: unknown[] }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const same = (a: unknown, b: unknown) => {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (typeof a === 'number' || typeof b === 'number') return num(a) === num(b) && (num(a) !== null || (a === null && b === null));
  return JSON.stringify(a) === JSON.stringify(b);
};
/** Deep equality that ignores object key order (JSONB re-orders keys). */
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Row)[k])])) : v);
const deepSame = (a: unknown, b: unknown) => JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null));

/** With inTransaction, db is a client inside an open transaction (the importer's) and nothing is begun or ended here. */
export async function auditMatch(db: Pool | PoolClient, sourceMatchId: number, opts: { inTransaction?: boolean } = {}) {
  const own = !opts.inTransaction;
  const client = own ? await (db as Pool).connect() : (db as PoolClient);
  const sql: SqlEvidence[] = [];
  const findings: Finding[] = [];
  const q = async (name: string, text: string, params: unknown[] = []) => {
    const rows = (await client.query(text, params)).rows as Row[];
    sql.push({ name, sql: text.replace(/\s+/g, ' ').trim(), rows });
    return rows;
  };
  try {
    if (own) await client.query('BEGIN TRANSACTION READ ONLY');

    // ---------------------------------------------------------------------------------------- 1. counts
    const [m] = await q('match row', `SELECT m.id, m.source_id, m.status, m.import_status, m.completeness, m.last_raw_id, m.home_team_id, m.away_team_id,
        m.home_score, m.away_score, m.ht_home_score, m.ht_away_score, m.kickoff_at, m.source_start_time, m.venue_name, m.attendance,
        m.home_manager, m.away_manager, m.round, m.elapsed, m.max_minute, m.weather_code, m.home_average_age, m.away_average_age,
        c.name AS competition, s.name AS season, r.name AS referee, ht.name AS home_team, at.name AS away_team
      FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id LEFT JOIN seasons s ON s.id = m.season_id
      LEFT JOIN referees r ON r.id = m.referee_id LEFT JOIN teams ht ON ht.id = m.home_team_id LEFT JOIN teams at ON at.id = m.away_team_id
      WHERE m.source = 'whoscored' AND m.source_id = $1`, [sourceMatchId]);
    if (!m) throw new Error(`Match ${sourceMatchId} is not in the database`);
    const matchId = m.id as number;

    const [counts] = await q('table counts (whole database)', `SELECT
        (SELECT count(*) FROM matches)::int AS matches, (SELECT count(*) FROM teams)::int AS teams, (SELECT count(*) FROM players)::int AS players,
        (SELECT count(*) FROM referees)::int AS referees, (SELECT count(*) FROM competitions)::int AS competitions, (SELECT count(*) FROM seasons)::int AS seasons,
        (SELECT count(*) FROM match_lineups)::int AS lineups, (SELECT count(*) FROM player_match_stats)::int AS player_match_stats,
        (SELECT count(*) FROM team_match_stats)::int AS team_match_stats, (SELECT count(*) FROM match_events)::int AS match_events,
        (SELECT count(*) FROM shot_events)::int AS shot_events, (SELECT count(*) FROM substitutions)::int AS substitutions,
        (SELECT count(*) FROM match_formations)::int AS formations, (SELECT count(*) FROM raw_match_data)::int AS raw_source_records,
        (SELECT count(*) FROM data_import_jobs)::int AS import_jobs, (SELECT count(*) FROM data_audit)::int AS data_audit_rows,
        (SELECT count(*) FROM stat_definitions)::int AS stat_definitions`);
    await q('provenance split', `SELECT 'team_match_stats' AS tbl, provenance, count(*)::int AS n FROM team_match_stats WHERE match_id = $1 GROUP BY provenance
      UNION ALL SELECT 'player_match_stats', provenance, count(*)::int FROM player_match_stats WHERE match_id = $1 GROUP BY provenance ORDER BY 1, 2`, [matchId]);
    await q('import jobs for this match', `SELECT id, job_type, status, attempts, raw_id, record_counts, error, created_at, finished_at
      FROM data_import_jobs WHERE source_match_id = $1 ORDER BY id`, [sourceMatchId]);
    await q('raw source records', `SELECT id, source_match_id, capture_method, captured_at, payload_bytes, payload_sha256, page_meta->>'url' AS url
      FROM raw_match_data WHERE source_match_id = $1 ORDER BY id`, [sourceMatchId]);

    // ---------------------------------------------------------------------------------------- 2. integrity
    const fk = await q('foreign keys defined (information_schema)', `SELECT tc.table_name, kcu.column_name, ccu.table_name AS references_table
      FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public' ORDER BY 1, 2`);
    const [orph] = await q('orphan / relationship probes (expected 0)', `SELECT
      (SELECT count(*) FROM match_lineups l WHERE NOT EXISTS (SELECT 1 FROM players p WHERE p.id = l.player_id))::int AS lineups_without_player,
      (SELECT count(*) FROM match_lineups l JOIN matches mm ON mm.id = l.match_id WHERE l.team_id NOT IN (mm.home_team_id, mm.away_team_id))::int AS lineups_wrong_team,
      (SELECT count(*) FROM player_match_stats s WHERE NOT EXISTS (SELECT 1 FROM match_lineups l WHERE l.match_id = s.match_id AND l.player_id = s.player_id))::int AS player_stats_without_lineup,
      (SELECT count(*) FROM player_match_stats s JOIN match_lineups l USING (match_id, player_id) WHERE s.team_id <> l.team_id)::int AS player_stats_team_mismatch,
      (SELECT count(*) FROM match_events e JOIN matches mm ON mm.id = e.match_id WHERE e.team_id IS NOT NULL AND e.team_id NOT IN (mm.home_team_id, mm.away_team_id))::int AS events_wrong_team,
      (SELECT count(*) FROM match_events e WHERE e.player_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM match_lineups l WHERE l.match_id = e.match_id AND l.player_id = e.player_id))::int AS events_player_not_in_lineup,
      (SELECT count(*) FROM shot_events s JOIN match_events e ON e.id = s.event_id WHERE e.is_shot IS NOT TRUE OR s.match_id <> e.match_id)::int AS shots_not_shot_events,
      (SELECT count(*) FROM shot_events s JOIN match_events e ON e.id = s.event_id WHERE s.player_id IS DISTINCT FROM e.player_id OR s.team_id IS DISTINCT FROM e.team_id)::int AS shots_player_team_mismatch,
      (SELECT count(*) FROM substitutions s WHERE NOT EXISTS (SELECT 1 FROM match_lineups l WHERE l.match_id = s.match_id AND l.player_id = s.player_on_id AND (NOT l.is_starter OR l.subbed_in_minute >= l.subbed_out_minute)))::int AS subs_on_not_bench_player,
      (SELECT count(*) FROM substitutions s WHERE NOT EXISTS (SELECT 1 FROM match_lineups l WHERE l.match_id = s.match_id AND l.player_id = s.player_off_id))::int AS subs_off_not_in_lineup,
      (SELECT count(*) FROM match_formations f JOIN matches mm ON mm.id = f.match_id WHERE f.team_id NOT IN (mm.home_team_id, mm.away_team_id))::int AS formations_wrong_team,
      (SELECT count(*) FROM matches mm WHERE mm.last_raw_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM raw_match_data r WHERE r.id = mm.last_raw_id))::int AS matches_raw_missing,
      (SELECT count(*) FROM team_match_stats t WHERE NOT EXISTS (SELECT 1 FROM stat_definitions d WHERE d.stat_key = t.stat_key))::int AS team_stats_unknown_key`);
    const [dups] = await q('duplicate probes (expected 0)', `SELECT
      (SELECT count(*) FROM (SELECT source, source_id FROM matches GROUP BY 1, 2 HAVING count(*) > 1) x)::int AS dup_matches,
      (SELECT count(*) FROM (SELECT source, source_id FROM teams GROUP BY 1, 2 HAVING count(*) > 1) x)::int AS dup_teams,
      (SELECT count(*) FROM (SELECT source, source_id FROM players GROUP BY 1, 2 HAVING count(*) > 1) x)::int AS dup_players_by_source_id,
      (SELECT count(*) FROM (SELECT lower(name) FROM players GROUP BY 1 HAVING count(*) > 1) x)::int AS players_sharing_a_name,
      (SELECT count(*) FROM (SELECT match_id, source_event_id, team_id, team_event_id FROM match_events GROUP BY 1, 2, 3, 4 HAVING count(*) > 1) x)::int AS dup_events,
      (SELECT count(*) FROM (SELECT match_id, source_event_id FROM match_events GROUP BY 1, 2 HAVING count(*) > 1) x)::int AS source_ids_reused,
      (SELECT count(*) FROM (SELECT match_id, team_id, team_event_id FROM match_events WHERE team_event_id IS NOT NULL GROUP BY 1, 2, 3 HAVING count(*) > 1) x)::int AS dup_team_event_ids,
      (SELECT count(*) FROM (SELECT payload_sha256 FROM raw_match_data GROUP BY 1 HAVING count(*) > 1) x)::int AS dup_raw_payloads`);
    const nulls = await q('NULL counts in this match (per column)', `SELECT 'match_events' AS tbl, count(*)::int AS rows,
        count(*) FILTER (WHERE team_id IS NULL)::int AS team_id, count(*) FILTER (WHERE player_id IS NULL)::int AS player_id,
        count(*) FILTER (WHERE minute IS NULL)::int AS minute, count(*) FILTER (WHERE x IS NULL)::int AS x, count(*) FILTER (WHERE outcome IS NULL)::int AS outcome
        FROM match_events WHERE match_id = $1
      UNION ALL SELECT 'shot_events', count(*)::int, count(*) FILTER (WHERE team_id IS NULL)::int, count(*) FILTER (WHERE player_id IS NULL)::int,
        count(*) FILTER (WHERE minute IS NULL)::int, count(*) FILTER (WHERE x IS NULL)::int, count(*) FILTER (WHERE body_part IS NULL)::int
        FROM shot_events WHERE match_id = $1
      UNION ALL SELECT 'match_lineups', count(*)::int, count(*) FILTER (WHERE team_id IS NULL)::int, count(*) FILTER (WHERE player_id IS NULL)::int,
        count(*) FILTER (WHERE minutes_played IS NULL)::int, count(*) FILTER (WHERE shirt_no IS NULL)::int, count(*) FILTER (WHERE position IS NULL)::int
        FROM match_lineups WHERE match_id = $1
      UNION ALL SELECT 'team_match_stats', count(*)::int, 0, 0, 0, count(*) FILTER (WHERE value IS NULL)::int, 0 FROM team_match_stats WHERE match_id = $1
      UNION ALL SELECT 'player_match_stats', count(*)::int, 0, 0, 0, count(*) FILTER (WHERE value IS NULL)::int, 0 FROM player_match_stats WHERE match_id = $1`, [matchId]);
    for (const [k, v] of Object.entries({ ...orph, ...dups })) {
      if (k === 'source_ids_reused') continue; // a source property, reported under events; dup_events is the real duplicate check
      if (k === 'players_sharing_a_name') { if (Number(v) > 0) findings.push({ area: 'integrity', severity: 'info', message: `${v} player names are shared by more than one source id (allowed: players are keyed by source id)` }); continue; }
      if (Number(v) !== 0) findings.push({ area: 'integrity', severity: 'error', message: `${k} = ${v} (expected 0)` });
    }

    // ---------------------------------------------------------------------------------------- 3. source
    const [raw] = (await client.query('SELECT id, payload FROM raw_match_data WHERE id = $1', [m.last_raw_id])).rows;
    if (!raw) throw new Error('The raw payload referenced by matches.last_raw_id is missing');
    const mc = raw.payload.matchCentreData as WsMatchCentre & Row;
    const events: WsEvent[] = Array.isArray(mc.events) ? mc.events : [];
    const teams: WsTeam[] = [mc.home, mc.away];

    const teamRows = await q('teams of this match', `SELECT id, source_id, name, country FROM teams WHERE id IN ($1, $2)`, [m.home_team_id, m.away_team_id]);
    const teamBySrc = new Map(teamRows.map((t) => [Number(t.source_id), Number(t.id)]));
    const playerRows = (await client.query(`SELECT p.id, p.source_id, p.name, l.*,
      EXISTS (SELECT 1 FROM match_lineups ll JOIN matches lm ON lm.id = ll.match_id WHERE ll.player_id = p.id AND lm.kickoff_at > $2) AS has_newer FROM match_lineups l JOIN players p ON p.id = l.player_id WHERE l.match_id = $1`, [matchId, m.kickoff_at])).rows as Row[];
    const playerBySrc = new Map(playerRows.map((p) => [Number(p.source_id), p]));
    const srcOfPlayer = new Map(playerRows.map((p) => [Number(p.player_id), Number(p.source_id)]));
    const storedName = (teamSourceId: number) => teamRows.find((r) => Number(r.source_id) === teamSourceId)?.name;
    const srcOfTeam = new Map(teamRows.map((t) => [Number(t.id), Number(t.source_id)]));

    // 3a. match header
    const header: { field: string; source: unknown; stored: unknown; ok: boolean }[] = [];
    const h = (field: string, source: unknown, stored: unknown, eq = same(source, stored)) => header.push({ field, source: source ?? null, stored: stored ?? null, ok: eq });
    // teams.name / players.name hold the name of the LATEST match; an older match may carry an earlier spelling (same source id).
    const renamed: unknown[] = [];
    const [hl] = (await client.query(`SELECT EXISTS (SELECT 1 FROM matches x WHERE (x.home_team_id = $1 OR x.away_team_id = $1) AND x.kickoff_at > $3) AS home,
      EXISTS (SELECT 1 FROM matches x WHERE (x.home_team_id = $2 OR x.away_team_id = $2) AND x.kickoff_at > $3) AS away`, [m.home_team_id, m.away_team_id, m.kickoff_at])).rows;
    for (const [side, src, stored] of [['home', mc.home?.name, m.home_team], ['away', mc.away?.name, m.away_team]] as const) {
      const older = hl[side] && !same(src, stored);
      if (older) renamed.push({ team: src, storedAs: stored });
      h(`${side} team`, src, stored, older || same(src, stored));
    }
    h('ftScore', mc.ftScore, `${m.home_score} : ${m.away_score}`, String(mc.ftScore ?? '').replace(/\s/g, '') === `${m.home_score}:${m.away_score}`);
    h('htScore', mc.htScore, `${m.ht_home_score} : ${m.ht_away_score}`, String(mc.htScore ?? '').replace(/\s/g, '') === `${m.ht_home_score}:${m.ht_away_score}`);
    h('startTime (UK local)', mc.startTime, m.source_start_time);
    h('venueName', mc.venueName, m.venue_name);
    h('attendance', mc.attendance, m.attendance);
    h('referee', (mc.referee as Row | undefined)?.name, m.referee);
    h('home managerName', mc.home?.managerName, m.home_manager);
    h('away managerName', mc.away?.managerName, m.away_manager);
    h('home averageAge', mc.home?.averageAge, m.home_average_age);
    h('away averageAge', mc.away?.averageAge, m.away_average_age);
    h('elapsed', mc.elapsed, m.elapsed);
    h('maxMinute', mc.maxMinute, m.max_minute);
    h('weatherCode', mc.weatherCode === '' ? null : mc.weatherCode, m.weather_code);
    for (const x of header) if (!x.ok) findings.push({ area: 'match', severity: 'error', message: `${x.field}: source ${JSON.stringify(x.source)} vs stored ${JSON.stringify(x.stored)}` });

    // 3b. team stats: every source key, value = aggregation of the source per-minute values, by_minute byte-equal
    const tsRows = (await client.query(`SELECT team_id, stat_key, value, provenance, by_minute FROM team_match_stats WHERE match_id = $1`, [matchId])).rows as Row[];
    const teamStats = teams.map((t) => {
      const tid = teamBySrc.get(t.teamId);
      const stored = tsRows.filter((r) => r.team_id === tid);
      const srcKeys = Object.keys(t.stats ?? {});
      const missing: string[] = [], valueMismatch: unknown[] = [], byMinuteMismatch: string[] = [], recomputed: unknown[] = [];
      for (const k of srcKeys) {
        const r = stored.find((x) => x.stat_key === k);
        if (!r) { missing.push(k); continue; }
        if (!deepSame(r.by_minute, t.stats![k])) byMinuteMismatch.push(k);
        const agg = aggregateStat(k, t.stats![k]).value;
        if (k in RATIO_STATS) {
          const [nk, dk] = RATIO_STATS[k];
          const n = aggregateStat(nk, t.stats![nk]).value, d = aggregateStat(dk, t.stats![dk]).value;
          const expect = n != null && d ? Math.round((n / d) * 10000) / 100 : null;
          recomputed.push({ key: k, stored: r.value, formula: `${nk}/${dk}`, numerator: n, denominator: d, expected: expect });
          if (!same(r.value, expect)) valueMismatch.push({ key: k, stored: r.value, expected: expect });
        } else if (!same(r.value, agg)) valueMismatch.push({ key: k, stored: r.value, expected: agg });
      }
      const extra = stored.filter((r) => !srcKeys.includes(String(r.stat_key)));
      return {
        team: t.name, sourceKeys: srcKeys.length, storedSourceKeys: stored.filter((r) => srcKeys.includes(String(r.stat_key))).length,
        derivedKeys: extra.map((r) => `${r.stat_key}=${r.value}`), missing, valueMismatch, byMinuteMismatch, recomputedRatios: recomputed,
      };
    });
    for (const t of teamStats) {
      if (t.missing.length) findings.push({ area: 'team_stats', severity: 'error', message: `${t.team}: ${t.missing.length} source stats not stored`, examples: t.missing });
      if (t.valueMismatch.length) findings.push({ area: 'team_stats', severity: 'error', message: `${t.team}: ${t.valueMismatch.length} stored values differ from the source`, examples: t.valueMismatch.slice(0, 10) });
      if (t.byMinuteMismatch.length) findings.push({ area: 'team_stats', severity: 'error', message: `${t.team}: per-minute data differs for ${t.byMinuteMismatch.length} stats`, examples: t.byMinuteMismatch });
    }

    // 3c. players / lineups
    const srcPlayers: (WsPlayer & { team: WsTeam })[] = teams.flatMap((t) => (t.players ?? []).map((p) => ({ ...p, team: t })));
    const lineupDiffs: unknown[] = [];
    const missingPlayers: unknown[] = [];
    for (const p of srcPlayers) {
      const r = playerBySrc.get(p.playerId);
      if (!r) { missingPlayers.push({ playerId: p.playerId, name: p.name }); continue; }
      const cmp: [string, unknown, unknown][] = [
        ['name', p.name, r.name], ['team', p.team.teamId, srcOfTeam.get(Number(r.team_id))], ['shirtNo', p.shirtNo, r.shirt_no], ['position', p.position, r.position],
        ['isFirstEleven', !!p.isFirstEleven, r.is_starter], ['isManOfTheMatch', typeof p.isManOfTheMatch === 'boolean' ? p.isManOfTheMatch : null, r.is_man_of_match],
        ['subbedInExpandedMinute', p.subbedInExpandedMinute, r.subbed_in_minute], ['age', p.age, r.age], ['height', p.height, r.height_cm], ['weight', p.weight, r.weight_kg],
      ];
      if (p.subbedOutExpandedMinute != null) cmp.push(['subbedOutExpandedMinute', p.subbedOutExpandedMinute, r.subbed_out_minute]);
      if (r.has_newer && !same(p.name, r.name)) { renamed.push({ playerId: p.playerId, name: p.name, storedAs: r.name }); cmp.shift(); }
      for (const [f, a, b] of cmp) if (!same(a, b)) lineupDiffs.push({ player: p.name, field: f, source: a ?? null, stored: b ?? null });
    }
    if (renamed.length) findings.push({ area: 'lineups', severity: 'info', message: `${renamed.length} names were spelled differently in this older match (same source id; the newest name is kept)`, examples: renamed });
    if (missingPlayers.length) findings.push({ area: 'lineups', severity: 'error', message: `${missingPlayers.length} source players not stored`, examples: missingPlayers });
    if (lineupDiffs.length) findings.push({ area: 'lineups', severity: 'error', message: `${lineupDiffs.length} lineup field differences`, examples: lineupDiffs.slice(0, 15) });
    if (playerRows.length !== srcPlayers.length) findings.push({ area: 'lineups', severity: 'error', message: `source lists ${srcPlayers.length} players, database has ${playerRows.length} lineup rows` });

    // 3d. player stats
    const psRows = (await client.query(`SELECT player_id, stat_key, value, provenance, by_minute FROM player_match_stats WHERE match_id = $1`, [matchId])).rows as Row[];
    let srcPairs = 0, storedPairs = 0;
    const psMissing: unknown[] = [], psValue: unknown[] = [], psMinute: unknown[] = [];
    const playersWithSourceStats = srcPlayers.filter((p) => Object.keys(p.stats ?? {}).length > 0);
    for (const p of srcPlayers) {
      const pid = Number(playerBySrc.get(p.playerId)?.player_id);
      for (const [k, v] of Object.entries(p.stats ?? {})) {
        srcPairs++;
        const r = psRows.find((x) => x.player_id === pid && x.stat_key === k);
        if (!r) { psMissing.push({ player: p.name, key: k }); continue; }
        storedPairs++;
        if (!deepSame(r.by_minute, v)) psMinute.push({ player: p.name, key: k });
        if (k in RATIO_STATS) {
          const [nk, dk] = RATIO_STATS[k];
          const n = aggregateStat(nk, p.stats![nk]).value, d = aggregateStat(dk, p.stats![dk]).value;
          const expect = n != null && d ? Math.round((n / d) * 10000) / 100 : null;
          if (!same(r.value, expect)) psValue.push({ player: p.name, key: k, stored: r.value, expected: expect });
        } else {
          const agg = aggregateStat(k, v).value;
          if (!same(r.value, agg)) psValue.push({ player: p.name, key: k, stored: r.value, expected: agg });
        }
      }
    }
    const derivedPlayerRows = psRows.filter((r) => String(r.stat_key).startsWith('derived:')).length;
    if (psMissing.length) findings.push({ area: 'player_stats', severity: 'error', message: `${psMissing.length} source player stat values not stored`, examples: psMissing.slice(0, 10) });
    if (psValue.length) findings.push({ area: 'player_stats', severity: 'error', message: `${psValue.length} player stat values differ from the source`, examples: psValue.slice(0, 10) });
    if (psMinute.length) findings.push({ area: 'player_stats', severity: 'error', message: `${psMinute.length} player per-minute series differ`, examples: psMinute.slice(0, 10) });
    const benchWithStats = srcPlayers.filter((p) => !p.isFirstEleven && p.subbedInExpandedMinute == null && Object.keys(p.stats ?? {}).length);
    if (benchWithStats.length) findings.push({ area: 'player_stats', severity: 'info', message: `${benchWithStats.length} unused substitutes have source stats`, examples: benchWithStats.map((p) => p.name) });

    // 3e. events: every source event present and every field equal
    const evRows = (await client.query(`SELECT * FROM match_events WHERE match_id = $1`, [matchId])).rows as Row[];
    // Identity = global id + team + the team's event number (WhoScored can reuse a global id within a match).
    const evKey = (id: unknown, teamSrc: unknown, eventId: unknown) => `${id}:${teamSrc ?? ''}:${eventId ?? ''}`;
    const evBySrc = new Map(evRows.map((e) => [evKey(e.source_event_id, e.team_id == null ? null : srcOfTeam.get(Number(e.team_id)), e.team_event_id), e]));
    const evMissing: unknown[] = [], evDiff: unknown[] = [];
    const diffFields = new Map<string, number>();
    for (const e of events) {
      const r = evBySrc.get(evKey(e.id, e.teamId, e.eventId));
      if (!r) { evMissing.push({ id: e.id, type: e.type?.displayName, minute: e.minute }); continue; }
      const cmp: [string, unknown, unknown][] = [
        ['eventId', e.eventId, r.team_event_id], ['teamId', e.teamId, r.team_id == null ? null : srcOfTeam.get(Number(r.team_id))],
        ['playerId', e.playerId, r.player_id == null ? null : srcOfPlayer.get(Number(r.player_id))],
        ['relatedEventId', e.relatedEventId, r.related_event_id], ['relatedPlayerId', e.relatedPlayerId, r.related_player_id == null ? null : srcOfPlayer.get(Number(r.related_player_id))],
        ['period', e.period?.value, r.period], ['minute', e.minute, r.minute], ['second', e.second, r.second], ['expandedMinute', e.expandedMinute, r.expanded_minute],
        ['type', e.type?.value, r.type_id], ['typeName', e.type?.displayName, r.type_name], ['outcome', e.outcomeType?.displayName, r.outcome],
        ['x', e.x, r.x], ['y', e.y, r.y], ['endX', e.endX, r.end_x], ['endY', e.endY, r.end_y], ['goalMouthY', e.goalMouthY, r.goal_mouth_y],
        ['goalMouthZ', e.goalMouthZ, r.goal_mouth_z], ['blockedX', e.blockedX, r.blocked_x], ['blockedY', e.blockedY, r.blocked_y],
        ['isTouch', e.isTouch, r.is_touch], ['isShot', e.isShot, r.is_shot], ['isGoal', e.isGoal, r.is_goal], ['isOwnGoal', e.isOwnGoal, r.is_own_goal],
        ['cardType', e.cardType?.displayName, r.card_type],
      ];
      for (const [f, a, b] of cmp) if (!same(a, b)) { diffFields.set(f, (diffFields.get(f) ?? 0) + 1); if (evDiff.length < 15) evDiff.push({ id: e.id, field: f, source: a ?? null, stored: b ?? null }); }
      if (!deepSame(e.qualifiers ?? null, r.qualifiers)) { diffFields.set('qualifiers', (diffFields.get('qualifiers') ?? 0) + 1); if (evDiff.length < 15) evDiff.push({ id: e.id, field: 'qualifiers' }); }
      if (!deepSame(e.satisfiedEventsTypes ?? null, r.satisfied_event_types)) diffFields.set('satisfiedEventsTypes', (diffFields.get('satisfiedEventsTypes') ?? 0) + 1);
    }
    const srcIds = new Set(events.map((e) => evKey(e.id, e.teamId, e.eventId)));
    const evExtra = evRows.filter((r) => !srcIds.has(evKey(r.source_event_id, r.team_id == null ? null : srcOfTeam.get(Number(r.team_id)), r.team_event_id))).length;
    const reusedIds = events.length - new Set(events.map((e) => e.id)).size;
    if (reusedIds) findings.push({ area: 'events', severity: 'info', message: `source reuses ${reusedIds} global event id(s) for different events; told apart by team + event number` });
    if (evMissing.length) findings.push({ area: 'events', severity: 'error', message: `${evMissing.length} source events not stored`, examples: evMissing.slice(0, 10) });
    if (evExtra) findings.push({ area: 'events', severity: 'error', message: `${evExtra} stored events not present in the source` });
    if (diffFields.size) findings.push({ area: 'events', severity: 'error', message: `event field differences: ${[...diffFields].map(([f, n]) => `${f}×${n}`).join(', ')}`, examples: evDiff });
    const unknownPlayerEvents = events.filter((e) => e.playerId != null && !playerBySrc.has(e.playerId));
    if (unknownPlayerEvents.length) findings.push({ area: 'events', severity: 'warning', message: `${unknownPlayerEvents.length} events reference a player not in the lineups (stored with player_id NULL)` });

    const evTypes = await q('event types in this match', `SELECT type_name, count(*)::int AS n, count(*) FILTER (WHERE player_id IS NOT NULL)::int AS with_player,
        count(*) FILTER (WHERE is_touch)::int AS touches, count(*) FILTER (WHERE x IS NOT NULL)::int AS with_xy
      FROM match_events WHERE match_id = $1 GROUP BY type_name ORDER BY n DESC`, [matchId]);
    const [evSummary] = await q('event summary', `SELECT count(*)::int AS total, count(*) FILTER (WHERE player_id IS NOT NULL)::int AS player_actions,
        count(*) FILTER (WHERE player_id IS NULL)::int AS without_player, count(*) FILTER (WHERE is_touch)::int AS ball_touches,
        count(DISTINCT type_name)::int AS distinct_types, min(expanded_minute)::int AS first_minute, max(expanded_minute)::int AS last_minute,
        count(*) FILTER (WHERE type_name IN ('Start','End','FormationSet','FormationChange'))::int AS structural_markers
      FROM match_events WHERE match_id = $1`, [matchId]);

    // 3f. shots
    const srcShots = events.filter((e) => e.isShot === true);
    const shots = await q('shot events (all)', `SELECT s.minute, s.second, t.name AS team, p.name AS player, s.source_type_name, s.outcome, s.is_on_target, s.body_part, s.situation,
        s.is_big_chance, s.is_penalty, s.is_own_goal, s.in_box, s.x, s.y, s.goal_mouth_y, s.goal_mouth_z, s.xg, ap.name AS assist_by
      FROM shot_events s LEFT JOIN teams t ON t.id = s.team_id LEFT JOIN players p ON p.id = s.player_id LEFT JOIN players ap ON ap.id = s.assist_player_id
      WHERE s.match_id = $1 ORDER BY s.period, s.minute, s.second`, [matchId]);
    const shotTotals = teams.map((t) => ({
      team: t.name,
      sourceShotsTotal: aggregateStat('shotsTotal', t.stats?.shotsTotal).value,
      sourceShotsOnTarget: aggregateStat('shotsOnTarget', t.stats?.shotsOnTarget).value,
      sourceIsShotEvents: srcShots.filter((e) => e.teamId === t.teamId).length,
      storedShotRows: shots.filter((s) => s.team === storedName(t.teamId)).length,
      storedOnTarget: shots.filter((s) => s.team === storedName(t.teamId) && s.is_on_target).length,
      sourceShotTypes: Object.fromEntries(Object.entries(srcShots.filter((e) => e.teamId === t.teamId).reduce((a, e) => ({ ...a, [e.type.displayName]: (a[e.type.displayName] ?? 0) + 1 }), {} as Record<string, number>))),
    }));
    for (const s of shotTotals) {
      if (s.sourceIsShotEvents !== s.storedShotRows) findings.push({ area: 'shots', severity: 'error', message: `${s.team}: ${s.sourceIsShotEvents} source shot events vs ${s.storedShotRows} stored` });
      if (s.sourceShotsTotal !== null && s.sourceShotsTotal !== s.storedShotRows) findings.push({ area: 'shots', severity: 'warning', message: `${s.team}: team total shotsTotal ${s.sourceShotsTotal} vs ${s.storedShotRows} shot events` });
      if (s.sourceShotsOnTarget !== null && s.sourceShotsOnTarget !== s.storedOnTarget) findings.push({ area: 'shots', severity: 'warning', message: `${s.team}: team total shotsOnTarget ${s.sourceShotsOnTarget} vs ${s.storedOnTarget} on-target shot events` });
    }

    // 3g. substitutions & formations
    const subRows = await q('substitutions', `SELECT t.name AS team, po.name AS player_off, pn.name AS player_on, s.period, s.minute, s.expanded_minute
      FROM substitutions s JOIN teams t ON t.id = s.team_id LEFT JOIN players po ON po.id = s.player_off_id LEFT JOIN players pn ON pn.id = s.player_on_id
      WHERE s.match_id = $1 ORDER BY s.expanded_minute`, [matchId]);
    const srcSubOn = events.filter((e) => e.type?.displayName === 'SubstitutionOn').length;
    const srcSubbedIn = srcPlayers.filter((p) => (!p.isFirstEleven && p.subbedInExpandedMinute != null) || cameBack(p)).length;
    if (subRows.length !== srcSubbedIn || subRows.length !== srcSubOn) findings.push({ area: 'substitutions', severity: 'error', message: `stored ${subRows.length}, source SubstitutionOn events ${srcSubOn}, source players subbed in ${srcSubbedIn}` });
    const formRows = await q('formations', `SELECT t.name AS team, f.seq, f.formation_name, f.period, f.start_minute_expanded, f.end_minute_expanded
      FROM match_formations f JOIN teams t ON t.id = f.team_id WHERE f.match_id = $1 ORDER BY t.name, f.seq`, [matchId]);
    const srcForms = teams.reduce((n, t) => n + (t.formations?.length ?? 0), 0);
    if (formRows.length !== srcForms) findings.push({ area: 'formations', severity: 'error', message: `source ${srcForms} formation periods, stored ${formRows.length}` });

    // 3h. source field inventory: what the source has, and where (if anywhere) it is stored
    const STORED_AT: Record<string, string> = {
      playerIdNameDictionary: 'players.name (per lineup player)', periodMinuteLimits: 'raw only', timeStamp: 'raw only', attendance: 'matches.attendance',
      venueName: 'matches.venue_name', referee: 'referees', weatherCode: 'matches.weather_code', elapsed: 'matches.elapsed', startTime: 'matches.source_start_time + kickoff_at',
      startDate: 'raw only (startTime used)', score: 'matches.home/away_score', htScore: 'matches.ht_*', ftScore: 'matches.home/away_score', etScore: 'matches.et_*',
      pkScore: 'matches.pk_*', statusCode: 'matches.source_status_code', periodCode: 'raw only', home: 'teams / team_match_stats / lineups', away: 'teams / team_match_stats / lineups',
      maxMinute: 'matches.max_minute', minuteExpanded: 'raw only', maxPeriod: 'raw only', expandedMinutes: 'raw only', expandedMaxMinute: 'used for minutes played',
      periodEndMinutes: 'raw only', commonEvents: 'raw only', events: 'match_events', timeoutInSeconds: 'raw only (page refresh setting)',
    };
    const TEAM_AT: Record<string, string> = {
      teamId: 'teams.source_id', formations: 'match_formations', stats: 'team_match_stats', incidentEvents: 'subset of events (match_events)', shotZones: 'raw only',
      name: 'teams.name', countryName: 'teams.country', players: 'players / match_lineups / player_match_stats', managerName: 'matches.*_manager',
      scores: 'matches scores', field: 'raw only (home/away flag)', averageAge: 'matches.*_average_age',
    };
    const PLAYER_AT: Record<string, string> = {
      playerId: 'players.source_id', shirtNo: 'match_lineups.shirt_no', name: 'players.name', position: 'match_lineups.position', height: 'match_lineups.height_cm',
      weight: 'match_lineups.weight_kg', age: 'match_lineups.age', isFirstEleven: 'match_lineups.is_starter', isManOfTheMatch: 'match_lineups.is_man_of_match',
      field: 'match_lineups.source_attributes', stats: 'player_match_stats', subbedInPlayerId: 'match_lineups.source_attributes', subbedOutPeriod: 'match_lineups.source_attributes',
      subbedOutExpandedMinute: 'match_lineups.subbed_out_minute', subbedInPeriod: 'substitutions.period', subbedInExpandedMinute: 'match_lineups.subbed_in_minute',
      subbedOutPlayerId: 'substitutions.player_off_id', teamId: 'match_lineups.team_id',
    };
    const keysOf = (objs: unknown[]) => [...new Set(objs.flatMap((o) => (o && typeof o === 'object' ? Object.keys(o) : [])))].sort();
    const inventory = {
      matchCentreData: keysOf([mc]).map((k) => ({ key: k, storedAt: STORED_AT[k] ?? 'raw only (not mapped)' })),
      team: keysOf(teams).map((k) => ({ key: k, storedAt: TEAM_AT[k] ?? 'raw only (not mapped)' })),
      player: keysOf(srcPlayers.map(({ team: _t, ...p }) => p)).map((k) => ({ key: k, storedAt: PLAYER_AT[k] ?? 'match_lineups.source_attributes' })),
      event: keysOf(events),
      teamStatKeys: keysOf(teams.map((t) => t.stats)),
      playerStatKeys: keysOf(srcPlayers.map((p) => p.stats)),
      qualifierTypes: [...events.flatMap((e) => (e.qualifiers ?? []).map((x) => x.type?.displayName)).reduce((a, k) => a.set(k, (a.get(k) ?? 0) + 1), new Map<unknown, number>())]
        .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}:${n}`),
      xgPresent: events.some((e) => (e.qualifiers ?? []).some((x) => /xg|expectedgoal/i.test(x.type?.displayName ?? '')) || 'xG' in e || 'expectedGoals' in e),
    };

    const checks = await q('data_audit rows (what the Data Quality page shows)', `SELECT check_key, status, severity, message FROM data_audit WHERE match_id = $1 ORDER BY check_key`, [matchId]);
    if (own) await client.query('ROLLBACK');

    const errors = findings.filter((f) => f.severity === 'error').length;
    return {
      sourceMatchId, matchId, rawId: raw.id, auditedAt: new Date().toISOString(),
      verdict: errors ? 'FAIL' : 'PASS', errors, warnings: findings.filter((f) => f.severity === 'warning').length,
      counts,
      source: {
        events: events.length, isShotEvents: srcShots.length, players: srcPlayers.length, playersWithStats: playersWithSourceStats.length,
        teamStatKeys: teams.map((t) => Object.keys(t.stats ?? {}).length), playerStatPairs: srcPairs, formations: srcForms, substitutionOnEvents: srcSubOn,
      },
      stored: { events: evRows.length, playerStatPairsFromSource: storedPairs, derivedPlayerStatRows: derivedPlayerRows },
      header, teamStats, lineupDiffs, eventSummary: evSummary, eventTypes: evTypes, shotTotals, shots, substitutions: subRows, formations: formRows,
      nulls, foreignKeys: fk.length, inventory, dataQualityChecks: checks, findings, sql,
    };
  } catch (e) {
    if (own) await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    if (own) (client as PoolClient).release();
  }
}
