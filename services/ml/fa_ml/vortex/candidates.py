"""The candidates of the tournament. Each one has a small grid; every grid member forecasts every week, and the member used for a week
is the one with the best likelihood over earlier weeks (matchup.pick, the rule of matchup-1). The spread of every distribution comes
from the errors of those earlier forecasts, for every candidate alike.
"""
from __future__ import annotations

import math
from collections import defaultdict
from itertools import product

import numpy as np
from scipy.interpolate import BSpline

from .features import STEPS, WINDOWS, columns
from .glm import FLAT, LEAGUE_L2, Hierarchy, decay, fit_glm

L2 = (1.0, 3.0, 10.0, 30.0, 100.0)      # the grid of matchup-1
L2_HOME = (22.0, 200.0)                 # a league's own home effect: prior sd 0.15 or 0.05
HALF_LIVES = (30.0, 60.0, 120.0)        # days


def shots(rows):
    return np.array([r["shots"] for r in rows], dtype=float)


# ---------------------------------------------------------------- simple references
def venue_mean(train, week, _f):
    pooled = {h: shots([r for r in train if r["is_home"] == h]).mean() for h in (0, 1)}
    by = defaultdict(list)
    for r in train:
        by[(r["competition_id"], r["is_home"])].append(r["shots"])
    # a league that has not started yet gets the average of the others
    return np.array([np.mean(by[k]) if (k := (r["competition_id"], r["is_home"])) in by else pooled[r["is_home"]] for r in week])


def team_mean(kappa):
    def f(train, week, _f):
        base, exp = venue_mean(train, week, None), venue_mean(train, train, None)
        got, want = defaultdict(float), defaultdict(float)
        for r, e in zip(train, exp):
            got[r["team_id"]] += r["shots"]
            want[r["team_id"]] += e
        return np.array([m * (got[r["team_id"]] + kappa * m) / (want[r["team_id"]] + kappa * m) for r, m in zip(week, base)])
    return f


# ---------------------------------------------------------------- hierarchical models
def hierarchical(l2, l2_home=22.0, half_life=None, omega=1.0, phi=0.0, poisson=False, league=True, uncertainty=False):
    if phi and omega != 1.0:
        raise ValueError("an old season is discounted once: phi or omega, not both")

    def f(train, week, _f):
        h = Hierarchy(train, week, l2, l2_home, phi, league)
        w = decay(train, min(r["kickoff"] for r in week), half_life, omega) if half_life or omega != 1.0 else None
        m = fit_glm(h.matrix(train), shots(train), h.precision, w, poisson)
        X = h.matrix(week)
        mu = np.exp(X @ m.beta)
        return (mu, m.alpha, np.sqrt(np.einsum("ij,jk,ik->i", X, m.cov, X))) if uncertainty else mu
    return f


# ---------------------------------------------------------------- models on features
def _base(rows, leagues, home):
    X = np.zeros((len(rows), 2 + 2 * len(leagues)))
    j, h = np.array([leagues.index(r["competition_id"]) for r in rows]), np.array([float(r["is_home"]) for r in rows]) * home
    i = np.arange(len(rows))
    X[:, 0], X[:, 1], X[i, 2 + j], X[i, 2 + len(leagues) + j] = 1, h, 1, h
    return X, np.concatenate([[FLAT, 2.0 if not home else FLAT], np.full(len(leagues), 2 * LEAGUE_L2), np.full(len(leagues), 2 * L2_HOME[0])])


def _values(rows, table, cols):
    return np.array([[table[(r["source_match_id"], r["team_id"])][c] for c in cols] for r in rows])


def feature_glm(step, window, l2):
    cols = columns(step, window)

    def f(train, week, table):
        lg = sorted({r["competition_id"] for r in [*train, *week]})
        (A, p), (B, _) = _base(train, lg, "home" in STEPS[step]), _base(week, lg, "home" in STEPS[step])
        P = np.diag(np.concatenate([p, np.full(len(cols), 2 * l2)]))
        m = fit_glm(np.hstack([A, _values(train, table, cols)]), shots(train), P)
        return np.exp(np.hstack([B, _values(week, table, cols)]) @ m.beta)
    return f


def _spline(x, lo, hi, inner=5):
    """Cubic B-spline basis on [lo, hi]; values outside are held at the edge."""
    step = (hi - lo) / inner
    t = lo + step * np.arange(-3, inner + 4)
    return BSpline.design_matrix(np.clip(x, lo, hi - 1e-9 * (hi - lo)), t, 3).toarray()


