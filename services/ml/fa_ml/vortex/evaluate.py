"""Walk-forward comparison of the candidates under the frozen protocol (protocol.json).

    python -m fa_ml.vortex.evaluate freeze    <snapshot.csv> <protocol.json>                  writes the protocol; run and committed before any score
    python -m fa_ml.vortex.evaluate reproduce <snapshot.csv> <protocol.json> <matchup.json>   B2 against the published result of matchup-1
    python -m fa_ml.vortex.evaluate run       <snapshot.csv> <protocol.json> <report.json> <dir for the forecasts>
"""
from __future__ import annotations

import hashlib
import json
import math
import pickle
import platform
import sys
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from itertools import product
from pathlib import Path

import numpy as np
from scipy.stats import chi2

from .. import matchup
from ..baselines import count_pmf
from ..metrics import crps, log_loss, quantile
from ..phase_b_audit import holm
from ..walkforward import week_start
from . import features, snapshot
from .candidates import L2, L2_HOME, grids, hierarchical

WARMUP, MIN_TRAIN = 20, 60              # as in matchup-1: forecasts from 20 earlier matches feed the tuning, from 60 they are scored
FOCUS = (5, 22)                         # Serie A and Ligue 1
CONFIRMATORY = ("C1", "C2", "C3", "C4", "C5", "C6", "C7")
SIMPLEST_FIRST = ("B0", "B1", "B2", "C1", "C4", "C3", "C5", "C2", "C6", "C7")
EXPLORATORY = ("C4_no_league", "C4_laplace", "C4_league_spread", *(f"C2{s}" for s in features.STEPS))
LEVELS = (0.5, 0.8, 0.9, 0.95)
Z_LIMIT, P_LIMIT = 2.5, 0.05


@dataclass
class Forecast:
    match: int
    team: int
    league: int
    week: str
    home: int
    y: int
    mean: float
    pmf: np.ndarray


@dataclass
class Total:
    match: int
    league: int
    week: str
    y: int
    mean: float
    pmf: np.ndarray
    independent: np.ndarray


# ---------------------------------------------------------------- which matches are scored
def test_sets(rows) -> tuple[list[int], list[int]]:
    """primary: the match's own league has MIN_TRAIN earlier matches. wide: all leagues together have them."""
    primary, wide = [], []
    for train, week in features.weeks(rows):
        n = Counter(r["competition_id"] for r in train if r["is_home"])
        for r in week:
            if r["is_home"]:
                wide += [r["source_match_id"]] * (sum(n.values()) >= MIN_TRAIN)
                primary += [r["source_match_id"]] * (n[r["competition_id"]] >= MIN_TRAIN)
    return sorted(primary), sorted(wide)


# ---------------------------------------------------------------- forecasts
def mixture(mu, alpha, sd) -> np.ndarray:
    """The count distribution averaged over the uncertainty of log(mean)."""
    z, w = np.polynomial.hermite_e.hermegauss(9)
    parts = [count_pmf(mu * math.exp(sd * x), alpha) for x in z]
    out = np.zeros(max(map(len, parts)))
    for p, v in zip(parts, w / w.sum()):
        out[:len(p)] += v * p
    return out


def members(name):
    if name == "C4_laplace":
        return {f"{a:g}/{h:g}": hierarchical(a, h, uncertainty=True) for a, h in product(L2, L2_HOME)}, "10/22"
    return grids()["C4" if name == "C4_league_spread" else name]


def league_spread(hist, leagues, alpha, prior=100):
    """A spread per league, pulled toward the common one by `prior` forecasts."""
    out = {}
    for c in set(leagues):
        h = [x for x, k in zip(hist, leagues) if k == c]
        out[c] = (len(h) * matchup.spread_of(h, False) + prior * alpha) / (len(h) + prior) if len(h) >= matchup.MIN_HISTORY else alpha
    return out


