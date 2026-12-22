-- 015: a saved VORTEX Player forecast can be deleted, one at a time, under these rules:
--   before the match starts   any forecast
--   after the match started   only a TEST forecast; a REAL one stays, so that past results and the model comparison cannot be picked afterwards
-- Every deletion is logged with the forecast's number, its type and the time, in the same transaction. Changing a forecast stays impossible.
-- Changes vortex_player_predictions (one new column, its trigger, its view) and adds one table and one function. No other table is touched.
-- Of the forecasts saved before this migration, exactly the nine that tested the page (numbers 1 to 9) become TEST. Any other one becomes REAL,
-- the protected type. Nothing else in them changes and none is deleted here.
-- IF NOT EXISTS / OR REPLACE for the same reason as in 014.

-- The type is chosen when the forecast is saved. UPDATE is refused below, so it can never be changed, in either direction.
-- The API always names it; the default only protects a row that comes without one, such as from a backup taken before this migration.
-- The nine are set while the column is made (USING), so the trigger that refuses UPDATE stays on. Only then: a second run changes no type.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'vortex_player_predictions'::regclass AND attname = 'kind' AND NOT attisdropped) THEN
    ALTER TABLE vortex_player_predictions ADD COLUMN kind TEXT;
    ALTER TABLE vortex_player_predictions ALTER COLUMN kind TYPE TEXT USING CASE
      WHEN id BETWEEN 1 AND 9 AND source_match_id IN (1983722, 1994020) AND predicted_at < '2026-12-22 14:16:00+00' THEN 'TEST' ELSE 'REAL' END;
    ALTER TABLE vortex_player_predictions ALTER COLUMN kind SET DEFAULT 'REAL', ALTER COLUMN kind SET NOT NULL,
      ADD CONSTRAINT vortex_player_predictions_kind CHECK (kind IN ('REAL', 'TEST'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS vortex_player_prediction_deletions (
  prediction_id  BIGINT PRIMARY KEY,            -- numbers come from a sequence and are never given twice
  kind           TEXT NOT NULL CHECK (kind IN ('REAL', 'TEST')),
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
  INSERT INTO vortex_player_prediction_deletions (prediction_id, kind, deleted_at) VALUES (OLD.id, OLD.kind, at);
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
