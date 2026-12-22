"""Walk-forward test of vortex-player under a frozen protocol (protocol.json).

    python -m fa_ml.vortex_player.evaluate freeze <player.csv> <vortex forecasts.pickle> <vortex protocol.json> <protocol.json>
    python -m fa_ml.vortex_player.evaluate run    <player.csv> <vortex forecasts.pickle> <vortex protocol.json> <protocol.json> <report.json>

Every week is forecast from matches that had finished before its first kickoff. Expected team shots come from the walk-forward forecasts
of vortex-team's own test, so they were made without the match as well. The one thing taken from the match itself is the starting eleven
with its positions: the test assumes the line-up was known before kickoff, as the user enters it. Real minutes, substitutions and cards
of the match are never used.
"""
from __future__ import annotations

import hashlib
import json
import math
import pickle
import sys
from collections import Counter, defaultdict
from itertools import product
from pathlib import Path

import numpy as np

from ..phase_b_audit import holm
from ..walkforward import week_start
from . import model as md
from . import snapshot

K = (2.0, 4.0, 8.0, 16.0)                   # prior weight of the position, in matches
HALF_LIFE = (None, 90.0)                    # days
KAPPA = (0.0, 0.25, 0.5, 0.75, 1.0)
DELTA = (0.0, 0.5, 1.0)
ALPHA = (0.0, 0.05, 0.1, 0.2, 0.35, 0.5)
FLAT = 1e6                                  # a prior nobody's own shots can move: the position average
FINISHED = 3 / 24                           # days after kickoff
TEAM_RUN, SENSITIVITY = "C4", "B2"          # C4 has forecasts for all tuning weeks; B2 only for the primary matches
MIN_ROWS = 400                              # earlier forecasts needed before the grid is searched
LINES = (0.5, 1.5, 2.5)

# candidate -> (mode, grid of (K, half-life, kappa, delta, alpha), default member)
CANDIDATES = {
    "P0": ("rate", [(FLAT, None, 0.0, 0.0, a) for a in ALPHA], (FLAT, None, 0.0, 0.0, 0.2)),
    "P1": ("rate", [(k, h, 0.0, 0.0, a) for k, h, a in product(K, HALF_LIFE, ALPHA)], (8.0, None, 0.0, 0.0, 0.1)),
    "P2": ("share", [(k, h, 1.0, 0.0, a) for k, h, a in product(K, HALF_LIFE, ALPHA)], (8.0, None, 1.0, 0.0, 0.1)),
    "P3": ("share", list(product(K, HALF_LIFE, KAPPA, DELTA, ALPHA)), (8.0, None, 1.0, 0.0, 0.1)),
}
RULE = {
    "market": "player_shots: WhoScored shotsTotal of one starter in one match (own goals excluded, penalties and blocked shots included)",
    "unit": "one row per starter; primary metric CRPS, lower is better",
    "primary_set": "starters of the primary matches of vortex-team's frozen protocol: matches whose league has 60 earlier matches",
    "models": {"P0": "average of the position", "P1": "the player's own average pulled toward his position; no team, opponent or line-up",
               "P2": "share of the team forecast, always adding up to it", "P3": "share of the team forecast; how strictly it adds up, the given position and recency are tuned"},
    "baseline": "P1, the simple baseline; P0 is the floor", "confirmatory": ["P2", "P3"],
    "test": "exact sign flip over calendar weeks, two-sided, Holm over P2 and P3; interval by resampling weeks",
    "proven": "Holm p < 0.05, 95% interval entirely below 0, log loss and MAE not worse than P1",
    "tuning": "the grid member of a week is the one with the best log likelihood over the starters of earlier weeks; the default below 400 rows",
    "line_up": "the actual starting eleven and positions are assumed known before kickoff; actual minutes, substitutions and cards are never used",
    "team_input": f"walk-forward forecasts of {TEAM_RUN}; {SENSITIVITY} on the primary set is a sensitivity check and never decides",
    "line_up_effect": "elasticity e in team shots ~ M * L^e, Poisson likelihood on the primary set, interval by resampling weeks; it counts as shown only if the interval excludes 0",
    "position_effect": "log loss of P3's other settings with delta 0, 0.5 and 1 on rows whose given position differs from the usual one; counts as shown only if the weekly interval against delta 0 excludes 0",
    "reporting": "by league, position group and number of earlier starts; groups under 200 rows are marked as small",
}