def walk(args) -> tuple[str, list[Forecast], list[Total], list]:
    name, rows, table = args
    grid, default = members(name)
    hist, used, leagues, pairs = {k: [] for k in grid}, [], [], []
    out, totals, chosen = [], [], []
    for train, week in features.weeks(rows):
        n = len(train) // 2
        if n < WARMUP:
            continue
        got = {k: f(train, week, table) for k, f in grid.items()}
        mean = {k: g[0] if isinstance(g, tuple) else g for k, g in got.items()}
        key = matchup.pick(hist, default, False)
        spread = 0.0 if name == "C1" else matchup.spread_of(used, False)
        by_league = league_spread(used, leagues, spread) if name == "C4_league_spread" else {}
        by, start = defaultdict(dict), week_start(week[0]["kickoff"]).date().isoformat()
        rho = matchup.correlation(pairs, spread)
        for i, r in enumerate(week):
            mu = float(mean[key][i])
            if name == "C4_laplace":
                pmf = mixture(mu, got[key][1], float(got[key][2][i]))
            else:
                pmf = count_pmf(mu, by_league.get(r["competition_id"], spread))
            by[r["source_match_id"]][r["is_home"]] = Forecast(r["source_match_id"], r["team_id"], r["competition_id"], start, r["is_home"], int(r["shots"]), mu, pmf)
        if n >= MIN_TRAIN:
            chosen.append([start, key, spread, rho])
            for p in by.values():
                out += [p[1], p[0]]
                totals.append(total(p[1], p[0], rho))
        for p in by.values():
            pairs.append(((p[1].y, p[1].mean), (p[0].y, p[0].mean)))
        for i, r in enumerate(week):
            used.append((r["shots"], float(mean[key][i])))
            leagues.append(r["competition_id"])
            for k in grid:
                hist[k].append((r["shots"], float(mean[k][i])))
    return name, out, totals, chosen


def total(h: Forecast, a: Forecast, rho: float) -> Total:
    return Total(h.match, h.league, h.week, h.y + a.y, h.mean + a.mean, matchup.joint_total(h.pmf, a.pmf, rho), np.convolve(h.pmf, a.pmf))


class _Line(dict):
    """matchup.walk asks for a threshold per week for a score that is not used here."""

    def __missing__(self, _):
        return 0.5, 0.5


def reference(rows, kickoff="kickoff") -> tuple[list[Forecast], list[Total]]:
    """B2: the code of matchup-1, unchanged, run on each league by itself."""
    out, totals = [], []
    for c in sorted({r["competition_id"] for r in rows}):
        own = [{"match_id": r["source_match_id"], "team_id": r["team_id"], "opp_id": r["opp_id"], "is_home": r["is_home"], "kickoff_at": r[kickoff], "y_shots": r["shots"]}
               for r in rows if r["competition_id"] == c]
        info = {(r["match_id"], r["team_id"]): r for r in own}
        team, tot, _ = matchup.walk(own, "y_shots", False, _Line())
        joint = {p.match_id: p.pmf for p in tot["matchup"]}
        by = defaultdict(dict)
        for p in team["matchup"]:
            r = info[(p.match_id, p.unit)]
            by[p.match_id][r["is_home"]] = Forecast(p.match_id, p.unit, c, week_start(r["kickoff_at"]).date().isoformat(), r["is_home"], int(p.y), p.mean, p.pmf)
        for m, p in by.items():
            out += [p[1], p[0]]
            totals.append(Total(m, c, p[1].week, p[1].y + p[0].y, p[1].mean + p[0].mean, joint[m], np.convolve(p[1].pmf, p[0].pmf)))
    return out, totals


# ---------------------------------------------------------------- scores
def scores(fs, seed=5) -> dict:
    u = np.random.default_rng(seed).random(len(fs))
    pit = np.array([p.pmf[:p.y].sum() + v * (p.pmf[p.y] if p.y < len(p.pmf) else 0.0) for p, v in zip(fs, u)])
    y, m = np.array([p.y for p in fs]), np.array([p.mean for p in fs])
    out = {"n": len(fs), "crps": float(np.mean([crps(p.pmf, p.y) for p in fs])), "nll": float(np.mean([log_loss(p.pmf, p.y) for p in fs])),
           "mae": float(abs(y - m).mean()), "rmse": float(math.sqrt(((y - m) ** 2).mean())), "bias": float((m - y).mean()), "coverage": {}}
    for q in LEVELS:
        t = (1 - q) / 2
        lo, hi = np.array([(quantile(p.pmf, t), quantile(p.pmf, 1 - t)) for p in fs]).T
        promised = float(np.mean([p.pmf[a:b + 1].sum() for p, a, b in zip(fs, lo, hi)]))
        seen = float(((lo <= y) & (y <= hi)).mean())
        out["coverage"][f"{100 * q:g}"] = {"observed": seen, "promised": promised, "z": (seen - promised) / math.sqrt(promised * (1 - promised) / len(fs)), "width": float((hi - lo).mean())}
    bins = np.histogram(pit, 10, (0, 1))[0]
    out["pit"] = [int(b) for b in bins]
    out["pit_p"] = float(chi2.sf(((bins - len(fs) / 10) ** 2 / (len(fs) / 10)).sum(), 9))
    return out


