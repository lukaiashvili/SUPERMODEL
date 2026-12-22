-- 012: one read layer for every statistic. Additive only: six new views. No table, row, index or existing view changes, and nothing
-- reads the new views yet (v_team_match_core stays on team_match_stats; it moves in its own migration).
--   value         what a component should read
--   source_value  what team_match_stats / player_match_stats stores; NULL when WhoScored left the stat out
--   value_status  source         stored value, unchanged
--                 verified_zero  WhoScored left it out and the complete event stream has no such event
--                 corrected      Yellow and Red Cards only: recounted by the rule of WhoScored's calendar
--                 unknown        not provable; value is NULL, never 0
-- Forecasts archived for matchup-1 were made on the old card counts: score those with source_value.
-- CREATE OR REPLACE: a backup taken before 012 restores into a schema that already has these views, and migrating it must still work.

-- Matches whose event stream is proven complete: both halves are closed for both teams, and the shots and fouls WhoScored counts
-- itself equal the stored events for BOTH teams. Only such a match can prove a zero or a card count.
-- o: matches with an event, shot or team stat of any other team, or of none. They are never verified, so the four Ends and both pairs
-- of counts below can only belong to the home and the away team.
-- card_rule_confirmed: leagues where the two card rules below were compared with WhoScored's calendar and matched on every team-match
-- (2026-12-22, WhoScored tournament ids: 2 Premier League, 3 Bundesliga, 4 LaLiga, 5 Serie A, 22 Ligue 1). In any other league cards
-- stay unknown until stats-layer-check confirms the rules there and a new migration adds the league.
CREATE OR REPLACE VIEW stats_verified_matches AS
SELECT m.id AS match_id, coalesce(l.source = 'whoscored' AND l.source_id IN (2, 3, 4, 5, 22), false) AS card_rule_confirmed
FROM matches m
JOIN (SELECT e.match_id FROM match_events e WHERE e.type_name = 'End' AND e.period IN (1, 2)
      GROUP BY e.match_id HAVING count(DISTINCT (e.team_id, e.period)) = 4) h ON h.match_id = m.id
JOIN (SELECT t.match_id FROM team_match_stats t
      LEFT JOIN (SELECT e.match_id, e.team_id, count(*) AS n FROM shot_events e WHERE e.is_own_goal IS NOT TRUE GROUP BY e.match_id, e.team_id) x
        ON x.match_id = t.match_id AND x.team_id = t.team_id
      WHERE t.stat_key = 'shotsTotal' AND t.value = coalesce(x.n, 0) GROUP BY t.match_id HAVING count(*) = 2) s ON s.match_id = m.id
JOIN (SELECT t.match_id FROM team_match_stats t
      LEFT JOIN (SELECT e.match_id, e.team_id, count(*) AS n FROM match_events e WHERE e.type_name = 'Foul' AND e.outcome = 'Unsuccessful' GROUP BY e.match_id, e.team_id) x
        ON x.match_id = t.match_id AND x.team_id = t.team_id
      WHERE t.stat_key = 'foulsCommited' AND t.value = coalesce(x.n, 0) GROUP BY t.match_id HAVING count(*) = 2) f ON f.match_id = m.id
LEFT JOIN competitions l ON l.id = m.competition_id
LEFT JOIN (SELECT e.match_id FROM match_events e JOIN matches g ON g.id = e.match_id WHERE (e.team_id IN (g.home_team_id, g.away_team_id)) IS NOT TRUE
           UNION SELECT e.match_id FROM shot_events e JOIN matches g ON g.id = e.match_id WHERE (e.team_id IN (g.home_team_id, g.away_team_id)) IS NOT TRUE
           UNION SELECT t.match_id FROM team_match_stats t JOIN matches g ON g.id = t.match_id WHERE (t.team_id IN (g.home_team_id, g.away_team_id)) IS NOT TRUE
          ) o ON o.match_id = m.id
WHERE m.status = 'finished' AND m.import_status = 'imported' AND o.match_id IS NULL;

