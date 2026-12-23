// Data-quality checks run against what was actually STORED (not what we meant to store).
// Each check ends in one of: collected | unavailable (source has no such data) | failed | not_processed.
import type { PoolClient } from 'pg';
import type { NormalizedMatch } from './whoscored/normalize.ts';
import { auditMatch } from './audit.ts';

export interface Check {
  check_key: string; entity: string; status: 'collected' | 'unavailable' | 'failed' | 'not_processed';
  severity: 'info' | 'warning' | 'error'; message: string; details?: unknown;
}

const q1 = async (c: PoolClient, sql: string, p: unknown[]) => (await c.query(sql, p)).rows[0];

export async function validateMatch(client: PoolClient, matchId: number, n: NormalizedMatch, jobId: number | null) {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  const m = await q1(client, `SELECT m.*, (SELECT count(*) FROM raw_match_data r WHERE r.source_match_id = m.source_id)::int AS raw_versions,
      c.name AS competition_name, s.name AS season_name, rf.name AS referee_name
    FROM matches m LEFT JOIN competitions c ON c.id=m.competition_id LEFT JOIN seasons s ON s.id=m.season_id LEFT JOIN referees rf ON rf.id=m.referee_id WHERE m.id = $1`, [matchId]);
  const shown: Record<string, unknown> = { competition_id: m.competition_name, season_id: m.season_name, referee_id: m.referee_name,
    home_manager: [m.home_manager, m.away_manager].filter(Boolean).join(' / ') };

  // Raw preservation
  add(m.raw_versions > 0
    ? { check_key: 'raw_payload', entity: 'raw', status: 'collected', severity: 'info', message: `${m.raw_versions} raw payload version(s) preserved` }
    : { check_key: 'raw_payload', entity: 'raw', status: 'failed', severity: 'error', message: 'No raw payload stored' });

  // Match metadata
  const missingMeta = ['home_team_id', 'away_team_id', 'kickoff_at'].filter((k) => m[k] === null);
  add(missingMeta.length
    ? { check_key: 'match_metadata', entity: 'match', status: 'failed', severity: 'error', message: `Missing: ${missingMeta.join(', ')}` }
    : { check_key: 'match_metadata', entity: 'match', status: 'collected', severity: 'info', message: 'Teams and kickoff stored' });
  if (m.status === 'finished') {
    add(m.home_score === null || m.away_score === null
      ? { check_key: 'score', entity: 'match', status: 'failed', severity: 'error', message: 'Finished match without a final score' }
      : { check_key: 'score', entity: 'match', status: 'collected', severity: 'info', message: `Final score ${m.home_score}-${m.away_score}` });
    add(n.match.htHome === null
      ? { check_key: 'ht_score', entity: 'match', status: 'unavailable', severity: 'info', message: 'Half-time score not in source' }
      : m.ht_home_score === n.match.htHome && m.ht_away_score === n.match.htAway
        ? { check_key: 'ht_score', entity: 'match', status: 'collected', severity: 'info', message: `HT ${m.ht_home_score}-${m.ht_away_score}` }
        : { check_key: 'ht_score', entity: 'match', status: 'failed', severity: 'error', message: `Source HT ${n.match.htHome}-${n.match.htAway}, stored ${m.ht_home_score}-${m.ht_away_score}` });
  } else {
    add({ check_key: 'score', entity: 'match', status: 'not_processed', severity: 'info', message: `Match status is '${m.status}' — post-match data not expected yet` });
  }
  // 'unavailable' only when the SOURCE lacks the value; source has it but nothing stored = 'failed'.
  const inSource: Record<string, boolean> = {
    competition: n.competition.name !== null || n.competition.sourceId !== null, season: n.season.name !== null,
    referee: n.match.referee !== null, venue: n.match.venue !== null, attendance: n.match.attendance !== null,
    managers: n.home.manager !== null || n.away.manager !== null,
  };
  for (const [key, col, label] of [['competition', 'competition_id', 'Competition'], ['season', 'season_id', 'Season'],
    ['referee', 'referee_id', 'Referee'], ['venue', 'venue_name', 'Venue'], ['attendance', 'attendance', 'Attendance'], ['managers', 'home_manager', 'Managers']] as const) {
    add(!inSource[key]
      ? { check_key: key, entity: 'match', status: 'unavailable', severity: key === 'competition' || key === 'season' ? 'warning' : 'info', message: `${label} not provided by the source capture` }
      : m[col] === null
        ? { check_key: key, entity: 'match', status: 'failed', severity: 'error', message: `${label} is in the source but was not stored` }
        : { check_key: key, entity: 'match', status: 'collected', severity: 'info', message: `${label}: ${shown[col] ?? m[col]}` });
  }

  // Round: WhoScored has no round number; it is derived from the captured season calendar or left NULL with a reason.
  const roundWhy: Record<string, string> = {
    calendar_not_captured: 'season calendar not captured yet', calendar_incomplete: 'season calendar incomplete (months missing)',
    postponed_or_cancelled: 'match postponed or cancelled in the calendar', ordinal_mismatch: "the two teams' match ordinals differ (rescheduled match)",
    round_conflict: 'the calendar round is inconsistent around this match (rescheduled matches)', out_of_round_window: 'the match was played away from its round dates (rescheduled)',
  };
  add(m.round !== null
    ? { check_key: 'round', entity: 'match', status: 'collected', severity: 'info', message: `Round ${m.round} (${m.round_reason === 'derived' ? 'derived from the WhoScored season calendar' : m.round_reason})` }
    : { check_key: 'round', entity: 'match', status: 'unavailable', severity: 'info', message: `Round undetermined: ${roundWhy[m.round_reason] ?? m.round_reason ?? 'unknown'} (stored NULL, not guessed)` });

  // Team stats
  // Source keys = every key the source sent (ratio stats keep the source key but are recomputed, see normalize.ts).
  const ts = await client.query(`SELECT team_id, count(*) FILTER (WHERE stat_key NOT LIKE 'derived:%')::int AS src, count(*)::int AS total FROM team_match_stats WHERE match_id=$1 GROUP BY team_id`, [matchId]);
  const srcHome = n.home.stats.filter((s) => !s.key.startsWith('derived:')).length;
  const srcAway = n.away.stats.filter((s) => !s.key.startsWith('derived:')).length;
  if (srcHome + srcAway === 0) add({ check_key: 'team_stats', entity: 'team_match_stats', status: 'unavailable', severity: 'warning', message: 'Source payload contains no team statistics' });
  else {
    const stored = ts.rows.reduce((s, r) => s + r.src, 0);
    add(stored === srcHome + srcAway && ts.rows.length === 2
      ? { check_key: 'team_stats', entity: 'team_match_stats', status: 'collected', severity: 'info', message: `${srcHome} home / ${srcAway} away source stats stored` }
      : { check_key: 'team_stats', entity: 'team_match_stats', status: 'failed', severity: 'error', message: `Expected ${srcHome + srcAway} source team stats, stored ${stored}` });
  }

  // Lineups
  const lu = await client.query(`SELECT team_id, count(*) FILTER (WHERE is_starter)::int AS starters, count(*) FILTER (WHERE NOT is_starter)::int AS bench,
      count(*) FILTER (WHERE played AND NOT is_starter)::int AS subs_used FROM match_lineups WHERE match_id=$1 GROUP BY team_id`, [matchId]);
  if (!n.lineups.length) add({ check_key: 'lineups', entity: 'match_lineups', status: 'unavailable', severity: 'warning', message: 'Source payload has no player lists' });
  else {
    const bad = lu.rows.filter((r) => r.starters !== 11);
    add(lu.rows.length === 2 && !bad.length
      ? { check_key: 'lineups', entity: 'match_lineups', status: 'collected', severity: 'info', message: `Starting XI stored for both teams (${lu.rows.map((r) => `${r.starters}+${r.bench} bench`).join(' / ')})`, details: lu.rows }
      : { check_key: 'lineups', entity: 'match_lineups', status: 'failed', severity: 'error', message: `Unexpected starter counts`, details: lu.rows });
    const benchTotal = lu.rows.reduce((s, r) => s + r.bench, 0);
    const srcBench = n.lineups.filter((l) => !l.isStarter).length;
    const totalStored = lu.rows.reduce((s, r) => s + r.starters + r.bench, 0);
    add(totalStored !== n.lineups.length
      ? { check_key: 'bench', entity: 'match_lineups', status: 'failed', severity: 'error', message: `Source lists ${n.lineups.length} players, ${totalStored} lineup rows stored` }
      : srcBench === 0
        ? { check_key: 'bench', entity: 'match_lineups', status: 'unavailable', severity: 'info', message: 'Source lists no substitutes' }
        : { check_key: 'bench', entity: 'match_lineups', status: 'collected', severity: 'info', message: `${benchTotal} substitute players listed (${lu.rows.reduce((s, r) => s + r.subs_used, 0)} came on)` });
  }

  // Formations
  const fm = await q1(client, 'SELECT count(*)::int AS n FROM match_formations WHERE match_id=$1', [matchId]);
  add(!n.formations.length
    ? { check_key: 'formations', entity: 'match_formations', status: 'unavailable', severity: 'info', message: 'Source has no formation data' }
    : fm.n === n.formations.length
      ? { check_key: 'formations', entity: 'match_formations', status: 'collected', severity: 'info', message: `${fm.n} formation period(s)` }
      : { check_key: 'formations', entity: 'match_formations', status: 'failed', severity: 'error', message: `Source has ${n.formations.length} formation periods, stored ${fm.n}` });

  // Player stats: every player who played must have stats; bench-only players must have none.
  const ps = await q1(client, `SELECT
      count(*) FILTER (WHERE l.played AND NOT EXISTS (SELECT 1 FROM player_match_stats s WHERE s.match_id=l.match_id AND s.player_id=l.player_id AND s.provenance='source'))::int AS played_without,
      count(*) FILTER (WHERE l.played)::int AS played,
      (SELECT count(*) FROM player_match_stats s WHERE s.match_id=$1 AND s.provenance='source')::int AS stat_rows
    FROM match_lineups l WHERE l.match_id=$1`, [matchId]);
  if (!n.lineups.length) add({ check_key: 'player_stats', entity: 'player_match_stats', status: 'unavailable', severity: 'warning', message: 'No players in source' });
  else {
    const srcPairs = n.lineups.reduce((s, l) => s + l.stats.filter((x) => !x.key.startsWith('derived:')).length, 0);
    const storedPairs = (await q1(client, `SELECT count(*)::int AS n FROM player_match_stats WHERE match_id=$1 AND stat_key NOT LIKE 'derived:%'`, [matchId])).n;
    add(storedPairs !== srcPairs
      ? { check_key: 'player_stats', entity: 'player_match_stats', status: 'failed', severity: 'error', message: `Source has ${srcPairs} player stat values, stored ${storedPairs}` }
      : ps.played_without === 0
        ? { check_key: 'player_stats', entity: 'player_match_stats', status: 'collected', severity: 'info', message: `${storedPairs} source stat values for ${ps.played} players who played` }
        : { check_key: 'player_stats', entity: 'player_match_stats', status: 'failed', severity: 'warning', message: `${ps.played_without} of ${ps.played} players who played have no source statistics` });
  }

  // Events
  const ev = await q1(client, `SELECT count(*)::int AS n, count(DISTINCT (source_event_id, team_id, team_event_id))::int AS d FROM match_events WHERE match_id=$1`, [matchId]);
  if (!n.events.length) add({ check_key: 'events', entity: 'match_events', status: m.status === 'finished' ? 'unavailable' : 'not_processed', severity: 'warning', message: 'Source payload has no events' });
  else add(ev.n === n.events.length
    ? { check_key: 'events', entity: 'match_events', status: 'collected', severity: 'info', message: `${ev.n} events stored` }
    : { check_key: 'events', entity: 'match_events', status: 'failed', severity: 'error', message: `Source had ${n.events.length} events, stored ${ev.n}` });
  add(ev.n === ev.d
    ? { check_key: 'duplicates', entity: 'match_events', status: 'collected', severity: 'info', message: 'No duplicate events' }
    : { check_key: 'duplicates', entity: 'match_events', status: 'failed', severity: 'error', message: `${ev.n - ev.d} duplicate events` });

  // Shots + consistency with source team totals
  const sh = await client.query(`SELECT team_id, count(*)::int AS shots, count(*) FILTER (WHERE outcome='goal' AND NOT is_own_goal)::int AS goals,
      count(*) FILTER (WHERE is_on_target)::int AS on_target, count(*) FILTER (WHERE xg IS NOT NULL)::int AS with_xg
      FROM shot_events WHERE match_id=$1 AND NOT is_own_goal GROUP BY team_id`, [matchId]);
  if (!n.events.length) add({ check_key: 'shots', entity: 'shot_events', status: 'unavailable', severity: 'info', message: 'No events, so no shot detail' });
  else {
    const totalShots = (await q1(client, 'SELECT count(*)::int AS n FROM shot_events WHERE match_id=$1', [matchId])).n;
    add(totalShots !== n.shots.length
      ? { check_key: 'shots', entity: 'shot_events', status: 'failed', severity: 'error', message: `Source has ${n.shots.length} shot events, stored ${totalShots}` }
      : { check_key: 'shots', entity: 'shot_events', status: totalShots ? 'collected' : 'unavailable', severity: 'info', message: totalShots ? `${totalShots} shot events with coordinates/qualifiers` : 'No shots in the source' });
    const mismatches: string[] = [];
    for (const side of [n.home, n.away]) {
      const teamRow = (await q1(client, 'SELECT id FROM teams WHERE source_id=$1 AND source=$2', [side.sourceId, 'whoscored']));
      const r = sh.rows.find((x) => x.team_id === teamRow.id) ?? { shots: 0, on_target: 0 };
      const srcShots = side.stats.find((s) => s.key === 'shotsTotal')?.value;
      const srcOn = side.stats.find((s) => s.key === 'shotsOnTarget')?.value;
      if (srcShots != null && srcShots !== r.shots) mismatches.push(`${side.name}: shotsTotal ${srcShots} vs ${r.shots} shot events`);
      if (srcOn != null && srcOn !== r.on_target) mismatches.push(`${side.name}: shotsOnTarget ${srcOn} vs ${r.on_target} on-target events`);
    }
    add(mismatches.length
      ? { check_key: 'shots_consistency', entity: 'shot_events', status: 'failed', severity: 'warning', message: mismatches.join('; ') }
      : { check_key: 'shots_consistency', entity: 'shot_events', status: 'collected', severity: 'info', message: 'Shot events match source team shot totals' });
    const xg = sh.rows.reduce((s, r) => s + r.with_xg, 0);
    add(xg
      ? { check_key: 'xg', entity: 'shot_events', status: 'collected', severity: 'info', message: `${xg} shots carry source xG` }
      : { check_key: 'xg', entity: 'shot_events', status: 'unavailable', severity: 'info', message: 'Source payload provides no expected-goals (xG) values; none are estimated' });

    // Goals from events vs score
    if (m.home_score !== null) {
      const g = await client.query(`SELECT team_id, value FROM team_match_stats WHERE match_id=$1 AND stat_key='derived:goals'`, [matchId]);
      const gh = g.rows.find((r) => r.team_id === m.home_team_id)?.value;
      const ga = g.rows.find((r) => r.team_id === m.away_team_id)?.value;
      add(gh === m.home_score && ga === m.away_score
        ? { check_key: 'goals_consistency', entity: 'match_events', status: 'collected', severity: 'info', message: `Goal events (${gh}-${ga}) match the final score` }
        : { check_key: 'goals_consistency', entity: 'match_events', status: 'failed', severity: 'warning', message: `Goal events ${gh}-${ga} vs score ${m.home_score}-${m.away_score} (extra time / penalties or data gap)` });
    }
  }

  // Substitutions
  const subs = await q1(client, 'SELECT count(*)::int AS n FROM substitutions WHERE match_id=$1', [matchId]);
  const subsUsed = n.lineups.filter((l) => l.played && (!l.isStarter || (l.subbedInMinute !== null && l.subbedOutMinute !== null && l.subbedInMinute >= l.subbedOutMinute))).length;
  add(subs.n === subsUsed && subs.n === n.substitutions.length
    ? { check_key: 'substitutions', entity: 'substitutions', status: subsUsed ? 'collected' : 'unavailable', severity: 'info', message: `${subs.n} substitutions` }
    : { check_key: 'substitutions', entity: 'substitutions', status: 'failed', severity: 'warning', message: `${subsUsed} substitutes came on but ${subs.n} substitution rows stored` });

  for (const note of n.notes) if (!checks.some((c) => note.startsWith(c.check_key))) {
    add({ check_key: `note:${note.split(':')[0]}`, entity: 'source', status: 'unavailable', severity: 'info', message: note });
  }

  // Field-by-field comparison of every stored record with the raw source payload (see audit.ts).
  const audit = await auditMatch(client, n.sourceMatchId, { inTransaction: true });
  const auditErrors = audit.findings.filter((f) => f.severity === 'error');
  add(auditErrors.length
    ? { check_key: 'source_fidelity', entity: 'all', status: 'failed', severity: 'error', message: `${auditErrors.length} differences between the stored data and the raw source`, details: auditErrors }
    : { check_key: 'source_fidelity', entity: 'all', status: 'collected', severity: 'info',
      message: `Every stored value matches the raw source: ${audit.source.events} events, ${audit.source.players} players, ${audit.source.playerStatPairs} player stat values, ${audit.source.teamStatKeys.join('+')} team stats, ${audit.source.isShotEvents} shots`,
      details: audit.findings.length ? audit.findings : undefined });

  // Persist (latest run replaces previous results for this match)
  await client.query('DELETE FROM data_audit WHERE match_id=$1', [matchId]);
  for (const c of checks) {
    await client.query(`INSERT INTO data_audit (match_id, job_id, check_key, entity, status, severity, message, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [matchId, jobId, c.check_key, c.entity, c.status, c.severity, c.message, c.details === undefined ? null : JSON.stringify(c.details)]);
  }
  const collected = checks.filter((c) => c.status === 'collected').length;
  const failed = checks.filter((c) => c.status === 'failed');
  const completeness = collected + failed.length ? Math.round((collected / (collected + failed.length)) * 10000) / 100 : null;
  const importStatus = failed.some((c) => c.severity === 'error') ? 'failed' : failed.length ? 'partial' : 'imported';
  await client.query('UPDATE matches SET completeness=$2, import_status=$3 WHERE id=$1', [matchId, completeness, importStatus]);
  return { checks, completeness, importStatus };
}
