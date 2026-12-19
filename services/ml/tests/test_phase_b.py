"""Read layer (NULL -> 0 rule) and the Phase B baselines: no leakage, exact means, honest verdicts. No database needed."""
import re
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from fa_ml import baselines as b
from fa_ml.dataset import TEAM_STATS, player_sql, resolve_zeros, team_sql

T0 = datetime(2026, 8, 22, 15, tzinfo=timezone.utc)


def season(weeks=12, teams=20, seed=1):
    """Round-robin-like season of synthetic counts: team 0 shoots a lot, team 19 little."""
    rng = np.random.default_rng(seed)
    rows, mid = [], 0
    for w in range(weeks):
        order = [(i + w) % teams for i in range(teams)] if w % 2 else [(i * 3 + w) % teams for i in range(teams)]
        order = list(dict.fromkeys(order)) if len(set(order)) == teams else list(rng.permutation(teams))
        for i in range(0, teams, 2):
            mid += 1
            for side, (t, o) in enumerate(((order[i], order[i + 1]), (order[i + 1], order[i]))):
                rows.append({"match_id": mid, "kickoff_at": T0 + timedelta(weeks=w), "team_id": int(t), "opp_id": int(o),
                             "is_home": 1 - side, "y": float(rng.poisson(18 - 0.6 * t))})
    return rows


def test_null_becomes_zero_only_with_event_proof():
    vals, p = resolve_zeros([3.0, None, 1.0, None], [3, 0, 1, 2], "corners")
    assert vals == [3.0, 0.0, 1.0, None]                   # an unexplained NULL stays unknown
    assert (p.proven_zero, p.left_unknown, p.valid) == (1, 1, True)


def test_null_stays_unknown_when_events_do_not_match_the_source():
    vals, p = resolve_zeros([3.0, None], [4, 0], "corners")
    assert vals == [3.0, None] and not p.valid
    vals, _ = resolve_zeros([None, None], [0, 0], "corners")   # nothing to check the event definition against
    assert vals == [None, None]


def test_queries_only_select():
    for sql in (team_sql(), player_sql()):
        assert sql.startswith("SELECT")
        assert not re.search(r"\b(insert|update|delete|alter|create|drop|truncate)\b", sql, re.I)
    assert len({s.key for s in TEAM_STATS}) == len(TEAM_STATS)


def test_team_baselines_by_hand():
    train = [{"match_id": i, "kickoff_at": T0 + timedelta(days=i), "team_id": 1, "is_home": i % 2, "y": float(i)} for i in range(7)]
    train.append({"match_id": 9, "kickoff_at": T0, "team_id": 2, "is_home": 1, "y": 11.0})
    m = b.team_means(train, {"team_id": 1, "is_home": 1}, "y")
    assert m == {"league_mean": 4.0, "season_avg": 3.0, "last5": 4.0, "home_away": 3.0}
    assert b.team_means(train, {"team_id": 3, "is_home": 1}, "y")["season_avg"] == 4.0   # unseen team: league mean


def test_forecasts_do_not_depend_on_the_present_or_future():
    rows = season()
    before, info = b.run_means(rows, "y", b.team_means, b.BASELINES)
    models = b.existing_models(rows, "y", before["league_mean"])
    last = max(r["kickoff_at"] for r in rows)
    changed = [{**r, "y": r["y"] + 50} if r["kickoff_at"] == last else r for r in rows]
    after, _ = b.run_means(changed, "y", b.team_means, b.BASELINES)
    models2 = b.existing_models(changed, "y", after["league_mean"])
    assert info["folds"] == 6 and min(info["train_matches"]) == 60
    for old, new in [(before[n], after[n]) for n in b.BASELINES] + [(models[n], models2[n]) for n in models]:
        assert [p.mean for p in old] == [p.mean for p in new]
        assert all(np.array_equal(p.pmf, q.pmf) for p, q in zip(old, new))


def test_player_forecast_ignores_actual_minutes():
    rng = np.random.default_rng(3)
    train = [{"match_id": i, "kickoff_at": T0 + timedelta(days=i), "player_id": p, "team_id": 1, "is_home": i % 2, "is_starter": int(p < 8),
              "position": "FW" if p < 8 else "Sub", "minutes_played": 90.0 if p < 8 else 20.0, "y": float(rng.poisson(1))} for i in range(6) for p in range(11)]
    row = {"player_id": 2, "is_home": 1, "is_starter": 1, "minutes_played": 90.0}
    f = b.player_means_factory()
    assert f(train, row, "y") == f(train, {**row, "minutes_played": 5.0}, "y")
    m = f(train, {**row, "player_id": 10, "is_starter": 0}, "y")
    assert m["per90_shrunk_lineup"] < f(train, row, "y")["per90_shrunk_lineup"]    # 20 minutes is not 90 minutes


def test_position_tie_is_deterministic():
    rows = [{"player_id": 1, "kickoff_at": T0, "position": pos, "minutes_played": 90.0, "is_starter": s, "y": 1.0} for pos, s in (("MC", 1), ("FW", 1), ("Sub", 0))]
    assert b.player_context(rows, "y")["group"][1] == "ATT"      # not the order of a hashed set


def test_real_signal_beats_and_noise_does_not():
    rows = season(weeks=15)
    preds, _ = b.run_means(rows, "y", b.team_means, b.BASELINES)
    assert b.evaluate(preds, ("league_mean",), ("season_avg",))["vs_best"]["season_avg"]["verdict"] == "BEATS"
    rng = np.random.default_rng(5)
    noise = [{**r, "y": float(rng.poisson(5))} for r in rows]
    preds, _ = b.run_means(noise, "y", b.team_means, b.BASELINES)
    assert b.evaluate(preds, ("league_mean",), ("last5",))["vs_best"]["last5"]["verdict"] != "BEATS"


def test_distributions_and_scores():
    for alpha in (0.0, 0.2):
        pmf = b.count_pmf(5.0, alpha)
        assert pmf.sum() == pytest.approx(1, abs=1e-4)
        assert (pmf * np.arange(len(pmf))).sum() == pytest.approx(5, abs=1e-2)
    rng = np.random.default_rng(0)
    draws = rng.normal(0, 2, 200_000)
    sampled = np.abs(draws - 1).mean() - 0.5 * np.abs(draws[:100_000] - draws[100_000:]).mean()
    assert b.normal_crps(1.0, 0.0, 2.0) == pytest.approx(sampled, abs=0.02)
    y = rng.negative_binomial(5, 5 / (5 + 10), 20_000).astype(float)
    assert b.moment_alpha([(v, 10.0) for v in y]) == pytest.approx(0.2, abs=0.02)