-- Which event stands behind which stat; one such event means "not zero". stats-layer-check compares each line with every stored value.
-- A stat that is not listed here is never turned into 0.
CREATE OR REPLACE VIEW team_stat_evidence AS
SELECT e.match_id, e.team_id, 'shotsOnTarget'::text AS stat_key FROM shot_events e WHERE e.is_on_target
UNION ALL SELECT e.match_id, e.team_id, 'shotsOffTarget'::text FROM shot_events e WHERE e.outcome IN ('missed', 'post') AND e.is_own_goal IS NOT TRUE
UNION ALL SELECT e.match_id, e.team_id, 'shotsBlocked'::text FROM shot_events e WHERE e.outcome = 'blocked' AND e.is_on_target IS NOT TRUE
UNION ALL SELECT e.match_id, e.team_id, 'shotsOnPost'::text FROM shot_events e WHERE e.outcome = 'post'
UNION ALL SELECT e.match_id, e.team_id, 'cornersTotal'::text FROM match_events e WHERE e.type_name = 'CornerAwarded' AND e.outcome = 'Successful'
UNION ALL SELECT e.match_id, e.team_id, 'offsidesCaught'::text FROM match_events e WHERE e.type_name = 'OffsidePass'
UNION ALL SELECT e.match_id, e.team_id, 'dribblesWon'::text FROM match_events e WHERE e.type_name = 'TakeOn' AND e.outcome = 'Successful'
UNION ALL SELECT e.match_id, e.team_id, 'dribbledPast'::text FROM match_events e WHERE e.type_name = 'Challenge'
UNION ALL SELECT e.match_id, e.team_id, 'dispossessed'::text FROM match_events e WHERE e.type_name = 'Dispossessed'
UNION ALL SELECT e.match_id, e.team_id, 'errors'::text FROM match_events e WHERE e.type_name = 'Error';

-- A player's offside is OffsideGiven; for the team it is OffsidePass, whose player is the passer.
CREATE OR REPLACE VIEW player_stat_evidence AS
SELECT e.match_id, e.player_id, 'shotsTotal'::text AS stat_key FROM shot_events e WHERE e.is_own_goal IS NOT TRUE
UNION ALL SELECT e.match_id, e.player_id, 'shotsOnTarget'::text FROM shot_events e WHERE e.is_on_target
UNION ALL SELECT e.match_id, e.player_id, 'shotsOffTarget'::text FROM shot_events e WHERE e.outcome IN ('missed', 'post') AND e.is_own_goal IS NOT TRUE
UNION ALL SELECT e.match_id, e.player_id, 'shotsBlocked'::text FROM shot_events e WHERE e.outcome = 'blocked' AND e.is_on_target IS NOT TRUE
UNION ALL SELECT e.match_id, e.player_id, 'foulsCommited'::text FROM match_events e WHERE e.type_name = 'Foul' AND e.outcome = 'Unsuccessful'
UNION ALL SELECT e.match_id, e.player_id, 'tackleSuccessful'::text FROM match_events e WHERE e.type_name = 'Tackle'
UNION ALL SELECT e.match_id, e.player_id, 'offsidesCaught'::text FROM match_events e WHERE e.type_name = 'OffsideGiven'
UNION ALL SELECT e.match_id, e.player_id, 'interceptions'::text FROM match_events e WHERE e.type_name = 'Interception';

