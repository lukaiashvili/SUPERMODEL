-- 016: bookmaker prices for KAIROS offside markets, entered by hand, each with the analysis it got at that moment.
-- Additive only: one new table, one function, one view. No existing table, row, view, function or trigger changes. KAIROS reads none of it.
-- (010 and 013 are reserved for other work; files are applied by name, so gaps are harmless.)
--
-- odds_quotes (002) cannot hold these: it needs a row in matches, which exists only once a match is imported after it was played; its rows can be
-- changed and deleted, and disappear with their match; and it keeps one price a row, without the forecast it was compared with.
-- The bookmakers table of 002 is used as it is.
-- IF NOT EXISTS / OR REPLACE for the same reason as in 014.

CREATE TABLE IF NOT EXISTS kairos_odds_snapshots (
  id                   BIGSERIAL PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('REAL', 'TEST')),   -- named with every save; TEST never enters an evaluation
  source               TEXT NOT NULL DEFAULT 'whoscored',
  source_match_id      INTEGER NOT NULL,
  home_team_source_id  INTEGER NOT NULL,
  away_team_source_id  INTEGER NOT NULL,
  side                 TEXT NOT NULL CHECK (side IN ('home', 'away', 'total')),
  bookmaker_id         INTEGER NOT NULL REFERENCES bookmakers(id),
  line                 NUMERIC NOT NULL CHECK (line > 0 AND line <= 30 AND line * 4 = trunc(line * 4)),
  over_odds            NUMERIC NOT NULL CHECK (over_odds > 1 AND over_odds <= 1000),
  under_odds           NUMERIC NOT NULL CHECK (under_odds > 1 AND under_odds <= 1000),
  -- The archived KAIROS forecast it was compared with. The guard below checks that it exists, and matchup_predictions is append-only, so it cannot
  -- vanish later. No foreign key: one would change how the existing archive answers TRUNCATE (its own append-only trigger would no longer speak first).
  prediction_id        BIGINT NOT NULL,
  value_model_sha256   TEXT NOT NULL REFERENCES matchup_models(sha256),        -- the calculation and its uncertainty table, stored byte for byte
  result               JSONB NOT NULL CHECK (result ?& ARRAY['status', 'engine', 'uncertainty', 'kairos', 'over', 'under', 'warnings']),
  replaces_id          BIGINT UNIQUE REFERENCES kairos_odds_snapshots(id),     -- a corrected typing error; the wrong row stays
  -- Set by the trigger below, never by the caller:
  entered_at           TIMESTAMPTZ NOT NULL,
  kickoff_at           TIMESTAMPTZ NOT NULL,
  raw_calendar_id      BIGINT NOT NULL REFERENCES raw_calendar_data(id),
  FOREIGN KEY (source, source_match_id) REFERENCES season_fixtures(source, source_match_id),
  CONSTRAINT kairos_odds_snapshots_before_kickoff CHECK (entered_at < kickoff_at)
);
CREATE INDEX IF NOT EXISTS kairos_odds_snapshots_match_idx ON kairos_odds_snapshots (source, source_match_id, side);
CREATE INDEX IF NOT EXISTS kairos_odds_snapshots_bookmaker_idx ON kairos_odds_snapshots (bookmaker_id);

-- The database decides the time and whether the match has started, by the rules of matchup_prediction_guard (011).
CREATE OR REPLACE FUNCTION kairos_odds_snapshot_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f season_fixtures%ROWTYPE; p matchup_predictions%ROWTYPE; r kairos_odds_snapshots%ROWTYPE; cutoff TIMESTAMPTZ;
BEGIN
  SELECT * INTO f FROM season_fixtures WHERE source = NEW.source AND source_match_id = NEW.source_match_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match % is not in the season calendar', NEW.source_match_id; END IF;
  IF (f.home_team_source_id, f.away_team_source_id) IS DISTINCT FROM (NEW.home_team_source_id, NEW.away_team_source_id) THEN
    RAISE EXCEPTION 'teams of match % differ from the season calendar', NEW.source_match_id;
  END IF;
  NEW.entered_at := clock_timestamp();
  NEW.kickoff_at := f.start_time_utc;
  NEW.raw_calendar_id := f.raw_calendar_id;
  IF NEW.entered_at >= f.start_time_utc OR coalesce(f.elapsed, '') <> '' OR f.home_score IS NOT NULL OR f.away_score IS NOT NULL
     OR EXISTS (SELECT 1 FROM matches m WHERE m.source = NEW.source AND m.source_id = NEW.source_match_id
                  AND (m.status IS DISTINCT FROM 'scheduled' OR m.kickoff_at <= NEW.entered_at)) THEN
    RAISE EXCEPTION 'match % has started or is not open for prices (kickoff %)', NEW.source_match_id, f.start_time_utc;
  END IF;
  SELECT * INTO p FROM matchup_predictions WHERE id = NEW.prediction_id;
  IF NOT FOUND OR p.market <> 'team_offsides' OR (p.source, p.source_match_id, p.home_team_source_id, p.away_team_source_id, p.side)
       IS DISTINCT FROM (NEW.source, NEW.source_match_id, NEW.home_team_source_id, NEW.away_team_source_id, NEW.side)
     OR p.forecast->>'role' IS DISTINCT FROM 'champion' THEN
    RAISE EXCEPTION 'prediction % is not the archived KAIROS champion forecast of this match and market', NEW.prediction_id;
  END IF;
  SELECT trained_until INTO cutoff FROM matchup_models WHERE sha256 = NEW.value_model_sha256;
  IF cutoff >= f.start_time_utc THEN RAISE EXCEPTION 'leakage: uncertainty measured until % is not before kickoff %', cutoff, f.start_time_utc; END IF;
  IF NEW.replaces_id IS NOT NULL THEN
    SELECT * INTO r FROM kairos_odds_snapshots WHERE id = NEW.replaces_id;
    IF NOT FOUND OR (r.source, r.source_match_id, r.side, r.kind) IS DISTINCT FROM (NEW.source, NEW.source_match_id, NEW.side, NEW.kind) THEN
      RAISE EXCEPTION 'a correction must replace a price of the same match, market and type';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER kairos_odds_snapshots_guard BEFORE INSERT ON kairos_odds_snapshots FOR EACH ROW EXECUTE FUNCTION kairos_odds_snapshot_guard();

