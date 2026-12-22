"""Count regression with a Gaussian prior, and the hierarchical team model built on it.

    log mu = b0 + league + season-league + (home + home_league) * is_home + attack[team, season] + concession[opponent, season]

Penalties follow models.py: l2 * theta^2, so the prior variance is 1 / (2 * l2). A team's strength in two seasons has prior correlation
phi ^ (seasons between them); a promoted team has no earlier season and starts at its league's average. With one season the
season-league term does not exist (it cannot be told apart from the league level) and phi has no effect.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy import linalg, optimize, special

FLAT = 1e-6         # precision of the overall level and the common home effect: practically free
LEAGUE_L2 = 8.0     # league level, prior sd 0.25: five leagues cannot estimate this themselves


@dataclass
class Fit:
    beta: np.ndarray
    cov: np.ndarray
    alpha: float
    converged: bool


def nb_loglik(y, mu, alpha, w=1.0) -> float:
    if alpha < 1e-6:
        return float((w * (special.xlogy(y, mu) - mu - special.gammaln(y + 1))).sum())
    r = 1 / alpha
    return float((w * (special.gammaln(y + r) - special.gammaln(r) - special.gammaln(y + 1) + r * np.log(r / (r + mu)) + special.xlogy(y, mu / (r + mu)))).sum())


def ml_alpha(y, mu, w=1.0) -> float:
    res = optimize.minimize_scalar(lambda la: -nb_loglik(y, mu, math.exp(la), w), bounds=(math.log(1e-6), math.log(5)), method="bounded")
    a = math.exp(res.x)
    return a if nb_loglik(y, mu, a, w) > nb_loglik(y, mu, 0.0, w) else 0.0


def fit_glm(X, y, precision, w=None, poisson=False, start=None) -> Fit:
    """Posterior mode by Newton steps with halving; the dispersion is re-estimated by maximum likelihood between rounds."""
    w = np.ones(len(y)) if w is None else w
    beta = np.zeros(X.shape[1])
    beta[0] = math.log(max(np.average(y, weights=w), 1e-3))
    if start is not None:
        beta = start.copy()
    alpha, ok = 0.0, False

    def objective(b, a):
        return -nb_loglik(y, np.exp(np.clip(X @ b, -20, 20)), a, w) + 0.5 * b @ precision @ b
    for _ in range(1 if poisson else 4):
        ok, cur = False, objective(beta, alpha)
        for _ in range(60):
            mu = np.exp(np.clip(X @ beta, -20, 20))
            v = w / (1 + alpha * mu)
            grad = X.T @ (v * (y - mu)) - precision @ beta
            H = (X * (v * mu)[:, None]).T @ X + precision
            step = linalg.solve(H, grad, assume_a="pos")
            size = 1.0
            while (new := objective(beta + size * step, alpha)) > cur + 1e-10 and size > 1e-6:
                size /= 2
            beta, cur = beta + size * step, new
            if np.abs(size * step).max() < 1e-7:
                ok = True
                break
        if not poisson:
            old, alpha = alpha, ml_alpha(y, np.exp(X @ beta), w)
            if abs(old - alpha) < 1e-5:
                break
    mu = np.exp(X @ beta)
    H = (X * (w * mu / (1 + alpha * mu))[:, None]).T @ X + precision
    return Fit(beta, linalg.inv(H), alpha, ok)


def decay(rows, cutoff, half_life=None, omega=1.0) -> np.ndarray:
    """Weight of each earlier match: 2^(-days / half_life) * omega^(seasons between it and the newest season)."""
    order = {s: i for i, s in enumerate(sorted({r["season"] for r in rows}))}
    last = max(order.values())
    return np.array([(2 ** (-((cutoff - r["kickoff"]).total_seconds() / 86400) / half_life) if half_life else 1.0) * omega ** (last - order[r["season"]]) for r in rows])


class Hierarchy:
    """Columns and prior precision of the team model. `new` rows only tell which teams need a column; their results are not read."""

    def __init__(self, train, new, l2, l2_home=30.0, phi=0.0, league=True, opponent=True, l2_season=30.0):
        rows = [*train, *new]
        years = {s: int(s[:4]) for s in {r["season"] for r in rows}}
        self.leagues = sorted({r["competition_id"] for r in rows}) if league else []
        self.seasons = sorted({(r["season"], r["competition_id"]) for r in rows}) if len(years) > 1 else []
        self.teams = sorted({(t, r["season"]) for r in rows for t in (r["team_id"], r["opp_id"])})
        self.opponent = opponent
        nl, ns, nt = len(self.leagues), len(self.seasons), len(self.teams)
        self.at = {"league": 2, "home": 2 + nl, "season": 2 + 2 * nl, "attack": 2 + 2 * nl + ns, "defence": 2 + 2 * nl + ns + nt}
        self.size = self.at["defence"] + (nt if opponent else 0)
        P = np.zeros((self.size, self.size))
        P[0, 0] = P[1, 1] = FLAT
        for name, n, pen in (("league", nl, LEAGUE_L2), ("home", nl, l2_home), ("season", ns, l2_season)):
            i = np.arange(self.at[name], self.at[name] + n)
            P[i, i] = 2 * pen
        by = {}
        for k, (t, s) in enumerate(self.teams):
            by.setdefault(t, []).append((k, years[s]))
        for ks in by.values():
            idx, yr = np.array([k for k, _ in ks]), np.array([y for _, y in ks])
            corr = np.where(np.eye(len(ks), dtype=bool), 1.0, min(phi, 0.99) ** abs(yr[:, None] - yr[None, :]))
            Q = 2 * l2 * np.linalg.inv(corr)
            for part in ("attack", "defence") if opponent else ("attack",):
                P[np.ix_(self.at[part] + idx, self.at[part] + idx)] = Q
        self.precision = P

    def matrix(self, rows) -> np.ndarray:
        X = np.zeros((len(rows), self.size))
        i, h = np.arange(len(rows)), np.array([float(r["is_home"]) for r in rows])
        X[:, 0], X[:, 1] = 1, h
        lg, ss, tm = ({k: j for j, k in enumerate(v)} for v in (self.leagues, self.seasons, self.teams))
        if lg:
            j = np.array([lg[r["competition_id"]] for r in rows])
            X[i, self.at["league"] + j] = 1
            X[i, self.at["home"] + j] = h
        if ss:
            X[i, self.at["season"] + np.array([ss[(r["season"], r["competition_id"])] for r in rows])] = 1
        X[i, self.at["attack"] + np.array([tm[(r["team_id"], r["season"])] for r in rows])] = 1
        if self.opponent:
            X[i, self.at["defence"] + np.array([tm[(r["opp_id"], r["season"])] for r in rows])] = 1
        return X