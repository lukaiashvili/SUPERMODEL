"""NEMESIS: cards of both teams and the match (the reference for packages/analytics/src/nemesis.ts).

A side's cards = Y + 2 (S + D): Y first yellows, S sendings-off for a second yellow, D straight reds. So a yellow is 1, a straight red 2, a yellow
and a second yellow 3 together. Only cards of players who are on the pitch count: not those of coaches (WhoScored gives them no player), of
substitutes who have not come on, or of players already taken off.

    log(mean Y of a side) = level + home advantage + receiving(team) + inducing(opponent) + derby + gap * |strength gap|
    S given Y ~ Binomial(Y, q),  D ~ Poisson(d)

The first line is a Gaussian state per league, updated with every finished week; it is the state of KAIROS, so its class is reused. The strength gap
is the difference of the log means of a second state of the same kind, learned from the goals of earlier matches. q and d are the rates of the league,
held close to the rates of all leagues before the current season. Y is Poisson and home and away are independent, given the means.

Tested and left out: the referee (helps a little, but he is not known when forecasts are made), league situation, forecast fouls, other count
distributions, a shared match effect and straight reds that grow with the yellows.
"""
from __future__ import annotations

import numpy as np
from scipy.special import gammaln
from scipy.stats import binom, poisson

from fa_ml.kairos.engine import DEFAULTS as _KAIROS, League, nodes
from fa_ml.maximus import walk as W

YMAX, EXTRA = 20, 3                        # first yellows of a side; second yellows and straight reds of a side, each
CMAX = YMAX + 4 * EXTRA
PLAIN = {k: _KAIROS[k] for k in ("latent", "latent_cov", "interaction", "mgr_keep_att", "mgr_keep_def", "mgr_move")}
GOALS = {**PLAIN, "sd_att": .25, "sd_def": .2, "carry_att": .65, "carry_def": .65, "drift": .02, "level": .2, "sd_level": .08, "carry_level": .8,
         "home": .2, "sd_home": .05, "new_att": 0., "new_def": 0., "size": 1e6}
KQ, KD = 1500., 600.                       # weight of the rates of all leagues: in yellows for q, in sides for d
PRIOR = np.array([2.05, 2.35])             # cards of home and away before a league's first season, for the averages


def is_derby(derbies, competition, home, away) -> bool:
    return any(c == competition and {a, b} == {home, away} for c, a, b in derbies)


def pool(m) -> dict:
    """Rates of all leagues together: second yellows per first yellow, straight reds per side."""
    return {"q": float((m.h_S + m.a_S).sum() / (m.h_Y + m.a_Y).sum()), "d": float((m.h_D + m.a_D).sum() / (2 * len(m)))}


def rates(count, all_: dict) -> tuple[float, float]:
    """count: second yellows, first yellows, straight reds and sides of one league so far."""
    return float((count[0] + KQ * all_["q"]) / (count[1] + KQ)), float((count[2] + KD * all_["d"]) / (count[3] + KD))


