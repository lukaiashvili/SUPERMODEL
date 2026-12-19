// Read-only API. All SQL is parameterised; user input never reaches SQL text except through
// whitelisted identifiers.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool } from '@fa/db';
import { matchListQuery, statsQuery, statLabel } from '@fa/shared';
import { MODELS, loadMatchupModel, moments, predictMatchup, walkForward, probOver } from '@fa/analytics';

const idParam = z.object({ id: z.coerce.number().int().positive() });

const MATCH_SELECT = `
  SELECT m.id, m.source_id, m.source_url, m.kickoff_at, m.round, m.status, m.home_score, m.away_score, m.ht_home_score, m.ht_away_score,
         m.import_status, m.completeness, m.last_imported_at,
         c.id AS competition_id, c.name AS competition, s.id AS season_id, s.name AS season,
         ht.id AS home_team_id, ht.name AS home_team, at.id AS away_team_id, at.name AS away_team
  FROM matches m
  LEFT JOIN competitions c ON c.id = m.competition_id
  LEFT JOIN seasons s ON s.id = m.season_id
  LEFT JOIN teams ht ON ht.id = m.home_team_id
  LEFT JOIN teams at ON at.id = m.away_team_id`;

export async function publicRoutes(app: FastifyInstance) {
  const db = getPool();

  // ---------------------------------------------------------------- dashboard
  app.get('/dashboard', async () => {
    const totals = (await db.query(`SELECT
        (SELECT count(*) FROM matches WHERE import_status IN ('imported','partial'))::int AS imported_matches,
        (SELECT count(*) FROM matches)::int AS known_matches,
        (SELECT count(*) FROM teams)::int AS teams,
        (SELECT count(*) FROM players)::int AS players,
        (SELECT count(*) FROM match_lineups WHERE played)::int AS player_performances,
        (SELECT count(*) FROM player_match_stats)::int AS player_stat_values,
        (SELECT count(*) FROM match_events)::int AS events,
        (SELECT count(*) FROM shot_events)::int AS shots,
        (SELECT count(*) FROM matches WHERE import_status='failed')::int AS failed_matches,
        (SELECT count(*) FROM data_import_jobs WHERE status='failed')::int AS failed_jobs,
        (SELECT count(*) FROM data_import_jobs WHERE status IN ('queued','running'))::int AS active_jobs,
        (SELECT max(finished_at) FROM data_import_jobs WHERE status IN ('succeeded','partial')) AS last_successful_import,
        (SELECT round(avg(completeness),2) FROM matches WHERE completeness IS NOT NULL) AS avg_completeness`)).rows[0];
    const seasons = (await db.query(`SELECT s.id, s.name, c.name AS competition, s.expected_matches,
        count(m.id)::int AS known, count(m.id) FILTER (WHERE m.import_status='imported')::int AS imported,
        count(m.id) FILTER (WHERE m.import_status='partial')::int AS partial, count(m.id) FILTER (WHERE m.import_status='failed')::int AS failed,
        count(m.id) FILTER (WHERE m.import_status='pending')::int AS pending
      FROM seasons s JOIN competitions c ON c.id=s.competition_id LEFT JOIN matches m ON m.season_id=s.id GROUP BY s.id, c.name ORDER BY s.name DESC`)).rows;
    const recent = (await db.query(`${MATCH_SELECT} WHERE m.import_status <> 'pending' ORDER BY m.kickoff_at DESC NULLS LAST LIMIT 8`)).rows;
    const upcoming = (await db.query(`${MATCH_SELECT} WHERE m.kickoff_at > now() AND m.status IS DISTINCT FROM 'finished' ORDER BY m.kickoff_at LIMIT 8`)).rows;
    const auditSummary = (await db.query(`SELECT status, count(*)::int AS n FROM data_audit GROUP BY status`)).rows;
    return { totals, seasons, recent, upcoming, auditSummary };
  });

  // ---------------------------------------------------------------- filter options
  app.get('/filters', async () => {
    const [competitions, seasons, teams, rounds] = await Promise.all([
      db.query('SELECT id, name, country FROM competitions ORDER BY name'),
      db.query('SELECT s.id, s.name, s.competition_id FROM seasons s ORDER BY s.name DESC'),
      db.query('SELECT id, name FROM teams ORDER BY name'),
      db.query(`SELECT DISTINCT round FROM matches WHERE round IS NOT NULL ORDER BY round`),
    ]);
    return { competitions: competitions.rows, seasons: seasons.rows, teams: teams.rows, rounds: rounds.rows.map((r) => r.round) };
  });

  // ---------------------------------------------------------------- matches
  app.get('/matches', async (req) => {
    const q = matchListQuery.parse(req.query);
    const where: string[] = [];
    const p: unknown[] = [];
    const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace('?', `$${p.length}`)); };
    if (q.competitionId) add('m.competition_id = ?', q.competitionId);
    if (q.seasonId) add('m.season_id = ?', q.seasonId);
    if (q.round) add('m.round = ?', q.round);
    if (q.homeTeamId) add('m.home_team_id = ?', q.homeTeamId);
    if (q.awayTeamId) add('m.away_team_id = ?', q.awayTeamId);
    if (q.teamId) { p.push(q.teamId); where.push(`(m.home_team_id = $${p.length} OR m.away_team_id = $${p.length})`); }
    if (q.status) add('m.status = ?', q.status);
    if (q.importStatus) add('m.import_status = ?', q.importStatus);
    if (q.dateFrom) add('m.kickoff_at >= ?::date', q.dateFrom);
    if (q.dateTo) add(`m.kickoff_at < (?::date + 1)`, q.dateTo);
    if (q.q) {
      p.push(`%${q.q}%`);
      const like = `$${p.length}`;
      p.push(q.q);
      where.push(`(ht.name ILIKE ${like} OR at.name ILIKE ${like} OR m.source_id::text = $${p.length})`);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await db.query(`SELECT count(*)::int AS n FROM matches m LEFT JOIN teams ht ON ht.id=m.home_team_id LEFT JOIN teams at ON at.id=m.away_team_id ${w}`, p)).rows[0].n;
    p.push(q.pageSize, (q.page - 1) * q.pageSize);
    const rows = (await db.query(`${MATCH_SELECT} ${w} ORDER BY m.kickoff_at ${q.sort === 'kickoff_asc' ? 'ASC' : 'DESC'} NULLS LAST, m.id DESC LIMIT $${p.length - 1} OFFSET $${p.length}`, p)).rows;
    return { page: q.page, pageSize: q.pageSize, total, rows };
  });

  app.get('/matches/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const match = (await db.query(`SELECT m.*, c.name AS competition, c.country, s.name AS season, ht.name AS home_team, ht.source_id AS home_team_source_id,
        at.name AS away_team, at.source_id AS away_team_source_id, r.name AS referee, r.source_id AS referee_source_id
      FROM matches m LEFT JOIN competitions c ON c.id=m.competition_id LEFT JOIN seasons s ON s.id=m.season_id
      LEFT JOIN teams ht ON ht.id=m.home_team_id LEFT JOIN teams at ON at.id=m.away_team_id LEFT JOIN referees r ON r.id=m.referee_id WHERE m.id=$1`, [id])).rows[0];
    if (!match) return reply.status(404).send({ error: 'Match not found' });

    const ts = (await db.query(`SELECT t.team_id, t.stat_key, t.value, t.provenance FROM team_match_stats t WHERE t.match_id=$1`, [id])).rows;
    const keys = [...new Set(ts.map((r) => r.stat_key))];
    const teamStats = keys.map((k) => ({
      key: k, label: statLabel(k), provenance: ts.find((r) => r.stat_key === k)!.provenance,
      home: ts.find((r) => r.stat_key === k && r.team_id === match.home_team_id)?.value ?? null,
      away: ts.find((r) => r.stat_key === k && r.team_id === match.away_team_id)?.value ?? null,
    })).sort((a, b) => (a.provenance === b.provenance ? a.label.localeCompare(b.label) : a.provenance === 'source' ? -1 : 1));

    const lineups = (await db.query(`SELECT l.*, p.name, p.source_id AS player_source_id FROM match_lineups l JOIN players p ON p.id=l.player_id
      WHERE l.match_id=$1 ORDER BY l.is_starter DESC, l.formation_slot NULLS LAST, l.shirt_no`, [id])).rows;
    const pstats = (await db.query(`SELECT player_id, stat_key, value FROM player_match_stats WHERE match_id=$1`, [id])).rows;
    const statsByPlayer = new Map<number, Record<string, number | null>>();
    for (const r of pstats) {
      const o = statsByPlayer.get(r.player_id) ?? {};
      o[r.stat_key] = r.value;
      statsByPlayer.set(r.player_id, o);
    }
    const playerStatKeys = [...new Set(pstats.map((r) => r.stat_key))].sort();
    const formations = (await db.query(`SELECT * FROM match_formations WHERE match_id=$1 ORDER BY team_id, seq`, [id])).rows;
    const events = (await db.query(`SELECT e.id, e.source_event_id, e.team_id, e.player_id, p.name AS player, rp.name AS related_player, e.period, e.period_name,
        e.minute, e.second, e.expanded_minute, e.type_name, e.outcome, e.x, e.y, e.end_x, e.end_y, e.is_shot, e.is_goal, e.is_own_goal, e.card_type, e.qualifiers
      FROM match_events e LEFT JOIN players p ON p.id=e.player_id LEFT JOIN players rp ON rp.id=e.related_player_id
      WHERE e.match_id=$1 ORDER BY CASE e.period WHEN 16 THEN 0 WHEN 14 THEN 99 ELSE e.period END, e.minute, e.second, e.source_event_id`, [id])).rows; // source period codes: 16 = PreMatch, 14 = PostGame
    const shots = (await db.query(`SELECT s.*, p.name AS player, ap.name AS assist_player, e.source_event_id FROM shot_events s
      JOIN match_events e ON e.id=s.event_id LEFT JOIN players p ON p.id=s.player_id LEFT JOIN players ap ON ap.id=s.assist_player_id
      WHERE s.match_id=$1 ORDER BY s.period, s.minute, s.second`, [id])).rows;
    const substitutions = (await db.query(`SELECT s.*, po.name AS player_off, pn.name AS player_on FROM substitutions s
      LEFT JOIN players po ON po.id=s.player_off_id LEFT JOIN players pn ON pn.id=s.player_on_id WHERE s.match_id=$1 ORDER BY s.expanded_minute`, [id])).rows;
    const audit = (await db.query(`SELECT check_key, entity, status, severity, message, details, checked_at FROM data_audit WHERE match_id=$1 ORDER BY
      CASE status WHEN 'failed' THEN 0 WHEN 'not_processed' THEN 1 WHEN 'unavailable' THEN 2 ELSE 3 END, check_key`, [id])).rows;
    const raw = (await db.query(`SELECT id, capture_method, captured_at, payload_bytes, payload_sha256, source_url FROM raw_match_data
      WHERE source='whoscored' AND source_match_id=$1 ORDER BY captured_at DESC`, [match.source_id])).rows;

    return {
      match, teamStats, formations, substitutions, audit, raw, playerStatKeys: playerStatKeys.map((k) => ({ key: k, label: statLabel(k) })),
      lineups: lineups.map((l) => ({ ...l, stats: statsByPlayer.get(l.player_id) ?? {} })),
      events, shots,
    };
  });

  // ---------------------------------------------------------------- teams
  app.get('/teams', async () => {
    const rows = (await db.query(`SELECT t.id, t.name, t.source_id, count(v.match_id)::int AS played,
        count(*) FILTER (WHERE v.goals_for > v.goals_against)::int AS won, count(*) FILTER (WHERE v.goals_for = v.goals_against)::int AS drawn,
        count(*) FILTER (WHERE v.goals_for < v.goals_against)::int AS lost, sum(v.goals_for)::int AS gf, sum(v.goals_against)::int AS ga,
        round(avg(v.shots),2) AS shots_avg, round(avg(v.corners),2) AS corners_avg, round(avg(v.possession),1) AS possession_avg
      FROM teams t LEFT JOIN v_team_match_core v ON v.team_id=t.id GROUP BY t.id ORDER BY t.name`)).rows;
    return { rows };
  });

  app.get('/teams/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = z.object({ seasonId: z.coerce.number().int().optional() }).parse(req.query);
    const team = (await db.query('SELECT * FROM teams WHERE id=$1', [id])).rows[0];
    if (!team) return reply.status(404).send({ error: 'Team not found' });
    const p: unknown[] = [id];
    const seasonFilter = q.seasonId ? (p.push(q.seasonId), `AND m.season_id=$2`) : '';
    // Averages for every stat, for and against, split by venue.
    const splits = (await db.query(`
      SELECT s.stat_key, (s.team_id = m.home_team_id) AS is_home, (s.team_id = $1) AS is_for,
             count(*)::int AS n, round(avg(s.value),3) AS avg, sum(s.value) AS total, min(s.value) AS min, max(s.value) AS max
      FROM team_match_stats s JOIN matches m ON m.id=s.match_id
      WHERE (m.home_team_id=$1 OR m.away_team_id=$1) ${seasonFilter}
      GROUP BY s.stat_key, (s.team_id = m.home_team_id), (s.team_id=$1)`, p)).rows;
    const byKey = new Map<string, Record<string, unknown>>();
    for (const r of splits) {
      // is_home here refers to the row's team; convert to the perspective of the requested team
      const teamIsHome = r.is_for ? r.is_home : !r.is_home;
      const o: Record<string, unknown> = byKey.get(r.stat_key) ?? { key: r.stat_key, label: statLabel(r.stat_key) };
      const side = r.is_for ? 'for' : 'against';
      const venue = teamIsHome ? 'home' : 'away';
      o[`${side}_${venue}`] = { n: r.n, avg: r.avg, total: r.total, min: r.min, max: r.max };
      byKey.set(r.stat_key, o);
    }
    const history = (await db.query(`${MATCH_SELECT} WHERE (m.home_team_id=$1 OR m.away_team_id=$1) ${seasonFilter.replace('m.season_id', 'm.season_id')} ORDER BY m.kickoff_at DESC NULLS LAST`, p)).rows;
    const form = history.filter((h) => h.home_score !== null).slice(0, 5).map((h) => {
      const gf = h.home_team_id === id ? h.home_score : h.away_score;
      const ga = h.home_team_id === id ? h.away_score : h.home_score;
      return { matchId: h.id, result: gf > ga ? 'W' : gf < ga ? 'L' : 'D', score: `${gf}-${ga}` };
    });
    const squad = (await db.query(`SELECT p.id, p.name, count(*) FILTER (WHERE l.played)::int AS apps, count(*) FILTER (WHERE l.is_starter)::int AS starts,
        sum(l.minutes_played) FILTER (WHERE l.played)::int AS minutes, mode() WITHIN GROUP (ORDER BY l.position) FILTER (WHERE l.is_starter) AS position
      FROM match_lineups l JOIN players p ON p.id=l.player_id JOIN matches m ON m.id=l.match_id WHERE l.team_id=$1 ${seasonFilter}
      GROUP BY p.id ORDER BY minutes DESC NULLS LAST, p.name`, p)).rows;
    return { team, stats: [...byKey.values()].sort((a, b) => String(a.label).localeCompare(String(b.label))), history, form, squad };
  });

  // ---------------------------------------------------------------- players
  app.get('/players', async (req) => {
    const q = z.object({ q: z.string().max(60).optional(), teamId: z.coerce.number().int().optional(), position: z.string().max(10).optional(),
      seasonId: z.coerce.number().int().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const p: unknown[] = [];
    const w: string[] = [];
    if (q.q) { p.push(`%${q.q}%`); w.push(`p.name ILIKE $${p.length}`); }
    if (q.teamId) { p.push(q.teamId); w.push(`l.team_id = $${p.length}`); }
    if (q.position) { p.push(q.position); w.push(`l.position = $${p.length}`); }
    if (q.seasonId) { p.push(q.seasonId); w.push(`m.season_id = $${p.length}`); }
    const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
    const base = `FROM players p JOIN match_lineups l ON l.player_id=p.id JOIN matches m ON m.id=l.match_id LEFT JOIN teams t ON t.id=p.last_team_id ${where}`;
    const total = (await db.query(`SELECT count(DISTINCT p.id)::int AS n ${base}`, p)).rows[0].n;
    p.push(q.pageSize, (q.page - 1) * q.pageSize);
    const rows = (await db.query(`SELECT p.id, p.name, p.source_id, t.id AS team_id, t.name AS team,
        mode() WITHIN GROUP (ORDER BY l.position) FILTER (WHERE l.position <> 'Sub') AS position,
        count(*) FILTER (WHERE l.played)::int AS apps, count(*) FILTER (WHERE l.is_starter)::int AS starts,
        count(*) FILTER (WHERE l.played AND NOT l.is_starter)::int AS sub_apps, sum(l.minutes_played) FILTER (WHERE l.played)::int AS minutes,
        (SELECT sum(value) FROM player_match_stats s WHERE s.player_id=p.id AND s.stat_key='derived:goals')::int AS goals,
        (SELECT sum(value) FROM player_match_stats s WHERE s.player_id=p.id AND s.stat_key='derived:assists')::int AS assists,
        (SELECT sum(value) FROM player_match_stats s WHERE s.player_id=p.id AND s.stat_key='shotsTotal')::int AS shots
      ${base} GROUP BY p.id, t.id ORDER BY minutes DESC NULLS LAST, p.name LIMIT $${p.length - 1} OFFSET $${p.length}`, p)).rows;
    return { page: q.page, pageSize: q.pageSize, total, rows };
  });

  app.get('/players/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = z.object({ seasonId: z.coerce.number().int().optional(), teamId: z.coerce.number().int().optional(),
      dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query);
    const player = (await db.query(`SELECT p.*, t.name AS team FROM players p LEFT JOIN teams t ON t.id=p.last_team_id WHERE p.id=$1`, [id])).rows[0];
    if (!player) return reply.status(404).send({ error: 'Player not found' });
    const p: unknown[] = [id];
    const w: string[] = [];
    if (q.seasonId) { p.push(q.seasonId); w.push(`m.season_id=$${p.length}`); }
    if (q.teamId) { p.push(q.teamId); w.push(`l.team_id=$${p.length}`); }
    if (q.dateFrom) { p.push(q.dateFrom); w.push(`m.kickoff_at >= $${p.length}::date`); }
    if (q.dateTo) { p.push(q.dateTo); w.push(`m.kickoff_at < $${p.length}::date + 1`); }
    const extra = w.length ? `AND ${w.join(' AND ')}` : '';
    const matches = (await db.query(`SELECT l.*, m.kickoff_at, m.home_score, m.away_score, m.home_team_id, ht.name AS home_team, at.name AS away_team, t.name AS team
      FROM match_lineups l JOIN matches m ON m.id=l.match_id JOIN teams t ON t.id=l.team_id
      LEFT JOIN teams ht ON ht.id=m.home_team_id LEFT JOIN teams at ON at.id=m.away_team_id
      WHERE l.player_id=$1 ${extra} ORDER BY m.kickoff_at DESC`, p)).rows;
    const stats = (await db.query(`SELECT s.match_id, s.stat_key, s.value FROM player_match_stats s JOIN matches m ON m.id=s.match_id
      JOIN match_lineups l ON l.match_id=s.match_id AND l.player_id=s.player_id WHERE s.player_id=$1 ${extra}`, p)).rows;
    const byMatch = new Map<number, Record<string, number | null>>();
    const totals = new Map<string, { total: number; n: number }>();
    for (const r of stats) {
      const o = byMatch.get(r.match_id) ?? {};
      o[r.stat_key] = r.value;
      byMatch.set(r.match_id, o);
      if (r.value !== null && r.stat_key !== 'ratings') {
        const t = totals.get(r.stat_key) ?? { total: 0, n: 0 };
        t.total += r.value; t.n++;
        totals.set(r.stat_key, t);
      }
    }
    const ratings = stats.filter((r) => r.stat_key === 'ratings' && r.value !== null).map((r) => r.value as number);
    const played = matches.filter((m) => m.played);
    return {
      player,
      summary: {
        appearances: played.length, starts: played.filter((m) => m.is_starter).length, subApps: played.filter((m) => !m.is_starter).length,
        unusedSub: matches.filter((m) => !m.played).length, minutes: played.reduce((s, m) => s + (m.minutes_played ?? 0), 0),
        avgRating: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 100) / 100 : null,
        positions: [...new Set(played.map((m) => m.position).filter((x) => x && x !== 'Sub'))],
      },
      totals: [...totals].map(([key, t]) => ({ key, label: statLabel(key), total: Math.round(t.total * 100) / 100, matches: t.n, perMatch: Math.round((t.total / t.n) * 100) / 100 }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      matches: matches.map((m) => ({ ...m, stats: byMatch.get(m.match_id) ?? {} })),
    };
  });

  // ---------------------------------------------------------------- statistics
  app.get('/stats/keys', async (req) => {
    const { scope } = z.object({ scope: z.enum(['team', 'player']).default('team') }).parse(req.query);
    const rows = (await db.query(`SELECT stat_key, label, category, aggregation FROM stat_definitions WHERE scope IN ($1,'both') ORDER BY category DESC, label`, [scope])).rows;
    return { rows };
  });

  app.get('/stats', async (req, reply) => {
    const q = statsQuery.parse(req.query);
    const p: unknown[] = [q.statKey];
    const w: string[] = ['s.stat_key = $1', 's.value IS NOT NULL'];
    const add = (sql: string, v: unknown) => { p.push(v); w.push(sql.replaceAll('?', `$${p.length}`)); };
    if (q.seasonId) add('m.season_id = ?', q.seasonId);
    if (q.competitionId) add('m.competition_id = ?', q.competitionId);
    if (q.teamId) add('s.team_id = ?', q.teamId);
    if (q.dateFrom) add('m.kickoff_at >= ?::date', q.dateFrom);
    if (q.dateTo) add('m.kickoff_at < ?::date + 1', q.dateTo);
    if (q.venue === 'home') w.push('s.team_id = m.home_team_id');
    if (q.venue === 'away') w.push('s.team_id = m.away_team_id');
    let rowsSql: string;
    if (q.scope === 'team') {
      rowsSql = `SELECT m.id AS match_id, m.kickoff_at, t.id AS entity_id, t.name AS entity, (s.team_id = m.home_team_id) AS is_home,
          o.name AS opponent, s.value FROM team_match_stats s JOIN matches m ON m.id=s.match_id JOIN teams t ON t.id=s.team_id
          LEFT JOIN teams o ON o.id = CASE WHEN s.team_id=m.home_team_id THEN m.away_team_id ELSE m.home_team_id END
          WHERE ${w.join(' AND ')}`;
    } else {
      if (q.playerId) add('s.player_id = ?', q.playerId);
      if (q.starter === 'starter') w.push('l.is_starter');
      if (q.starter === 'sub') w.push('NOT l.is_starter');
      if (q.position) add('l.position = ?', q.position);
      if (q.minMinutes !== undefined) add('l.minutes_played >= ?', q.minMinutes);
      rowsSql = `SELECT m.id AS match_id, m.kickoff_at, pl.id AS entity_id, pl.name AS entity, t.name AS team, (s.team_id = m.home_team_id) AS is_home,
          l.is_starter, l.position, l.minutes_played, s.value FROM player_match_stats s JOIN matches m ON m.id=s.match_id
          JOIN match_lineups l ON l.match_id=s.match_id AND l.player_id=s.player_id JOIN players pl ON pl.id=s.player_id JOIN teams t ON t.id=s.team_id
          WHERE ${w.join(' AND ')}`;
    }
    const rows = (await db.query(`${rowsSql} ORDER BY m.kickoff_at, entity LIMIT 20000`, p)).rows;
    if (q.format === 'csv') {
      const cols = rows.length ? Object.keys(rows[0]) : ['match_id'];
      const esc = (v: unknown) => (v === null || v === undefined ? '' : /[",\n]/.test(String(v instanceof Date ? v.toISOString() : v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v instanceof Date ? v.toISOString() : v));
      const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${q.scope}-${q.statKey.replace(/[^a-zA-Z0-9_-]/g, '_')}.csv"`).send(csv);
    }
    const groups = new Map<number, { entity: string; values: number[] }>();
    for (const r of rows) {
      const g: { entity: string; values: number[] } = groups.get(r.entity_id) ?? { entity: r.entity, values: [] };
      g.values.push(Number(r.value));
      groups.set(r.entity_id, g);
    }
    const summary = [...groups].map(([entityId, g]) => {
      const mm = moments(g.values);
      return { entityId, entity: g.entity, n: mm.n, total: Math.round(g.values.reduce((a, b) => a + b, 0) * 100) / 100, mean: mm.mean, sd: mm.variance === null ? null : Math.sqrt(mm.variance), dispersion: mm.dispersion, min: Math.min(...g.values), max: Math.max(...g.values) };
    }).sort((a, b) => (b.mean ?? 0) - (a.mean ?? 0)).slice(0, q.limit);
    const all: number[] = rows.map((r) => Number(r.value));
    const hist = new Map<number, number>();
    for (const v of all) hist.set(Math.round(v), (hist.get(Math.round(v)) ?? 0) + 1);
    return {
      statKey: q.statKey, label: statLabel(q.statKey), observations: rows.length, overall: moments(all),
      distribution: [...hist].sort((a, b) => a[0] - b[0]).map(([value, count]) => ({ value, count })),
      summary, rows: rows.slice(0, 500),
    };
  });

  // ---------------------------------------------------------------- data quality
  app.get('/quality', async () => {
    const byCheck = (await db.query(`SELECT check_key, status, count(*)::int AS n FROM data_audit GROUP BY check_key, status ORDER BY check_key`)).rows;
    const issues = (await db.query(`SELECT a.match_id, m.source_id, ht.name AS home_team, at.name AS away_team, m.kickoff_at, a.check_key, a.status, a.severity, a.message
      FROM data_audit a JOIN matches m ON m.id=a.match_id LEFT JOIN teams ht ON ht.id=m.home_team_id LEFT JOIN teams at ON at.id=m.away_team_id
      WHERE a.status <> 'collected' ORDER BY CASE a.status WHEN 'failed' THEN 0 WHEN 'not_processed' THEN 1 ELSE 2 END, m.kickoff_at DESC LIMIT 500`)).rows;
    const matches = (await db.query(`SELECT import_status, count(*)::int AS n FROM matches GROUP BY import_status`)).rows;
    const notProcessed = (await db.query(`${MATCH_SELECT} WHERE m.import_status='pending' ORDER BY m.kickoff_at LIMIT 200`)).rows;
    const failedJobs = (await db.query(`SELECT id, job_type, source_match_id, attempts, error, finished_at FROM data_import_jobs WHERE status='failed' ORDER BY id DESC LIMIT 100`)).rows;
    // Integrity probes (should all be 0; constraints make most impossible, we still verify)
    const integrity = (await db.query(`SELECT
        (SELECT count(*) FROM (SELECT match_id, source_event_id FROM match_events GROUP BY 1,2 HAVING count(*)>1) x)::int AS duplicate_events,
        (SELECT count(*) FROM (SELECT source_id FROM players GROUP BY 1 HAVING count(*)>1) x)::int AS duplicate_players,
        (SELECT count(*) FROM (SELECT source_id FROM matches GROUP BY 1 HAVING count(*)>1) x)::int AS duplicate_matches,
        (SELECT count(*) FROM matches m WHERE m.import_status IN ('imported','partial') AND NOT EXISTS (SELECT 1 FROM match_lineups l WHERE l.match_id=m.id))::int AS matches_without_lineups,
        (SELECT count(*) FROM matches m WHERE m.import_status IN ('imported','partial') AND NOT EXISTS (SELECT 1 FROM team_match_stats t WHERE t.match_id=m.id))::int AS matches_without_team_stats,
        (SELECT count(*) FROM matches m WHERE m.import_status IN ('imported','partial') AND m.status='finished' AND NOT EXISTS (SELECT 1 FROM match_events e WHERE e.match_id=m.id))::int AS finished_without_events,
        (SELECT count(*) FROM match_lineups l WHERE l.played AND NOT EXISTS (SELECT 1 FROM player_match_stats s WHERE s.match_id=l.match_id AND s.player_id=l.player_id AND s.provenance='source'))::int AS played_without_stats,
        (SELECT count(*) FROM match_events WHERE player_id IS NULL AND type_name NOT IN ('Start','End','FormationSet','FormationChange','OffsideGiven','Unknown'))::int AS events_without_player,
        (SELECT count(*) FROM matches m WHERE m.import_status <> 'pending' AND NOT EXISTS (SELECT 1 FROM raw_match_data r WHERE r.source_match_id=m.source_id))::int AS imported_without_raw`)).rows[0];
    return { byCheck, issues, matches, notProcessed, failedJobs, integrity };
  });

  // ---------------------------------------------------------------- predictions (baseline framework)
  app.get('/predictions/team', async (req, reply) => {
    const q = z.object({ teamId: z.coerce.number().int(), statKey: z.string().max(80).default('shotsTotal'), line: z.coerce.number().default(12.5),
      venue: z.enum(['all', 'home', 'away']).default('all') }).parse(req.query);
    const team = (await db.query('SELECT id, name FROM teams WHERE id=$1', [q.teamId])).rows[0];
    if (!team) return reply.status(404).send({ error: 'Team not found' });
    const venueSql = q.venue === 'home' ? 'AND s.team_id=m.home_team_id' : q.venue === 'away' ? 'AND s.team_id=m.away_team_id' : '';
    const obs = (await db.query(`SELECT m.kickoff_at, s.value, (s.team_id=m.home_team_id) AS is_home FROM team_match_stats s JOIN matches m ON m.id=s.match_id
      WHERE s.team_id=$1 AND s.stat_key=$2 AND s.value IS NOT NULL ${venueSql} ORDER BY m.kickoff_at`, [q.teamId, q.statKey])).rows
      .map((r) => ({ date: new Date(r.kickoff_at).toISOString(), value: Number(r.value), isHome: r.is_home }));
    // League average only from the team's own competition(s): sample matches from other leagues must not leak in.
    const league = (await db.query(`SELECT avg(s.value) AS mean, var_samp(s.value) AS var FROM team_match_stats s JOIN matches m ON m.id=s.match_id
      WHERE s.stat_key=$1 AND s.value IS NOT NULL
        AND m.competition_id IN (SELECT competition_id FROM matches WHERE home_team_id=$2 OR away_team_id=$2)`, [q.statKey, q.teamId])).rows[0];
    const ctx = { leagueMean: league.mean ?? undefined, leagueVar: league.var ?? undefined };
    const models = MODELS.map((mdl) => {
      const next = mdl.predict(obs, ctx);
      return {
        model: mdl.key,
        next: next ? { mean: Math.round(next.mean * 100) / 100, probOver: Math.round(probOver(next.pmf, q.line) * 1000) / 1000, pmf: next.pmf.slice(0, 40).map((x) => Math.round(x * 10000) / 10000) } : null,
        evaluation: walkForward(obs, mdl, q.line, ctx),
      };
    });
    return {
      team, statKey: q.statKey, label: statLabel(q.statKey), line: q.line, venue: q.venue, observations: obs.length, history: obs, models,
      disclaimer: 'Baseline models only. Minimum sample sizes are not yet reached early in the season; no claim of profitability is made.',
    };
  });

  // Match-specific forecasts. The fitted model is a file in the repository, so these two routes never touch the database.
  const matchup = loadMatchupModel();
  app.get('/predictions/matchup/teams', async () => ({ teams: matchup.teams, matches: matchup.matches, trainedUntil: matchup.trainedUntil, season: matchup.season, competition: matchup.competition }));

  app.get('/predictions/matchup', async (req, reply) => {
    const team = z.coerce.number().int().positive();
    const q = z.object({ homeTeamId: team, awayTeamId: team }).parse(req.query);
    if (q.homeTeamId === q.awayTeamId) return reply.status(400).send({ error: 'Home and away must be different teams' });
    if (![q.homeTeamId, q.awayTeamId].every((id) => matchup.teams.some((t) => t.id === id))) return reply.status(404).send({ error: 'Team is not in the fitted competition' });
    return predictMatchup(matchup, q.homeTeamId, q.awayTeamId);
  });

  // ---------------------------------------------------------------- settings/info
  app.get('/system', async () => {
    const migrations = (await db.query('SELECT name, applied_at FROM schema_migrations ORDER BY name')).rows;
    const size = (await db.query('SELECT pg_size_pretty(pg_database_size(current_database())) AS size, version() AS version')).rows[0];
    const raw = (await db.query('SELECT count(*)::int AS n, coalesce(sum(payload_bytes),0)::bigint AS bytes FROM raw_match_data')).rows[0];
    return { migrations, database: { size: size.size, version: String(size.version).split(',')[0] }, raw, adminConfigured: !!process.env.ADMIN_TOKEN && !process.env.ADMIN_TOKEN.startsWith('change-me'), node: process.version };
  });
}
