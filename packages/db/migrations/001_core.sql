-- 001_core.sql — core football data model
-- Conventions:
--   * Every entity coming from a source keeps (source, source_id) with a UNIQUE constraint -> safe upserts, no duplicates.
--   * Missing values are NULL. Nothing is defaulted to 0 unless the source said 0.
--   * Raw payloads are kept forever in raw_match_data so normalized tables can be rebuilt.

CREATE TABLE competitions (
  id            SERIAL PRIMARY KEY,
  source        TEXT NOT NULL DEFAULT 'whoscored',
  source_id     INTEGER,                 -- WhoScored tournament id (e.g. 2 = Premier League)
  region_source_id INTEGER,              -- WhoScored region id (252 = England)
  name          TEXT NOT NULL,
  country       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, source_id)
);

CREATE TABLE seasons (
  id               SERIAL PRIMARY KEY,
  competition_id   INTEGER NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  source_id        INTEGER,              -- WhoScored season id
  stage_source_id  INTEGER,              -- WhoScored stage id
  name             TEXT NOT NULL,        -- '2026/2027'
  expected_matches INTEGER,              -- 380 for a 20-team league; NULL until known
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (competition_id, name)
);

CREATE TABLE teams (
  id          SERIAL PRIMARY KEY,
  source      TEXT NOT NULL DEFAULT 'whoscored',
  source_id   INTEGER NOT NULL,
  name        TEXT NOT NULL,
  country     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, source_id)
);

CREATE TABLE players (
  id          SERIAL PRIMARY KEY,
  source      TEXT NOT NULL DEFAULT 'whoscored',
  source_id   INTEGER NOT NULL,          -- players are identified by source id, never by name
  name        TEXT NOT NULL,
  height_cm   INTEGER,
  weight_kg   INTEGER,
  last_known_age INTEGER,
  last_team_id INTEGER REFERENCES teams(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, source_id)
);
CREATE INDEX players_name_idx ON players (lower(name));

CREATE TABLE referees (
  id          SERIAL PRIMARY KEY,
  source      TEXT NOT NULL DEFAULT 'whoscored',
  source_id   INTEGER NOT NULL,
  name        TEXT NOT NULL,
  first_name  TEXT,
  last_name   TEXT,
  UNIQUE (source, source_id)
);

-- import_status lifecycle: pending (known fixture, not processed) -> imported | partial | failed
CREATE TABLE matches (
  id                SERIAL PRIMARY KEY,
  source            TEXT NOT NULL DEFAULT 'whoscored',
  source_id         INTEGER NOT NULL,
  source_url        TEXT,
  competition_id    INTEGER REFERENCES competitions(id),
  season_id         INTEGER REFERENCES seasons(id),
  round             TEXT,
  home_team_id      INTEGER REFERENCES teams(id),
  away_team_id      INTEGER REFERENCES teams(id),
  kickoff_at        TIMESTAMPTZ,
  source_start_time TEXT,                -- exactly as the source wrote it
  venue_name        TEXT,
  attendance        INTEGER,
  referee_id        INTEGER REFERENCES referees(id),
  home_manager      TEXT,
  away_manager      TEXT,
  home_score        INTEGER,
  away_score        INTEGER,
  ht_home_score     INTEGER,
  ht_away_score     INTEGER,
  et_home_score     INTEGER,
  et_away_score     INTEGER,
  pk_home_score     INTEGER,
  pk_away_score     INTEGER,
  source_status_code INTEGER,
  status            TEXT,                -- scheduled | live | finished | postponed | unknown
  elapsed           TEXT,
  max_minute        INTEGER,
  weather_code      TEXT,
  home_average_age  NUMERIC(5,2),
  away_average_age  NUMERIC(5,2),
  import_status     TEXT NOT NULL DEFAULT 'pending'
                    CHECK (import_status IN ('pending','imported','partial','failed')),
  completeness      NUMERIC(5,2),         -- % of applicable checks collected
  last_raw_id       BIGINT,
  last_imported_at  TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, source_id),
  CHECK (home_team_id IS NULL OR home_team_id <> away_team_id)
);
CREATE INDEX matches_kickoff_idx ON matches (kickoff_at DESC);
CREATE INDEX matches_season_idx ON matches (season_id, kickoff_at);
CREATE INDEX matches_home_idx ON matches (home_team_id);
CREATE INDEX matches_away_idx ON matches (away_team_id);
CREATE INDEX matches_import_status_idx ON matches (import_status);

