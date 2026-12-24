-- 017: bookmaker prices entered by hand for any market of the prediction archive (throw-ins and fouls first).
-- Additive only: two new tables and three functions. No existing table, row, view, function or trigger changes. No model reads any of it.
-- Offsides keep their own table (016). IF NOT EXISTS / OR REPLACE for the same reason as in 014.
--
-- A row is one price: a side, a line, Over and Under. It names the archived forecasts it was compared with (one for each model of the market), and
-- both are append-only, so every comparison can be repeated from the archive. No comparison is stored.

CREATE TABLE IF NOT EXISTS market_odds (
  id                   BIGSERIAL PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('REAL', 'TEST')),   -- named with every save; TEST never enters an evaluation
  source               TEXT NOT NULL DEFAULT 'whoscored',
  source_match_id      INTEGER NOT NULL,
  home_team_source_id  INTEGER NOT NULL,
  away_team_source_id  INTEGER NOT NULL,
  market               TEXT NOT NULL,                                    -- as in matchup_predictions, e.g. 'team_throw_ins'
  side                 TEXT NOT NULL CHECK (side IN ('home', 'away', 'total')),
  bookmaker_id         INTEGER NOT NULL REFERENCES bookmakers(id),
  line                 NUMERIC NOT NULL CHECK (line > 0 AND line <= 200 AND line * 4 = trunc(line * 4)),
  over_odds            NUMERIC NOT NULL CHECK (over_odds > 1 AND over_odds <= 1000),
  under_odds           NUMERIC NOT NULL CHECK (under_odds > 1 AND under_odds <= 1000),
  -- Checked by the guard below. No foreign key, for the reason given in 016.
  prediction_ids       BIGINT[] NOT NULL CHECK (cardinality(prediction_ids) BETWEEN 1 AND 10),
  -- Set by the trigger below, never by the caller:
  entered_at           TIMESTAMPTZ NOT NULL,
  kickoff_at           TIMESTAMPTZ NOT NULL,
  raw_calendar_id      BIGINT NOT NULL REFERENCES raw_calendar_data(id),
  FOREIGN KEY (source, source_match_id) REFERENCES season_fixtures(source, source_match_id),
  CONSTRAINT market_odds_before_kickoff CHECK (entered_at < kickoff_at)
);
CREATE INDEX IF NOT EXISTS market_odds_match_idx ON market_odds (market, source, source_match_id);
CREATE INDEX IF NOT EXISTS market_odds_bookmaker_idx ON market_odds (bookmaker_id);

-- A typing error noticed before kickoff. The price stays and is marked; the right one is entered as a new row.
CREATE TABLE IF NOT EXISTS market_odds_mistakes (
  odds_id    BIGINT PRIMARY KEY REFERENCES market_odds(id),
  marked_at  TIMESTAMPTZ NOT NULL                                        -- set by the trigger
);

-- The fixture, if the match has not started, by the rules of matchup_prediction_guard (011). Otherwise an error.
CREATE OR REPLACE FUNCTION market_odds_open_fixture(src TEXT, match_id INTEGER, at TIMESTAMPTZ) RETURNS season_fixtures LANGUAGE plpgsql AS $$
DECLARE f season_fixtures%ROWTYPE;
BEGIN
  SELECT * INTO f FROM season_fixtures x WHERE x.source = src AND x.source_match_id = match_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match % is not in the season calendar', match_id; END IF;
  IF at >= f.start_time_utc OR coalesce(f.elapsed, '') <> '' OR f.home_score IS NOT NULL OR f.away_score IS NOT NULL
     OR EXISTS (SELECT 1 FROM matches m WHERE m.source = src AND m.source_id = match_id AND (m.status IS DISTINCT FROM 'scheduled' OR m.kickoff_at <= at)) THEN
    RAISE EXCEPTION 'match % has started or is not open for prices (kickoff %)', match_id, f.start_time_utc;
  END IF;
  RETURN f;
END $$;

CREATE OR REPLACE FUNCTION market_odds_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f season_fixtures%ROWTYPE; known INTEGER;
BEGIN
  NEW.entered_at := clock_timestamp();
  f := market_odds_open_fixture(NEW.source, NEW.source_match_id, NEW.entered_at);
  IF (f.home_team_source_id, f.away_team_source_id) IS DISTINCT FROM (NEW.home_team_source_id, NEW.away_team_source_id) THEN
    RAISE EXCEPTION 'teams of match % differ from the season calendar', NEW.source_match_id;
  END IF;
  NEW.kickoff_at := f.start_time_utc;
  NEW.raw_calendar_id := f.raw_calendar_id;
  -- Each id once, and each the forecast of this match, market and side.
  SELECT count(*) INTO known FROM matchup_predictions p WHERE p.id = ANY(NEW.prediction_ids)
    AND (p.source, p.source_match_id, p.home_team_source_id, p.away_team_source_id, p.market, p.side)
      = (NEW.source, NEW.source_match_id, NEW.home_team_source_id, NEW.away_team_source_id, NEW.market, NEW.side);
  IF known <> cardinality(NEW.prediction_ids) THEN
    RAISE EXCEPTION 'predictions % are not all archived forecasts of this match, market and side', NEW.prediction_ids;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER market_odds_guard BEFORE INSERT ON market_odds FOR EACH ROW EXECUTE FUNCTION market_odds_guard();

-- Only before kickoff: afterwards nobody may take back a price because of the result.
CREATE OR REPLACE FUNCTION market_odds_mistake_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o market_odds%ROWTYPE;
BEGIN
  SELECT * INTO o FROM market_odds WHERE id = NEW.odds_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'price % does not exist', NEW.odds_id; END IF;
  NEW.marked_at := clock_timestamp();
  PERFORM market_odds_open_fixture(o.source, o.source_match_id, NEW.marked_at);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER market_odds_mistakes_guard BEFORE INSERT ON market_odds_mistakes FOR EACH ROW EXECUTE FUNCTION market_odds_mistake_guard();

-- Append-only, TRUNCATE included.
CREATE OR REPLACE TRIGGER market_odds_immutable BEFORE UPDATE OR DELETE ON market_odds FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE OR REPLACE TRIGGER market_odds_no_truncate BEFORE TRUNCATE ON market_odds FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE OR REPLACE TRIGGER market_odds_mistakes_immutable BEFORE UPDATE OR DELETE ON market_odds_mistakes FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE OR REPLACE TRIGGER market_odds_mistakes_no_truncate BEFORE TRUNCATE ON market_odds_mistakes FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
