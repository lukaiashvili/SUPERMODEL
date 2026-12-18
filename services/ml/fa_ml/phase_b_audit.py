"""Independent audit of reports/phase_b.json (offline). Never changes that file.

Recomputes the Phase B numbers along other routes and stress-tests the verdicts:
  - baseline means from scratch, Poisson/NegBin optimum with another optimizer and no shared gradient code
  - CRPS from its energy form E|X-y| - E|X-X'|/2 instead of the CDF form
  - intervals by resampling whole weeks, sign-flip p-values, Holm correction over every comparison
  - the coverage a discrete 80% interval should have if the model were right (it is above 80%)
  - stronger simple baselines: league mean by venue, and match totals forecast directly as totals

    python -m fa_ml.phase_b_audit <dir with team.csv and player.csv> <reports/phase_b.json> <output.json>
"""
from __future__ import annotations

import json
import math
import sys
from collections import Counter, defaultdict
from datetime import timedelta
from pathlib import Path

import numpy as np
from scipy import optimize, stats

from . import baselines as b
from .dataset import TEAM_STATS, apply_zero_rule, read_csv
from .metrics import crps, quantile
from .phase_b import MODELS, SHARED
from .walkforward import week_start


# ---------------------------------------------------------------- independent recomputation
def energy_crps(pmf: np.ndarray, y: int) -> float:
    p = pmf / pmf.sum()
    k = np.arange(len(p))
    return float((p * abs(k - y)).sum() - 0.5 * (p[:, None] * p[None, :] * abs(k[:, None] - k[None, :])).sum())


def refit(train, y, teams, negbin, l2=1.0):
    """Same penalized likelihood as models.fit, written with scipy.stats and numerical gradients."""
    X = np.zeros((len(train), 2 + 2 * len(teams)))
    pos = {t: i for i, t in enumerate(teams)}
    for i, r in enumerate(train):
        X[i, 0], X[i, 1], X[i, 2 + pos[r["team_id"]]], X[i, 2 + len(teams) + pos[r["opp_id"]]] = 1, r["is_home"], 1, 1
    obs = np.array([r[y] for r in train])

    def loss(v):
        mu = np.exp(X @ v[:X.shape[1]])
        if negbin:
            r = math.exp(-v[-1])
            ll = stats.nbinom.logpmf(obs, r, r / (r + mu))
        else:
            ll = stats.poisson.logpmf(obs, mu)
        return -ll.sum() + l2 * (v[2:X.shape[1]] ** 2).sum()
    start = np.zeros(X.shape[1] + negbin)
    start[0] = math.log(obs.mean())
    if negbin:
        start[-1] = math.log(0.05)
    res = optimize.minimize(loss, start, method="L-BFGS-B", bounds=[(None, None)] * X.shape[1] + [(math.log(1e-6), math.log(10))] * negbin,
                            options={"maxfun": 10 ** 6, "maxiter": 2000})
    return lambda row: math.exp(res.x[0] + res.x[1] * row["is_home"] + res.x[2 + pos[row["team_id"]]] + res.x[2 + len(teams) + pos[row["opp_id"]]])


def naive_means(rows, y, row):
    """Baselines by the definition in the report, filtering on the week start rather than on prebuilt blocks."""
    first = min(r["kickoff_at"] for r in rows if week_start(r["kickoff_at"]) == week_start(row["kickoff_at"]))
    past = [r for r in rows if r["kickoff_at"] < first]
    own = [r for r in past if r["team_id"] == row["team_id"]]
    avg = lambda rs: sum(r[y] for r in rs) / len(rs)  # noqa: E731
    return {"league_mean": avg(past), "season_avg": avg(own), "last5": avg(sorted(own, key=lambda r: r["kickoff_at"])[-5:]),
            "home_away": avg([r for r in own if r["is_home"] == row["is_home"]])}


