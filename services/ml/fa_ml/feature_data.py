"""What the stored matches can support, per planned feature (offline, descriptive). Fits no forecasting model.

    python -m fa_ml.feature_data <dir with team.csv and player.csv> <output.json>

Signal per stat: after removing the league mean and the home effect, how much of the spread between single
matches belongs to the team itself (attack) and to the opponent (what it concedes). p-values come from
shuffling rows. Shares are in-sample descriptions of the finished matches, not a forecast gain.
"""
from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

from .baselines import MIN_TRAIN, blocks_of
from .dataset import TEAM_STATS, apply_zero_rule, read_csv


def group_share(x: np.ndarray, g: np.ndarray) -> float:
    """Between-group share of variance (one-way ANOVA estimate); can be below 0 when there is no signal."""
    ids, idx = np.unique(g, return_inverse=True)
    n = np.bincount(idx)
    m = np.bincount(idx, x) / n
    within = ((x - m[idx]) ** 2).sum() / (len(x) - len(ids))
    between = (n * (m - x.mean()) ** 2).sum() / (len(ids) - 1)
    n0 = (len(x) - (n ** 2).sum() / len(x)) / (len(ids) - 1)
    comp = (between - within) / n0
    return float(comp / (comp + within)) if comp + within > 0 else 0.0


def shuffled_p(x, g, n=2000, seed=5) -> float:
    rng = np.random.default_rng(seed)
    real = group_share(x, g)
    return float((1 + sum(group_share(rng.permutation(x), g) >= real for _ in range(n))) / (n + 1))


def home_effect(rows, y) -> dict:
    """Mean home minus away difference within a match, with its t statistic."""
    by = defaultdict(dict)
    for r in rows:
        by[r["match_id"]][r["is_home"]] = r[y]
    d = np.array([v[1] - v[0] for v in by.values()])
    sd = d.std(ddof=1)
    return {"diff": float(d.mean()), "t": float(d.mean() / (sd / np.sqrt(len(d)))) if sd > 0 else 0.0}


def main(src: str, out: str) -> None:
    rows = read_csv(Path(src) / "team.csv")
    apply_zero_rule(rows, [(s.key, bool(s.events)) for s in TEAM_STATS])
    team, opp, home = (np.array([r[k] for r in rows]) for k in ("team_id", "opp_id", "is_home"))
    res = {"signal": {}}
    for s in TEAM_STATS:
        y = f"y_{s.key}"
        x = np.array([r[y] for r in rows], float)
        x = x - np.where(home == 1, x[home == 1].mean(), x[home == 0].mean())
        res["signal"][s.key] = {"team_share": group_share(x, team), "team_p": shuffled_p(x, team), "opp_share": group_share(x, opp),
                                "opp_p": shuffled_p(x, opp), "home": home_effect(rows, y)}
    totals = {}
    for s in ("fouls", "yellow_cards", "red_cards"):
        by = defaultdict(float)
        for r in rows:
            by[r["match_id"]] += r[f"y_{s}"]
        ref = {r["match_id"]: r["referee_id"] for r in rows}
        x, g = np.array([by[m] for m in by]), np.array([ref[m] for m in by])
        totals[s] = {"referee_share": group_share(x, g), "p": shuffled_p(x, g)}
    res["referee"] = {"signal_match_total": totals, "missing": sum(r["referee_id"] is None for r in rows)}

    prior = defaultdict(list)
    for train, week in blocks_of(rows):
        if len({r["match_id"] for r in train}) < MIN_TRAIN:
            continue
        refs = Counter(r["referee_id"] for r in train if r["is_home"])
        for r in week:
            own = sorted((t for t in train if t["team_id"] == r["team_id"]), key=lambda t: t["kickoff_at"])
            prior["team_matches"].append(len(own))
            prior["same_venue"].append(sum(t["is_home"] == r["is_home"] for t in own))
            prior["rest_days"].append((r["kickoff_at"] - own[-1]["kickoff_at"]).total_seconds() / 86400)
            prior["met_before"].append(sum(t["opp_id"] == r["opp_id"] for t in own))
            if r["is_home"]:
                prior["referee_matches"].append(refs[r["referee_id"]])
    res["prior_at_forecast"] = {k: {"min": float(min(v)), "median": float(np.median(v)), "max": float(max(v))} for k, v in prior.items()}

    players = read_csv(Path(src) / "player.csv")
    starts = Counter(r["player_id"] for r in players if r["is_starter"])
    side = Counter((r["match_id"], r["team_id"]) for r in players if r["is_starter"])
    res["lineups"] = {"team_matches_with_11_starters": sum(v == 11 for v in side.values()), "team_matches": len(side), "players_with_start": len(starts),
                      "players_5_starts": sum(v >= 5 for v in starts.values()), "players_10_starts": sum(v >= 10 for v in starts.values())}
    Path(out).write_text(json.dumps(res, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main(*sys.argv[1:3])