-- Raw source payloads: append-only, one row per distinct payload version.
CREATE TABLE raw_match_data (
  id               BIGSERIAL PRIMARY KEY,
  source           TEXT NOT NULL DEFAULT 'whoscored',
  source_match_id  INTEGER NOT NULL,
  source_url       TEXT,
  capture_method   TEXT NOT NULL,          -- 'browser-capture' | 'file' | ...
  captured_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload_sha256   TEXT NOT NULL,
  payload_bytes    INTEGER NOT NULL,
  payload          JSONB NOT NULL,         -- the complete original object, untouched
  page_meta        JSONB,                  -- breadcrumb / header info read from the page
  UNIQUE (source, source_match_id, payload_sha256)
);
CREATE INDEX raw_match_data_match_idx ON raw_match_data (source, source_match_id, captured_at DESC);

CREATE TABLE stat_definitions (
  stat_key     TEXT PRIMARY KEY,         -- source key (e.g. 'shotsTotal') or 'derived:<key>'
  label        TEXT,
  category     TEXT,
  scope        TEXT NOT NULL CHECK (scope IN ('team','player','both')),
  aggregation  TEXT NOT NULL CHECK (aggregation IN ('sum','last','avg')),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Team statistics, one row per (match, team, stat). Tall format so that every stat the
-- source returns is kept without schema changes; pivoted in views/queries.
CREATE TABLE team_match_stats (
  match_id     INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id      INTEGER NOT NULL REFERENCES teams(id),
  stat_key     TEXT NOT NULL REFERENCES stat_definitions(stat_key),
  value        NUMERIC,
  provenance   TEXT NOT NULL DEFAULT 'source' CHECK (provenance IN ('source','derived')),
  by_minute    JSONB,                    -- source per-minute breakdown, preserved as given
  PRIMARY KEY (match_id, team_id, stat_key)
);
CREATE INDEX team_match_stats_key_idx ON team_match_stats (stat_key, team_id);

-- Every player listed for a match (starters + bench). played=false means "on the bench, did not play".
CREATE TABLE match_lineups (
  match_id          INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id           INTEGER NOT NULL REFERENCES teams(id),
  player_id         INTEGER NOT NULL REFERENCES players(id),
  shirt_no          INTEGER,
  position          TEXT,                -- source position code (e.g. 'DC', 'FWR', 'Sub')
  formation_slot    INTEGER,
  is_starter        BOOLEAN NOT NULL,
  is_captain        BOOLEAN,
  is_man_of_match   BOOLEAN,
  subbed_in_minute  INTEGER,             -- expanded minute
  subbed_out_minute INTEGER,
  minutes_played    INTEGER,             -- derived from expanded minutes; NULL if not derivable
  played            BOOLEAN NOT NULL,
  age               INTEGER,
  height_cm         INTEGER,
  weight_kg         INTEGER,
  source_attributes JSONB,               -- other per-player fields the source returned
  PRIMARY KEY (match_id, player_id)
);
CREATE INDEX match_lineups_player_idx ON match_lineups (player_id);
CREATE INDEX match_lineups_team_idx ON match_lineups (team_id, match_id);

CREATE TABLE player_match_stats (
  match_id     INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id    INTEGER NOT NULL REFERENCES players(id),
  team_id      INTEGER NOT NULL REFERENCES teams(id),
  stat_key     TEXT NOT NULL REFERENCES stat_definitions(stat_key),
  value        NUMERIC,
  provenance   TEXT NOT NULL DEFAULT 'source' CHECK (provenance IN ('source','derived')),
  by_minute    JSONB,
  PRIMARY KEY (match_id, player_id, stat_key),
  FOREIGN KEY (match_id, player_id) REFERENCES match_lineups(match_id, player_id) ON DELETE CASCADE
);
CREATE INDEX player_match_stats_key_idx ON player_match_stats (stat_key, player_id);

CREATE TABLE match_formations (
  match_id              INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id               INTEGER NOT NULL REFERENCES teams(id),
  seq                   INTEGER NOT NULL,
  source_formation_id   INTEGER,
  formation_name        TEXT,
  period                INTEGER,
  start_minute_expanded INTEGER,
  end_minute_expanded   INTEGER,
  captain_player_id     INTEGER REFERENCES players(id),
  player_source_ids     INTEGER[],
  jersey_numbers        INTEGER[],
  formation_slots       INTEGER[],
  formation_positions   JSONB,
  sub_on_player_source_id  INTEGER,
  sub_off_player_source_id INTEGER,
  PRIMARY KEY (match_id, team_id, seq)
);

CREATE TABLE match_events (
  id                 BIGSERIAL PRIMARY KEY,
  match_id           INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  source_event_id    BIGINT NOT NULL,      -- source global event id
  team_event_id      INTEGER,              -- source per-team sequence id (eventId)
  team_id            INTEGER REFERENCES teams(id),
  player_id          INTEGER REFERENCES players(id),
  related_event_id   INTEGER,
  related_player_id  INTEGER REFERENCES players(id),
  period             INTEGER,
  period_name        TEXT,
  minute             INTEGER,
  second             INTEGER,
  expanded_minute    INTEGER,
  type_id            INTEGER,
  type_name          TEXT NOT NULL,
  outcome            TEXT,
  x NUMERIC, y NUMERIC, end_x NUMERIC, end_y NUMERIC,
  goal_mouth_y NUMERIC, goal_mouth_z NUMERIC, blocked_x NUMERIC, blocked_y NUMERIC,
  is_touch           BOOLEAN,
  is_shot            BOOLEAN,
  is_goal            BOOLEAN,
  is_own_goal        BOOLEAN,
  card_type          TEXT,
  qualifiers         JSONB,               -- array of {type, value} exactly as provided
  satisfied_event_types INTEGER[],
  UNIQUE (match_id, source_event_id)
);
CREATE INDEX match_events_match_time_idx ON match_events (match_id, period, minute, second);
CREATE INDEX match_events_type_idx ON match_events (type_name);
CREATE INDEX match_events_player_idx ON match_events (player_id);

CREATE TABLE shot_events (
  event_id          BIGINT PRIMARY KEY REFERENCES match_events(id) ON DELETE CASCADE,
  match_id          INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id           INTEGER REFERENCES teams(id),
  player_id         INTEGER REFERENCES players(id),
  period            INTEGER,
  minute            INTEGER,
  second            INTEGER,
  outcome           TEXT NOT NULL,       -- goal | saved | missed | post | blocked
  source_type_name  TEXT,
  x NUMERIC, y NUMERIC,
  goal_mouth_y NUMERIC, goal_mouth_z NUMERIC,
  blocked_x NUMERIC, blocked_y NUMERIC,
  body_part         TEXT,               -- from qualifiers; NULL when the source gives none
  situation         TEXT,
  is_big_chance     BOOLEAN,
  is_penalty        BOOLEAN,
  is_own_goal       BOOLEAN,
  is_on_target      BOOLEAN,
  in_box            BOOLEAN,            -- derived from x/y using pitch geometry; NULL if no coords
  assist_event_source_id INTEGER,
  assist_player_id  INTEGER REFERENCES players(id),
  xg                NUMERIC             -- only when the source provides it; never estimated here
);
CREATE INDEX shot_events_match_idx ON shot_events (match_id);
CREATE INDEX shot_events_player_idx ON shot_events (player_id);

CREATE TABLE substitutions (
  match_id          INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id           INTEGER NOT NULL REFERENCES teams(id),
  player_off_id     INTEGER REFERENCES players(id),
  player_on_id      INTEGER REFERENCES players(id),
  period            INTEGER,
  minute            INTEGER,
  expanded_minute   INTEGER,
  source_event_off  BIGINT,
  source_event_on   BIGINT,
  PRIMARY KEY (match_id, team_id, player_on_id)
);

CREATE TABLE data_import_jobs (
  id               BIGSERIAL PRIMARY KEY,
  job_type         TEXT NOT NULL CHECK (job_type IN ('ingest','normalize','reprocess','discover')),
  source           TEXT NOT NULL DEFAULT 'whoscored',
  source_match_id  INTEGER,
  raw_id           BIGINT REFERENCES raw_match_data(id),
  status           TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued','running','succeeded','partial','failed','cancelled')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by        TEXT,
  started_at       TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ,
  record_counts    JSONB,
  error            TEXT,
  log              JSONB NOT NULL DEFAULT '[]'::jsonb,
  requested_by     TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX data_import_jobs_status_idx ON data_import_jobs (status, next_attempt_at);
CREATE INDEX data_import_jobs_match_idx ON data_import_jobs (source_match_id, created_at DESC);

-- Validation results. One row per (match, check) for the latest validation run.
-- status distinguishes the four states the business requires.
CREATE TABLE data_audit (
  id           BIGSERIAL PRIMARY KEY,
  match_id     INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  job_id       BIGINT REFERENCES data_import_jobs(id) ON DELETE SET NULL,
  check_key    TEXT NOT NULL,
  entity       TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('collected','unavailable','failed','not_processed')),
  severity     TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warning','error')),
  message      TEXT NOT NULL,
  details      JSONB,
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, check_key)
);
CREATE INDEX data_audit_status_idx ON data_audit (status, severity);

