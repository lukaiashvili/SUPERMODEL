"""The audit's own tools must be right before they judge Phase B. No database needed."""
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from fa_ml import baselines as b
from fa_ml import phase_b_audit as a
from fa_ml.feature_data import group_share, home_effect
from fa_ml.metrics import crps

T0 = datetime(2026, 8, 22, 15, tzinfo=timezone.utc)


def test_energy_crps_agrees_with_the_cdf_form():
    for mu, alpha, y in ((2.0, 0.0, 5), (12.0, 0.1, 3), (400.0, 0.03, 520)):
        pmf = b.count_pmf(mu, alpha)
        assert a.energy_crps(pmf, y) == pytest.approx(crps(pmf, y), abs=1e-4)


def test_holm_is_monotone_and_never_below_the_raw_value():
    h = a.holm({"x": 0.01, "y": 0.04, "z": 0.03})
    assert h == pytest.approx({"x": 0.03, "z": 0.06, "y": 0.06})


def test_stress_sees_no_difference_between_equal_forecasts_and_a_clear_one_otherwise():
    rng = np.random.default_rng(0)
    ys = rng.poisson(5, 80)
    good = [b.Pred(i, 1, i // 10, float(y), 5.0, b.count_pmf(5.0, 0), None, 4.5) for i, y in enumerate(ys)]
    bad = [b.Pred(i, 1, i // 10, float(y), 11.0, b.count_pmf(11.0, 0), None, 4.5) for i, y in enumerate(ys)]
    assert a.stress(good, good, n=200)["p"] == 1.0
    s = a.stress(good, bad, n=500)
    assert s["pct"] < 0 and s["match_ci"][1] < 0 and s["p"] < 0.01


def test_coverage_expected_share_is_at_least_nominal():
    c = a.coverage([b.Pred(1, 1, 0, 3.0, 3.0, b.count_pmf(3.0, 0))])
    assert c["80"]["expected"] >= 0.8 and c["95"]["expected"] >= 0.95 and c["80"]["observed"] == 1.0


def test_direct_totals_use_only_earlier_weeks():
    rows = [{"match_id": w * 10 + m, "team_id": m * 2 + s, "kickoff_at": T0 + timedelta(weeks=w), "is_home": 1 - s, "y": float(w)}
            for w in range(8) for m in range(10) for s in (0, 1)]
    for p in a.direct_totals(rows, "y"):
        assert p.y == 2 * p.block and p.mean == pytest.approx(np.mean([2 * w for w in range(p.block)]))


def test_group_share_and_home_effect():
    g = np.repeat(np.arange(20), 15)
    rng = np.random.default_rng(1)
    assert group_share(rng.normal(size=300), g) < 0.06
    assert group_share(g + rng.normal(size=300) * 0.1, g) > 0.95
    rows = [{"match_id": m, "is_home": h, "y": m + 2.0 * h + (m % 2) * h} for m in range(10) for h in (0, 1)]
    assert home_effect(rows, "y")["diff"] == pytest.approx(2.5)
