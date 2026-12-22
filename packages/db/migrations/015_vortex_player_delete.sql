-- 015: a saved VORTEX Player forecast can be deleted, one at a time, under these rules:
--   before the match starts   any forecast
--   after the match started   only a TEST forecast; a REAL one stays, so that past results and the model comparison cannot be picked afterwards
-- Every deletion is logged with the forecast's number and the time, in the same transaction. Changing a forecast stays impossible.
-- Changes vortex_player_predictions (one new column, its trigger, its view) and adds one table and one function. No other table is touched.
-- Forecasts saved before this migration become REAL, the protected type; nothing else in them changes.
-- IF NOT EXISTS / OR REPLACE for the same reason as in 014.

-- The type is chosen when the forecast is saved. UPDATE is refused below, so a REAL forecast can never be relabelled TEST.
ALTER TABLE vortex_player_predictions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'REAL' CONSTRAINT vortex_player_predictions_kind CHECK (kind IN ('REAL', 'TEST'));

CREATE TABLE IF NOT EXISTS vortex_player_prediction_deletions (
  prediction_id  BIGINT PRIMARY KEY,            -- numbers come from a sequence and are never given twice
  deleted_at     TIMESTAMPTZ NOT NULL
);
CREATE OR REPLACE TRIGGER vortex_player_prediction_deletions_immutable BEFORE UPDATE OR DELETE ON vortex_player_prediction_deletions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE OR REPLACE TRIGGER vortex_player_prediction_deletions_no_truncate BEFORE TRUNCATE ON vortex_player_prediction_deletions FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE OR REPLACE FUNCTION vortex_player_prediction_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f season_fixtures%ROWTYPE; at TIMESTAMPTZ;
BEGIN
  -- The caller names the one forecast it means, for this transaction only. A plain or a too wide DELETE therefore fails as a whole.
  IF current_setting('argus.delete_vortex_player_prediction', true) IS DISTINCT FROM OLD.id::text THEN
    RAISE EXCEPTION 'vortex_player_predictions is append-only: a forecast is deleted only one at a time, by its number';
  END IF;
  -- Started: the same rule and the same clock as for saving (matchup_prediction_guard, 011).
  SELECT * INTO f FROM season_fixtures WHERE source = OLD.source AND source_match_id = OLD.source_match_id FOR SHARE;
  at := clock_timestamp();
  IF OLD.kind <> 'TEST' AND (at >= f.start_time_utc OR coalesce(f.elapsed, '') <> '' OR f.home_score IS NOT NULL OR f.away_score IS NOT NULL
     OR EXISTS (SELECT 1 FROM matches m WHERE m.source = OLD.source AND m.source_id = OLD.source_match_id AND (m.status IS DISTINCT FROM 'scheduled' OR m.kickoff_at <= at))) THEN
    RAISE EXCEPTION 'forecast % is REAL and its match has started (kickoff %), so it is protected', OLD.id, f.start_time_utc;
  END IF;
  INSERT INTO vortex_player_prediction_deletions (prediction_id, deleted_at) VALUES (OLD.id, at);
  RETURN OLD;
END $$;

CREATE OR REPLACE TRIGGER vortex_player_predictions_immutable BEFORE UPDATE ON vortex_player_predictions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE OR REPLACE TRIGGER vortex_player_predictions_delete BEFORE DELETE ON vortex_player_predictions FOR EACH ROW EXECUTE FUNCTION vortex_player_prediction_delete();

-- The view of 014 with the new column at the end: CREATE OR REPLACE may only add columns there.
CREATE OR REPLACE VIEW vortex_player_predictions_checked AS
SELECT p.id, p.source, p.source_match_id, p.home_team_source_id, p.away_team_source_id, p.model_sha256, p.team_model_sha256, p.lineups, p.forecast,
  p.lineups_sha256, p.predicted_at, p.kickoff_at, p.raw_calendar_id, p.calendar_checked_at, coalesce(m.status = 'finished', false) AS match_finished,
  CASE WHEN p.predicted_at < least(f.start_time_utc, m.kickoff_at) THEN true
       WHEN p.predicted_at >= greatest(f.start_time_utc, m.kickoff_at) THEN false END AS pre_match, p.kind
FROM vortex_player_predictions p
JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
LEFT JOIN matches m ON m.source = p.source AND m.source_id = p.source_match_id;
