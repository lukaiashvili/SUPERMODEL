-- Permanent archive of the Matchup model's pre-match forecasts. Additive only: two new tables, no existing table changes.
-- (010 is reserved for the La Liga round work that is not merged yet; the migrator applies files by name, so the gap is harmless.)
-- forecast_history is not used here: it needs a matches row, which exists only once a match is played, and it has no match totals.

-- Everything behind a forecast besides the two teams: the fitted parameters and the code that evaluates them. Both are kept
-- byte for byte (JSON, not JSONB), and the hash covers both, so a change to either is a new model and is archived separately.
CREATE TABLE matchup_models (
  sha256         TEXT PRIMARY KEY,
  version        TEXT NOT NULL,
  trained_until  TIMESTAMPTZ NOT NULL,          -- latest kickoff the model has seen
  params         JSON NOT NULL,                 -- matchup-model.json, with the list of training matches
  code           TEXT NOT NULL,                 -- packages/analytics/src/matchup.ts and index.ts
  archived_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT matchup_models_hash CHECK (sha256 = encode(sha256(convert_to(params::text || E'\n' || code, 'UTF8')), 'hex'))
);

CREATE TABLE matchup_predictions (
  id                   BIGSERIAL PRIMARY KEY,
  source               TEXT NOT NULL DEFAULT 'whoscored',
  source_match_id      INTEGER NOT NULL,        -- also matches.source_id once the match is imported
  home_team_source_id  INTEGER NOT NULL,
  away_team_source_id  INTEGER NOT NULL,
  market               TEXT NOT NULL,           -- metric key of the model, e.g. 'shots'
  side                 TEXT NOT NULL CHECK (side IN ('home','away','total')),
  model_sha256         TEXT NOT NULL REFERENCES matchup_models(sha256),
  model_status         TEXT NOT NULL CHECK (model_status IN ('validated','preliminary')),
  expected             NUMERIC NOT NULL,
  forecast             JSONB NOT NULL,          -- interval80, interval95, distribution, over: as the site shows them
  -- Set by the trigger below, never by the caller:
  predicted_at         TIMESTAMPTZ NOT NULL,
  kickoff_at           TIMESTAMPTZ NOT NULL,    -- kickoff known when the forecast was made
  raw_calendar_id      BIGINT NOT NULL REFERENCES raw_calendar_data(id),  -- calendar capture that kickoff came from
  calendar_checked_at  TIMESTAMPTZ NOT NULL,    -- when WhoScored last confirmed that kickoff; old = the kickoff may have moved
  FOREIGN KEY (source, source_match_id) REFERENCES season_fixtures(source, source_match_id),
  UNIQUE (source, source_match_id, model_sha256, market, side),
  CONSTRAINT matchup_predictions_before_kickoff CHECK (predicted_at < kickoff_at)
);

-- The database, not the caller, decides the time of the forecast and whether the match has started.
CREATE FUNCTION matchup_prediction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f season_fixtures%ROWTYPE; cutoff TIMESTAMPTZ;
BEGIN
  SELECT * INTO f FROM season_fixtures WHERE source = NEW.source AND source_match_id = NEW.source_match_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match % is not in the season calendar', NEW.source_match_id; END IF;
  IF (f.home_team_source_id, f.away_team_source_id) IS DISTINCT FROM (NEW.home_team_source_id, NEW.away_team_source_id) THEN
    RAISE EXCEPTION 'teams of match % differ from the season calendar', NEW.source_match_id;
  END IF;
  NEW.predicted_at := clock_timestamp();
  NEW.kickoff_at := f.start_time_utc;
  NEW.raw_calendar_id := f.raw_calendar_id;
  NEW.calendar_checked_at := f.updated_at;
  -- WhoScored leaves "elapsed" empty until a match starts, and also sets it for postponed and cancelled ones.
  IF NEW.predicted_at >= f.start_time_utc OR coalesce(f.elapsed, '') <> '' OR f.home_score IS NOT NULL OR f.away_score IS NOT NULL
     OR EXISTS (SELECT 1 FROM matches m WHERE m.source = NEW.source AND m.source_id = NEW.source_match_id
                  AND (m.status IS DISTINCT FROM 'scheduled' OR m.kickoff_at <= NEW.predicted_at)) THEN
    RAISE EXCEPTION 'match % has started or is not open for forecasts (kickoff %)', NEW.source_match_id, f.start_time_utc;
  END IF;
  SELECT trained_until INTO cutoff FROM matchup_models WHERE sha256 = NEW.model_sha256;
  IF cutoff >= f.start_time_utc THEN
    RAISE EXCEPTION 'leakage: model trained until % is not before kickoff % of match %', cutoff, f.start_time_utc, NEW.source_match_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER matchup_predictions_guard BEFORE INSERT ON matchup_predictions FOR EACH ROW EXECUTE FUNCTION matchup_prediction_guard();

-- Append-only, TRUNCATE included.
CREATE TRIGGER matchup_predictions_immutable BEFORE UPDATE OR DELETE ON matchup_predictions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER matchup_predictions_no_truncate BEFORE TRUNCATE ON matchup_predictions FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER matchup_models_immutable BEFORE UPDATE OR DELETE ON matchup_models FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER matchup_models_no_truncate BEFORE TRUNCATE ON matchup_models FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- Use this view to score forecasts. After the forecast, a kickoff can change in the calendar, in the imported match, or in both, and no
-- timestamp proves which one is newer. So neither overrides the other:
--   pre_match = true   made before every kickoff we know of; false = made after all of them
--   pre_match = NULL   the two disagree and the forecast lies between them: do not score it until one is refreshed
-- Score only rows with pre_match AND match_finished: until the match is imported, its real kickoff is not confirmed.
CREATE VIEW matchup_predictions_checked AS
SELECT p.*, f.start_time_utc AS calendar_kickoff_at, m.kickoff_at AS match_kickoff_at, coalesce(m.status = 'finished', false) AS match_finished,
  CASE WHEN p.predicted_at < least(f.start_time_utc, m.kickoff_at) THEN true        -- least/greatest skip a missing match
       WHEN p.predicted_at >= greatest(f.start_time_utc, m.kickoff_at) THEN false END AS pre_match
FROM matchup_predictions p
JOIN season_fixtures f ON f.source = p.source AND f.source_match_id = p.source_match_id
LEFT JOIN matches m ON m.source = p.source AND m.source_id = p.source_match_id;
