"""Phase B: simple baselines and an offline walk-forward comparison with the existing Poisson / NegBin models.

Reads CSV files produced by the SELECTs in dataset.py. Never connects to a database.

Every forecast for a week uses only matches that kicked off before that week's first match, the same blocks
as walkforward.walk_forward. Baselines for a team T at home/away against any opponent:
    league_mean   mean of all earlier team rows
    season_avg    T's mean over all its earlier matches
    last5         T's mean over its last 5 matches
    home_away     T's mean over its earlier matches at the same venue
The spread of a baseline's distribution comes from its own earlier out-of-sample errors, so the baselines are
not handicapped against models that estimate a dispersion.

Verdict rule, fixed before looking at results: a model BEATS the baselines only if the 95% paired bootstrap
interval (matches resampled) of its CRPS minus the best baseline's CRPS is entirely below 0 and its MAE is not worse.
"""
from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass

import numpy as np
from scipy import special, stats

from .metrics import crps, log_loss, prob_over, quantile
from .models import fit
from .walkforward import TeamRow, walk_forward, week_start

MIN_TRAIN = 60          # same threshold as run.py; not lowered
WARMUP = 20             # forecasts from here on only feed the dispersion estimate, they are never scored
BASELINES = ("league_mean", "season_avg", "last5", "home_away")
EPS_MU = 0.02


@dataclass
class Pred:
    match_id: int
    unit: int               # team or player id; -1 for a match total
    block: int
    y: float
    mean: float
    pmf: np.ndarray | None  # None for shares (normal distribution with sd)
    sd: float | None = None
    line: float | None = None


# ---------------------------------------------------------------- distributions
def count_pmf(mu: float, alpha: float) -> np.ndarray:
    mu = max(mu, EPS_MU)
    k = np.arange(int(max(10, math.ceil(mu + 12 * math.sqrt(mu + alpha * mu * mu) + 5))) + 1)
    if alpha < 1e-6:
        return stats.poisson.pmf(k, mu)
    r = 1 / alpha
    return stats.nbinom.pmf(k, r, r / (r + mu))


def moment_alpha(errors: list[tuple[float, float]]) -> float:
    """NB2 dispersion from earlier (y, mean) pairs: E[(y-mu)^2] = mu + alpha mu^2."""
    if len(errors) < 40:
        return 0.0
    a = np.array(errors)
    y, mu = a[:, 0], np.maximum(a[:, 1], EPS_MU)
    return float(np.clip(((y - mu) ** 2 - mu).sum() / (mu ** 2).sum(), 0, 5))


def normal_crps(y, mu, sd):
    z = (y - mu) / sd
    return sd * (z * (2 * stats.norm.cdf(z) - 1) + 2 * stats.norm.pdf(z) - 1 / math.sqrt(math.pi))


def blocks_of(rows: list[dict]) -> list[tuple[list[dict], list[dict]]]:
    """(earlier rows, rows of the week) per calendar week, oldest first."""
    weeks = defaultdict(list)
    for r in sorted(rows, key=lambda r: (r["kickoff_at"], r["match_id"])):
        weeks[week_start(r["kickoff_at"])].append(r)
    out = []
    for w in sorted(weeks):
        first = min(r["kickoff_at"] for r in weeks[w])
        out.append(([r for r in rows if r["kickoff_at"] < first], weeks[w]))
    return out


# ---------------------------------------------------------------- team baselines
def team_means(train: list[dict], row: dict, y: str) -> dict[str, float]:
    league = float(np.mean([r[y] for r in train]))
    own = sorted((r for r in train if r["team_id"] == row["team_id"]), key=lambda r: r["kickoff_at"])
    venue = [r for r in own if r["is_home"] == row["is_home"]]

    def mean(rs):
        return float(np.mean([r[y] for r in rs])) if rs else league
    return {"league_mean": league, "season_avg": mean(own), "last5": mean(own[-5:]), "home_away": mean(venue)}


def run_means(rows, y, mean_fn, names, share=False) -> tuple[dict[str, list[Pred]], dict]:
    """Walk-forward for any set of mean forecasters. Returns scored predictions per name and fold info."""
    known = [r for r in rows if r[y] is not None]
    hist = {n: [] for n in names}
    out = {n: [] for n in names}
    info = {"folds": 0, "train_matches": []}
    for b, (train, week) in enumerate(blocks_of(known)):
        n_train = len({r["match_id"] for r in train})
        if n_train < WARMUP:
            continue
        scored = n_train >= MIN_TRAIN
        if scored:
            info["folds"] += 1
            info["train_matches"].append(n_train)
        line = math.floor(float(np.median([r[y] for r in train]))) + 0.5
        spread = {n: (float(np.std([a - m for a, m in hist[n]])) or 1.0) if share and len(hist[n]) > 1 else moment_alpha(hist[n]) for n in names}
        new = {n: [] for n in names}
        for r in week:
            mus = mean_fn(train, r, y)
            for n in names:
                mu = mus[n]
                new[n].append((r[y], mu))
                if scored:
                    unit = r.get("player_id", r["team_id"])
                    if share:
                        out[n].append(Pred(r["match_id"], unit, b, r[y], mu, None, spread[n], line))
                    else:
                        out[n].append(Pred(r["match_id"], unit, b, r[y], mu, count_pmf(mu, spread[n]), None, line))
        for n in names:
            hist[n] += new[n]
    return out, info