-- Append-only, TRUNCATE included.
CREATE OR REPLACE TRIGGER kairos_odds_snapshots_immutable BEFORE UPDATE OR DELETE ON kairos_odds_snapshots FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE OR REPLACE TRIGGER kairos_odds_snapshots_no_truncate BEFORE TRUNCATE ON kairos_odds_snapshots FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- Use this view to evaluate. It holds only REAL prices that were not corrected later and were entered before every kickoff known for the match,
-- good and bad ones alike. Probabilities leave refunds out, for KAIROS and for the bookmaker.
--   actual   the count, only if it is proven as KAIROS itself requires it (complete event stream, stored value = events); otherwise NULL
--   latest   the last price of this bookmaker and market before kickoff: the nearest thing to a closing price among those entered
CREATE OR REPLACE VIEW kairos_odds_evaluation AS
SELECT s.id, s.entered_at, s.kickoff_at, s.source_match_id, f.tournament_source_id AS competition, s.side, b.name AS bookmaker, s.line, s.over_odds, s.under_odds,
  s.prediction_id, p.model_sha256 AS kairos_sha256, k.version AS kairos_version, s.value_model_sha256, v.version AS value_version, s.result->>'status' AS status,
  (s.result->'over'->>'probability')::float8 AS kairos_over, (s.result->'kairosII'->>'over')::float8 AS kairos_ii_over, (s.result->'over'->>'market')::float8 AS market_over,
  (s.result->'over'->>'ev')::float8 AS ev_over, (s.result->'under'->>'ev')::float8 AS ev_under,
  (s.result->'over'->>'evLow')::float8 AS ev_low_over, (s.result->'under'->>'evLow')::float8 AS ev_low_under,
  row_number() OVER (PARTITION BY s.source, s.source_match_id, s.side, s.bookmaker_id ORDER BY s.entered_at DESC, s.id DESC) = 1 AS latest,
  CASE WHEN h.proven THEN CASE s.side WHEN 'home' THEN h.yh WHEN 'away' THEN h.ya ELSE h.yh + h.ya END END AS actual
FROM kairos_odds_snapshots s
JOIN season_fixtures f ON f.source = s.source AND f.source_match_id = s.source_match_id
JOIN bookmakers b ON b.id = s.bookmaker_id
JOIN matchup_predictions p ON p.id = s.prediction_id
JOIN matchup_models k ON k.sha256 = p.model_sha256
JOIN matchup_models v ON v.sha256 = s.value_model_sha256
LEFT JOIN matches m ON m.source = s.source AND m.source_id = s.source_match_id
LEFT JOIN LATERAL (
  SELECT e.yh, e.ya, m.status = 'finished' AND EXISTS (SELECT 1 FROM stats_verified_matches x WHERE x.match_id = m.id) AND e.yh = coalesce(e.sh, 0) AND e.ya = coalesce(e.sa, 0) AS proven
  FROM (SELECT (SELECT count(*)::int FROM match_events e WHERE e.match_id = m.id AND e.type_name = 'OffsidePass' AND e.team_id = m.home_team_id) AS yh,
               (SELECT count(*)::int FROM match_events e WHERE e.match_id = m.id AND e.type_name = 'OffsidePass' AND e.team_id = m.away_team_id) AS ya,
               (SELECT value FROM team_match_stats t WHERE t.match_id = m.id AND t.team_id = m.home_team_id AND t.stat_key = 'offsidesCaught') AS sh,
               (SELECT value FROM team_match_stats t WHERE t.match_id = m.id AND t.team_id = m.away_team_id AND t.stat_key = 'offsidesCaught') AS sa) e
) h ON m.id IS NOT NULL
WHERE s.kind = 'REAL' AND NOT EXISTS (SELECT 1 FROM kairos_odds_snapshots c WHERE c.replaces_id = s.id) AND s.entered_at < least(f.start_time_utc, m.kickoff_at);