def weeks(t: md.Table) -> list[tuple[str, np.ndarray, np.ndarray, float]]:
    starts = np.array([week_start(r["kickoff"]).date().isoformat() for r in t.rows])
    out = []
    for w in sorted(set(starts)):
        week = starts == w
        first = t.day[week].min()
        out.append((w, t.day + FINISHED <= first, week, first))
    return out


def team_means(blob, name) -> dict:
    return {(f[0], f[1]): f[6] for f in blob["team"][name]}


def sides(t: md.Table, week: np.ndarray, M: dict) -> list[tuple[int, int, np.ndarray]]:
    by = defaultdict(list)
    for i in np.flatnonzero(week & t.start):
        by[(int(t.match[i]), int(t.team[i]))].append(i)
    return [(m, k, np.array(ix)) for (m, k), ix in sorted(by.items()) if (m, k) in M]


def forecast_week(t, train, week, now, M, mode, grid) -> tuple[np.ndarray, dict]:
    """Row numbers of the starters, and for every grid member (mean, dispersion, nodes, stay, L, subs mean, index of side)."""
    ss = sides(t, week, M)
    if not ss:
        return np.array([], int), {}
    ix = np.concatenate([s[2] for s in ss])
    at = np.repeat(np.arange(len(ss)), [len(s[2]) for s in ss])
    m = np.array([M[(a, b)] for a, b, _ in ss]) if mode == "share" else np.ones(len(ss))
    out, states, parts = {}, {}, {}
    for k, h, kappa, delta, alpha in grid:
        if (k, h) not in states:
            states[k, h] = md.fit(t, train, now, k, h, mode)
        if (k, h, delta) not in parts:
            e = [md.eleven(states[k, h], team, [(int(t.player[i]), int(t.group[i])) for i in rows], delta) for _, team, rows in ss]
            parts[k, h, delta] = [np.concatenate([x[j] for x in e]) for j in range(4)] + [np.array([x[4] for x in e])]
        raw, shape, stay, nodes, subs = parts[k, h, delta]
        L = np.bincount(at, raw) + subs
        f = m * L ** -kappa if mode == "share" else m
        out[k, h, kappa, delta, alpha] = (f[at] * raw, md.dispersion(shape, alpha), nodes, stay, L, f * subs, at)
    return ix, out


def walk(t: md.Table, M: dict, name: str, fixed=None) -> dict:
    """fixed: one member for every week (used only for effects that are reported, never for the comparison)."""
    mode, grid, default = CANDIDATES[name]
    ll, n = defaultdict(float), 0
    res = defaultdict(list)
    for w, train, week, now in weeks(t):
        if not train.any():
            continue
        ix, got = forecast_week(t, train, week, now, M, mode, grid if fixed is None else [fixed.get(w, default)])
        if not len(ix):
            continue
        member = fixed[w] if fixed is not None else max(grid, key=lambda g: ll[g]) if n >= MIN_ROWS else default
        ok = ~np.isnan(t.y[ix])
        mean, disp, nodes, stay, L, subs, at = got[member]
        res["chosen"].append((w, member))
        res["i"].append(ix[ok]), res["mean"].append(mean[ok]), res["disp"].append(disp[ok]), res["nodes"].append(nodes[ok]), res["stay"].append(stay[ok])
        for j, (m, team, rows) in enumerate(sides(t, week, M)):
            res["side"].append((m, team, w, M[(m, team)], float(L[j]), float(mean[at == j].sum()), float(subs[j]), float(t.team_shots[rows[0]])))
        own = defaultdict(int)
        for p in t.player[train & t.start]:
            own[int(p)] += 1
        res["starts"].append(np.array([own[int(p)] for p in t.player[ix[ok]]]))
        res["week"] += [w] * int(ok.sum())
        if fixed is None:
            for g, (mu, d, nd, *_) in got.items():
                ll[g] += float(md.log_pmf(t.y[ix][ok], mu[ok], d[ok], nd[ok]).sum())
        n += int(ok.sum())
    return {k: (np.concatenate(v) if k in ("i", "mean", "disp", "nodes", "stay", "starts") else np.array(v) if k == "week" else v) for k, v in res.items()}