def existing_models(rows: list[dict], y: str, reference: list[Pred]) -> dict[str, list[Pred]]:
    """The unchanged models of models.py through the unchanged walk_forward, aligned to the baselines' rows."""
    trows = [TeamRow(r["match_id"], r["kickoff_at"], 2, r["team_id"], r["opp_id"], bool(r["is_home"]), r[y]) for r in rows]
    ref = {(p.match_id, p.unit): p for p in reference}
    out = {}
    for name, family in (("poisson_team", "poisson"), ("negbin_team", "negbin")):
        preds = []
        for f in walk_forward(trows, lambda o, t, fam=family: fit(o, t, fam, l2=1.0), MIN_TRAIN):
            p = ref.get((f.row.match_id, f.row.team_id))
            if p is not None:
                preds.append(Pred(p.match_id, p.unit, p.block, p.y, f.mean, f.pmf, None, p.line))
        assert len(preds) == len(ref), "model and baseline rows differ"
        out[name] = preds
    return out


def match_totals(preds: list[Pred], line_of: dict[int, float]) -> list[Pred]:
    """Home + away, assuming the two teams' counts are independent given their forecasts."""
    by = defaultdict(list)
    for p in preds:
        by[p.match_id].append(p)
    return [Pred(m, -1, a.block, a.y + b.y, a.mean + b.mean, np.convolve(a.pmf, b.pmf), None, line_of[a.block])
            for m, (a, b) in ((m, ps) for m, ps in by.items() if len(ps) == 2)]


def total_lines(rows: list[dict], y: str) -> dict[int, float]:
    """Per block: half line at the median match total of the earlier matches."""
    known = [r for r in rows if r[y] is not None]
    out = {}
    for b, (train, _) in enumerate(blocks_of(known)):
        t = defaultdict(list)
        for r in train:
            t[r["match_id"]].append(r[y])
        tot = [sum(v) for v in t.values() if len(v) == 2]
        if tot:
            out[b] = math.floor(float(np.median(tot))) + 0.5
    return out


# ---------------------------------------------------------------- player baselines
GROUP = {"GK": "GK", "DC": "DEF", "DL": "DEF", "DR": "DEF", "DML": "DEF", "DMR": "DEF", "DMC": "MID", "MC": "MID", "ML": "MID", "MR": "MID",
         "AMC": "ATT", "AML": "ATT", "AMR": "ATT", "FW": "ATT", "FWL": "ATT", "FWR": "ATT"}
PLAYER_METHODS = ("league_mean", "season_avg", "last5", "home_away", "position_rate", "per90_shrunk", "per90_shrunk_lineup")
PRIOR_90S = 5.0     # the position rate counts as five full matches; fixed in advance, not tuned


def player_context(train: list[dict], y: str) -> dict:
    by_player = defaultdict(list)
    for r in sorted(train, key=lambda r: r["kickoff_at"]):
        by_player[r["player_id"]].append(r)
    group = {}
    for p, rs in by_player.items():
        g = [GROUP[r["position"]] for r in rs if r["position"] in GROUP]
        group[p] = max(sorted(set(g)), key=g.count) if g else "UNK"
    ev, mins = defaultdict(float), defaultdict(float)
    for r in train:
        for g in (group[r["player_id"]], "ALL"):
            ev[g] += r[y]
            mins[g] += r["minutes_played"]
    rate = {g: 90 * ev[g] / mins[g] for g in ev if mins[g] > 0}
    start = [r["minutes_played"] for r in train if r["is_starter"]]
    sub = [r["minutes_played"] for r in train if not r["is_starter"]]
    return {"by_player": by_player, "group": group, "rate": rate, "league": float(np.mean([r[y] for r in train])),
            "minutes": float(np.mean([r["minutes_played"] for r in train])), "min_start": float(np.mean(start)), "min_sub": float(np.mean(sub))}


def player_means_factory():
    cache = {}

    def means(train, row, y):
        key = (y, len(train))
        if key not in cache:
            cache.clear()
            cache[key] = player_context(train, y)
        c = cache[key]
        own = c["by_player"].get(row["player_id"], [])
        venue = [r for r in own if r["is_home"] == row["is_home"]]

        def mean(rs):
            return float(np.mean([r[y] for r in rs])) if rs else c["league"]
        recent = [r["minutes_played"] for r in own[-5:]]
        exp_min = float(np.mean(recent)) if recent else c["minutes"]
        # Minutes once the official XI is known: role average, pulled toward the league's by 3 matches.
        role = [r["minutes_played"] for r in own if r["is_starter"] == row["is_starter"]]
        base = c["min_start"] if row["is_starter"] else c["min_sub"]
        lineup_min = (sum(role) + 3 * base) / (len(role) + 3)
        pos = c["rate"].get(c["group"].get(row["player_id"], "UNK"), c["rate"]["ALL"])
        n90 = sum(r["minutes_played"] for r in own) / 90
        rate = (sum(r[y] for r in own) + PRIOR_90S * pos) / (n90 + PRIOR_90S)
        return {"league_mean": c["league"], "season_avg": mean(own), "last5": mean(own[-5:]), "home_away": mean(venue),
                "position_rate": pos * exp_min / 90, "per90_shrunk": rate * exp_min / 90, "per90_shrunk_lineup": rate * lineup_min / 90}
    return means


