"""Trains the vortex-team models on a whole snapshot and writes one immutable file per model run.

    python -m fa_ml.vortex.train <snapshot.csv> <protocol.json> <report.json> <packages/analytics/vortex>

A run holds the forecast mean of every ordered pair of teams of a league, plus the spread and the correlation. That is the whole fitted
model: none of the candidates uses anything about a match except its league, venue and two teams, so the table gives exactly the forecast
the model would give, whatever its class. The site turns the means into distributions (packages/analytics/src/vortex.ts).

Everything is tuned as in the walk-forward test (evaluate.walk): the step after the last week is the step that was tested every week.
The run ID is the sha256 of the file. Files are never overwritten; training again on more matches adds new files.
"""
from __future__ import annotations

import hashlib
import json
import math
import platform
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from .. import matchup
from ..baselines import count_pmf
from ..metrics import crps, log_loss, quantile
from ..walkforward import week_start
from . import evaluate, features, snapshot
from .candidates import shots
from .glm import Hierarchy, decay, fit_glm

RELEASE = "1.0"         # the data scope 2026/27 and the recipes of protocol.json; the same number for every model, so it ranks none of them
# code -> (name, model class, role, one line on what it does)
MODELS = {
    "B0": ("League average", "Negative binomial", "research", "Every team gets its league's average at home and away. Knows nothing about the two teams."),
    "B1": ("Team average", "Negative binomial", "research", "The team's own average, pulled toward the league. Ignores the opponent."),
    "B2": ("Per-league attack and defence", "Negative binomial", "baseline", "The method of matchup-1, fitted on each league by itself."),
    "C1": ("Pooled Poisson", "Hierarchical Poisson", "research", "One model for five leagues without extra spread. Its intervals were too narrow in the test."),
    "C2": ("Feature regression", "Negative binomial GLM", "research", "Regression on form, opponent-adjusted strength and other team statistics."),
    "C3": ("Unshrunk team effects", "Negative binomial", "research", "Team strengths without pulling them toward the average. Significantly worse than B2 in the test."),
    "C4": ("Pooled, partial pooling", "Hierarchical negative binomial", "challenger", "One model for five leagues; leagues and teams are pulled toward the common level."),
    "C5": ("Pooled, recent matches weigh more", "Hierarchical negative binomial", "research", "C4 with older matches losing weight over time."),
    "C6": ("Smooth curves", "Negative binomial GAM", "research", "C2's main features with curves instead of straight lines."),
    "C7": ("Boosted trees", "LightGBM with negative binomial spread", "research", "Decision trees on all team features, starting from the league average."),
}
HIERARCHICAL = {"C1": lambda k: {"poisson": True}, "C3": lambda k: {}, "C4": lambda k: {}, "C5": lambda k: {"half_life": k[1]}}


def pairs(rows) -> tuple[list[dict], datetime]:
    """Every ordered pair of teams of each league as matches of the first week after the data. The shots are placeholders and never read."""
    when = week_start(max(r["kickoff"] for r in rows)) + timedelta(days=7)
    season, teams, out, mid = max(r["season"] for r in rows), defaultdict(set), [], -1
    for r in rows:
        if r["season"] == season:
            teams[r["competition_id"]].add(r["team_id"])
    for c, ts in sorted(teams.items()):
        for h in sorted(ts):
            for a in sorted(ts - {h}):
                for t, o, home in ((h, a, 1), (a, h, 0)):
                    out.append({"source": "pair", "source_match_id": mid, "competition_id": c, "season": season, "kickoff_at": when, "calendar_kickoff_at": None, "kickoff": when,
                                "team_id": t, "opp_id": o, "is_home": home, "payload_sha256": "", **dict.fromkeys(snapshot.STATS), "shots": 0.0})
                mid -= 1
    return out, when


def leagues(rows, means, spread, rho) -> dict:
    """means: (team, opponent, is_home) -> expected shots. spread and rho: one number, or one per league."""
    teams = defaultdict(set)
    for r in rows:
        teams[r["competition_id"]].add(r["team_id"])
    out = {}
    for c, ts in sorted(teams.items()):
        ts = sorted(ts)
        out[str(c)] = {"teams": ts, "spread": spread[c] if isinstance(spread, dict) else spread, "rho": rho[c] if isinstance(rho, dict) else rho,
                       # row = home team, column = away team, in the order of "teams"
                       "home": [[None if h == a else means[(h, a, 1)] for a in ts] for h in ts], "away": [[None if h == a else means[(a, h, 0)] for a in ts] for h in ts]}
    return out


