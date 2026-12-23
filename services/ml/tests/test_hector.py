"""HECTOR research code: the order of time in the model and in the averages. The TypeScript copy is compared in packages/analytics/test/hector.test.ts."""
import numpy as np
import pandas as pd

from fa_ml.hector.engine import DEFAULTS, average, joint, run
from fa_ml.maximus import walk as W


def season(n_weeks=6, seed=5) -> pd.DataFrame:
    rng, rows = np.random.default_rng(seed), []
    for w in range(n_weeks):
        order = rng.permutation(6)
        for i in range(3):
            k = pd.Timestamp("2026-08-22T15:00Z") + pd.Timedelta(weeks=w)
            rows.append({"match_id": 10 * w + i, "competition": 2, "season": "2026/2027", "kickoff": k.isoformat(), "home": int(order[i]), "away": int(order[i + 3]),
                         "h_y": float(rng.poisson(12)), "a_y": float(rng.poisson(12)), "h_manager": "x", "a_manager": "x"})
    return pd.DataFrame(rows)


def test_a_match_never_changes_a_forecast_of_its_own_or_an_earlier_week():
    rows = season(); changed = rows.copy()
    changed.loc[changed.match_id >= 30, ["h_y", "a_y"]] += 9
    out = []
    for r in (rows, changed):
        m = W.matches(r); bs = W.batches(m)
        out.append((m, run(bs, len(m), DEFAULTS)[0], *(average(m, bs, k, 2., 5.) for k in ("league", "team", "two"))))
    same = (out[0][0].match_id < 40).to_numpy()
    for a, b in zip(out[0][1:], out[1][1:]):
        assert np.array_equal(a[same], b[same]) and not np.allclose(a[~same], b[~same])


def test_the_two_team_average_uses_the_opponent():
    m = W.matches(season(1)); m = pd.concat([m, m.assign(match_id=m.match_id + 50, week=m.week + pd.Timedelta(weeks=1))], ignore_index=True)
    m.loc[0, "ya"] = 40; m.loc[3, "away"] = m.away[4]      # the first home side drew 40 fouls; a week later it meets the visitors of match 4
    bs = W.batches(m); two, team = (average(m, bs, k, 1., 5.) for k in ("two", "team"))
    assert team[3, 1] == team[4, 1] and two[3, 1] > two[4, 1]


def test_home_and_away_are_independent_given_their_means():
    t = joint(np.array([[2.4, 2.4]]), np.array([[[1e-12, 0.], [0., 1e-12]]]), 500.)[0]
    assert np.allclose(t, np.outer(t.sum(1), t.sum(0)), atol=1e-12)