# ---------------------------------------------------------------- significance
def differences(model, base):
    ref = {(p.match_id, p.unit): b.row_scores(p)["crps"] for p in base}
    per_match, week = defaultdict(list), {}
    for p in model:
        per_match[p.match_id].append(b.row_scores(p)["crps"] - ref[(p.match_id, p.unit)])
        week[p.match_id] = p.block
    ids = list(per_match)
    return np.array([np.sum(per_match[i]) for i in ids]), np.array([len(per_match[i]) for i in ids]), np.array([week[i] for i in ids])


def stress(model, base, seed=11, n=10_000) -> dict:
    tot, cnt, week = differences(model, base)
    rng = np.random.default_rng(seed)
    weeks = np.unique(week)
    wt, wc = np.array([tot[week == w].sum() for w in weeks]), np.array([cnt[week == w].sum() for w in weeks])
    i = rng.integers(0, len(tot), (n, len(tot)))
    j = rng.integers(0, len(weeks), (n, len(weeks)))
    bm, bw = tot[i].sum(1) / cnt[i].sum(1), wt[j].sum(1) / wc[j].sum(1)
    flips = rng.choice([-1, 1], (n, len(tot))) @ tot
    half = week <= np.median(weeks)
    scale = float(np.mean([b.row_scores(p)["crps"] for p in base]))
    return {"pct": 100 * tot.sum() / cnt.sum() / scale, "match_ci": [100 * float(q) / scale for q in np.quantile(bm, [.025, .975])],
            "week_ci": [100 * float(q) / scale for q in np.quantile(bw, [.025, .975])], "p": float((1 + (abs(flips) >= abs(tot.sum())).sum()) / (n + 1)),
            "first_half_pct": 100 * tot[half].sum() / cnt[half].sum() / scale, "second_half_pct": 100 * tot[~half].sum() / cnt[~half].sum() / scale}


def holm(p: dict) -> dict:
    out, worst = {}, 0.0
    for i, (k, v) in enumerate(sorted(p.items(), key=lambda kv: kv[1])):
        worst = max(worst, min(1.0, v * (len(p) - i)))
        out[k] = worst
    return out


def coverage(preds) -> dict:
    """Observed share inside the central 80% and 95% intervals, and the share the forecasts themselves promise."""
    out = {}
    for name, tail in (("80", 0.1), ("95", 0.025)):
        seen, promised = [], []
        for p in preds:
            lo, hi = quantile(p.pmf, tail), quantile(p.pmf, 1 - tail)
            seen.append(lo <= p.y <= hi)
            promised.append(p.pmf[lo:hi + 1].sum())
        out[name] = {"observed": float(np.mean(seen)), "expected": float(np.mean(promised))}
    return out


# ---------------------------------------------------------------- stronger simple baselines
def venue_means(train, row, y):
    return {"league_venue": float(np.mean([r[y] for r in train if r["is_home"] == row["is_home"]]))}


def direct_totals(rows, y):
    """Match totals treated as one number per match, with their own spread (the parts' correlation included)."""
    by = defaultdict(list)
    for r in rows:
        by[r["match_id"]].append(r)
    tot = [{"match_id": m, "team_id": -1, "kickoff_at": x["kickoff_at"], "is_home": 1, "t": x[y] + z[y]} for m, (x, z) in by.items()]
    preds, _ = b.run_means(tot, "t", lambda train, row, k: {"total_league": float(np.mean([r[k] for r in train]))}, ("total_league",))
    return preds["total_league"]


