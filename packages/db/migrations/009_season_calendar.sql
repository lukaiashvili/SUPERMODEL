-- WhoScored season calendar (fixtures), used ONLY to derive round numbers; WhoScored gives no round itself.
-- raw_calendar_data keeps every captured calendar payload unchanged (append-only, provenance).
-- season_fixtures is the latest calendar state per match, rebuilt from the raw payloads.
CREATE TABLE raw_calendar_data (
  id               BIGSERIAL PRIMARY KEY,
  source           TEXT NOT NULL DEFAULT 'whoscored',
  stage_source_id  INTEGER NOT NULL,
  month            TEXT NOT NULL CHECK (month ~ '^[0-9]{6}$'),   -- YYYYMM as requested from the source
  source_url       TEXT NOT NULL,
  payload          JSONB NOT NULL,
  payload_sha256   TEXT NOT NULL,
  capture_method   TEXT NOT NULL,
  capture_token_id INTEGER REFERENCES capture_tokens(id),
  requested_by     TEXT,
  captured_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, stage_source_id, month, payload_sha256)
);
CREATE TRIGGER raw_calendar_data_append_only BEFORE UPDATE OR DELETE ON raw_calendar_data
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE season_fixtures (
  source              TEXT NOT NULL DEFAULT 'whoscored',
  source_match_id     INTEGER NOT NULL,
  region_source_id    INTEGER NOT NULL,
  tournament_source_id INTEGER NOT NULL,
  season_source_id    INTEGER NOT NULL,
  stage_source_id     INTEGER NOT NULL,
  season_name         TEXT,
  home_team_source_id INTEGER NOT NULL,
  away_team_source_id INTEGER NOT NULL,
  home_team_name      TEXT,
  away_team_name      TEXT,
  start_time_utc      TIMESTAMPTZ NOT NULL,
  source_status_code  INTEGER,
  elapsed             TEXT,
  home_score          INTEGER,
  away_score          INTEGER,
  raw_calendar_id     BIGINT NOT NULL REFERENCES raw_calendar_data(id),
  round               INTEGER CHECK (round BETWEEN 1 AND 60),
  round_reason        TEXT,     -- derived | calendar_incomplete | postponed_or_cancelled | ordinal_mismatch | sequence_disrupted | round_conflict
  home_ordinal        INTEGER,
  away_ordinal        INTEGER,
  rounds_computed_at  TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, source_match_id),
  CHECK ((round IS NULL) = (round_reason IS DISTINCT FROM 'derived'))
);
CREATE INDEX season_fixtures_stage_idx ON season_fixtures (stage_source_id, start_time_utc);

ALTER TABLE matches ADD COLUMN round_reason TEXT;