# ---------------------------------------------------------------- scores
def row_scores(t, r, keep) -> dict:
    y = t.y[r["i"]][keep].astype(int)
    size = 48
    ks = np.arange(size)
    P = np.exp(np.stack([md.log_pmf(np.full(len(y), float(k)), r["mean"][keep], r["disp"][keep], r["nodes"][keep]) for k in ks], 1))
    C = np.cumsum(P, 1)
    step = (ks[None] >= y[:, None]).astype(float)
    q = lambda p: (C < p - 1e-12).sum(1).clip(max=size - 1)  # noqa: E731
    out = {"y": y, "mean": r["mean"][keep], "crps": ((C - step) ** 2).sum(1), "ll": -np.log(np.maximum(P[np.arange(len(y)), y.clip(max=size - 1)], 1e-12)), "ae": abs(y - r["mean"][keep]), "P": P, "C": C}
    for lv in (80, 95):
        lo, hi = q((1 - lv / 100) / 2), q(1 - (1 - lv / 100) / 2)
        out[f"in{lv}"] = (lo <= y) & (y <= hi)
        out[f"prom{lv}"] = C[np.arange(len(y)), hi] - np.where(lo > 0, C[np.arange(len(y)), (lo - 1).clip(0)], 0)
    return out


def summary(s, mask=slice(None)) -> dict:
    y, m, C = s["y"][mask], s["mean"][mask], s["C"][mask]
    out = {"n": len(y), "crps": s["crps"][mask].mean(), "log_loss": s["ll"][mask].mean(), "mae": s["ae"][mask].mean(), "rmse": math.sqrt(((y - m) ** 2).mean()),
           "bias": (m - y).mean(), "actual": y.mean(), "coverage": {str(v): {"observed": s[f"in{v}"][mask].mean(), "promised": s[f"prom{v}"][mask].mean()} for v in (80, 95)}, "over": {}}
    for line in LINES:
        p, o = 1 - C[:, int(line)], y > line
        bins = [{"forecast": p[b].mean(), "observed": o[b].mean(), "n": len(b)} for b in np.array_split(np.argsort(p, kind="stable"), 5)] if len(y) >= 200 else None
        out["over"][str(line)] = {"forecast": p.mean(), "observed": o.mean(), "brier": ((p - o) ** 2).mean(), "fifths": bins}
    return json.loads(json.dumps(out, default=float))


def by_week(d, week, base=None, n_boot=20_000, seed=11) -> dict:
    """Mean of d with weeks as the unit of chance, in percent of `base` if given."""
    ws = sorted(set(week))
    tot, cnt = np.array([d[week == w].sum() for w in ws]), np.array([(week == w).sum() for w in ws])
    unit = 100 / base if base else 1.0
    j = np.random.default_rng(seed).integers(0, len(ws), (n_boot, len(ws)))
    signs = 1 - 2 * ((np.arange(2 ** len(ws))[:, None] >> np.arange(len(ws))) & 1)
    return {"value": float(unit * tot.sum() / cnt.sum()), "ci": [float(v) for v in np.quantile(unit * tot[j].sum(1) / cnt[j].sum(1), [0.025, 0.975])],
            "p": float((abs(signs @ tot) >= abs(tot.sum()) - 1e-12).mean()), "weeks": len(ws), "weeks_better": int((tot < 0).sum())}