-- Pivot of the most-used team stats (values stay NULL when not provided).
CREATE VIEW v_team_match_core AS
SELECT m.id AS match_id, m.season_id, m.kickoff_at, t.team_id,
       (t.team_id = m.home_team_id) AS is_home,
       CASE WHEN t.team_id = m.home_team_id THEN m.away_team_id ELSE m.home_team_id END AS opponent_id,
       CASE WHEN t.team_id = m.home_team_id THEN m.home_score ELSE m.away_score END AS goals_for,
       CASE WHEN t.team_id = m.home_team_id THEN m.away_score ELSE m.home_score END AS goals_against,
       max(t.value) FILTER (WHERE t.stat_key = 'possession')       AS possession,
       max(t.value) FILTER (WHERE t.stat_key = 'shotsTotal')       AS shots,
       max(t.value) FILTER (WHERE t.stat_key = 'shotsOnTarget')    AS shots_on_target,
       max(t.value) FILTER (WHERE t.stat_key = 'cornersTotal')     AS corners,
       max(t.value) FILTER (WHERE t.stat_key = 'offsidesCaught')   AS offsides,
       max(t.value) FILTER (WHERE t.stat_key = 'foulsCommited')    AS fouls,
       max(t.value) FILTER (WHERE t.stat_key = 'tackleSuccessful') AS tackles_won,
       max(t.value) FILTER (WHERE t.stat_key = 'totalSaves')       AS saves,
       max(t.value) FILTER (WHERE t.stat_key = 'derived:yellowCards') AS yellow_cards,
       max(t.value) FILTER (WHERE t.stat_key = 'derived:redCards')    AS red_cards
FROM team_match_stats t
JOIN matches m ON m.id = t.match_id
GROUP BY m.id, t.team_id;
