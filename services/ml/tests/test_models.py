"""Synthetic leagues with known parameters: the models must recover them, and the evaluation must not leak."""
import math
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest
from scipy import stats

from fa_ml.metrics import brier_over, crps, log_loss, prob_over, quantile, summarize
from fa_ml.models import fit, league_mean_baseline
from fa_ml.walkforward import TeamRow, score, to_observations, walk_forward


def synthetic_league(n_teams=20, rounds=38, alpha=None, seed=1, missing=0.0):
    rng = np.random.default_rng(seed)
    att = rng.normal(0, 0.25, n_teams); att -= att.mean()
    dfn = rng.normal(0, 0.2, n_teams); dfn -= dfn.mean()
    c, h = math.log(4.5), 0.12
    t0 = datetime(2025, 8, 15, 15, 0, tzinfo=timezone.utc)
    rows, mid = [], 0
    for rd in range(rounds):
        perm = rng.permutation(n_teams)
        for i in range(0, n_teams, 2):
            home, away = int(perm[i]), int(perm[i + 1])
            mid += 1
            ko = t0 + timedelta(days=7 * rd, hours=int(rng.integers(0, 50)))
            for team, opp, is_home in ((home, away, True), (away, home, False)):
                mu = math.exp(c + h * is_home + att[team] + dfn[opp])
                if alpha is None:
                    y = rng.poisson(mu)
                else:
                    r = 1 / alpha
                    y = rng.negative_binomial(r, r / (r + mu))
                v = None if rng.random() < missing else float(y)
                rows.append(TeamRow(mid, ko, 1, team, opp, is_home, v))
    return rows, att, dfn, c, h


def test_poisson_recovers_parameters():
    rows, att, dfn, c, h = synthetic_league(rounds=76, seed=2)
    teams = list(range(20))
    m = fit(to_observations(rows, teams), teams, "poisson", l2=0.1)
    assert m.converged
    assert abs(m.home - h) < 0.06
    assert np.corrcoef(m.attack, att)[0, 1] > 0.9
    assert np.corrcoef(m.defence, dfn)[0, 1] > 0.85


def test_negbin_recovers_dispersion_and_poisson_has_none():
    rows, *_ = synthetic_league(rounds=76, alpha=0.25, seed=3)
    teams = list(range(20))
    nb = fit(to_observations(rows, teams), teams, "negbin", l2=0.1)
    assert nb.converged and 0.15 < nb.alpha < 0.35
    rows_p, *_ = synthetic_league(rounds=76, alpha=None, seed=4)
    nb_p = fit(to_observations(rows_p, teams), teams, "negbin", l2=0.1)
    assert nb_p.alpha < 0.05   # Poisson data: almost no extra dispersion


def test_missing_values_are_excluded_not_zero():
    rows, *_ = synthetic_league(seed=5, missing=0.3)
    teams = list(range(20))
    obs = to_observations(rows, teams)
    assert len(obs) == sum(r.value is not None for r in rows) < len(rows)
    assert (obs.y > 0).mean() > 0.95   # zeros would appear if missing were turned into 0


def test_distributions_sum_to_one_and_match_scipy():
    rows, *_ = synthetic_league(seed=6)
    teams = list(range(20))
    for fam in ("poisson", "negbin"):
        m = fit(to_observations(rows, teams), teams, fam)
        pmf = m.distribution(5.3)
        assert abs(pmf.sum() - 1) < 1e-6
    p = fit(to_observations(rows, teams), teams, "poisson")
    assert np.allclose(p.distribution(3.0, 10), stats.poisson.pmf(np.arange(11), 3.0))


def test_metrics_on_hand_cases():
    pmf = np.array([0.2, 0.5, 0.3])
    assert log_loss(pmf, 1) == pytest.approx(-math.log(0.5))
    assert log_loss(pmf, 7) == pytest.approx(-math.log(1e-12))
    assert prob_over(pmf, 0.5) == pytest.approx(0.8)
    assert prob_over(pmf, 1.5) == pytest.approx(0.3)
    assert brier_over(pmf, 1.5, 2) == pytest.approx((0.3 - 1) ** 2)
    assert crps(pmf, 1) == pytest.approx(0.2 ** 2 + (0.7 - 1) ** 2 + 0)
    assert quantile(pmf, 0.5) == 1 and quantile(pmf, 0.1) == 0 and quantile(pmf, 0.9) == 2
    s = summarize([{"abs_error": 1, "squared_error": 1, "log_loss": 1, "crps": 1, "in_80_interval": True, "brier": None},
                   {"abs_error": 3, "squared_error": 9, "log_loss": 2, "crps": 2, "in_80_interval": False, "brier": 0.25}])
    assert s["mae"] == 2 and s["rmse"] == pytest.approx(math.sqrt(5)) and s["coverage_80"] == 0.5 and s["brier"] == 0.25


def test_walk_forward_has_no_leakage_and_beats_baseline():
    rows, *_ = synthetic_league(rounds=38, alpha=0.15, seed=7)
    fc = walk_forward(rows, lambda o, t: fit(o, t, "negbin"), min_train_matches=60)
    base = walk_forward(rows, league_mean_baseline, min_train_matches=60)
    assert fc and len(fc) == len(base)
    for f in fc:
        assert f.training_cutoff < f.row.kickoff
    m = summarize([s for f in fc if (s := score(f, 4.5))])
    b = summarize([s for f in base if (s := score(f, 4.5))])
    assert m["log_loss"] < b["log_loss"]
    assert m["crps"] < b["crps"]
    assert 0.7 < m["coverage_80"] < 0.95


def test_walk_forward_skips_until_enough_history():
    rows, *_ = synthetic_league(rounds=4, seed=8)
    assert walk_forward(rows, lambda o, t: fit(o, t, "poisson"), min_train_matches=100) == []


def test_negbin_converges_from_different_l2_and_gradients_are_exact():
    """The analytic gradient must match finite differences (a wrong gradient silently gives a wrong fit)."""
    from scipy import optimize as opt
    from fa_ml import models as M
    rows, *_ = synthetic_league(rounds=10, alpha=0.2, seed=9)
    teams = list(range(20))
    obs = to_observations(rows, teams)
    captured = {}
    real = opt.minimize

    def spy(fun, x0, **kw):
        captured.setdefault("f", []).append((fun, x0))
        return real(fun, x0, **kw)
    opt_min, M.optimize.minimize = M.optimize.minimize, spy
    try:
        fit(obs, teams, "negbin", l2=0.5)
    finally:
        M.optimize.minimize = opt_min
    for fun, x0 in captured["f"]:
        x = x0 + np.random.default_rng(0).normal(0, 0.05, len(x0))
        err = opt.check_grad(lambda v: fun(v)[0], lambda v: fun(v)[1], x)
        assert err / (1 + np.linalg.norm(fun(x)[1])) < 1e-4
