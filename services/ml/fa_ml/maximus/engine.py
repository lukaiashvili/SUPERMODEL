"""MAXIMUS: throw-ins of both teams and the match (the reference for packages/analytics/src/maximus.ts).

log(mean throw-ins of a side) = level + home advantage + taking(team) + conceding(opponent).

These are one Gaussian state per league, updated with every finished week. It is the state of KAIROS (same steps, other
settings), so the class is reused; KAIROS itself is not touched. A club keeps only part of last season's deviation at a season start, the rest
becomes uncertainty again, and the level of every league starts anew between its last season and the average.

Style (long balls, use of the flanks) was a candidate and is kept here for the evaluation; version 1 does not use it. Counts are Negative Binomial
around the means; the uncertainty of the state and a component shared by both teams are integrated out. Only the joint table of home and away
counts is calculated; both sides and the total are sums over it.
"""
from __future__ import annotations

import numpy as np

from fa_ml.kairos.engine import DEFAULTS as _KAIROS, League, log_count, log_joint, nodes

KMAX = 80
DEFAULTS = {**_KAIROS, "sd_att": .08, "sd_def": .12, "carry_att": .4, "carry_def": .5, "level": 2.87, "sd_level": .08, "carry_level": .5,
            "home": .05, "sd_home": .03, "size": 25.0}

# Weight of last season's style in matches, the share of it that is kept, and the weight of last season's league average in team-matches.
K, CARRY, K_LEAGUE = 6.0, 0.5, 20.0


class Style:
    """Style of the clubs of one league. x: values of one match, one per feature; base and sd: typical value and spread between matches."""

    def __init__(self, base, sd):
        self.base, self.sd = np.asarray(base, float), np.asarray(sd, float)
        self.season, self.old = None, {}
        self._new()

    def _new(self):
        f = len(self.base)
        self.sum, self.n, self.all, self.count = {}, {}, np.zeros(f), 0

    def start_season(self, season: str) -> None:
        if season == self.season:
            return
        if self.count:
            self.old = {c: self.of(c) for c in self.sum}       # a club that was away for a season is unknown again
            self.base = self.all / self.count
        self._new()
        self.season = season

    def of(self, club: int) -> np.ndarray:
        mean = (self.all + K_LEAGUE * self.base) / (self.count + K_LEAGUE)
        n = self.n.get(club, 0)
        s = (self.sum[club] - n * mean) / self.sd if n else 0.0
        return (s + K * CARRY * self.old.get(club, 0.0)) / (n + K) + np.zeros(len(self.base))

    def learn(self, club: int, x) -> None:
        x = np.asarray(x, float)
        self.sum[club] = self.sum.get(club, 0.0) + x
        self.n[club] = self.n.get(club, 0) + 1
        self.all = self.all + x
        self.count += 1


def joint(eta, V, size: float) -> np.ndarray:
    """Joint table (n, KMAX+1, KMAX+1); it adds up to 1 after the tail beyond KMAX is spread over it."""
    mh, ma, w = nodes(eta, V)
    k = np.arange(KMAX + 1)
    ph = np.exp(log_count(k[None, None], mh[:, :, None], size))
    pa = np.exp(log_count(k[None, None], ma[:, :, None], size))
    t = np.einsum("nqi,nqj,q->nij", ph, pa, w, optimize=True)
    return t / t.sum((1, 2), keepdims=True)


__all__ = ["DEFAULTS", "KMAX", "League", "Style", "joint", "log_count", "log_joint"]