def paired(model, base, n_boot=20_000, seed=11) -> dict:
    """Mean CRPS difference model - base in percent of the base's mean; negative = model better. Weeks are the unit of chance."""
    def key(p):
        return p.match, getattr(p, "team", -1)
    ref = {key(p): crps(p.pmf, p.y) for p in base}
    if {key(p) for p in model} != set(ref):
        raise ValueError("scored on different matches")
    tot, cnt = defaultdict(float), Counter()
    for p in model:
        tot[p.week] += crps(p.pmf, p.y) - ref[key(p)]
        cnt[p.week] += 1
    ws = sorted(tot)
    t, n = np.array([tot[w] for w in ws]), np.array([cnt[w] for w in ws])
    unit = 100 / np.mean(list(ref.values()))
    j = np.random.default_rng(seed).integers(0, len(ws), (n_boot, len(ws)))
    boot = unit * t[j].sum(1) / n[j].sum(1)
    signs = 1 - 2 * ((np.arange(2 ** len(ws))[:, None] >> np.arange(len(ws))) & 1)       # every sign pattern: an exact test
    half = len(ws) // 2
    return {"pct": float(unit * t.sum() / n.sum()), "ci": [float(q) for q in np.quantile(boot, [0.025, 0.975])], "se": float(boot.std()),
            "p": float((abs(signs @ t) >= abs(t.sum()) - 1e-12).mean()), "weeks": len(ws), "weeks_better": int((t < 0).sum()),
            "first_half_pct": float(unit * t[:half].sum() / n[:half].sum()), "second_half_pct": float(unit * t[half:].sum() / n[half:].sum())}


def only(fs, ids=None, leagues=None):
    return [p for p in fs if (ids is None or p.match in ids) and (leagues is None or p.league in leagues)]


# ---------------------------------------------------------------- the frozen rule
RULE = {
    "market": "team_shots_total", "unit": "one row per match and team (home and away), scored by CRPS; lower is better",
    "primary_set": "matches whose own league has 60 earlier matches; every candidate and B2 on exactly the same rows",
    "secondary_set": "matches with 60 earlier matches over all leagues; additional analysis, never decides",
    "reference": "B2 = matchup.py unchanged, each league by itself", "confirmatory": list(CONFIRMATORY), "exploratory": list(EXPLORATORY),
    "test": "exact sign-flip over calendar weeks, two-sided, Holm over the confirmatory list; interval by resampling weeks",
    "proven": "Holm p < 0.05, 95% interval entirely below 0, NLL and MAE not worse than B2, |z| of 80% and 95% coverage at most 2.5 or at most that of B2, and the Serie A + Ligue 1 interval not entirely above 0",
    "not_proven": "anything else is reported as insufficient evidence, however good the average looks",
    "nominee": "the simplest candidate whose CRPS is within one week-level standard error of the best one; a proposal for Challenger, not a winner",
    "simplest_first": list(SIMPLEST_FIRST),
    "C8": "run only if C4 on the primary set has PIT p < 0.01 or |z| of 95% coverage > 2.5",
    "total": "the correlation is kept only if it lowers the CRPS of the match total with p < 0.05; otherwise the total assumes independence",
    "tuning": "grid members are chosen for each week by likelihood over earlier weeks only",
    "reproduction": "B2 on the Premier League must match reports/matchup.json within 0.001 on MAE, RMSE, CRPS and NLL, team and total; otherwise stop",
}


def freeze(rows) -> dict:
    primary, wide = test_sets(rows)
    lg = {r["source_match_id"]: r["competition_id"] for r in rows}
    return {"snapshot": snapshot.manifest(rows), "rule": RULE, "grids": {n: sorted(members(n)[0]) for n in (*(c for c in SIMPLEST_FIRST if c != "B2"), *EXPLORATORY)},
            "primary_count": len(primary), "secondary_count": len(wide),
            "primary_by_competition": {str(k): v for k, v in sorted(Counter(lg[m] for m in primary).items())}, "primary": primary, "secondary": wide}