class Cards:
    """Everything known about one league."""

    def __init__(self, p: dict):
        self.p, self.yellow, self.goals, self.count = p, League({**PLAIN, **p}), League(GOALS), np.zeros(4)

    def advance(self, season: str, weeks: float) -> None:
        for g in (self.yellow, self.goals):
            if g.season != season:
                g.start_season(season)
            elif weeks:
                g.drift(weeks)

    def offset(self, home, away, derby) -> tuple[np.ndarray, np.ndarray]:
        """What derby and strength gap add to the log mean of each side (home, away, home, away, ...), and the gap."""
        for g in (self.yellow, self.goals):
            for c in [x for q in zip(home, away) for x in q]:
                g.add(c)
        e, _ = self.goals.predict(home, away)
        gap = e[:, 0] - e[:, 1]
        return np.repeat(self.p["derby"] * np.asarray(derby, float) + self.p["gap"] * np.abs(gap), 2), gap

    def before(self, home, away, derby) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Log means and covariances of the yellows, and the strength gap, of matches still to be played."""
        off, gap = self.offset(home, away, derby)
        return *self.yellow.predict(home, away, off.reshape(-1)), gap

    def learn(self, home, away, derby, yellows, goals, reds) -> None:
        """yellows, goals: home, away, home, away, ...; reds: totals of second yellows, first yellows, straight reds and sides."""
        off, _ = self.offset(home, away, derby)
        for g in (self.yellow, self.goals):
            for c in [x for q in zip(home, away) for x in q]:
                g.see_manager(c, None, {})
        self.yellow.update(home, away, np.asarray(yellows, float), off)
        self.goals.update(home, away, np.asarray(goals, float))
        self.count = self.count + reds


def run(m, p: dict, derbies, all_: dict, until: str | None = None):
    """Every week is forecast from the weeks before it, then learned. Returns log means, covariances, rates (q, d), gaps and the leagues."""
    n, leagues = len(m), {}
    eta, V, qd, gaps = np.full((n, 2), np.nan), np.full((n, 2, 2), np.nan), np.full((n, 2), np.nan), np.full(n, np.nan)
    for b in W.batches(m):
        if until is not None and b.season >= until:
            continue
        g, i, x = leagues.setdefault(b.league, Cards(p)), b.idx, m.loc[b.idx]
        g.advance(b.season, b.weeks)
        derby = [is_derby(derbies, b.league, h, a) for h, a in zip(b.home, b.away)]
        eta[i], V[i], gaps[i] = g.before(b.home, b.away, derby)
        qd[i] = rates(g.count, all_)
        g.learn(b.home, b.away, derby, x[["h_Y", "a_Y"]].to_numpy().ravel(), x[["home_score", "away_score"]].to_numpy().ravel(),
                np.array([(x.h_S + x.a_S).sum(), (x.h_Y + x.a_Y).sum(), (x.h_D + x.a_D).sum(), 2 * len(x)], float))
    return eta, V, qd, gaps, leagues


def joint(eta, V, qd) -> np.ndarray:
    """Joint table (n, CMAX+1, CMAX+1) of the cards of home and away."""
    mh, ma, w = nodes(eta, V)
    k, s, qd = np.arange(YMAX + 1), np.arange(EXTRA + 1), np.asarray(qd, float)
    ph, pa = (np.exp(k * np.log(x[:, :, None]) - x[:, :, None] - gammaln(k + 1)) for x in (mh, ma))
    y = np.einsum("nqi,nqj,q->nij", ph, pa, w, optimize=True)
    y /= y.sum((1, 2), keepdims=True)
    M = np.zeros((len(eta), YMAX + 1, CMAX + 1))           # cards of a side given its first yellows
    second, straight = binom.pmf(s, k[None, :, None], qd[:, 0, None, None]), poisson.pmf(s, qd[:, 1, None])
    for i in k:
        for a in s:
            for b in s:
                M[:, i, i + 2 * (a + b)] += second[:, i, a] * straight[:, b]
    M /= M.sum(2, keepdims=True)
    return np.einsum("nia,nij,njb->nab", M, y, M, optimize=True)


def average(m, bs, kind: str, k_team: float, k_level: float) -> np.ndarray:
    """(n, 2) mean cards of the comparisons. league: average of the league and season at home and away; team: the club's own average;
    two: the mean of what a club gets and what its opponents get. All from earlier weeks of the season, shrunk to the league."""
    mu, seasons, last, y = np.empty((len(m), 2)), {}, {}, m[["h_C", "a_C"]].to_numpy(float)
    for b in bs:
        a = seasons.setdefault((b.league, b.season), {"sum": np.zeros(2), "n": 0, "gets": {}, "induces": {}, "base": last.get(b.league, PRIOR)})
        level = (a["sum"] + k_level * a["base"]) / (a["n"] + k_level)

        def of(q: str, club: int) -> float:
            s, n = a[q].get(club, (0., 0))
            return (s / level.mean() + k_team) / (n + k_team)
        for i, h, w in zip(b.idx, b.home, b.away):
            r = {"league": lambda: (1, 1), "team": lambda: (of("gets", h), of("gets", w)),
                 "two": lambda: ((of("gets", h) + of("induces", w)) / 2, (of("gets", w) + of("induces", h)) / 2)}[kind]()
            mu[i] = level * np.array(r)
        for i, h, w in zip(b.idx, b.home, b.away):
            a["sum"] = a["sum"] + y[i]; a["n"] += 1
            for q, club, v in (("gets", h, y[i, 0]), ("gets", w, y[i, 1]), ("induces", h, y[i, 1]), ("induces", w, y[i, 0])):
                s, n = a[q].get(club, (0., 0)); a[q][club] = (s + v, n + 1)
        last[b.league] = a["sum"] / a["n"]
    return mu