-- Cards, one row per player and colour, so nothing is counted twice. Yellow is the first yellow; Red is a sending-off, by a straight red
-- or by a second yellow (WhoScored's own card type 'SecondYellow'). A player sent off for a second yellow has one Yellow and one Red.
-- Cards of coaches and staff have no player and are left out. A player on the bench counts for the team.
CREATE OR REPLACE VIEW card_stat_evidence AS
SELECT DISTINCT e.match_id, e.team_id, e.player_id,
       CASE WHEN e.card_type = 'Yellow' THEN 'derived:yellowCards'::text ELSE 'derived:redCards'::text END AS stat_key
FROM match_events e
WHERE e.type_name = 'Card' AND e.card_type IN ('Yellow', 'Red', 'SecondYellow') AND e.player_id IS NOT NULL;

-- Speed must not depend on the row estimates of the planner: it can expect one left-out stat where there are thousands.
-- vm (MATERIALIZED) works out the verified matches once per query, and NOT EXISTS looks up only the evidence of the stat in question.
CREATE OR REPLACE VIEW canonical_team_stats AS
WITH vm AS MATERIALIZED (SELECT * FROM stats_verified_matches)
-- 1. every stored value except cards, unchanged (Total Shots takes only this path)
SELECT t.match_id, t.team_id, t.stat_key, t.value, t.value AS source_value,
       CASE WHEN t.value IS NULL THEN 'unknown' ELSE 'source' END AS value_status, t.provenance
FROM team_match_stats t
WHERE t.stat_key NOT IN ('derived:yellowCards', 'derived:redCards')
UNION ALL
-- 2. cards
SELECT t.match_id, t.team_id, t.stat_key,
       CASE WHEN v.card_rule_confirmed THEN coalesce(c.n, 0)::numeric END, t.value,
       CASE WHEN v.card_rule_confirmed IS NOT TRUE THEN 'unknown' WHEN coalesce(c.n, 0) = t.value THEN 'source' ELSE 'corrected' END, t.provenance
FROM team_match_stats t
LEFT JOIN vm v ON v.match_id = t.match_id
LEFT JOIN (SELECT e.match_id, e.team_id, e.stat_key, count(*) AS n FROM card_stat_evidence e GROUP BY e.match_id, e.team_id, e.stat_key) c
  ON c.match_id = t.match_id AND c.team_id = t.team_id AND c.stat_key = t.stat_key
WHERE t.stat_key IN ('derived:yellowCards', 'derived:redCards')
UNION ALL
-- 3. stats WhoScored left out: 0 when proven, otherwise NULL
SELECT g.match_id, g.team_id, g.stat_key, CASE WHEN g.proven THEN 0::numeric END, NULL::numeric,
       CASE WHEN g.proven THEN 'verified_zero' ELSE 'unknown' END, 'derived'
FROM (
  SELECT m.id AS match_id, a.team_id, r.stat_key, v.match_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM team_stat_evidence e WHERE e.match_id = m.id AND e.team_id = a.team_id AND e.stat_key = r.stat_key) AS proven
  FROM (VALUES ('shotsOnTarget'), ('shotsOffTarget'), ('shotsBlocked'), ('shotsOnPost'), ('cornersTotal'), ('offsidesCaught'),
               ('dribblesWon'), ('dribbledPast'), ('dispossessed'), ('errors')) r(stat_key)
  CROSS JOIN matches m
  CROSS JOIN LATERAL (VALUES (m.home_team_id), (m.away_team_id)) a(team_id)
  LEFT JOIN team_match_stats t ON t.match_id = m.id AND t.team_id = a.team_id AND t.stat_key = r.stat_key
  LEFT JOIN vm v ON v.match_id = m.id
  WHERE m.status = 'finished' AND m.import_status IN ('imported', 'partial') AND a.team_id IS NOT NULL AND t.match_id IS NULL
) g;

-- Same rules per player, only for players who played. A card shown to a player who stayed on the bench is in the team count only.
CREATE OR REPLACE VIEW canonical_player_stats AS
SELECT p.match_id, p.player_id, p.team_id, p.stat_key, p.value, p.value AS source_value,
       CASE WHEN p.value IS NULL THEN 'unknown' ELSE 'source' END AS value_status, p.provenance
FROM player_match_stats p
WHERE p.stat_key NOT IN ('derived:yellowCards', 'derived:redCards')
UNION ALL
SELECT p.match_id, p.player_id, p.team_id, p.stat_key,
       CASE WHEN v.card_rule_confirmed THEN (c.match_id IS NOT NULL)::int::numeric END, p.value,
       CASE WHEN v.card_rule_confirmed IS NOT TRUE THEN 'unknown' WHEN (c.match_id IS NOT NULL)::int = p.value THEN 'source' ELSE 'corrected' END, p.provenance
FROM player_match_stats p
LEFT JOIN stats_verified_matches v ON v.match_id = p.match_id
LEFT JOIN card_stat_evidence c ON c.match_id = p.match_id AND c.team_id = p.team_id AND c.player_id = p.player_id AND c.stat_key = p.stat_key
WHERE p.stat_key IN ('derived:yellowCards', 'derived:redCards')
UNION ALL
SELECT g.match_id, g.player_id, g.team_id, g.stat_key, CASE WHEN g.proven THEN 0::numeric END, NULL::numeric,
       CASE WHEN g.proven THEN 'verified_zero' ELSE 'unknown' END, 'derived'
FROM (
  SELECT l.match_id, l.player_id, l.team_id, r.stat_key, v.match_id IS NOT NULL AND x.match_id IS NULL AS proven
  FROM (VALUES ('shotsTotal'), ('shotsOnTarget'), ('shotsOffTarget'), ('shotsBlocked'), ('foulsCommited'), ('tackleSuccessful'),
               ('offsidesCaught'), ('interceptions')) r(stat_key)
  CROSS JOIN match_lineups l
  JOIN matches m ON m.id = l.match_id AND m.status = 'finished' AND m.import_status IN ('imported', 'partial')
  LEFT JOIN player_match_stats p ON p.match_id = l.match_id AND p.player_id = l.player_id AND p.stat_key = r.stat_key
  LEFT JOIN stats_verified_matches v ON v.match_id = l.match_id
  LEFT JOIN (SELECT DISTINCT e.match_id, e.player_id, e.stat_key FROM player_stat_evidence e) x ON x.match_id = l.match_id AND x.player_id = l.player_id AND x.stat_key = r.stat_key
  WHERE l.played AND p.match_id IS NULL
) g;