def main(src: str, report_path: str, out: str) -> None:
    rows = read_csv(Path(src) / "team.csv")
    apply_zero_rule(rows, [(s.key, bool(s.events)) for s in TEAM_STATS])
    report = json.loads(Path(report_path).read_text(encoding="utf-8"))
    res = {"checks": {}, "team": {}, "match_total": {}}

    # time order: kickoffs in the training set, and whether those matches had ended, for every scored week
    gaps = []
    for train, week in b.blocks_of(rows):
        if len({r["match_id"] for r in train}) >= b.MIN_TRAIN:
            gaps.append(min(r["kickoff_at"] for r in week) - max(r["kickoff_at"] for r in train))
            assert not {r["match_id"] for r in train} & {r["match_id"] for r in week}
    res["checks"]["min_hours_from_last_training_kickoff_to_week"] = min(gaps) / timedelta(hours=1)

    mean_err = crps_err = refit_err = report_err = 0.0
    pv = {}
    for st in TEAM_STATS:
        if st.kind == "share":
            continue
        y = f"y_{st.key}"
        preds, _ = b.run_means(rows, y, b.team_means, b.BASELINES)
        preds |= b.existing_models(rows, y, preds["league_mean"])
        preds |= b.run_means(rows, y, venue_means, ("league_venue",))[0]
        lookup = {(r["match_id"], r["team_id"]): r for r in rows}
        for i, p in enumerate(preds["league_mean"]):
            want = naive_means(rows, y, lookup[(p.match_id, p.unit)])
            mean_err = max(mean_err, *(abs(preds[n][i].mean - want[n]) for n in b.BASELINES))
        for n in (*b.BASELINES, *MODELS):
            for p in preds[n][::7]:
                crps_err = max(crps_err, abs(energy_crps(p.pmf, int(p.y)) - crps(p.pmf, int(p.y))))
            m = b.summarize(preds[n])
            report_err = max(report_err, *(abs(m[k] - report["team"][st.key]["methods"][n][k]) for k in ("mae", "rmse", "crps")))
        if st.key in ("shots", "shots_on_target", "corners", "clearances"):       # slow: numerical gradients
            train, week = b.blocks_of(rows)[-1]
            teams = sorted({r["team_id"] for r in train})
            for name, nb in (("poisson_team", False), ("negbin_team", True)):
                f = refit(train, y, teams, nb)
                got = {(p.match_id, p.unit): p.mean for p in preds[name]}
                refit_err = max(refit_err, *(abs(f(r) / got[(r["match_id"], r["team_id"])] - 1) for r in week))

        best = report["team"][st.key]["best_baseline"]
        s = {"n_rows": len(preds[best]), "vs_best": stress(preds["negbin_team"], preds[best]), "vs_league_venue": stress(preds["negbin_team"], preds["league_venue"]),
             "coverage": coverage(preds["negbin_team"]), "coverage_poisson": coverage(preds["poisson_team"])}
        res["team"][st.key] = s
        pv[f"team/{st.key}"] = s["vs_best"]["p"]
        if st.key not in SHARED:
            lines = b.total_lines(rows, y)
            tot = {n: b.match_totals(preds[n], lines) for n in (*b.BASELINES, *MODELS)}
            direct = direct_totals(rows, y)
            best = report["match_total"][st.key]["best_baseline"]
            res["match_total"][st.key] = {"vs_best": stress(tot["negbin_team"], tot[best]), "vs_direct_total": stress(tot["negbin_team"], direct),
                                          "coverage": coverage(tot["negbin_team"]), "coverage_direct": coverage(direct),
                                          "crps": {"reported_best": b.summarize(tot[best])["crps"], "direct_total": b.summarize(direct)["crps"], "negbin": b.summarize(tot["negbin_team"])["crps"]},
                                          "mae": {"direct_total": b.summarize(direct)["mae"], "negbin": b.summarize(tot["negbin_team"])["mae"]}}
            pv[f"match_total/{st.key}"] = res["match_total"][st.key]["vs_best"]["p"]
        print(st.key, flush=True)
    res["checks"] |= {"max_baseline_mean_difference": mean_err, "max_crps_difference": crps_err, "max_relative_refit_difference": refit_err, "max_report_difference": report_err}
    for k, v in holm(pv).items():
        sec, key = k.split("/")
        res[sec][key]["vs_best"]["p_holm"] = v
    refs = Counter(r["referee_id"] for r in rows if r["is_home"])
    res["referees"] = {"count": len(refs), "matches_each": sorted(refs.values(), reverse=True)}
    Path(out).write_text(json.dumps(res, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main(*sys.argv[1:4])