def gam(window, smooth):
    """Model D with a smooth curve per feature instead of a straight line (P-splines: second differences are penalized)."""
    cols = columns("D", window)
    D = np.diff(np.eye(8), n=2, axis=0)

    def f(train, week, table):
        lg = sorted({r["competition_id"] for r in [*train, *week]})
        (A, p), (B, _) = _base(train, lg, True), _base(week, lg, True)
        V, W = _values(train, table, cols), _values(week, table, cols)
        parts, new = [A], [B]
        P = np.zeros((len(p) + 8 * len(cols),) * 2)
        P[np.arange(len(p)), np.arange(len(p))] = p
        for j in range(len(cols)):
            lo, hi = V[:, j].min(), max(V[:, j].max(), V[:, j].min() + 1e-6)
            S, k = _spline(V[:, j], lo, hi), len(p) + 8 * j
            c = S.mean(0)
            parts.append(S - c)
            new.append(_spline(W[:, j], lo, hi) - c)
            P[k:k + 8, k:k + 8] = smooth * D.T @ D + 0.5 * np.eye(8)
        m = fit_glm(np.hstack(parts), shots(train), P)
        return np.exp(np.hstack(new) @ m.beta)
    return f


def boosted(leaves, rounds):
    import lightgbm as lgb
    cols = [*columns("I", "last5"), "for_sot", "vs_sot", "for_blocked", "vs_blocked", "for_possession", "vs_possession", "for_corners", "vs_corners", "for_ewma", "vs_ewma"]
    par = {"objective": "poisson", "num_leaves": leaves, "learning_rate": 0.05, "min_data_in_leaf": 40, "lambda_l2": 10.0, "feature_fraction": 0.7,
           "bagging_fraction": 0.8, "bagging_freq": 1, "seed": 7, "num_threads": 1, "deterministic": True, "force_row_wise": True, "verbose": -1}

    def f(train, week, table):
        def matrix(rows):
            return np.hstack([np.array([[float(r["is_home"])] for r in rows]), _values(rows, table, cols)])
        # boosting starts from the league and venue average, so trees only have to learn what differs from it
        d = lgb.Dataset(matrix(train), shots(train), init_score=np.log(venue_mean(train, train, None)), free_raw_data=False)
        m = lgb.train(par, d, rounds)
        return np.exp(np.log(venue_mean(train, week, None)) + m.predict(matrix(week), raw_score=True))
    return f


# ---------------------------------------------------------------- the list: name -> (grid, default member)
def ablation(step):
    windows = WINDOWS if "form" in STEPS[step] else ("last5",)
    return {f"{step}/{w}/{l2:g}": feature_glm(step, w, l2) for w, l2 in product(windows, (1.0, 10.0, 50.0))}, f"{step}/last5/10"


def grids() -> dict[str, tuple[dict, str]]:
    pairs = list(product(L2, L2_HOME))
    out = {
        "B0": ({"": venue_mean}, ""),
        "B1": ({f"{k:g}": team_mean(k) for k in (2.0, 5.0, 10.0, 20.0)}, "5"),
        "C1": ({f"{a:g}/{h:g}": hierarchical(a, h, poisson=True) for a, h in pairs}, "10/22"),
        "C3": ({"": hierarchical(1e-3)}, ""),
        "C4": ({f"{a:g}/{h:g}": hierarchical(a, h) for a, h in pairs}, "10/22"),
        "C5": ({f"{a:g}/{t:g}": hierarchical(a, half_life=t) for a, t in product(L2, HALF_LIVES)}, "10/120"),
        "C6": ({f"{w}/{s:g}": gam(w, s) for w, s in product(WINDOWS, (1.0, 10.0, 100.0))}, "last5/10"),
        "C7": ({f"{n}/{r}": boosted(n, r) for n, r in product((4, 8), (30, 60, 120))}, "4/60"),
        "C4_no_league": ({f"{a:g}": hierarchical(a, league=False) for a in L2}, "10"),
    }
    steps = {s: ablation(s) for s in STEPS}
    out |= {f"C2{s}": g for s, g in steps.items()}
    # J, the best validated feature set: which of A to I to use is itself decided on earlier weeks
    out["C2"] = ({k: v for g, _ in steps.values() for k, v in g.items()}, steps["D"][1])
    return out
