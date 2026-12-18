-- Forecast history: every prediction ever made, append-only and immutable (enforced by the database).
-- Additive only: existing tables get new nullable columns, nothing is changed or removed.

ALTER TABLE model_runs ADD COLUMN model_version TEXT;
ALTER TABLE model_runs ADD COLUMN purpose TEXT CHECK (purpose IN ('backtest','live'));
ALTER TABLE model_runs ADD COLUMN status TEXT CHECK (status IN ('succeeded','skipped','failed'));
ALTER TABLE model_runs ADD COLUMN data_fingerprint TEXT;   -- which finished matches the run saw (skip when unchanged)
ALTER TABLE model_runs ADD COLUMN notes TEXT;

CREATE TABLE forecast_history (
  id                        BIGSERIAL PRIMARY KEY,
  model_run_id              BIGINT NOT NULL REFERENCES model_runs(id),
  purpose                   TEXT NOT NULL CHECK (purpose IN ('backtest','live')),
  match_id                  INTEGER NOT NULL REFERENCES matches(id),
  competition_id            INTEGER REFERENCES competitions(id),
  market_type               TEXT NOT NULL REFERENCES markets(market_key),
  team_id                   INTEGER REFERENCES teams(id),
  player_id                 INTEGER REFERENCES players(id),
  model_name                TEXT NOT NULL,
  model_version             TEXT NOT NULL,
  prediction_timestamp      TIMESTAMPTZ NOT NULL DEFAULT now(),
  training_cutoff           TIMESTAMPTZ NOT NULL,      -- latest kickoff the model was allowed to see
  feature_snapshot_version  TEXT NOT NULL,
  predicted_mean            NUMERIC NOT NULL,
  predicted_variance        NUMERIC NOT NULL,
  predictive_distribution   JSONB NOT NULL,            -- P(X=k) for k = 0..n (tail mass beyond n in "tail")
  predicted_quantiles       JSONB NOT NULL,            -- {"0.1": k, "0.5": k, "0.9": k}
  market_line               NUMERIC,
  probability_over          NUMERIC,
  probability_under         NUMERIC,
  line_probabilities        JSONB,                     -- P(over) for every half-integer line 0.5..n
  model_confidence          NUMERIC,
  data_quality_flags        JSONB NOT NULL DEFAULT '[]'::jsonb,
  CONSTRAINT forecast_history_scope CHECK (team_id IS NOT NULL OR player_id IS NOT NULL)
);
CREATE INDEX forecast_history_match ON forecast_history (match_id, market_type);
CREATE INDEX forecast_history_run ON forecast_history (model_run_id);

-- Outcome of a forecast, added once the match is played (also append-only).
CREATE TABLE forecast_evaluations (
  id              BIGSERIAL PRIMARY KEY,
  forecast_id     BIGINT NOT NULL UNIQUE REFERENCES forecast_history(id),
  actual_value    NUMERIC NOT NULL,
  abs_error       NUMERIC NOT NULL,
  squared_error   NUMERIC NOT NULL,
  log_loss        NUMERIC NOT NULL,           -- -log P(X = actual)
  crps            NUMERIC NOT NULL,
  brier           NUMERIC,                    -- at market_line, when there is one
  in_80_interval  BOOLEAN NOT NULL,
  evaluated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;
CREATE TRIGGER forecast_history_immutable BEFORE UPDATE OR DELETE ON forecast_history FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- No leakage: a forecast may only be built from matches that kicked off before the match it predicts.
CREATE FUNCTION forecast_no_leakage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k TIMESTAMPTZ;
BEGIN
  SELECT kickoff_at INTO k FROM matches WHERE id = NEW.match_id;
  IF k IS NULL THEN RAISE EXCEPTION 'forecast for match % without a kickoff time', NEW.match_id; END IF;
  IF NEW.training_cutoff >= k THEN
    RAISE EXCEPTION 'leakage: training_cutoff % is not before kickoff % of match %', NEW.training_cutoff, k, NEW.match_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER forecast_history_no_leakage BEFORE INSERT ON forecast_history FOR EACH ROW EXECUTE FUNCTION forecast_no_leakage();
CREATE TRIGGER forecast_evaluations_immutable BEFORE UPDATE OR DELETE ON forecast_evaluations FOR EACH ROW EXECUTE FUNCTION forbid_change();
