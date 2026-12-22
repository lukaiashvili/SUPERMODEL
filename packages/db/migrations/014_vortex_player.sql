-- 014: saved VORTEX Player forecasts. Additive only: one new table, one new function, one new view. No existing table, row, view,
-- function or trigger changes. (013 is reserved for the second part of the statistics layer; files are applied by name, so a gap is harmless.)
-- matchup_predictions cannot hold these: it allows one row per match, model and side, but the same model may forecast a match with
-- several line-ups, and the line-ups belong to the forecast.
-- IF NOT EXISTS / OR REPLACE: a backup taken before 014 restores into a schema that already has these, and migrating it must still work.

CREATE TABLE IF NOT EXISTS vortex_player_predictions (
  id                   BIGSERIAL PRIMARY KEY,
  source               TEXT NOT NULL DEFAULT 'whoscored',
  source_match_id      INTEGER NOT NULL,
  home_team_source_id  INTEGER NOT NULL,
  away_team_source_id  INTEGER NOT NULL,
  model_sha256         TEXT NOT NULL REFERENCES matchup_models(sha256),   -- the vortex-player run and its code
  team_model_sha256    TEXT NOT NULL REFERENCES matchup_models(sha256),   -- the vortex-team run the user chose, and its code
  lineups              JSONB NOT NULL,          -- {home, away}: {formation, starters: [{playerId, slot, position, role}]}, as the user entered them
  forecast             JSONB NOT NULL,          -- {home, away}: {players, starters, substitutes, total, strength, team}
  -- Set by the triggers below, never by the caller:
  lineups_sha256       TEXT NOT NULL,
  predicted_at         TIMESTAMPTZ NOT NULL,
  kickoff_at           TIMESTAMPTZ NOT NULL,
  raw_calendar_id      BIGINT NOT NULL REFERENCES raw_calendar_data(id),
  calendar_checked_at  TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (source, source_match_id) REFERENCES season_fixtures(source, source_match_id),
  UNIQUE (source, source_match_id, model_sha256, team_model_sha256, lineups_sha256),
  CONSTRAINT vortex_player_predictions_before_kickoff CHECK (predicted_at < kickoff_at)
);

CREATE OR REPLACE FUNCTION vortex_player_prediction_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s TEXT; n INTEGER; d INTEGER; same BOOLEAN; cutoff TIMESTAMPTZ;
BEGIN
  FOREACH s IN ARRAY ARRAY['home', 'away'] LOOP
    SELECT count(*), count(DISTINCT x->>'playerId') INTO n, d FROM jsonb_array_elements(NEW.lineups->s->'starters') x;
    IF n <> 11 OR d <> 11 THEN RAISE EXCEPTION 'the % line-up needs 11 different starters (% given, % different)', s, n, d; END IF;
    SELECT array_agg(x->>'playerId' ORDER BY x->>'playerId') = (SELECT array_agg(y->>'playerId' ORDER BY y->>'playerId') FROM jsonb_array_elements(NEW.forecast->s->'players') y)
      INTO same FROM jsonb_array_elements(NEW.lineups->s->'starters') x;
    IF same IS NOT TRUE THEN RAISE EXCEPTION 'the % forecast is not for the selected line-up', s; END IF;
  END LOOP;
  SELECT trained_until INTO cutoff FROM matchup_models WHERE sha256 = NEW.team_model_sha256;
  IF cutoff >= NEW.kickoff_at THEN RAISE EXCEPTION 'leakage: team model trained until % is not before kickoff %', cutoff, NEW.kickoff_at; END IF;
  NEW.lineups_sha256 := encode(sha256(convert_to(NEW.lineups::text, 'UTF8')), 'hex');
  RETURN NEW;
END $$;

-- matchup_prediction_guard (011) sets the times from the calendar and refuses a match that has started, a wrong pair of teams and a model
-- trained after kickoff. Triggers run in the order of their names: guard, then lineups.
CREATE OR REPLACE TRIGGER vortex_player_predictions_guard BEFORE INSERT ON vortex_player_predictions FOR EACH ROW EXECUTE FUNCTION matchup_prediction_guard();
CREATE OR REPLACE TRIGGER vortex_player_predictions_lineups BEFORE INSERT ON vortex_player_predictions FOR EACH ROW EXECUTE FUNCTION vortex_player_prediction_check();
CREATE OR REPLACE TRIGGER vortex_player_predictions_immutable BEFORE UPDATE OR DELETE ON vortex_player_predictions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE OR REPLACE TRIGGER vortex_player_predictions_no_truncate BEFORE TRUNCATE ON vortex_player_predictions FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- pre_match as in matchup_predictions_checked: NULL when calendar and imported match disagree and the forecast lies between their kickoffs.
CREATE OR REPLACE VIEW vortex_player_predictions_checked AS
SELECT p.*, coalesce(m.status = 'finished', false) AS match_finished,
  CASE WHEN p.predicted_at < least(f.start_time_utc, m.kickoff_at) THEN true
       WHEN p.predicted_at >= greatest(f.start_time_utc, m.kickoff_at) THEN false END AS pre_match
FROM vortex_player_predictions p
JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
LEFT JOIN matches m ON m.source = p.source AND m.source_id = p.source_match_id;