def fit_b2(rows) -> tuple[dict, dict, dict, dict, dict]:
    """The final step of matchup-1 (matchup.run_stat and export), once per league."""
    means, spread, rho, settings, params = {}, {}, {}, {}, {}
    for c in sorted({r["competition_id"] for r in rows}):
        own = [{"match_id": r["source_match_id"], "team_id": r["team_id"], "opp_id": r["opp_id"], "is_home": r["is_home"], "kickoff_at": r["kickoff"], "y_shots": r["shots"]}
               for r in rows if r["competition_id"] == c]
        st = matchup.walk(own, "y_shots", False, evaluate._Line())[2]
        s = st.step(own, "y_shots")
        m, spread[c], settings[str(c)] = s["base"], matchup.spread_of(st.used["matchup"], False), {"shrinkage": s["l2"]}
        rho[c] = matchup.correlation(st.pairs["matchup"], spread[c])
        means |= {(t, o, h): m.mean(t, o, bool(h)) for t in m.teams for o in m.teams if t != o for h in (0, 1)}
        params[str(c)] = {"level": m.intercept, "home": m.home, "attack": dict(zip(map(str, m.teams), map(float, m.attack))), "concession": dict(zip(map(str, m.teams), map(float, m.defence)))}
    return means, spread, rho, settings, params


def coefficients(name, key, rows, future, means) -> dict | None:
    """The fitted coefficients of the models that are a sum of effects, checked against the table. The others have only the table."""
    if name not in HIERARCHICAL:
        return None
    k = [float(x) for x in key.split("/")] if key else [1e-3]
    opt = HIERARCHICAL[name](k)
    h = Hierarchy(rows, future, k[0], k[1] if name in ("C1", "C4") else 22.0)
    w = decay(rows, future[0]["kickoff"], opt["half_life"]) if "half_life" in opt else None
    b = fit_glm(h.matrix(rows), shots(rows), h.precision, w, opt.get("poisson", False)).beta
    n = len(h.teams)
    ids = [str(t) for t, _ in h.teams]
    p = {"level": b[0], "home": b[1], "league": dict(zip(map(str, h.leagues), b[h.at["league"]:])), "league_home": dict(zip(map(str, h.leagues), b[h.at["home"]:])),
         "attack": dict(zip(ids, b[h.at["attack"]:h.at["attack"] + n])), "concession": dict(zip(ids, b[h.at["defence"]:h.at["defence"] + n]))}
    for r in future:
        c, home = str(r["competition_id"]), r["is_home"]
        mu = math.exp(p["level"] + p["league"][c] + home * (p["home"] + p["league_home"][c]) + p["attack"][str(r["team_id"])] + p["concession"][str(r["opp_id"])])
        if abs(mu / means[(r["team_id"], r["opp_id"], home)] - 1) > 1e-9:
            raise ValueError(f"{name}: the coefficients do not reproduce the forecasts")
    return json.loads(json.dumps(p, default=float))


def train(args) -> tuple[str, dict]:
    name, rows, use_rho = args
    future, when = pairs(rows)
    if name == "B2":
        means, spread, rho, settings, params = fit_b2(rows)
    else:
        both = [*rows, *future]
        _, fs, _, chosen = evaluate.walk((name, both, features.table(both) if name in ("C2", "C6", "C7") else {}))
        start, key, spread, rho = chosen[-1]
        assert start == when.date().isoformat()
        opp = {r["source_match_id"]: {} for r in future}
        for r in future:
            opp[r["source_match_id"]][r["team_id"]] = r["opp_id"]
        means = {(f.team, opp[f.match][f.team], f.home): f.mean for f in fs if f.match < 0}
        settings, params = {"member": key}, coefficients(name, key, rows, future, means)
    if not use_rho:
        rho = 0.0
    return name, {"settings": settings, "as_of": when.isoformat(), "coefficients": params, "leagues": leagues(rows, means, spread, rho)}


def evidence(report, name) -> dict:
    """What the frozen test said about this recipe. It describes refits on earlier matches, not this file."""
    d, own = report["decision"], report["by_league"]
    vs = report["primary"]["verdicts"].get(name, {}).get("vs_B2") or report["primary"]["others_vs_B2"].get(name)
    keep = ("crps", "nll", "mae", "rmse", "bias", "coverage", "pit_p")
    return {"test": "walk-forward on 2026/27, every model on the same matches", "matches": report["primary"]["matches"], "team": {k: report["primary"]["scores"][name][k] for k in keep},
            "total": {k: report["total"][name]["scores"][k] for k in keep}, "vs_B2": vs and {k: vs[k] for k in ("pct", "ci", "p", "p_holm") if k in vs}, "proven_better_than_B2": name in d["proven"],
            "crps_by_competition": {c: {"matches": v["matches"], "crps": v["crps"][name]} for c, v in own.items()}}


