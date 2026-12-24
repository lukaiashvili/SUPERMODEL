"""HECTOR: fouls committed by both teams and the match (the reference for packages/analytics/src/hector.ts).

log(mean fouls of a side) = level + home advantage + committing(team) + drawing(opponent).

It is the state of MAXIMUS (same steps, settings of its own), so its code is reused; MAXIMUS itself is not touched. Level and clubs start a season
with part of last season's deviation and the rest as uncertainty. Given the two means the counts are nearly Poisson, and home and away are
independent: a shared match effect of either sign made the forecasts worse.

Tested and left out: the referee (helps, but WhoScored does not name him early enough), dribbles, offensive aerials and tackles from earlier matches,
and a different start for promoted clubs.
"""
from __future__ import annotations

import numpy as np

from fa_ml.maximus import walk as W
from fa_ml.maximus.engine import DEFAULTS as _MAXIMUS, KMAX, League, joint, log_count

DEFAULTS = {**_MAXIMUS, "sd_att": .1, "sd_def": .08, "carry_att": .6, "carry_def": .6, "level": 2.4, "sd_level": .12, "carry_level": .5, "home": -.03,
            "sd_home": .03, "new_att": 0., "new_def": 0., "latent_cov": 0., "size": 50.}
PRIOR = np.array([12.05, 11.55])          # fouls of home and away before a league's first season


def run(bs, n: int, p: dict, until: str | None = None):
    """Every week is forecast from the weeks before it, then learned."""
    return W.run(bs, n, {**DEFAULTS, **p}, until=until)


def average(m, bs, kind: str, k_team: float, k_level: float, prior: np.ndarray = PRIOR) -> np.ndarray:
    """(n, 2) means of the comparisons. league: average of the league and season at home and away; team: the club's own average;
    two: the mean of what a club commits and what its opponent draws. All from earlier weeks of the season, shrunk to the league."""
    mu, seasons, last, y = np.empty((len(m), 2)), {}, {}, m[["yh", "ya"]].to_numpy(float)
    for b in bs:
        a = seasons.setdefault((b.league, b.season), {"sum": np.zeros(2), "n": 0, "commits": {}, "draws": {}, "base": last.get(b.league, prior)})
        level = (a["sum"] + k_level * a["base"]) / (a["n"] + k_level)

        def of(q: str, club: int) -> float:
            s, n = a[q].get(club, (0., 0))
            return (s / level.mean() + k_team) / (n + k_team)
        for i, h, w in zip(b.idx, b.home, b.away):
            r = {"league": lambda: (1, 1), "team": lambda: (of("commits", h), of("commits", w)),
                 "two": lambda: ((of("commits", h) + of("draws", w)) / 2, (of("commits", w) + of("draws", h)) / 2)}[kind]()
            mu[i] = level * np.array(r)
        for i, h, w in zip(b.idx, b.home, b.away):
            a["sum"] = a["sum"] + y[i]; a["n"] += 1
            for q, club, v in (("commits", h, y[i, 0]), ("commits", w, y[i, 1]), ("draws", h, y[i, 1]), ("draws", w, y[i, 0])):
                s, n = a[q].get(club, (0., 0)); a[q][club] = (s + v, n + 1)
        last[b.league] = a["sum"] / a["n"]
    return mu


__all__ = ["DEFAULTS", "KMAX", "League", "average", "joint", "log_count", "run"]
