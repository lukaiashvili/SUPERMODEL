"""End-to-end test of the ML runner against a throwaway PostgreSQL database.

Needs FA_TEST_PG_ADMIN_URL: a connection to a local server where a temporary database may be created
(never production). Creates fa_ml_test_<ts> (UTF8), applies the project's migrations, loads a synthetic
league, runs the service, checks what it wrote, and drops the database.
"""
import math
import os
import subprocess
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse, urlunparse

import numpy as np
import psycopg
import pytest

from fa_ml import run

ADMIN = os.environ.get("FA_TEST_PG_ADMIN_URL")
REPO = Path(__file__).resolve().parents[3]
pytestmark = pytest.mark.skipif(not ADMIN, reason="FA_TEST_PG_ADMIN_URL not set")


@pytest.fixture()
def db():
    name = f"fa_ml_test_{int(time.time() * 1000)}"
    with psycopg.connect(ADMIN, autocommit=True) as c:
        c.execute(f"CREATE DATABASE {name} ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'")
    u = urlparse(ADMIN)
    url = urlunparse(u._replace(path="/" + name))
    try:
        env = {**os.environ, "DATABASE_URL": url}
        subprocess.run(["node", "--import", "tsx", "packages/db/src/migrate.ts"], cwd=REPO, env=env, check=True, capture_output=True, shell=os.name == "nt")
        yield url
    finally:
        with psycopg.connect(ADMIN, autocommit=True) as c:
            c.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")


def load_league(url, rounds=24, upcoming_rounds=1, seed=11):
    rng = np.random.default_rng(seed)
    n = 20
    att = rng.normal(0, 0.25, n)
    dfn = rng.normal(0, 0.2, n)
    t0 = datetime(2025, 8, 15, 14, 0, tzinfo=timezone.utc)
    with psycopg.connect(url) as c, c.cursor() as cur:
        cur.execute("INSERT INTO competitions (source_id, region_source_id, name, country) VALUES (2, 252, 'Premier League', 'England') RETURNING id")
        comp = cur.fetchone()[0]
        cur.execute("INSERT INTO seasons (competition_id, name) VALUES (%s, '2025/2026') RETURNING id", (comp,))
        season = cur.fetchone()[0]
        ids = []
        for i in range(n):
            cur.execute("INSERT INTO teams (source_id, name) VALUES (%s, %s) RETURNING id", (1000 + i, f"Team {i}"))
            ids.append(cur.fetchone()[0])
        cur.execute("INSERT INTO stat_definitions (stat_key, scope, aggregation) VALUES ('cornersTotal','both','sum') ON CONFLICT DO NOTHING")
        src = 5000
        for rd in range(rounds + upcoming_rounds):
            perm = rng.permutation(n)
            finished = rd < rounds
            for i in range(0, n, 2):
                h, a = int(perm[i]), int(perm[i + 1])
                src += 1
                ko = t0 + timedelta(days=7 * rd, hours=int(rng.integers(0, 48))) if finished else datetime.now(timezone.utc) + timedelta(days=3, hours=i)
                cur.execute("""INSERT INTO matches (source_id, competition_id, season_id, home_team_id, away_team_id, kickoff_at, status)
                               VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id""", (src, comp, season, ids[h], ids[a], ko, "finished" if finished else "scheduled"))
                mid = cur.fetchone()[0]
                if not finished:
                    continue
                for team, opp, home in ((h, a, 1), (a, h, 0)):
                    y = rng.poisson(math.exp(math.log(5) + 0.1 * home + att[team] + dfn[opp]))
                    if rng.random() < 0.05:
                        continue   # source did not report it: no row (stays missing, never 0)
                    cur.execute("INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES (%s,%s,'cornersTotal',%s)", (mid, ids[team], int(y)))
        c.commit()
    return ids


def q(url, sql, *args):
    with psycopg.connect(url) as c, c.cursor() as cur:
        cur.execute(sql, args)
        return cur.fetchall() if cur.description else []


