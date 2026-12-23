"""Walk-forward for ACHILLES: every week is forecast from the weeks before it, goals and throw-ins alike, then learned."""
from __future__ import annotations

import numpy as np
import pandas as pd

from .engine import DEFAULTS, GOALS, League, multipliers, passed, shares, sharpened


class Pair:
    """Both states of one league, moved and learned together."""

    def __init__(self, f: dict):
        self.f, self.effect = f, (f["effect"]["behind"], f["effect"]["ahead"])
        self.goals, self.throws = League({**GOALS, **f["goals"]}), League({**DEFAULTS, **f["params"]})

    def both(self):
        return self.goals, self.throws

    def move(self, season: str, weeks: float) -> None:
        for g in self.both():
            if g.season != season:
                g.start_season(season)
            elif weeks:
                g.drift(weeks)

    def predict(self, home, away):
        """Log goal means (sharpened) and log throw-in means at level score, each with its covariance."""
        for g in self.both():
            for c in [x for q in zip(home, away) for x in q]:
                g.add(c)
        eg, Vg = self.goals.predict(home, away)
        eta, V = self.throws.predict(home, away)
        return sharpened(eg, np.full(len(eg), self.goals.m[1]), self.f["goals"]["sharpen"]), Vg, eta, V

    def learn(self, home, away, y, goals, behind, ahead) -> None:
        """y and goals: home, away, home, away, ...; behind and ahead: shares of each match, from the home side."""
        for g in self.both():
            for c in [x for q in zip(home, away) for x in q]:
                g.add(c); g.see_manager(c, None, {})
        self.goals.update(home, away, np.asarray(goals, float))
        self.throws.update(home, away, np.asarray(y, float), np.log(np.c_[multipliers(np.asarray(behind), np.asarray(ahead), *self.effect)]).ravel())


def courses_seen(m: pd.DataFrame, goals: pd.DataFrame, clock) -> tuple[np.ndarray, np.ndarray]:
    """(n, 2) goals and (n, 2) shares (home behind, home ahead) of every match. goals: match_id, period, t, side (1 = for the home side)."""
    by = {i: g for i, g in goals.groupby("match_id")}
    n, s = np.zeros((len(m), 2)), np.zeros((len(m), 2))
    for k, i in enumerate(m.match_id):
        if i in by:
            g = by[i]
            n[k] = (g.side == 1).sum(), (g.side == 0).sum()
            s[k] = shares(passed(np.asarray(clock), g.period, g.t), g.side)
    return n, s


def run(bs, m: pd.DataFrame, f: dict, goals: np.ndarray, seen: np.ndarray, until: str | None = None):
    """Forecast then learn, week by week. Leagues do not know of each other."""
    n, L = len(m), {}
    eg, Vg, eta, V = np.full((n, 2), np.nan), np.full((n, 2, 2), np.nan), np.full((n, 2), np.nan), np.full((n, 2, 2), np.nan)
    for b in bs:
        if until is not None and b.season >= until:
            continue
        p = L.setdefault(b.league, Pair(f))
        p.move(b.season, b.weeks)
        eg[b.idx], Vg[b.idx], eta[b.idx], V[b.idx] = p.predict(b.home, b.away)
        p.learn(b.home, b.away, b.y, goals[b.idx].ravel(), seen[b.idx, 0], seen[b.idx, 1])
    return eg, Vg, eta, V, L