def elasticity(side, ids) -> dict:
    """e in E[team shots] = c * M * L^e. L is the eleven's usual share plus the substitutes', so it carries no result of the match."""
    s = [x for x in side if x[0] in ids]
    M, L, y, w = np.array([x[3] for x in s]), np.array([x[4] for x in s]), np.array([x[7] for x in s]), np.array([x[2] for x in s])
    x = np.log(L)

    def est(i):
        b = np.zeros(2)
        for _ in range(30):
            X = np.stack([np.ones(len(i)), x[i]], 1)
            mu = M[i] * np.exp(X @ b)
            step = np.linalg.solve(X.T @ (mu[:, None] * X), X.T @ (y[i] - mu))
            b += step
            if abs(step).max() < 1e-10:
                break
        return b[1]
    ws = sorted(set(w))
    rows = {v: np.flatnonzero(w == v) for v in ws}
    rng = np.random.default_rng(3)
    boot = [est(np.concatenate([rows[ws[k]] for k in rng.integers(0, len(ws), len(ws))])) for _ in range(2000)]
    return {"elasticity": float(est(np.arange(len(s)))), "ci": [float(v) for v in np.quantile(boot, [0.025, 0.975])], "sides": len(s), "log_L_sd": float(x.std()), "L_range_90": [float(v) for v in np.quantile(L, [0.05, 0.95])]}


def load(argv):
    rows = snapshot.load(argv[0])
    raw = Path(argv[1]).read_bytes()
    return rows, pickle.loads(raw), hashlib.sha256(raw).hexdigest(), json.loads(Path(argv[2]).read_text(encoding="utf-8"))


def protocol(rows, sha, vortex) -> dict:
    return {"snapshot": snapshot.manifest(rows), "team_forecasts_sha256": sha, "team_snapshot": vortex["snapshot"]["fingerprint"], "primary_matches": len(vortex["primary"]),
            "primary_sha256": hashlib.sha256(json.dumps(vortex["primary"]).encode()).hexdigest(), "rule": RULE,
            "grids": {n: {"mode": m, "members": [list(g) for g in grid], "default": list(d)} for n, (m, grid, d) in CANDIDATES.items()}, "fixed": {"minutes_prior": md.MINUTES_PRIOR, "subs_prior": md.SUBS_PRIOR, "min_rows": MIN_ROWS}}


