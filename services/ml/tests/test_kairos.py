"""KAIROS research code: the order of time, missing counts, and the joint table. The TypeScript copy is compared in packages/analytics/test/kairos.test.ts."""
import numpy as np
import pandas as pd
import pytest

from fa_ml.kairos import walk as W
from fa_ml.kairos.engine import DEFAULTS, joint, total


def season(n_weeks=6, seed=3) -> pd.DataFrame:
    rng, rows = np.random.default_rng(seed), []
    for w in range(n_weeks):
        order = rng.permutation(6)
        for i in range(3):
            h, a = int(order[i]), int(order[i + 3])
            k = pd.Timestamp("2026-08-22T15:00Z") + pd.Timedelta(weeks=w)
            y = rng.poisson(1.7, 2)
            for home, t, o, v in ((1, h, a, y[0]), (0, a, h, y[1])):
                rows.append({"match_id": 10 * w + i, "competition": 2, "season": "2026/2027", "k": k, "week": pd.Timestamp("2026-08-18") + pd.Timedelta(weeks=w),
                             "team": t, "opp": o, "home": home, "offsides": float(v), "manager": f"Coach {t}"})
    return pd.DataFrame(rows)


def test_a_result_never_changes_a_forecast_of_its_own_or_an_earlier_week():
    rows = season()
    changed = rows.copy()
    late = changed.week >= changed.week.unique()[3]
    changed.loc[late, "offsides"] += 5
    for p in (DEFAULTS, {**DEFAULTS, "mgr_keep_att": .6, "mgr_keep_def": .7, "mgr_move": .1}):
        out = []
        for r in (rows, changed):
            m = W.matches(r)
            out.append(W.run(W.batches(m), len(m), p)[0])
        same = (m.week <= m.week.unique()[3]).to_numpy()
        assert np.array_equal(out[0][same], out[1][same])
        assert not np.allclose(out[0][~same], out[1][~same])


def test_a_missing_count_is_refused_and_not_read_as_zero():
    rows = season()
    rows.loc[4, "offsides"] = np.nan
    with pytest.raises(ValueError, match="never read as 0"):
        W.matches(rows)


def test_total_is_the_sum_of_the_joint_table():
    t = joint(np.array([[.5, .7]]), np.array([[[.05, .01], [.01, .04]]]), 20.)
    x = total(t)[0]
    assert abs(t.sum() - 1) < 1e-9 and abs(x.sum() - 1) < 1e-9
    k = np.arange(t.shape[1])
    assert abs(x @ np.arange(len(x)) - (t[0].sum(1) @ k + t[0].sum(0) @ k)) < 1e-9
    assert abs(x[2] - (t[0, 0, 2] + t[0, 1, 1] + t[0, 2, 0])) < 1e-12
