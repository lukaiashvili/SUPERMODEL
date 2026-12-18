"""Count models for team-level markets (shots, corners, offsides, fouls, cards, saves).

For a team T playing opponent O:
    log E[Y] = intercept + home * is_home + for[T] + against[O]
for[T] is how much T produces of the stat, against[O] how much O concedes of it.
Team effects get an L2 penalty (shrinkage toward the league average), so teams with few matches
are not over-fitted. Poisson assumes Var = mean; Negative Binomial (NB2) adds Var = mean + alpha * mean^2.
Both are fitted by maximum (penalized) likelihood with exact gradients.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import math

import numpy as np
from scipy import optimize, special, stats


@dataclass
class Observations:
    """One row per (match, team) with a known value. Missing values are left out, never set to zero."""
    team: np.ndarray        # int index of the team producing the stat
    opp: np.ndarray         # int index of the opponent
    home: np.ndarray        # 1.0 at home, 0.0 away
    y: np.ndarray           # observed count (float, integer-valued)

    def __len__(self) -> int:
        return len(self.y)


@dataclass
class FittedModel:
    name: str
    version: str
    teams: list[int]                     # team ids, in index order
    intercept: float
    home: float
    attack: np.ndarray
    defence: np.ndarray
    alpha: float | None = None           # NB2 dispersion; None for Poisson
    n_obs: int = 0
    converged: bool = True
    extra: dict = field(default_factory=dict)

    def mean(self, team_id: int, opp_id: int, is_home: bool) -> float:
        idx = {t: i for i, t in enumerate(self.teams)}
        a = self.attack[idx[team_id]] if team_id in idx else 0.0   # unseen team: league average
        d = self.defence[idx[opp_id]] if opp_id in idx else 0.0
        return float(math.exp(self.intercept + self.home * float(is_home) + a + d))

    def distribution(self, mu: float, kmax: int | None = None) -> np.ndarray:
        """P(Y = k) for k = 0..kmax (kmax chosen so the tail beyond it is < 1e-6)."""
        if kmax is None:
            kmax = int(max(10, math.ceil(mu + 12 * math.sqrt(mu + (self.alpha or 0) * mu * mu) + 5)))
        k = np.arange(kmax + 1)
        if self.alpha is None:
            return stats.poisson.pmf(k, mu)
        r = 1.0 / self.alpha
        return stats.nbinom.pmf(k, r, r / (r + mu))

    def variance(self, mu: float) -> float:
        return mu if self.alpha is None else mu + self.alpha * mu * mu


def _unpack(theta: np.ndarray, n_teams: int):
    c, h = theta[0], theta[1]
    a = theta[2:2 + n_teams]
    d = theta[2 + n_teams:2 + 2 * n_teams]
    return c, h, a, d


def fit(obs: Observations, teams: list[int], family: str = "poisson", l2: float = 1.0) -> FittedModel:
    """Penalized maximum likelihood. family: 'poisson' or 'negbin'."""
    if len(obs) == 0:
        raise ValueError("no observations")
    n = len(teams)
    y = obs.y.astype(float)
    t, o, hm = obs.team, obs.opp, obs.home.astype(float)
    mean_y = max(float(y.mean()), 1e-3)

    def linpred(theta):
        c, h, a, d = _unpack(theta, n)
        return c + h * hm + a[t] + d[o]

    def scatter(grad_eta, theta):
        """Chain rule from d(loss)/d(eta) to the parameter vector, plus the L2 penalty."""
        g = np.zeros_like(theta)
        g[0] = grad_eta.sum()
        g[1] = (grad_eta * hm).sum()
        np.add.at(g, 2 + t, grad_eta)
        np.add.at(g, 2 + n + o, grad_eta)
        g[2:] += 2 * l2 * theta[2:]
        return g

    theta0 = np.zeros(2 + 2 * n)
    theta0[0] = math.log(mean_y)

    if family == "poisson":
        def f(theta):
            eta = linpred(theta)
            mu = np.exp(eta)
            nll = (mu - y * eta + special.gammaln(y + 1)).sum() + l2 * (theta[2:] ** 2).sum()
            return nll, scatter(mu - y, theta)
        res = optimize.minimize(f, theta0, jac=True, method="L-BFGS-B")
        c, h, a, d = _unpack(res.x, n)
        return FittedModel("poisson_team", "1.0.0", teams, float(c), float(h), a.copy(), d.copy(), None, len(obs), bool(res.success))

    if family == "negbin":
        # Extra parameter: log alpha. Start from the Poisson fit.
        p = fit(obs, teams, "poisson", l2)
        start = np.concatenate([[p.intercept, p.home], p.attack, p.defence, [math.log(0.1)]])

        def f(full):
            theta, la = full[:-1], full[-1]
            alpha = math.exp(la)
            r = 1.0 / alpha
            eta = linpred(theta)
            mu = np.exp(eta)
            # NB2 log-likelihood
            ll = (special.gammaln(y + r) - special.gammaln(r) - special.gammaln(y + 1)
                  + r * np.log(r / (r + mu)) + y * np.log(mu / (r + mu)))
            nll = -ll.sum() + l2 * (theta[2:] ** 2).sum()
            # d(-ll)/d(eta) = (mu - y) * r / (r + mu)
            g_eta = (mu - y) * r / (r + mu)
            g_theta = scatter(g_eta, theta)
            # d(-ll)/d(log alpha) = -alpha * d(ll)/d(alpha); d(ll)/dr then dr/dalpha = -r^2
            dll_dr = (special.digamma(y + r) - special.digamma(r) + np.log(r / (r + mu)) + 1 - (r + y) / (r + mu)).sum()
            g_la = -(dll_dr * (-r * r)) * alpha
            return nll, np.concatenate([g_theta, [g_la]])

        bounds = [(None, None)] * (len(start) - 1) + [(math.log(1e-6), math.log(10.0))]
        res = optimize.minimize(f, start, jac=True, method="L-BFGS-B", bounds=bounds)
        theta, la = res.x[:-1], res.x[-1]
        c, h, a, d = _unpack(theta, n)
        return FittedModel("negbin_team", "1.0.0", teams, float(c), float(h), a.copy(), d.copy(), float(math.exp(la)), len(obs), bool(res.success))

    raise ValueError(f"unknown family {family}")


def league_mean_baseline(obs: Observations, teams: list[int]) -> FittedModel:
    """Baseline: every team gets the league average (Poisson). Models must beat this to be useful."""
    mu = max(float(obs.y.mean()), 1e-6)
    z = np.zeros(len(teams))
    return FittedModel("league_mean", "1.0.0", teams, math.log(mu), 0.0, z, z.copy(), None, len(obs), True)