def test_runner_end_to_end(db, monkeypatch):
    load_league(db)
    monkeypatch.setenv("DATABASE_URL", db)
    monkeypatch.setattr(run, "MIN_TRAIN_MATCHES", 60)
    assert run.main(["--market", "team_corners"]) == 0

    runs = q(db, "SELECT model_key, purpose, status, metrics FROM model_runs ORDER BY id")
    backtests = {r[0]: r[3] for r in runs if r[1] == "backtest" and r[2] == "succeeded"}
    assert set(backtests) == {"league_mean", "poisson_team", "negbin_team"}
    assert {r[0] for r in runs if r[1] == "live"} == {"league_mean", "poisson_team", "negbin_team"}
    # The team model must beat the league average on held-out weeks.
    assert backtests["poisson_team"]["overall"]["log_loss"] < backtests["league_mean"]["overall"]["log_loss"]
    for m in backtests.values():
        assert m["overall"]["n"] > 100 and 0 <= m["overall"]["coverage_80"] <= 1

    # Every backtest forecast was made before its match and has been scored; live ones are not yet.
    leaks = q(db, "SELECT count(*) FROM forecast_history f JOIN matches m ON m.id=f.match_id WHERE f.training_cutoff >= m.kickoff_at")[0][0]
    assert leaks == 0
    unscored = q(db, "SELECT count(*) FROM forecast_history f WHERE purpose='backtest' AND NOT EXISTS (SELECT 1 FROM forecast_evaluations e WHERE e.forecast_id=f.id)")[0][0]
    assert unscored == 0
    live = q(db, "SELECT count(*), min(predicted_mean), max(predicted_mean) FROM forecast_history WHERE purpose='live'")[0]
    assert live[0] == 3 * 20 and 1 < float(live[1]) < float(live[2]) < 20
    dist = q(db, "SELECT predictive_distribution FROM forecast_history WHERE purpose='live' LIMIT 1")[0][0]
    assert abs(sum(dist["p"]) + dist["tail"] - 1) < 1e-5
    flags = q(db, "SELECT data_quality_flags FROM forecast_history WHERE purpose='live' LIMIT 1")[0][0]
    assert "source_omits_zero_counts" in flags   # corners: WhoScored leaves zero counts out

    # History is append-only, and a forecast that saw its own match is refused by the database.
    with pytest.raises(psycopg.errors.RaiseException, match="append-only"):
        q(db, "UPDATE forecast_history SET predicted_mean = 1 WHERE id = (SELECT min(id) FROM forecast_history)")
    with pytest.raises(psycopg.errors.RaiseException, match="append-only"):
        q(db, "DELETE FROM forecast_history")
    with pytest.raises(psycopg.errors.RaiseException, match="leakage"):
        q(db, """INSERT INTO forecast_history (model_run_id, purpose, match_id, market_type, team_id, model_name, model_version, training_cutoff,
                   feature_snapshot_version, predicted_mean, predicted_variance, predictive_distribution, predicted_quantiles)
                 SELECT (SELECT min(id) FROM model_runs), 'backtest', m.id, 'team_corners', m.home_team_id, 'x', '1', m.kickoff_at, 'v', 1, 1, '{}', '{}'
                   FROM matches m WHERE status='finished' LIMIT 1""")

    # Same data again: nothing is retrained or written.
    before = q(db, "SELECT count(*) FROM forecast_history")[0][0]
    assert run.main(["--market", "team_corners"]) == 0
    assert q(db, "SELECT count(*) FROM forecast_history")[0][0] == before

    # A scheduled match is played: its live forecasts get scored on the next run.
    mid, home, away = q(db, "SELECT id, home_team_id, away_team_id FROM matches WHERE status='scheduled' ORDER BY id LIMIT 1")[0]
    q(db, "UPDATE matches SET status='finished', kickoff_at = now() - interval '2 hours' WHERE id=%s", mid)
    q(db, "INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES (%s,%s,'cornersTotal',6), (%s,%s,'cornersTotal',3)", mid, home, mid, away)
    assert run.main(["--market", "team_corners"]) == 0
    evaluated = q(db, "SELECT count(*) FROM forecast_evaluations e JOIN forecast_history f ON f.id=e.forecast_id WHERE f.purpose='live' AND f.match_id=%s", mid)[0][0]
    assert evaluated == 3 * 2   # 3 models x 2 teams
    ops = q(db, "SELECT status FROM ops_runs WHERE task='ml-train' ORDER BY id")
    assert [o[0] for o in ops] == ["succeeded", "skipped", "succeeded"]


def test_runner_uses_only_approved_competitions(db, monkeypatch):
    ids = load_league(db)
    # A sample match from another league (finished, with stats) and a scheduled one: neither may be used.
    with psycopg.connect(db) as c, c.cursor() as cur:
        cur.execute("INSERT INTO competitions (source_id, region_source_id, name, country) VALUES (4, 206, 'LaLiga', 'Spain') RETURNING id")
        other = cur.fetchone()[0]
        cur.execute("""INSERT INTO matches (source_id, competition_id, home_team_id, away_team_id, kickoff_at, status)
                       VALUES (9001, %s, %s, %s, '2025-09-01T18:00:00Z', 'finished'),
                              (9002, %s, %s, %s, now() + interval '5 days', 'scheduled') RETURNING id""",
                    (other, ids[0], ids[1], other, ids[2], ids[3]))
        played = cur.fetchone()[0]
        cur.execute("INSERT INTO team_match_stats (match_id, team_id, stat_key, value) VALUES (%s,%s,'cornersTotal',40), (%s,%s,'cornersTotal',40)",
                    (played, ids[0], played, ids[1]))
        c.commit()
    monkeypatch.setenv("DATABASE_URL", db)
    monkeypatch.setattr(run, "MIN_TRAIN_MATCHES", 60)
    monkeypatch.setattr(run, "ML_COMPETITIONS", [2])
    assert run.main(["--market", "team_corners"]) == 0
    outside = q(db, """SELECT count(*) FROM forecast_history f JOIN matches m ON m.id=f.match_id
                         JOIN competitions c ON c.id=m.competition_id WHERE c.source_id <> 2""")[0][0]
    assert outside == 0
    assert q(db, "SELECT count(*) FROM forecast_history WHERE purpose='live'")[0][0] == 3 * 20


def test_runner_records_insufficient_data(db, monkeypatch):
    load_league(db, rounds=3)
    monkeypatch.setenv("DATABASE_URL", db)
    monkeypatch.setattr(run, "MIN_TRAIN_MATCHES", 60)
    assert run.main(["--market", "team_corners"]) == 0
    rows = q(db, "SELECT status, notes FROM model_runs")
    assert len(rows) == 1 and rows[0][0] == "skipped" and "insufficient data" in rows[0][1]
    assert q(db, "SELECT count(*) FROM forecast_history")[0][0] == 0
