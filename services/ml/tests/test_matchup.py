"""The matchup model: no look-ahead, real opponent adjustment, coherent totals, strict labels. No database needed."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest

from fa_ml import baselines as b
from fa_ml import matchup as m
from fa_ml.models import fit

ROOT = Path(__file__).resolve().parents[3] / "packages" / "analytics"
MODEL = json.loads((ROOT / "src" / "matchup-model.json").read_text(encoding="utf-8"))
REPORT = json.loads((Path(__file__).resolve().parents[1] / "reports" / "matchup.json").read_text(encoding="utf-8"))
T0 = datetime(2026, 8, 22, 15, tzinfo=timezone.utc)


def league(weeks=12, n=20, seed=0, strength=0.4):
    """n teams; attack of team t grows with t, what it allows falls with t."""
    rng = np.random.default_rng(seed)
    e = np.linspace(-strength, strength, n)
    rows = []
    for w in range(weeks):
        order = rng.permutation(n)
        for k in range(n // 2):
            h, a = int(order[2 * k]), int(order[2 * k + 1])
            for t, o, home in ((h, a, 1), (a, h, 0)):
                rows.append({"match_id": w * 100 + k, "kickoff_at": T0 + timedelta(weeks=w), "team_id": t, "opp_id": o, "is_home": home,
                             "y": float(rng.poisson(10 * np.exp(0.2 * home + e[t] - e[o])))})
    return rows


def run(rows):
    return m.walk(rows, "y", False, {w: (9.5, 19.5) for w in range(40)})


def test_forecasts_do_not_change_when_later_results_change():
    rows = league()
    team, total, _ = run(rows)
    cut = T0 + timedelta(weeks=9)
    changed, changed_total, _ = run([{**r, "y": r["y"] * 5 + 3} if r["kickoff_at"] >= cut else r for r in rows])
    for name in ("matchup", "venue", "form5"):
        same = [(p, q) for p, q in zip(team[name], changed[name]) if p.block <= 9]
        assert len(same) > 40
        assert all(p.mean == q.mean and np.array_equal(p.pmf, q.pmf) for p, q in same)
    assert all(np.array_equal(p.pmf, q.pmf) for p, q in zip(total["matchup"], changed_total["matchup"]) if p.block <= 9)
    assert any(p.mean != q.mean for p, q in zip(team["form5"], changed["form5"]) if p.block > 9)


def test_knowing_the_opponent_helps_when_it_matters():
    team, _, _ = run(league(weeks=16))
    crps = {k: b.summarize(team[k])["crps"] for k in ("matchup", "team_only")}
    assert crps["matchup"] < 0.95 * crps["team_only"]


def test_same_average_against_harder_opponents_means_a_better_attack():
    rows = league(weeks=30, strength=0.0)
    for r in rows:              # team 19 allows half the usual number, team 0 twice as many
        r["y"] = 10.0 * {19: 0.5, 0: 2.0}.get(r["opp_id"], 1.0)
    extra = [{"match_id": 9000 + i, "kickoff_at": T0, "team_id": t, "opp_id": o, "is_home": i % 2, "y": 10.0} for i in range(20) for t, o in ((1, 19), (2, 0))]
    teams = list(range(20))
    f = fit(m.observations(rows + extra, "y", teams), teams, "poisson", 1.0)
    assert f.attack[1] > f.attack[2] + 0.3


def test_venue_effects_separate_home_and_away_strength():
    rows = league(weeks=40, strength=0.0)
    for r in rows:
        r["y"] = 20.0 if r["team_id"] == 3 and r["is_home"] else 10.0
    teams = list(range(20))
    f = fit(m.observations(rows, "y", teams), teams, "poisson", 1.0, 1.0)
    assert f.mean(3, 5, True) / f.mean(3, 5, False) > 1.5 > f.mean(4, 5, True) / f.mean(4, 5, False)


def test_gaussian_shares_of_one_match_add_up_to_100():
    rng = np.random.default_rng(1)
    rows = []
    for r in league():
        if r["is_home"]:
            v = float(rng.normal(52, 8))
            rows += [{**r, "y": v}, {**r, "team_id": r["opp_id"], "opp_id": r["team_id"], "is_home": 0, "y": 100 - v}]
    teams = list(range(20))
    f = fit(m.observations(rows, "y", teams), teams, "gaussian", 10.0)
    assert f.mean(2, 7, True) + f.mean(7, 2, False) == pytest.approx(100, abs=1e-6)


@pytest.mark.parametrize("mu,nu,alpha", [(4.3, 3.6, 0.05), (14, 11, 0.05), (480, 390, 0.04)])
def test_joint_total_keeps_both_means_and_its_spread_follows_the_correlation(mu, nu, alpha):
    p, q = b.count_pmf(mu, alpha), b.count_pmf(nu, alpha)
    sd = {}
    for rho in (-0.6, 0.0, 0.6):
        t = m.joint_total(p, q, rho)
        k = np.arange(len(t))
        assert t.sum() == pytest.approx(1, abs=1e-6) and t @ k == pytest.approx(mu + nu, rel=2e-3)
        sd[rho] = np.sqrt(t @ k ** 2 - (t @ k) ** 2)
    assert sd[-0.6] < 0.8 * sd[0.0] and sd[0.6] > 1.1 * sd[0.0]
    assert np.allclose(m.joint_total(p, q, 1e-6), np.convolve(p, q), atol=1e-5)


def test_spread_recovers_overdispersion_and_form_weight_ignores_noise():
    rng = np.random.default_rng(3)
    mu = rng.uniform(5, 15, 4000)
    y = rng.negative_binomial(10, 10 / (10 + mu))
    assert m.spread_of(list(zip(y, mu)), False) == pytest.approx(0.1, abs=0.02)
    x = rng.normal(0, 0.2, 4000)
    assert abs(m.form_weight(list(zip(y, mu, x)), False)) < 0.12
    y2 = rng.poisson(mu * np.exp(0.8 * x))
    assert m.form_weight(list(zip(y2, mu, x)), False) == pytest.approx(0.8, abs=0.1)


def status(nonzero=300, pct=-5.0, p=0.01, ci=(-8, -2), mae=-3.0, league_pct=-5.0, z=0.5):
    return m.status({"vs_best": {"pct": pct, "p_holm": p, "match_ci": ci, "mae_pct": mae}, "vs_league": {"pct": league_pct},
                     "methods": {"matchup": {"coverage": {"80": {"z": z}, "95": {"z": 0.0}}}}}, "matchup", nonzero)


def test_status_rules():
    assert status() == ("validated", [])
    assert status(p=0.2)[0] == "preliminary" and status(mae=1.0)[0] == "preliminary"
    assert status(pct=1.0, ci=(-2, 4)) == ("preliminary", ["simple_average_as_good"])
    assert status(league_pct=0.1) == ("unavailable", ["no_better_than_league"])
    assert status(z=3.0) == ("unavailable", ["intervals_unreliable"]) and status(z=-3.0)[0] == "unavailable"
    assert status(pct=5.0, ci=(2, 8)) == ("unavailable", ["worse_than_simple_average"])
    assert status(nonzero=25) == ("unavailable", ["too_rare"])


def test_exported_model_matches_the_report_and_the_parity_numbers():
    assert MODEL["matches"] == REPORT["matches"] == 150 and len(MODEL["teams"]) == 20
    for x in MODEL["metrics"]:
        r = REPORT["metrics"][x["key"]]
        assert x["method"] == r["final"] and x["team"]["status"] == r["team"]["status"]
        assert (x["total"] or {}).get("status") == r.get("total", {}).get("status")
    stored = json.loads((ROOT / "test" / "matchup-parity.json").read_text(encoding="utf-8"))
    for got, want in zip(m.parity(MODEL), stored, strict=True):
        assert got["key"] == want["key"] and got["means"] == pytest.approx(want["means"], rel=1e-9)


def test_swapping_the_teams_or_the_opponent_changes_the_forecast():
    ids = [t["id"] for t in MODEL["teams"]]
    a, c, d = m.predict(MODEL, ids[0], ids[1]), m.predict(MODEL, ids[1], ids[0]), m.predict(MODEL, ids[0], ids[2])
    for k in ("shots", "shots_on_target", "passes", "possession"):
        assert a[k]["home"] != pytest.approx(c[k]["away"], rel=1e-6) and a[k]["home"] != pytest.approx(d[k]["home"], rel=1e-6)
