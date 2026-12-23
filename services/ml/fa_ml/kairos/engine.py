"""KAIROS: team offsides as a sequentially updated attack-defence model (the reference for packages/analytics/src/kairos.ts).

For every league one Gaussian state: level, home advantage, and for each club an attacking susceptibility (how often it is caught) and a
defensive provocation (how often it catches opponents). log(mean) of a side = level + home + attack(team) + defence(opponent) + b * features.

    season start    every club keeps the share `carry` of last season's deviation and gets back the uncertainty; the level moves too
    every week      a small drift (`drift`)
    new manager     KAIROS II only: the club keeps `mgr_keep` of its deviation, plus `mgr_move` of what the manager's last club showed
    finished week   one Bayesian update (Fisher scoring, Gaussian approximation) with that week's results

A forecast integrates over the uncertainty of the state, so a club with few matches gets a wider distribution. The joint table of home and
away counts is the only thing calculated; both sides and the total are sums over it.
"""
from __future__ import annotations

import numpy as np
from scipy.special import gammaln

GH_X, GH_W = np.polynomial.hermite_e.hermegauss(7)
GH_W = GH_W / GH_W.sum()
KMAX = 30

# Every number the engine needs. KAIROS I uses the first block only.
DEFAULTS = {
    "sd_att": 0.25, "sd_def": 0.20, "carry_att": 0.6, "carry_def": 0.6, "drift": 0.0,
    "level": 0.5, "sd_level": 0.2, "carry_level": 0.8, "home": 0.08, "sd_home": 0.05, "new_att": 0.0, "new_def": 0.0,
    "size": 12.0, "latent": 0.0, "latent_cov": 0.0,
    "mgr_keep_att": 1.0, "mgr_keep_def": 1.0, "mgr_move": 0.0, "interaction": 0.0,
}


def same_manager(a: str | None, b: str | None) -> bool:
    """WhoScored sometimes shortens a name ('Álvaro Arbeloa Coca', 'Álvaro Arbeloa'): one name contained in the other is the same person."""
    if a is None or b is None:
        return True                      # unknown is not evidence of a change
    x, y = set(a.lower().split()), set(b.lower().split())
    return x == y or (min(len(x), len(y)) >= 2 and (x <= y or y <= x))


