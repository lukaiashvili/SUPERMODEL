"""Corners research code: the order of time and the link with shots. The TypeScript copy is compared in packages/analytics/test/corners.test.ts."""
import numpy as np
import pandas as pd
import pytest

from fa_ml.corners.engine import DEFAULTS, count, matches, pair, run, total

P = {"corners": {**DEFAULTS, "level": 1.4}, "shots": {**DEFAULTS, "level": 2.4}, "a": .4, "b": .4}


def season(n_weeks=6, seed=5) -> pd.DataFrame:
    rng, rows = np.random.default_rng(seed), []
    for w in range(n_weeks):
        order = rng.permutation(6)
        for i in range(3):
            k = pd.Timestamp("2026-08-22T15:00Z") + pd.Timedelta(weeks=w)
            rows.append({"match_id": 10 * w + i, "competition": 2, "season": "2026/2027", "kickoff": k.isoformat(), "home": int(order[i]), "away": int(order[i + 3]), "h_y": float(rng.poisson(5)), "a_y": float(rng.poisson(5)),
                         "h_s": float(rng.poisson(12)), "a_s": float(rng.poisson(12)), "h_manager": "x", "a_manager": "x"})
    return pd.DataFrame(rows)


@pytest.mark.parametrize("columns", [["h_y", "a_y"], ["h_s", "a_s"]])
def test_a_match_never_changes_a_forecast_of_its_own_or_an_earlier_week(columns):
    rows = season(); changed = rows.copy()
    changed.loc[changed.match_id >= 30, columns] += [9, 0]
    m, a, b = matches(rows), run(matches(rows), P)[0], run(matches(changed), P)[0]
    same = (m.match_id < 40).to_numpy()
    assert np.array_equal(a[same], b[same]) and not np.allclose(a[~same], b[~same])


def test_a_missing_count_is_refused():
    for c in ("h_y", "a_s"):
        rows = season(1); rows.loc[0, c] = np.nan
        with pytest.raises(ValueError, match="never read as 0"):
            matches(rows)


def test_the_link_changes_neither_distribution():
    shots, corners = count(np.array([2.5]), np.array([.02]), 20.)[0], count(np.array([1.6]), np.array([.03]), 12.)[0]
    for r in (-.25, .3, .45):
        t = pair(shots, corners, r)
        assert np.allclose(t.sum(1), shots, atol=1e-9) and np.allclose(t.sum(0), corners, atol=1e-9)
        both = t[13:, 6:].sum() - shots[13:].sum() * corners[6:].sum()
        assert both * r > 0
    assert np.allclose(pair(shots, corners, 1e-14), np.outer(shots, corners), atol=1e-6)
    k = np.arange(81); assert np.isclose(total(shots, corners, -.25) @ np.arange(161), shots @ k + corners @ k, atol=1e-6)
