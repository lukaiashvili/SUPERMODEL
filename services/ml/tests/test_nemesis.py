"""NEMESIS research code: the order of time, derbies and the card rule. The TypeScript copy is compared in packages/analytics/test/nemesis.test.ts."""
import numpy as np
import pandas as pd

from fa_ml.maximus import walk as W
from fa_ml.nemesis.engine import GOALS, average, joint, run

P = {**GOALS, "level": .67, "home": -.13, "sd_att": .1, "sd_def": .1, "derby": .25, "gap": -.25}
ALL = {"q": .02, "d": .05}


def season(n_weeks=6, seed=5) -> pd.DataFrame:
    rng, rows = np.random.default_rng(seed), []
    for w in range(n_weeks):
        order = rng.permutation(6)
        for i in range(3):
            k, y, s, d = pd.Timestamp("2026-08-22T15:00Z") + pd.Timedelta(weeks=w), rng.poisson(2, 2), rng.poisson(.05, 2), rng.poisson(.05, 2)
            rows.append({"match_id": 10 * w + i, "competition": 2, "season": "2026/2027", "kickoff": k.isoformat(), "home": int(order[i]), "away": int(order[i + 3]), "h_manager": "x", "a_manager": "x",
                         "h_y": y[0], "a_y": y[1], "h_Y": y[0], "a_Y": y[1], "h_S": s[0], "a_S": s[1], "h_D": d[0], "a_D": d[1], "h_C": y[0] + 2 * (s[0] + d[0]), "a_C": y[1] + 2 * (s[1] + d[1]),
                         "home_score": rng.poisson(1.5), "away_score": rng.poisson(1.2)})
    return pd.DataFrame(rows)


def test_a_match_never_changes_a_forecast_of_its_own_or_an_earlier_week():
    rows = season(); changed = rows.copy(); late = changed.match_id >= 30
    for c in ("h_y", "h_Y", "h_C", "home_score", "a_D"):
        changed.loc[late, c] += 4
    out = []
    for r in (rows, changed):
        m = W.matches(r); eta, V, qd, gap, _ = run(m, P, [[2, 0, 1]], ALL)
        out.append((m, eta, qd, gap, *(average(m, W.batches(m), k, 2., 5.) for k in ("league", "team", "two"))))
    same = (out[0][0].match_id < 40).to_numpy()
    for a, b in zip(out[0][1:], out[1][1:]):
        assert np.array_equal(a[same], b[same]) and not np.allclose(a[~same], b[~same])


def test_a_derby_moves_both_sides_of_that_match_only():
    m = W.matches(season(1)); h, a = int(m.home[0]), int(m.away[0])
    plain, derby = (run(m, P, d, ALL)[0] for d in ([], [[2, a, h]]))        # listed the other way round
    assert np.allclose(derby[0] - plain[0], .25) and np.array_equal(derby[1:], plain[1:])
    assert np.array_equal(run(m, P, [[4, a, h]], ALL)[0], plain)            # the same clubs in another league are not that derby


def test_a_red_counts_two_and_a_second_yellow_three_with_the_first():
    sure = np.array([[[1e-12, 0.], [0., 1e-12]]]); eta = np.log([[2., 1.]])
    t = joint(eta, sure, [[.1, 0.]])[0]; k = np.arange(len(t))
    assert np.isclose(t.sum(1) @ k, 2 * (1 + 2 * .1), atol=1e-3)            # every tenth yellow is followed by a second one: 1 + 2
    t = joint(eta, sure, [[0., .1]])[0]
    assert np.isclose(t.sum(0) @ k, 1 + 2 * .1, atol=1e-4) and np.allclose(t, np.outer(t.sum(1), t.sum(0)), atol=1e-12)