def use_correlation(report, name) -> bool:
    g = report["total"][name]["correlation_gain"]       # the frozen rule for match totals
    return g["pct"] < 0 and g["p"] < 0.05


def build(rows, report, provenance, names=tuple(MODELS)) -> dict[str, dict]:
    man, out = snapshot.manifest(rows), {}
    with ProcessPoolExecutor() as ex:
        for name, fitted in ex.map(train, [(n, rows, use_correlation(report, n)) for n in names]):
            title, kind, role, about = MODELS[name]
            out[name] = {"engine": "vortex-team", "release": RELEASE, "model": name, "version": f"vortex-team-{RELEASE}-{name}", "name": title, "type": kind, "role": role, "about": about,
                         "market": "team_shots_total", "stat_key": "shotsTotal",
                         "training": {"seasons": sorted({r["season"] for r in rows}), "matches": man["matches"], "matches_by_competition": man["matches_by_season_and_competition"],
                                      "first_kickoff": man["first_kickoff"], "trained_until": man["last_kickoff"], "as_of": fitted.pop("as_of"), "snapshot": man["fingerprint"]},
                         "settings": fitted.pop("settings") | {"correlated_total": use_correlation(report, name)}, "evaluation": evidence(report, name), "provenance": provenance} | fitted
            print(name, flush=True)
    return out


def parity(runs) -> list[dict]:
    """A few forecasts of every run, with scores, that the TypeScript code is tested against."""
    out = []
    for i, (name, (rid, run)) in enumerate(runs.items()):
        for j, (c, g) in enumerate(run["leagues"].items()):
            h, a = (i + j) % len(g["teams"]), (i + 3 * j + 5) % len(g["teams"])
            if h == a:
                continue
            ph, pa = count_pmf(g["home"][h][a], g["spread"]), count_pmf(g["away"][h][a], g["spread"])
            row = {"run": rid, "competition": int(c), "home_id": g["teams"][h], "away_id": g["teams"][a]}
            for side, p, y in (("home", ph, 3 + i), ("away", pa, 9 + j), ("total", matchup.joint_total(ph, pa, g["rho"]), 20 + i)):
                row[side] = {"mean": float(p @ np.arange(len(p))), "q": [quantile(p, q) for q in (0.025, 0.05, 0.1, 0.25, 0.75, 0.9, 0.95, 0.975)], "y": y, "crps": crps(p, y), "nll": log_loss(p, y)}
            out.append(row)
    return out


def main(argv) -> None:
    rows, protocol, report = snapshot.load(argv[1]), json.loads(Path(argv[2]).read_text(encoding="utf-8")), json.loads(Path(argv[3]).read_text(encoding="utf-8"))
    out = Path(argv[4])
    if snapshot.fingerprint(rows) != report["snapshot"] or report["snapshot"] != protocol["snapshot"]["fingerprint"]:
        raise ValueError("the snapshot is not the one the recipes were tested on")
    src = Path(__file__).parent
    code = hashlib.sha256(b"".join(p.read_bytes().replace(b"\r", b"") for p in [*sorted(src.glob("*.py")), *(src.parent / f"{n}.py" for n in ("baselines", "matchup", "models", "metrics", "walkforward"))])).hexdigest()
    prov = {"created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "code_sha256": code, "test_forecasts_sha256": report["forecasts_sha256"],
            "protocol_sha256": report["protocol_sha256"], "python": platform.python_version(), "numpy": np.__version__}
    runs = {}
    for d in ("runs", "snapshots"):
        (out / d).mkdir(parents=True, exist_ok=True)
    for name, run in build(rows, report, prov).items():
        blob = json.dumps(run, separators=(",", ":"), ensure_ascii=False).encode()
        rid = hashlib.sha256(blob).hexdigest()
        with open(out / "runs" / f"{run['version']}-{rid[:12]}.json", "xb") as f:
            f.write(blob)
        runs[name] = (rid, run)
    snap = out / "snapshots" / f"{report['snapshot'][:16]}.json"
    if not snap.exists():       # which payload every training match was read from; the values stay in the snapshot file itself
        man = snapshot.manifest(rows) | {"payload_sha256": {str(r["source_match_id"]): r["payload_sha256"] for r in sorted(rows, key=lambda r: r["source_match_id"])}}
        snap.write_text(json.dumps(man, indent=1) + "\n", encoding="utf-8", newline="\n")
    (out / "parity.json").write_text(json.dumps(parity(runs), indent=1) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps({n: r for n, (r, _) in runs.items()}, indent=1))


if __name__ == "__main__":
    main(sys.argv)