def run(rows, blob, vortex) -> dict:
    t = md.table(rows)
    ids, M = set(vortex["primary"]), team_means(blob, TEAM_RUN)
    res = {n: walk(t, M, n) for n in CANDIDATES}
    ref = res["P1"]
    keep = np.isin(t.match[ref["i"]], list(ids))
    if any(not np.array_equal(r["i"], ref["i"]) for r in res.values()) or len(set(t.match[ref["i"]][keep])) != len(ids):
        raise ValueError("the models did not forecast the same starters of every primary match")
    s, wk = {n: row_scores(t, r, keep) for n, r in res.items()}, ref["week"][keep]
    base = {k: s["P1"][k].mean() for k in ("crps", "ll", "ae")}
    vs = {n: {"crps_pct": by_week(s[n]["crps"] - s["P1"]["crps"], wk, base["crps"]), "log_loss": by_week(s[n]["ll"] - s["P1"]["ll"], wk), "mae": by_week(s[n]["ae"] - s["P1"]["ae"], wk)} for n in ("P0", "P2", "P3")}
    for n, p in holm({n: vs[n]["crps_pct"]["p"] for n in ("P2", "P3")}).items():
        c = vs[n]["crps_pct"]
        vs[n]["p_holm"], vs[n]["proven"] = p, bool(p < 0.05 and c["ci"][1] < 0 and vs[n]["log_loss"]["value"] <= 0 and vs[n]["mae"]["value"] <= 0)
    i = ref["i"][keep]
    lg, gr, ns = t.league[i], t.group[i], ref["starts"][keep]
    cut = {"league": {str(c): lg == c for c in sorted(set(lg))}, "position": {g: gr == j for j, g in enumerate(md.GROUPS)},
           "earlier_starts": {"0": ns == 0, "1-4": (ns >= 1) & (ns <= 4), "5-9": (ns >= 5) & (ns <= 9), "10+": ns >= 10}}
    groups = {k: {g: {"n": int(m.sum()), "small": bool(m.sum() < 200), **{n: {q: summary(s[n], m)[q] for q in ("crps", "mae", "bias", "coverage")} for n in CANDIDATES},
                      "P3_vs_P1_pct": by_week((s["P3"]["crps"] - s["P1"]["crps"])[m], wk[m], s["P1"]["crps"][m].mean())} for g, m in d.items() if m.sum()} for k, d in cut.items()}
    # effects, with the members P3 used
    chosen = dict(res["P3"]["chosen"])
    pos = {}
    usual = np.concatenate([_changed(t, tr, wkm, M) for _, tr, wkm, _ in weeks(t)])
    moved = usual[keep]
    alt = {d: row_scores(t, walk(t, M, "P3", {w: (*g[:3], d, g[4]) for w, g in chosen.items()}), keep) for d in DELTA}
    for d in DELTA[1:]:
        pos[str(d)] = by_week((alt[d]["ll"] - alt[0.0]["ll"])[moved], wk[moved])
    kap = {str(k): by_week(row_scores(t, walk(t, M, "P3", {w: (*g[:2], k, *g[3:]) for w, g in chosen.items()}), keep)["crps"] - s["P1"]["crps"], wk, base["crps"]) for k in KAPPA}
    stay = res["P3"]["stay"][keep]
    real = t.part[i]
    sens = {}
    M2 = team_means(blob, SENSITIVITY)
    r2 = {n: walk(t, {k: M2.get(k, v) for k, v in M.items()}, n) for n in ("P2", "P3")}
    for n, r in r2.items():
        sens[n] = by_week(row_scores(t, r, keep)["crps"] - s["P1"]["crps"], wk, base["crps"])
    side = [x for x in res["P3"]["side"] if x[0] in ids]
    d = np.array([x[5] + x[6] - x[3] for x in side])
    return {"primary": {"matches": len(ids), "rows": int(keep.sum()), "scores": {n: summary(x) for n, x in s.items()}, "vs_P1": vs}, "groups": groups,
            "line_up_effect": elasticity(res["P2"]["side"], ids), "position_effect": {"rows_with_unusual_position": int(moved.sum()), "log_loss_vs_ignoring_it": pos}, "crps_pct_vs_P1_by_kappa": kap,
            "minutes": {"mae_of_90": float(90 * abs(stay - real).mean()), "mae_of_position_average": float(90 * abs(np.array([real[gr == g].mean() for g in gr]) - real).mean()), "bias_of_90": float(90 * (stay - real).mean())},
            "players_minus_team_forecast": {"mean": float(d.mean()), "sd": float(d.std()), "max_abs": float(abs(d).max())},
            "team_total": {"mae_team_run": float(np.mean([abs(x[7] - x[3]) for x in side])), "mae_players_sum": float(np.mean([abs(x[7] - x[5] - x[6]) for x in side]))},
            "sensitivity_team_run_B2_vs_P1_pct": sens, "chosen_by_week": {n: [[w, *g] for w, g in r["chosen"]] for n, r in res.items()}}


def _changed(t, train, week, M):
    """For the starters of a week in forecast order: is the given position another one than the usual one so far?"""
    ss = sides(t, week, M)
    if not train.any() or not ss:
        return np.array([], bool)
    ix = np.concatenate([x[2] for x in ss])
    st = md.fit(t, train, 0.0, 8.0, None)
    u = np.array([st.players.get(int(p), (0, 0, -1))[2] for p in t.player[ix]])
    return ((u >= 0) & (u != t.group[ix]))[~np.isnan(t.y[ix])]


def main(argv) -> None:
    rows, blob, sha, vortex = load(argv[2:5])
    path = Path(argv[5])
    if argv[1] == "freeze":
        with open(path, "x", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(protocol(rows, sha, vortex), indent=1) + "\n")
        return
    frozen = json.loads(path.read_text(encoding="utf-8"))
    if json.loads(json.dumps(protocol(rows, sha, vortex))) != frozen:
        raise ValueError("the data or the rules differ from the frozen protocol")
    head = {"status": "Walk-forward test on 2026/27 only. The actual starting eleven is assumed to be known before kickoff.", "snapshot": frozen["snapshot"]["fingerprint"],
            "protocol_sha256": hashlib.sha256(path.read_bytes().replace(b"\r", b"")).hexdigest()}
    Path(argv[6]).write_text(json.dumps(head | run(rows, blob, vortex), indent=1) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main(sys.argv)