# ---------------------------------------------------------------- scoring
def row_scores(p: Pred) -> dict:
    s = {"ae": abs(p.mean - p.y), "se": (p.mean - p.y) ** 2, "bias": p.mean - p.y}
    over = float(p.y > p.line)
    if p.pmf is None:
        lo, hi = p.mean - 1.2816 * p.sd, p.mean + 1.2816 * p.sd
        s |= {"crps": normal_crps(p.y, p.mean, p.sd), "ll": -stats.norm.logpdf(p.y, p.mean, p.sd), "cov": float(lo <= p.y <= hi)}
        po = float(1 - stats.norm.cdf(p.line, p.mean, p.sd))
    else:
        y, mu = int(round(p.y)), max(p.mean, EPS_MU)
        s |= {"crps": crps(p.pmf, y), "ll": log_loss(p.pmf, y), "cov": float(quantile(p.pmf, 0.1) <= y <= quantile(p.pmf, 0.9)),
              "dev": 2 * (float(special.xlogy(y, y / mu)) - (y - mu))}
        po = prob_over(p.pmf, p.line)
    s |= {"po": po, "over": over, "brier": (po - over) ** 2}
    return s


def calibration(po: np.ndarray, over: np.ndarray, bins: int = 5) -> tuple[float, list]:
    """Expected calibration error over equal-count bins, and the bins (mean forecast, observed rate, n)."""
    order = np.argsort(po, kind="stable")
    table = [(float(po[i].mean()), float(over[i].mean()), len(i)) for i in np.array_split(order, bins) if len(i)]
    return sum(n * abs(a - b) for a, b, n in table) / len(po), table


def summarize(preds: list[Pred]) -> dict:
    s = [row_scores(p) for p in preds]
    col = {k: np.array([r[k] for r in s]) for k in s[0]}
    ece, table = calibration(col["po"], col["over"])
    out = {"n": len(s), "matches": len({p.match_id for p in preds}), "mae": col["ae"].mean(), "rmse": math.sqrt(col["se"].mean()), "bias": col["bias"].mean(),
           "crps": col["crps"].mean(), "log_loss": col["ll"].mean(), "cov80": col["cov"].mean(), "brier": col["brier"].mean(), "ece": ece, "calibration": table}
    if "dev" in col:
        out["poisson_deviance"] = col["dev"].mean()
    return {k: (float(v) if isinstance(v, (np.floating, float)) else v) for k, v in out.items()}


def compare(model: list[Pred], base: list[Pred], metric: str, n_boot: int = 2000, seed: int = 7) -> dict:
    """Mean difference model - baseline (negative = model better) with a 95% interval, resampling whole matches."""
    b = {(p.match_id, p.unit): row_scores(p)[metric] for p in base}
    per_match, per_block = defaultdict(list), defaultdict(list)
    for p in model:
        d = row_scores(p)[metric] - b[(p.match_id, p.unit)]
        per_match[p.match_id].append(d)
        per_block[p.block].append(d)
    tot = np.array([sum(v) for v in per_match.values()])
    cnt = np.array([len(v) for v in per_match.values()])
    idx = np.random.default_rng(seed).integers(0, len(tot), (n_boot, len(tot)))
    boot = tot[idx].sum(1) / cnt[idx].sum(1)
    lo, hi = np.quantile(boot, [0.025, 0.975])
    return {"diff": float(tot.sum() / cnt.sum()), "lo": float(lo), "hi": float(hi),
            "weeks_better": sum(np.mean(v) < 0 for v in per_block.values()), "weeks": len(per_block)}


def verdict(d_crps: dict, d_mae: dict) -> str:
    if d_crps["hi"] < 0 and d_mae["diff"] <= 0:
        return "BEATS"
    if d_crps["lo"] > 0:
        return "WORSE"
    return "NOT PROVEN"


def evaluate(preds: dict[str, list[Pred]], baselines: tuple[str, ...], candidates: tuple[str, ...]) -> dict:
    """Metrics per method, the best baseline by CRPS, and each candidate's verdict against it."""
    res = {"methods": {n: summarize(p) for n, p in preds.items()}}
    best = min(baselines, key=lambda n: res["methods"][n]["crps"])
    res["best_baseline"] = best
    res["vs_best"] = {}
    for c in candidates:
        if c in preds:
            dc, dm = compare(preds[c], preds[best], "crps"), compare(preds[c], preds[best], "ae")
            res["vs_best"][c] = {"crps": dc, "mae": dm, "verdict": verdict(dc, dm)}
    if best != "league_mean":
        res["best_vs_league"] = compare(preds[best], preds["league_mean"], "crps")
    return res
