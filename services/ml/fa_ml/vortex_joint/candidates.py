"""The forecasts of every candidate for one week, from C4's and C5.0's refit of that week. All share M, R, p and, where they use the
Dirichlet-Multinomial, the posterior of phi (specification 3)."""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy import special

from . import dist
from . import model as jm
from . import synth

E_FIXED = .25
K = np.arange(dist.SIZE)
SIMPLE = ("T0", "X1", "T1", "A1", "T2", "X4", "T3", "X2", "X3")
E_NAMES = ("normal", "normal01", "beta24", "uniform")


@dataclass
class Team:
    """pmf: n x 2 x SIZE; mean: n x 2; pair: log P(T_h, T_o) of the observed counts; dirichlet: whether the shares vary."""
    pmf: np.ndarray
    mean: np.ndarray
    pair: np.ndarray | None
    dirichlet: bool = True
    info: dict | None = None


def _nb(mu, a):
    return np.exp(dist.nb2(K, mu[..., None], a))


def _own(pmf, y):
    return np.log(np.maximum(np.take_along_axis(pmf, y[..., None], 2)[..., 0], 1e-300))


def simple(name, r, g, e_prior="beta22", score=True) -> Team:
    """r: walk.Week, g: all games. Results of the week are read only for `pair`."""
    now, a, M = r.now, r.alpha, r.M
    y, x = g.y[now], g.x[now]
    i, Mp = r.past
    yp, xp = g.y[i], g.x[i]
    mu = M if name in ("T0", "X1", "T1") else M * np.exp(x) if name == "T2" else M * np.exp(E_FIXED * x)
    s = math.sqrt(math.log1p(a))
    if name == "T0":
        P = np.exp(dist.poisson(K, mu[..., None]))
        return Team(P, mu, _own(P, y).sum(1), False)
    if name in ("X1", "T1", "A1", "T2", "X4"):
        P = _nb(mu, a)
        pair = None if not score else _own(P, y).sum(1) if name == "X4" else dist.pair_copula(y[:, 0], y[:, 1], mu[:, 0], mu[:, 1], a, r.rho_c)
        return Team(P, mu, pair, name != "X1")
    if name == "T3":
        m = Mp * np.exp(E_FIXED * xp)
        o = jm.omega_posterior(yp[:, 0], yp[:, 1], m[:, 0], m[:, 1], a)
        pair = special.logsumexp([math.log(w) + dist.pair_gamma(y[:, 0], y[:, 1], mu[:, 0], mu[:, 1], a, v) for w, v in zip(o.w, o.x)], axis=0) if score else None
        return Team(_nb(mu, a), mu, pair, True, {"omega": float(o.mean), "grid": o})
    if name == "X2":
        m = Mp * np.exp(E_FIXED * xp)
        q = jm.rho_posterior(yp[:, 0], yp[:, 1], m[:, 0], m[:, 1], s)
        pair = special.logsumexp([math.log(w) + dist.pair_pln(y[:, 0], y[:, 1], mu[:, 0], mu[:, 1], s, s, math.tanh(v), 40) for w, v in zip(q.w, q.x)], axis=0) if score else None
        return Team(np.exp(dist.pln(K, mu[..., None], s)), mu, pair, True, {"rho": float(q.w @ np.tanh(q.x)), "grid": q})
    if name == "X3":
        q = jm.e_rho_posterior(yp[:, 0], yp[:, 1], Mp[:, 0], Mp[:, 1], xp[:, 0], xp[:, 1], s, e_prior)
        es, at = np.unique(q.x[:, 0], return_inverse=True)
        we = np.bincount(at, q.w)
        P = sum(w * np.exp(dist.pln(K, (M * np.exp(e * x))[..., None], s)) for w, e in zip(we, es))
        mean = sum(w * M * np.exp(e * x) for w, e in zip(we, es))
        pair = special.logsumexp([math.log(w) + dist.pair_pln(y[:, 0], y[:, 1], *(M * np.exp(e * x)).T, s, s, math.tanh(v), 40) for w, (e, v) in zip(q.w, q.x)], axis=0) if score else None
        return Team(P, mean, pair, True, {"e": float(we @ es), "rho": float(q.w @ np.tanh(q.x[:, 1])), "grid": q})
    raise KeyError(name)


def c5(post: jm.Frozen, g, now, score=True, nodes=40) -> Team:
    F = post.predict(g.take(now))
    one = lambda j: jm.Forecast(F.w, F.m[:, j:j + 1], F.V[:, j:j + 1], F.sigma, F.rho)  # noqa: E731
    pair = np.array([one(j).pair(g.y[now[j:j + 1]], nodes)[0] for j in range(len(now))]) if score else None
    return Team(F.pmf(nodes), F.mean(), pair, True, post.summary())


# ---------------------------------------------------------------- players, given the team's total
def shares_table(p, phi: jm.Grid | None, size=48, top=dist.SIZE):
    """P(Y_k = y | T = t) of the eleven (11 x SIZE x size) and P(starters' sum = y | T = t) (SIZE x SIZE).
    Rows from `top` on stay zero: totals that no candidate gives any weight."""
    pts = [(1.0, None)] if phi is None else list(zip(phi.w, phi.x))
    own, tot = np.zeros((11, dist.SIZE, size)), np.zeros((dist.SIZE, dist.SIZE))
    own[:, :top] = np.stack([sum(w * dist.part_given_total(q, f, top, size) for w, f in pts) for q in p[:11]])
    tot[:top] = sum(w * dist.part_given_total(1 - p[11], f, top) for w, f in pts)
    return own, tot


starters_weight = synth.starters_weight


def starters_multinomial(y, T_max, p):
    n = int(y.sum())
    r = np.arange(T_max - n)
    return n, np.exp(dist.dirmult(np.concatenate([np.repeat(y[None].astype(float), len(r), 0), r[:, None]], 1), p, None))