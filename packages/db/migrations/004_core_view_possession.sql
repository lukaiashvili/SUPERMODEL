-- 004: WhoScored's raw `possession` stat is a count, not a percentage. The percentage lives in
-- 'derived:possessionPct' (own count / both teams' counts). Recreate the pivot view accordingly.
DROP VIEW IF EXISTS v_team_match_core;
CREATE VIEW v_team_match_core AS
SELECT m.id AS match_id, m.season_id, m.kickoff_at, t.team_id,
       (t.team_id = m.home_team_id) AS is_home,
       CASE WHEN t.team_id = m.home_team_id THEN m.away_team_id ELSE m.home_team_id END AS opponent_id,
       CASE WHEN t.team_id = m.home_team_id THEN m.home_score ELSE m.away_score END AS goals_for,
       CASE WHEN t.team_id = m.home_team_id THEN m.away_score ELSE m.home_score END AS goals_against,
       max(t.value) FILTER (WHERE t.stat_key = 'derived:possessionPct') AS possession,
       max(t.value) FILTER (WHERE t.stat_key = 'shotsTotal')       AS shots,
       max(t.value) FILTER (WHERE t.stat_key = 'shotsOnTarget')    AS shots_on_target,
       max(t.value) FILTER (WHERE t.stat_key = 'cornersTotal')     AS corners,
       max(t.value) FILTER (WHERE t.stat_key = 'offsidesCaught')   AS offsides,
       max(t.value) FILTER (WHERE t.stat_key = 'foulsCommited')    AS fouls,
       max(t.value) FILTER (WHERE t.stat_key = 'tackleSuccessful') AS tackles_won,
       max(t.value) FILTER (WHERE t.stat_key = 'derived:goalkeeperSaves') AS saves,
       max(t.value) FILTER (WHERE t.stat_key = 'derived:yellowCards') AS yellow_cards,
       max(t.value) FILTER (WHERE t.stat_key = 'derived:redCards')    AS red_cards
FROM team_match_stats t
JOIN matches m ON m.id = t.match_id
GROUP BY m.id, t.team_id;

-- Team totals from WhoScored have no saves key; saves are derived from the opponent's saved shots.
UPDATE markets SET stat_key = 'derived:goalkeeperSaves' WHERE market_key = 'goalkeeper_saves';