class League:
    """The state of one league. Clubs are WhoScored ids; a club enters when its first match (or forecast) comes."""

    def __init__(self, p: dict):
        self.p, self.clubs, self.season = p, {}, None
        self.m = np.array([p["level"], p["home"]])
        self.P = np.diag([p["sd_level"] ** 2, p["sd_home"] ** 2])
        self.manager, self.last_season, self.seasons = {}, {}, 0

    def add(self, club: int) -> None:
        if club in self.clubs:
            return
        p, n = self.p, len(self.m)
        self.clubs[club] = n
        new = self.seasons > 1           # in a league's first season every club is unknown, not promoted
        self.m = np.append(self.m, [p["new_att"], p["new_def"]] if new else [0.0, 0.0])
        P = np.zeros((n + 2, n + 2))
        P[:n, :n] = self.P
        P[n, n], P[n + 1, n + 1] = p["sd_att"] ** 2, p["sd_def"] ** 2
        self.P = P

    def _scale(self, i: int, keep: float, sd: float, mean: float = 0.0) -> None:
        """Keep a share of a deviation; what is not kept becomes uncertainty again, up to that of an unknown club."""
        self.m[i] = mean + keep * (self.m[i] - mean)
        self.P[i, :] *= keep
        self.P[:, i] *= keep
        self.P[i, i] += sd ** 2 * (1 - keep ** 2)

    def start_season(self, season: str) -> None:
        if season == self.season:
            return
        p = self.p
        if self.season is not None:
            self._scale(0, p["carry_level"], p["sd_level"], p["level"])
            for c, i in self.clubs.items():
                if self.last_season.get(c) == self.season:
                    self._scale(i, p["carry_att"], p["sd_att"])
                    self._scale(i + 1, p["carry_def"], p["sd_def"])
                else:                    # was away for a season: a newcomer again
                    self._scale(i, 0.0, p["sd_att"]); self._scale(i + 1, 0.0, p["sd_def"])
                    self.m[i], self.m[i + 1] = p["new_att"], p["new_def"]
        self.season, self.seasons = season, self.seasons + 1

    def drift(self, weeks: float = 1.0) -> None:
        q = self.p["drift"] ** 2 * weeks
        if q:
            d = np.arange(2, len(self.m))
            self.P[d, d] += q

    def see_manager(self, club: int, name: str | None, elsewhere: dict) -> bool:
        """A manager seen on the bench for the first time starts a new regime of the club."""
        old = self.manager.get(club)
        self.last_season[club] = self.season
        if name is None:
            return False
        self.manager[club] = name
        if old is None or same_manager(old, name):
            return False
        p, i = self.p, self.clubs[club]
        if p["mgr_keep_att"] < 1 or p["mgr_keep_def"] < 1 or p["mgr_move"]:
            self._scale(i, p["mgr_keep_att"], p["sd_att"])
            self._scale(i + 1, p["mgr_keep_def"], p["sd_def"])
            if p["mgr_move"] and name in elsewhere:
                self.m[i] += p["mgr_move"] * elsewhere[name][0]
                self.m[i + 1] += p["mgr_move"] * elsewhere[name][1]
        return True

    def rows(self, home: list[int], away: list[int]) -> tuple[np.ndarray, np.ndarray]:
        """Design matrix: two rows per match, the home side first; and each row's product of attack and defence (interaction)."""
        n = len(home)
        X = np.zeros((2 * n, len(self.m)))
        X[:, 0] = 1
        for k, (h, a) in enumerate(zip(home, away)):
            i, j = self.clubs[h], self.clubs[a]
            X[2 * k, [1, i, j + 1]] = 1
            X[2 * k + 1, [j, i + 1]] = 1
        inter = np.array([self.m[self.clubs[t]] * self.m[self.clubs[o] + 1] for h, a in zip(home, away) for t, o in ((h, a), (a, h))])
        return X, self.p["interaction"] * inter

    def update(self, home, away, y: np.ndarray, offset: np.ndarray | float = 0.0) -> None:
        """One Bayesian update with the results of a week: posterior mode and Gaussian covariance."""
        X, inter = self.rows(home, away)
        off = offset + inter
        size = 1 / (1 / self.p["size"] + self.p["latent"] ** 2)
        PX = self.P @ X.T
        S0, eta0 = X @ PX, X @ self.m
        eta = eta0.copy()
        for _ in range(12):
            mu = np.exp(np.clip(eta + off, -5, 4))
            w = mu * size / (size + mu)
            S = S0 + np.diag(1 / w)
            g = np.linalg.solve(S, eta - eta0 + (y - mu) / mu)
            new = eta0 + S0 @ g
            done = np.abs(new - eta).max() < 1e-10
            eta = new
            if done:
                break
        self.m = self.m + PX @ g
        self.P = self.P - PX @ np.linalg.solve(S, PX.T)
        self.P = (self.P + self.P.T) / 2

    def predict(self, home, away, offset: np.ndarray | float = 0.0) -> tuple[np.ndarray, np.ndarray]:
        """Mean (n, 2) and covariance (n, 2, 2) of the log means of both sides."""
        X, inter = self.rows(home, away)
        eta = (X @ self.m + offset + inter).reshape(-1, 2)
        V = np.empty((len(home), 2, 2))
        for k in range(len(home)):
            x = X[2 * k:2 * k + 2]
            V[k] = x @ self.P @ x.T
        s, c = self.p["latent"] ** 2, self.p["latent_cov"]
        V += np.array([[s + abs(c), c], [c, s + abs(c)]])
        return eta, V


def nodes(eta: np.ndarray, V: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Quadrature points of the two correlated log means: mean of home (n, 49), mean of away (n, 49), weight (49)."""
    a = np.sqrt(V[:, 0, 0]); b = V[:, 0, 1] / a; c = np.sqrt(np.maximum(V[:, 1, 1] - b ** 2, 0))
    u, v = np.repeat(GH_X, 7), np.tile(GH_X, 7)
    h = eta[:, [0]] + a[:, None] * u
    w = eta[:, [1]] + b[:, None] * u + c[:, None] * v
    return np.exp(h), np.exp(w), np.repeat(GH_W, 7) * np.tile(GH_W, 7)


def log_count(k: np.ndarray, mu: np.ndarray, size: float) -> np.ndarray:
    if size >= 1e5:
        return k * np.log(mu) - mu - gammaln(k + 1)
    return gammaln(k + size) - gammaln(size) - gammaln(k + 1) + size * np.log(size / (size + mu)) + k * np.log(mu / (size + mu))


def log_joint(eta, V, size: float, yh: np.ndarray, ya: np.ndarray) -> np.ndarray:
    """log P(home = yh, away = ya) of every match."""
    mh, ma, w = nodes(eta, V)
    return np.log((np.exp(log_count(yh[:, None], mh, size) + log_count(ya[:, None], ma, size)) * w).sum(1))


def joint(eta, V, size: float) -> np.ndarray:
    """Joint table (n, KMAX+1, KMAX+1); it adds up to 1 after the tail beyond KMAX (below 1e-6) is spread over it."""
    mh, ma, w = nodes(eta, V)
    k = np.arange(KMAX + 1)
    ph = np.exp(log_count(k[None, None], mh[:, :, None], size))
    pa = np.exp(log_count(k[None, None], ma[:, :, None], size))
    t = np.einsum("nqi,nqj,q->nij", ph, pa, w)
    return t / t.sum((1, 2), keepdims=True)


def total(t: np.ndarray) -> np.ndarray:
    """Distribution of home + away, from the joint table."""
    n = t.shape[1]
    out = np.zeros((len(t), 2 * n - 1))
    for i in range(n):
        out[:, i:i + n] += t[:, i, :]
    return out
