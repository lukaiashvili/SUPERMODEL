"""MAXIMUS research code: the order of time, missing counts, and the joint table. The TypeScript copy is compared in packages/analytics/test/maximus.test.ts."""
import numpy as np
import pandas as pd
import pytest

from fa_ml.kairos.engine import total
from fa_ml.maximus import walk as W
from fa_ml.maximus.engine import DEFAULTS, joint


def season(n_weeks=6, seed=3) -> pd.DataFrame:
    rng, rows = np.random.default_rng(seed), []
    for w in range(n_weeks):
        order = rng.permutation(6)
        for i in range(3):
            k = pd.Timestamp("2026-08-22T15:00Z") + pd.Timedelta(weeks=w)
            rows.append({"match_id": 10 * w + i, "competition": 2, "season": "2026/2027", "kickoff": k.isoformat(), "home": int(order[i]), "away": int(order[i + 3]),
                         **{f"{p}_{c}": v for p in "ha" for c, v in (("y", float(rng.poisson(18))), ("manager", "A B"), ("long", rng.uniform(.05, .2)), ("flank", rng.uniform(.3, .5)))}})
    return pd.DataFrame(rows)


def test_a_match_never_changes_a_forecast_of_its_own_or_an_earlier_week():
    rows = season(); changed = rows.copy()
    changed.loc[changed.match_id >= 30, ["h_y", "a_y", "h_long", "a_flank"]] += [9, 9, .1, .1]
    out = []
    for r in (rows, changed):
        m = W.matches(r); bs = W.batches(m)
        z, _ = W.styles(m, bs, ["long", "flank"], [.11, .41], [.04, .05])
        out.append((m, z, W.run(bs, len(m), DEFAULTS, W.offset(z, [.05, .05], [.05, .05]))[0], W.baseline(m, bs, "team")))
    same = (out[0][0].match_id < 40).to_numpy()
    for a, b in zip(out[0][1:], out[1][1:]):
        assert np.array_equal(a[same], b[same]) and not np.allclose(a[~same], b[~same])


def test_a_missing_count_is_refused_and_not_read_as_zero():
    rows = season(); rows.loc[4, "h_y"] = np.nan
    with pytest.raises(ValueError, match="never read as 0"):
        W.matches(rows)


def test_total_is_the_sum_of_the_joint_table():
    t = joint(np.array([[2.9, 2.8]]), np.array([[[.01, .002], [.002, .01]]]), 70.)
    x, k = total(t)[0], np.arange(t.shape[1])
    assert abs(t.sum() - 1) < 1e-9 and abs(x.sum() - 1) < 1e-9
    assert abs(x @ np.arange(len(x)) - (t[0].sum(1) @ k + t[0].sum(0) @ k)) < 1e-9
