"""Week by week: C4 and C5.0 refitted on the matches that had finished before the week's first kickoff.

C4 is refitted with its own rules (vortex/candidates.py and matchup.py): the same grid, the same choice of the member, spread and
correlation from earlier forecasts. Only the arithmetic of the fit is written for sparse columns; a test compares it with the
original. C5.0 chooses tau and tau_h by the same rule from the means of its own earlier forecasts, made at the posterior mode.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from itertools import product

import numpy as np
from scipy import linalg, optimize

from .. import matchup
from ..vortex.candidates import L2, L2_HOME
from ..vortex.evaluate import MIN_TRAIN, WARMUP
from ..vortex.glm import FLAT, LEAGUE_L2
from . import dist
from . import model as jm

GRID = {f"{a:g}/{h:g}": (a, h) for a, h in product(L2, L2_HOME)}        # prior sd 1 / sqrt(2 a) of a team effect, 1 / sqrt(2 h) of a league's home effect
DEFAULT = "10/22"
FINISHED = 3 / 24


@dataclass
class Season:
    """One row per match, home side first; time order."""
    match: np.ndarray
    day: np.ndarray
    week: np.ndarray
    g: jm.Games
    p: np.ndarray           # n x 2 x 12, NaN in the first week
    y: np.ndarray           # n x 2 x 11

    @staticmethod
    def of(sides):
        by = {}
        for s in sides.values():
            by.setdefault(s.match, {})[s.home] = s
        ms = [(by[m][1], by[m][0]) for m in sorted(by, key=lambda m: (by[m][1].day, m))]
        g = jm.Games(np.array([h.league for h, _ in ms]), np.array([[h.team, a.team] for h, a in ms]), np.array([[h.T, a.T] for h, a in ms]), np.log([[h.R, a.R] for h, a in ms]))
        none = np.full(12, np.nan)
        return Season(np.array([h.match for h, _ in ms]), np.array([h.day for h, _ in ms]), np.array([h.week for h, _ in ms]), g,
                      np.array([[none if s.p is None else s.p for s in q] for q in ms]), np.array([[s.y for s in q] for q in ms]))

    def weeks(self):
        """(week, earlier matches, matches of the week)"""
        for w in sorted(set(self.week)):
            now = np.flatnonzero(self.week == w)
            yield w, np.flatnonzero(self.day + FINISHED <= self.day[now].min()), now


# ---------------------------------------------------------------- C4
def ml_alpha(y, mu):
    f = lambda la: -dist.nb2(y, mu, math.exp(la)).sum()  # noqa: E731
    r = optimize.minimize_scalar(f, bounds=(math.log(1e-6), math.log(5)), method="bounded")
    return math.exp(r.x) if r.fun < -dist.poisson(y, mu).sum() else 0.0


def nb_glm(c, v, y, P):
    """glm.fit_glm for rows with six non-zero columns."""
    m, a = len(P), 0.0
    flat, vv = (c[:, :, None] * m + c[:, None, :]).ravel(), v[:, :, None] * v[:, None, :]
    b = np.zeros(m)
    b[0] = math.log(max(y.mean(), 1e-3))
    eta = lambda b: np.clip((b[c] * v).sum(1), -20, 20)  # noqa: E731
    obj = lambda b, a: -(dist.nb2(y, np.exp(eta(b)), a) if a >= 1e-6 else dist.poisson(y, np.exp(eta(b)))).sum() + .5 * (P * b * b).sum()  # noqa: E731
    for _ in range(4):
        cur = obj(b, a)
        for _ in range(60):
            mu = np.exp(eta(b))
            q = 1 / (1 + a * mu)
            H = np.bincount(flat, ((q * mu)[:, None, None] * vv).ravel(), m * m).reshape(m, m)
            H[np.arange(m), np.arange(m)] += P
            step = linalg.solve(H, np.bincount(c.ravel(), ((q * (y - mu))[:, None] * v).ravel(), m) - P * b, assume_a="pos", check_finite=False)
            size = 1.0
            while (new := obj(b + size * step, a)) > cur + 1e-10 and size > 1e-6:
                size /= 2
            b, cur = b + size * step, new
            if abs(size * step).max() < 1e-7:
                break
        old, a = a, ml_alpha(y, np.exp(eta(b)))
        if abs(old - a) < 1e-5:
            break
    return b


def _model(g, train, now, key):
    a, h = GRID[key]
    lg = sorted(set(g.league[train]) | set(g.league[now]))
    tm = sorted(set(g.team[train].ravel()) | set(g.team[now].ravel()))
    return jm.Team(lg, tm, 1 / math.sqrt(2 * a), 1 / math.sqrt(2 * h))


def c4_means(g, train, now):
    """key -> n x 2 means of the week"""
    out = {}
    for key, (a, h) in GRID.items():
        m = _model(g, train, now, key)
        P = m.P.copy()
        P[:2], P[2:2 + m.nl] = FLAT, 2 * LEAGUE_L2
        (c, v), (c2, v2) = m.columns(g.take(train)), m.columns(g.take(now))
        b = nb_glm(c.reshape(-1, 6), v.reshape(-1, 6), g.y[train].ravel().astype(float), P)
        out[key] = np.exp((b[c2] * v2).sum(2))
    return out


@dataclass
class Week:
    week: str
    train: np.ndarray
    now: np.ndarray
    scored: bool                    # 60 earlier matches
    c4_key: str
    M: np.ndarray
    alpha: float
    rho_c: float
    c5_key: str = DEFAULT
    c5: jm.Frozen | None = None
    past: tuple = ()                # earlier forecasts of C4: (row numbers, means)
    extra: dict = field(default_factory=dict)


def walk(s: Season, c4=True, c5=True, e_prior="beta22", rho_prior="wide", keys=None, points=5, log=None):
    """keys: week -> member of C5.0's grid, to skip the choice."""
    g, out = s.g, []
    h4, h5 = {k: [] for k in GRID}, {k: [] for k in GRID}
    used, pairs, past_i, past_M, starts = [], [], [], [], {}
    for w, train, now in s.weeks():
        if len(train) < WARMUP:
            continue
        flat = lambda M: [(float(a), float(b)) for a, b in zip(g.y[now].ravel(), M.ravel())]  # noqa: E731
        r = Week(w, train, now, len(train) >= MIN_TRAIN, DEFAULT, np.empty((0, 2)), 0.0, 0.0)
        if c4:
            got = c4_means(g, train, now)
            r.c4_key = matchup.pick(h4, DEFAULT, False)
            r.M, r.alpha = got[r.c4_key], matchup.spread_of(used, False)
            r.rho_c = matchup.correlation(pairs, r.alpha)
            r.past = (np.concatenate(past_i), np.concatenate(past_M)) if past_i else (np.empty(0, int), np.empty((0, 2)))
            used += flat(r.M)
            pairs += [((float(y[0]), float(m[0])), (float(y[1]), float(m[1]))) for y, m in zip(g.y[now], r.M)]
            past_i.append(now), past_M.append(r.M)
            for k in GRID:
                h4[k] += flat(got[k])
        if c5:
            r.c5_key = keys[w] if keys else matchup.pick(h5, DEFAULT, False)
            tr, nw = g.take(train), g.take(now)
            for k in GRID if keys is None else ():
                m = _model(g, train, now, k)
                u, b = jm.fit_team(m, tr, starts.get(k), e_prior, rho_prior, mode_only=True)
                starts[k] = u
                c, v = m.columns(nw)
                h5[k] += flat(np.exp((b[c] * v).sum(2) + jm._outer(u, e_prior)[0] * nw.x))
            if r.scored:
                r.c5 = jm.fit_team(_model(g, train, now, r.c5_key), tr, starts.get(r.c5_key), e_prior, rho_prior, points).freeze(nw)
        out.append(r)
        if log:
            log(r)
    return out