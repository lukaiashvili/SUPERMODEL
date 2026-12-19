"""Count models for team-level markets (shots, corners, offsides, fouls, cards, saves).

For a team T playing opponent O:
    log E[Y] = intercept + home * is_home + for[T] + against[O]
for[T] is how much T produces of the stat, against[O] how much O concedes of it.
Team effects get an L2 penalty (shrinkage toward the league average), so teams with few matches
are not over-fitted. Poisson assumes Var = mean; Negative Binomial (NB2) adds Var = mean + alpha * mean^2.
Both are fitted by maximum (penalized) likelihood with exact gradients.

Optional parts, off by default so earlier results stay reproducible:
    l2_venue        adds s * venue_for[T] + s * venue_against[O], s = +1/2 at home and -1/2 away, so a team's
                    home attack, away attack, home defence and away defence can differ (own, stronger penalty)
    opponent=False  drops against[O]; only used to measure what the opponent adjustment is worth
    'gaussian'      the same additive terms on the natural scale, for percentages (possession, pass accuracy)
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
    venue_attack: np.ndarray | None = None
    venue_defence: np.ndarray | None = None
    identity_link: bool = False          # True for 'gaussian'

    def mean(self, team_id: int, opp_id: int, is_home: bool) -> float:
        idx = {t: i for i, t in enumerate(self.teams)}
        a = self.attack[idx[team_id]] if team_id in idx else 0.0   # unseen team: league average
        d = self.defence[idx[opp_id]] if opp_id in idx else 0.0
        eta = self.intercept + self.home * float(is_home) + a + d
        if self.venue_attack is not None:
            s = 0.5 if is_home else -0.5
            eta += s * (self.venue_attack[idx[team_id]] if team_id in idx else 0.0)
            eta += s * (self.venue_defence[idx[opp_id]] if opp_id in idx else 0.0)
        return float(eta) if self.identity_link else float(math.exp(eta))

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


def _fit_gaussian(obs: Observations, teams: list[int], l2: float, l2_venue: float | None, opponent: bool) -> FittedModel:
    """Ridge regression, closed form. l2 is in units of the noise variance."""
    n, m = len(teams), len(obs)
    X = np.zeros((m, 2 + 4 * n))
    i, s = np.arange(m), obs.home - 0.5
    X[:, 0], X[:, 1] = 1, obs.home
    X[i, 2 + obs.team] = 1
    if opponent:
        X[i, 2 + n + obs.opp] = 1
    if l2_venue is not None:
        X[i, 2 + 2 * n + obs.team] = s
        X[i, 2 + 3 * n + obs.opp] = s
    pen = np.concatenate([[1e-9, 1e-9], np.full(2 * n, float(l2)), np.full(2 * n, float(l2_venue or 1.0))])
    th = np.linalg.solve(X.T @ X + np.diag(pen), X.T @ obs.y)
    v = (th[2 + 2 * n:2 + 3 * n], th[2 + 3 * n:]) if l2_venue is not None else (None, None)
    return FittedModel("gaussian_team", "1.0.0", teams, float(th[0]), float(th[1]), th[2:2 + n], th[2 + n:2 + 2 * n], None, m, True, {}, *v, True)


def fit(obs: Observations, teams: list[int], family: str = "poisson", l2: float = 1.0,
        l2_venue: float | None = None, opponent: bool = True) -> FittedModel:
    """Penalized maximum likelihood. family: 'poisson', 'negbin' or 'gaussian'."""
    if len(obs) == 0:
        raise ValueError("no observations")
    if family == "gaussian":
        return _fit_gaussian(obs, teams, l2, l2_venue, opponent)
    n = len(teams)
    size = 2 + (2 if l2_venue is None else 4) * n
    pen = np.full(size - 2, float(l2))
    if l2_venue is not None:
        pen[2 * n:] = l2_venue
    sv = obs.home.astype(float) - 0.5
    y = obs.y.astype(float)
    t, o, hm = obs.team, obs.opp, obs.home.astype(float)
    mean_y = max(float(y.mean()), 1e-3)

    def linpred(theta):
        c, h, a, d = _unpack(theta, n)
        eta = c + h * hm + a[t] + (d[o] if opponent else 0.0)
        if l2_venue is not None:
            eta = eta + sv * (theta[2 + 2 * n + t] + theta[2 + 3 * n + o])
        return eta

    def scatter(grad_eta, theta):
        """Chain rule from d(loss)/d(eta) to the parameter vector, plus the L2 penalty."""
        g = np.zeros_like(theta)
        g[0] = grad_eta.sum()
        g[1] = (grad_eta * hm).sum()
        np.add.at(g, 2 + t, grad_eta)
        if opponent:
            np.add.at(g, 2 + n + o, grad_eta)
        if l2_venue is not None:
            np.add.at(g, 2 + 2 * n + t, grad_eta * sv)
            np.add.at(g, 2 + 3 * n + o, grad_eta * sv)
        g[2:] += 2 * pen * theta[2:]
        return g

    def venue(theta):
        return (theta[2 + 2 * n:2 + 3 * n].copy(), theta[2 + 3 * n:2 + 4 * n].copy()) if l2_venue is not None else (None, None)

    theta0 = np.zeros(size)
    theta0[0] = math.log(mean_y)

    if family == "poisson":
        def f(theta):
            eta = linpred(theta)
            mu = np.exp(eta)
            nll = (mu - y * eta + special.gammaln(y + 1)).sum() + (pen * theta[2:] ** 2).sum()
            return nll, scatter(mu - y, theta)
        res = optimize.minimize(f, theta0, jac=True, method="L-BFGS-B")
        c, h, a, d = _unpack(res.x, n)
        return FittedModel("poisson_team", "1.0.0", teams, float(c), float(h), a.copy(), d.copy(), None, len(obs), bool(res.success), {}, *venue(res.x))

    if family == "negbin":
        # Extra parameter: log alpha. Start from the Poisson fit.
        p = fit(obs, teams, "poisson", l2, l2_venue, opponent)
        parts = [[p.intercept, p.home], p.attack, p.defence, [math.log(0.1)]]
        if l2_venue is not None:
            parts[3:3] = [p.venue_attack, p.venue_defence]
        start = np.concatenate(parts)

        def f(full):
            theta, la = full[:-1], full[-1]
            alpha = math.exp(la)
            r = 1.0 / alpha
            eta = linpred(theta)
            mu = np.exp(eta)
            # NB2 log-likelihood
            ll = (special.gammaln(y + r) - special.gammaln(r) - special.gammaln(y + 1)
                  + r * np.log(r / (r + mu)) + y * np.log(mu / (r + mu)))
            nll = -ll.sum() + (pen * theta[2:] ** 2).sum()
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
        return FittedModel("negbin_team", "1.0.0", teams, float(c), float(h), a.copy(), d.copy(), float(math.exp(la)), len(obs), bool(res.success), {}, *venue(theta))

    raise ValueError(f"unknown family {family}")


def league_mean_baseline(obs: Observations, teams: list[int]) -> FittedModel:
    """Baseline: every team gets the league average (Poisson). Models must beat this to be useful."""
    mu = max(float(obs.y.mean()), 1e-6)
    z = np.zeros(len(teams))
    return FittedModel("league_mean", "1.0.0", teams, math.log(mu), 0.0, z, z.copy(), None, len(obs), True)
