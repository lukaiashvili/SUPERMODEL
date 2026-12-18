-- 002_odds_models.sql — prepared structures for predictions and bookmaker odds (later stage).
-- Markets are defined explicitly with their settlement rules so different rules never mix.

CREATE TABLE markets (
  id               SERIAL PRIMARY KEY,
  market_key       TEXT NOT NULL UNIQUE,     -- e.g. 'team_shots_total', 'player_shots_on_target'
  scope            TEXT NOT NULL CHECK (scope IN ('match','team','player','goalkeeper')),
  stat_key         TEXT,                     -- which stat settles it (e.g. 'shotsTotal')
  settlement_rule  TEXT NOT NULL,            -- human-readable rule, e.g. '90 min + stoppage, ET excluded'
  includes_extra_time BOOLEAN NOT NULL DEFAULT false,
  void_rule        TEXT,                     -- e.g. 'player must start' / 'player must play 1 min'
  description      TEXT
);

CREATE TABLE bookmakers (
  id    SERIAL PRIMARY KEY,
  name  TEXT NOT NULL UNIQUE
);

CREATE TABLE odds_quotes (
  id              BIGSERIAL PRIMARY KEY,
  match_id        INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  market_id       INTEGER NOT NULL REFERENCES markets(id),
  bookmaker_id    INTEGER NOT NULL REFERENCES bookmakers(id),
  team_id         INTEGER REFERENCES teams(id),
  player_id       INTEGER REFERENCES players(id),
  selection       TEXT NOT NULL,             -- 'over' | 'under' | 'yes' | ...
  line            NUMERIC,
  decimal_odds    NUMERIC NOT NULL CHECK (decimal_odds > 1),
  quoted_at       TIMESTAMPTZ NOT NULL,
  is_closing      BOOLEAN NOT NULL DEFAULT false,
  implied_probability NUMERIC GENERATED ALWAYS AS (1 / decimal_odds) STORED,
  devigged_probability NUMERIC,
  source          TEXT
);
CREATE INDEX odds_quotes_match_idx ON odds_quotes (match_id, market_id);

CREATE TABLE model_runs (
  id             BIGSERIAL PRIMARY KEY,
  model_key      TEXT NOT NULL,              -- 'poisson_baseline', 'negbin_baseline', ...
  market_id      INTEGER REFERENCES markets(id),
  trained_until  TIMESTAMPTZ NOT NULL,       -- chronological cut-off (no leakage past this point)
  params         JSONB,
  metrics        JSONB,                      -- MAE, RMSE, Brier, LogLoss, calibration, coverage
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE model_predictions (
  id             BIGSERIAL PRIMARY KEY,
  model_run_id   BIGINT NOT NULL REFERENCES model_runs(id) ON DELETE CASCADE,
  match_id       INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id        INTEGER REFERENCES teams(id),
  player_id      INTEGER REFERENCES players(id),
  expected_value NUMERIC,                    -- predicted mean count
  distribution   JSONB,                      -- P(X=k) for k=0..n
  line           NUMERIC,
  prob_over      NUMERIC,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX model_predictions_match_idx ON model_predictions (match_id);

INSERT INTO markets (market_key, scope, stat_key, settlement_rule, description) VALUES
 ('team_shots_total',        'team',       'shotsTotal',       'Regular time incl. stoppage; extra time excluded', 'Team total shots'),
 ('team_shots_on_target',    'team',       'shotsOnTarget',    'Regular time incl. stoppage; extra time excluded', 'Team shots on target'),
 ('team_corners',            'team',       'cornersTotal',     'Regular time incl. stoppage; extra time excluded', 'Team corners'),
 ('team_offsides',           'team',       'offsidesCaught',   'Regular time incl. stoppage; extra time excluded', 'Team offsides'),
 ('team_fouls',              'team',       'foulsCommited',    'Regular time incl. stoppage; extra time excluded', 'Team fouls committed'),
 ('team_cards',              'team',       'derived:yellowCards', 'Yellow=1; rules for red vary by bookmaker — define per bookmaker before use', 'Team cards'),
 ('player_shots',            'player',     'shotsTotal',       'Player must play; regular time', 'Player shots'),
 ('player_shots_on_target',  'player',     'shotsOnTarget',    'Player must play; regular time', 'Player shots on target'),
 ('player_fouls',            'player',     'foulsCommited',    'Player must play; regular time', 'Player fouls committed'),
 ('player_tackles',          'player',     'tackleSuccessful', 'Player must play; regular time', 'Player tackles won'),
 ('goalkeeper_saves',        'goalkeeper', 'totalSaves',       'Goalkeeper must start; regular time', 'Goalkeeper saves');
