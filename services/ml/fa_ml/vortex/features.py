"""What was known about both teams before a week began. Every row of a week gets values computed only from matches that had finished
before that week's first kickoff, so the same table serves training rows and forecasts.

For a stat s: for_s = how much of it the team produced, vs_s = how much of it the opponent allowed, both as a log ratio to the league's
average and pulled toward it by KAPPA average matches. Possession is a share and stays a difference in points / 10.
"""
from __future__ import annotations

import math
from collections import defaultdict
from datetime import timedelta

import numpy as np

from ..walkforward import week_start
from .glm import Hierarchy, fit_glm

KAPPA = 8.0
WINDOWS = ("last3", "last5", "last10", "ewma")
EWMA_HALF_LIFE = 4.0                    # matches
FINISHED = timedelta(hours=3)           # a match counts as known this long after kickoff
ADJ_L2 = 10.0                           # shrinkage of the opponent-adjusted strengths; the default of matchup-1
OTHER = ("off_target", "passes", "passes_accurate", "dribbles", "tackles", "interceptions", "clearances", "aerials_won", "fouls", "offsides")
ALL = ("shots", "sot", "blocked", "possession", "corners", *OTHER)

GROUPS = {"shots": ["for_shots", "vs_shots"], "adjusted": ["adj_attack", "adj_defence"], "sot": ["for_sot", "vs_sot"], "blocked": ["for_blocked", "vs_blocked"],
          "possession": ["for_possession", "vs_possession"], "corners": ["for_corners", "vs_corners"], "other": [f"{a}_{s}" for s in OTHER for a in ("for", "vs")]}
# The ablation of the specification. "form" stands for the rolling window that did best in earlier weeks.
STEPS = {"A": ["shots"], "B": ["shots", "home"], "C": ["shots", "home", "form"], "D": ["shots", "home", "form", "adjusted"]}
STEPS |= {k: [*STEPS["D"], g] for k, g in {"E": "sot", "F": "blocked", "G": "possession", "H": "corners", "I": "other"}.items()}


def weeks(rows) -> list[tuple[list[dict], list[dict]]]:
    """(matches finished before the week, matches of the week), oldest first. Weeks run Monday to Sunday, UTC."""
    by = defaultdict(list)
    for r in sorted(rows, key=lambda r: (r["kickoff"], r["source_match_id"], -r["is_home"])):
        by[week_start(r["kickoff"])].append(r)
    out = []
    for w in sorted(by):
        first = min(r["kickoff"] for r in by[w])
        out.append(([r for r in rows if r["kickoff"] + FINISHED <= first], by[w]))
    return out


def _ratio(values, mean, stat, weights=None):
    v = np.asarray(values, dtype=float)
    w = np.ones(len(v)) if weights is None else weights
    if stat == "possession":
        return float((w * (v - mean)).sum() / (w.sum() + KAPPA)) / 10
    return math.log(((w * v).sum() + KAPPA * mean) / ((w.sum() + KAPPA) * mean)) if mean > 0 else 0.0


def week_features(train, week) -> list[dict]:
    """Uses only the identity, league and venue of the week's rows, never their results."""
    names = [f"{a}_{s}" for s in ALL for a in ("for", "vs")] + [f"{a}_{w}" for w in WINDOWS for a in ("for", "vs")] + ["adj_attack", "adj_defence"]
    if not train:
        return [dict.fromkeys(names, 0.0) for _ in week]
    made, allowed, league = defaultdict(list), defaultdict(list), defaultdict(list)
    for r in sorted(train, key=lambda r: (r["kickoff"], r["source_match_id"])):
        made[r["team_id"]].append(r)
        allowed[r["opp_id"]].append(r)
        league[r["competition_id"]].append(r)
    mean = {c: {s: float(np.mean([r[s] for r in rs if r[s] is not None] or [0.0])) for s in ALL} for c, rs in league.items()}
    h = Hierarchy(train, week, ADJ_L2)
    f = fit_glm(h.matrix(train), np.array([r["shots"] for r in train]), h.precision)
    pos = {k: j for j, k in enumerate(h.teams)}
    out = []
    for r in week:
        d, m = dict.fromkeys(names, 0.0), mean.get(r["competition_id"])
        if m:
            for a, rs in (("for", made[r["team_id"]]), ("vs", allowed[r["opp_id"]])):
                for s in ALL:
                    d[f"{a}_{s}"] = _ratio([x[s] for x in rs if x[s] is not None], m[s], s)
                v = [x["shots"] for x in rs]
                for k in (3, 5, 10):
                    d[f"{a}_last{k}"] = _ratio(v[-k:], m["shots"], "shots")
                d[f"{a}_ewma"] = _ratio(v, m["shots"], "shots", 2.0 ** (-np.arange(len(v))[::-1] / EWMA_HALF_LIFE))
        d["adj_attack"] = float(f.beta[h.at["attack"] + pos[(r["team_id"], r["season"])]])
        d["adj_defence"] = float(f.beta[h.at["defence"] + pos[(r["opp_id"], r["season"])]])
        out.append(d)
    return out


def table(rows) -> dict[tuple, dict]:
    return {(r["source_match_id"], r["team_id"]): f for train, week in weeks(rows) for r, f in zip(week, week_features(train, week))}


def columns(step: str, window: str) -> list[str]:
    out = []
    for g in STEPS[step]:
        out += [f"for_{window}", f"vs_{window}"] if g == "form" else [] if g == "home" else GROUPS[g]
    return out