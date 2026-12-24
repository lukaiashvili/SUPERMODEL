"""Corners of both teams and the match, and their link with shots (the reference for packages/analytics/src/corners.ts).

Two states of MAXIMUS, whose code is reused and not touched, go through the same matches: one learns corners, one shots. Then

    log(mean corners of a side) = level + home advantage + (1 - a) * corner strengths + b * shot strengths

where the strengths are winning(team) + conceding(opponent) in each state. Counts are Negative Binomial. Home and away keep their own
distributions; only the total uses a normal correlation of their ranks (more corners of one side go with fewer of the other).

The link with shots works the same way: a finished shots forecast (VORTEX C4) and a finished corners forecast are joined with one rank correlation
for each kind of pair, so neither forecast changes. Correlated ranks share one normal factor z, which is summed over a grid.
"""
from __future__ import annotations

import numpy as np
from scipy.special import ndtr, ndtri

from fa_ml.maximus import walk as W
from fa_ml.maximus.engine import DEFAULTS as _MAXIMUS, KMAX, League, log_count

DEFAULTS = {**_MAXIMUS, "sd_home": .03, "carry_level": .5, "new_att": 0., "new_def": 0., "latent_cov": 0.}
PRIOR = np.array([5.45, 4.5])             # corners of home and away before a league's first season, for the averages
STATES = {"corners": ("yh", "ya"), "shots": ("sh", "sa")}
# Which outcomes belong to each kind of pair: (side of the shots, side of the corners).
RELATIONS = {"own": [("home", "home"), ("away", "away")], "cross": [("home", "away"), ("away", "home")], "total": [("total", "total")],
             "team_total": [("home", "total"), ("away", "total")], "total_team": [("total", "home"), ("total", "away")]}
Z = np.arange(-8, 8.0001, .125)
ZW = np.exp(-Z ** 2 / 2) / np.exp(-Z ** 2 / 2).sum()
GX, GW = np.polynomial.hermite_e.hermegauss(7)
GW = GW / GW.sum()


def matches(rows):
    """Matches with proven corners (h_y, a_y) and shots (h_s, a_s)."""
    if rows[["h_s", "a_s"]].isna().any().any():
        raise ValueError("unknown shots: a missing value is never read as 0")
    m = W.matches(rows)
    m["sh"], m["sa"] = m.h_s.astype(int), m.a_s.astype(int)
    return m


def strengths(g: League, home: int, away: int) -> np.ndarray:
    """winning(team) + conceding(opponent) of both sides, on the log scale; 0 for an average club."""
    h, a = g.clubs[home], g.clubs[away]
    return np.array([g.m[h] + g.m[a + 1], g.m[a] + g.m[h + 1]])


def run(m, p: dict, until: str | None = None):
    """Every week is forecast from the weeks before it, then learned. (n, 2) log means, (n, 2) variances, and the states of every league."""
    eta, var, dev, states = np.full((len(m), 2), np.nan), np.full((len(m), 2), np.nan), {}, {}
    for name, (yh, ya) in STATES.items():
        d, q, lg = np.full((len(m), 2), np.nan), {**DEFAULTS, **p[name]}, {}
        for b in W.batches(m.assign(yh=m[yh], ya=m[ya])):
            if until is not None and b.season >= until:
                continue
            g, clubs = lg.setdefault(b.league, League(q)), [x for z in zip(b.home, b.away) for x in z]
            if g.season != b.season:
                g.start_season(b.season)
            elif b.weeks:
                g.drift(b.weeks)
            for t in clubs:
                g.add(t)
            if name == "corners":
                eta[b.idx], V = g.predict(b.home, b.away, 0.)
                var[b.idx] = V[:, [0, 1], [0, 1]]
            d[b.idx] = [strengths(g, h, a) for h, a in zip(b.home, b.away)]
            for t in clubs:
                g.see_manager(t, None, {})
            g.update(b.home, b.away, b.y, 0.)
        dev[name], states[name] = d, lg
    return eta - p["a"] * dev["corners"] + p["b"] * dev["shots"], var, states


def count(eta, var, size: float) -> np.ndarray:
    """(n, KMAX + 1): Negative Binomial, averaged over the uncertainty of the log mean."""
    k, t = np.arange(KMAX + 1)[None], 0.
    for x, w in zip(GX, GW):
        t = t + w * np.exp(log_count(k, np.exp(np.asarray(eta) + np.sqrt(var) * x)[:, None], size))
    return t / t.sum(1, keepdims=True)


def _given(p, root: float, r: float) -> np.ndarray:
    """P(count = k | z) for every count k and every z of the grid."""
    c = np.cumsum(p / np.sum(p))
    c[-1] = 1.
    e = np.r_[-np.inf, ndtri(np.minimum(c, 1.))][:, None]
    return np.diff(ndtr((e - root * Z) / np.sqrt(1 - abs(r))), axis=0)


def pair(p, q, r: float) -> np.ndarray:
    """P(first = i, second = j) of two finished distributions whose ranks have normal correlation r."""
    s = np.sqrt(abs(r))
    return (_given(p, s, r) * ZW) @ _given(q, np.sign(r) * s, r).T


def total(home, away, r: float) -> np.ndarray:
    t = pair(home, away, r)
    o = np.zeros(sum(t.shape) - 1)
    for i, row in enumerate(t):
        o[i:i + len(row)] += row
    return o / o.sum()