def verdict(model, base, focus_model, focus_base, p_holm) -> dict:
    d, f = paired(model, base), paired(focus_model, focus_base)
    a, b = scores(model), scores(base)
    checks = {"holm_p": p_holm < P_LIMIT, "interval_below_0": d["ci"][1] < 0, "nll_not_worse": a["nll"] <= b["nll"], "mae_not_worse": a["mae"] <= b["mae"],
              "coverage": all(abs(a["coverage"][k]["z"]) <= max(Z_LIMIT, abs(b["coverage"][k]["z"])) for k in ("80", "95")), "focus_leagues_not_worse": f["ci"][0] <= 0}
    return {"vs_B2": d | {"p_holm": p_holm}, "focus_vs_B2": f, "checks": checks, "proven": all(checks.values())}


def run(rows, protocol) -> tuple[dict, dict]:
    if snapshot.fingerprint(rows) != protocol["snapshot"]["fingerprint"] or freeze(rows) != protocol:
        raise ValueError("the data or the rules differ from the frozen protocol")
    table = features.table(rows)
    names = [*(c for c in SIMPLEST_FIRST if c != "B2"), *EXPLORATORY]
    team, tot, chosen = {}, {}, {}
    with ProcessPoolExecutor() as ex:
        for name, f, t, c in ex.map(walk, [(n, rows, table) for n in names]):
            team[name], tot[name], chosen[name] = f, t, c
            print(name, flush=True)
    team["B2"], tot["B2"] = reference(rows)
    return assess(team, tot, chosen, protocol), {"team": team, "total": tot}


def assess(team, tot, chosen, protocol) -> dict:
    ids, wide = set(protocol["primary"]), set(protocol["secondary"])
    main_ = {n: only(f, ids) for n, f in team.items()}
    if any(len(f) != 2 * len(ids) for f in main_.values()):
        raise ValueError("a candidate missed matches")
    base, fb = main_["B2"], only(main_["B2"], leagues=FOCUS)
    ph = holm({n: paired(main_[n], base)["p"] for n in CONFIRMATORY})
    rep = {"primary": {"matches": len(ids), "scores": {n: scores(f) for n, f in main_.items()},
                       "verdicts": {n: verdict(main_[n], base, only(main_[n], leagues=FOCUS), fb, ph[n]) for n in CONFIRMATORY},
                       "others_vs_B2": {n: paired(main_[n], base) for n in main_ if n not in (*CONFIRMATORY, "B2")}}}
    order = {n: rep["primary"]["scores"][n]["crps"] for n in SIMPLEST_FIRST}
    best = min(order, key=order.get)
    gap = {n: {"pct": 0.0, "se": 0.0} if n == best else {k: v for k, v in paired(main_[n], main_[best]).items() if k in ("pct", "se")} for n in SIMPLEST_FIRST}
    s4 = rep["primary"]["scores"]["C4"]
    rep["decision"] = {"proven": [n for n in CONFIRMATORY if rep["primary"]["verdicts"][n]["proven"]], "lowest_crps": best, "behind_lowest": gap,
                       "nominee": next(n for n in SIMPLEST_FIRST if gap[n]["pct"] <= gap[n]["se"]),
                       "C8_needed": s4["pit_p"] < 0.01 or abs(s4["coverage"]["95"]["z"]) > Z_LIMIT}
    rep["by_league"] = {}
    for c in sorted({p.league for p in base}):
        own = {n: only(main_[n], leagues=(c,)) for n in SIMPLEST_FIRST}
        rep["by_league"][str(c)] = {"matches": len(own["B2"]) // 2, "crps": {n: scores(f)["crps"] for n, f in own.items()},
                                    "vs_B2": {n: paired(f, own["B2"]) for n, f in own.items() if n != "B2"}}
    focus = {n: only(main_[n], leagues=FOCUS) for n in SIMPLEST_FIRST}
    rep["focus"] = {"matches": len(fb) // 2, "scores": {n: scores(f) for n, f in focus.items()}, "vs_B2": {n: paired(f, fb) for n, f in focus.items() if n != "B2"}}
    steps = {s: main_[f"C2{s}"] for s in features.STEPS}
    before = {"B": "A", "C": "B", "D": "C", "E": "D", "F": "D", "G": "D", "H": "D", "I": "D"}
    rep["ablation"] = {s: {"crps": scores(f)["crps"], "vs_step": before.get(s), "gain": paired(f, steps[before[s]]) if s in before else None} for s, f in steps.items()}
    for s, p in holm({s: v["gain"]["p"] for s, v in rep["ablation"].items() if v["gain"]}).items():
        rep["ablation"][s]["gain"]["p_holm"] = p
    rep["pooling"] = {f"{a}_vs_{b}": paired(main_[a], main_[b]) for a, b in (("C4", "C4_no_league"), ("C4_laplace", "C4"), ("C4_league_spread", "C4"))}
    w = {n: only(team[n], wide) for n in SIMPLEST_FIRST if n != "B2"}
    rep["secondary"] = {"matches": len(wide), "scores": {n: scores(f) for n, f in w.items()}, "vs_B0": {n: paired(f, w["B0"]) for n, f in w.items() if n != "B0"}}
    rep["total"] = {}
    for n in SIMPLEST_FIRST:
        t = only(tot[n], ids)
        alone = [Total(p.match, p.league, p.week, p.y, p.mean, p.independent, p.independent) for p in t]
        rep["total"][n] = {"scores": scores(t), "independent": scores(alone), "correlation_gain": paired(t, alone)} | ({} if n == "B2" else {"vs_B2": paired(t, only(tot["B2"], ids))})
    rep["chosen_by_week"] = {n: [[w, k, round(s, 5), round(r, 4)] for w, k, s, r in v] for n, v in chosen.items()}
    return rep


def reproduce(rows, report) -> dict:
    """B2 on the Premier League, on the kickoffs matchup-1 used, against the numbers in reports/matchup.json."""
    f, t = reference([r for r in rows if r["competition_id"] == 2], "kickoff_at")
    out = {}
    for part, fs in (("team", f), ("total", t)):
        got, ref = scores(fs), report["metrics"]["shots"][part]["methods"]["matchup"]
        out[part] = {k: {"published": ref[p], "now": got[k], "difference": got[k] - ref[p]} for k, p in (("n", "n"), ("mae", "mae"), ("rmse", "rmse"), ("crps", "crps"), ("nll", "log_loss"))}
    # the optimizer stops at its default tolerance and the team order differs (WhoScored ids here, database ids there), hence not exactly 0
    out["reproduced"] = all(abs(v["difference"]) <= 1e-3 for p in ("team", "total") for v in out[p].values())
    return out


def main(argv) -> None:
    rows, path = snapshot.load(argv[2]), Path(argv[3])
    if argv[1] == "freeze":
        with open(path, "x", encoding="utf-8", newline="\n") as f:
            json.dump(freeze(rows), f, indent=1)
            f.write("\n")
        return
    protocol = json.loads(path.read_text(encoding="utf-8"))
    if argv[1] == "reproduce":
        res = reproduce(rows, json.loads(Path(argv[4]).read_text(encoding="utf-8")))
        print(json.dumps(res, indent=1))
        sys.exit(0 if res["reproduced"] else 1)
    rep, forecasts = run(rows, protocol)
    # plain tuples in the field order of Forecast and Total, so the file can be read without this module
    blob = pickle.dumps({part: {n: [tuple(vars(p).values()) for p in fs] for n, fs in d.items()} for part, d in forecasts.items()})
    rid = hashlib.sha256(blob).hexdigest()
    code = hashlib.sha256(b"".join(p.read_bytes().replace(b"\r", b"") for p in sorted(Path(__file__).parent.glob("*.py")))).hexdigest()
    head = {"status": "Stage 3 comparison on 2026/27 only. Nothing here is a released version.", "forecasts_sha256": rid, "snapshot": protocol["snapshot"]["fingerprint"],
            "protocol_sha256": hashlib.sha256(path.read_bytes().replace(b"\r", b"")).hexdigest(), "code_sha256": code, "python": platform.python_version(), "numpy": np.__version__}
    out = Path(argv[5]) / rid[:16]
    out.mkdir(parents=True)
    (out / "forecasts.pickle").write_bytes(blob)
    text = json.dumps(head | rep, indent=1) + "\n"
    for p in (out / "report.json", Path(argv[4])):
        p.write_text(text, encoding="utf-8", newline="\n")
    print(rid)


if __name__ == "__main__":
    main(sys.argv)
