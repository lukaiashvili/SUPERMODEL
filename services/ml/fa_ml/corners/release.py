"""Scores the frozen corners model on 2026/27 and writes what the site needs. Nothing is tuned here.

    python -m fa_ml.corners.release <research folder> <packages/analytics/corners> <services/ml/reports/corners.json>

The research folder holds rows.csv (one row per match) and, found on 2024/25 and 2025/26 alone, out/base_c.json and out/base_s.json (settings of both
states), out/corners.json (blend, size, correlation of home and away), out/links.json (correlations with shots) and out/bases.json (the averages);
out/score.json holds the one test of the links on 2026/27 against the walk-forward forecasts of VORTEX C4. The model file holds the settings and the
states of every league at the end of 2025/26. It holds no match and no result: the site learns the current season from its own database.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from fa_ml.hector.engine import average
from fa_ml.hector.release import AVERAGES, SIDES
from fa_ml.maximus import walk as W
from fa_ml.maximus.engine import KMAX, log_count
from fa_ml.maximus.release import LEAGUES, PARAMS, dump, restore, tidy

from .engine import DEFAULTS, League, PRIOR, RELATIONS, count, matches, pair, run, strengths, total

ABOUT = ("How many corners every club wins and concedes, adjusted for the opponents it met, together with how many shots it takes and allows: clubs that shoot a lot win more corners later. "
         "Part of last season is carried over and every finished match updates it.")


def scores(p: np.ndarray, y: np.ndarray) -> pd.DataFrame:
    n, k, c = np.arange(len(y)), np.arange(p.shape[1]), p.cumsum(1)
    lo, hi = (c < .1 - 1e-12).sum(1), (c < .9 - 1e-12).sum(1)
    return pd.DataFrame({"err": p @ k - y, "nll": -np.log(p[n, y]), "crps": ((c - (k >= y[:, None])) ** 2).sum(1), "in": (lo <= y) & (y <= hi),
                         "pr": c[n, hi] - np.where(lo > 0, c[n, np.maximum(lo - 1, 0)], 0)})


def summary(s: pd.DataFrame) -> dict:
    return {"mae": s.err.abs().mean(), "nll": s.nll.mean(), "crps": s.crps.mean(), "bias": s.err.mean(), "coverage": {"80": {"observed": s["in"].mean(), "promised": s.pr.mean()}}}


def reliability(p: np.ndarray, y: np.ndarray) -> list[dict]:
    """Chances of Over at the six x.5 lines around each median, grouped by what was promised."""
    c = p.cumsum(1); mid, n = np.maximum((c < .5).sum(1), 3), np.arange(len(y))
    q, o = (np.concatenate(x) for x in zip(*[(1 - c[n, mid + d], y > mid + d) for d in range(-3, 3)])); g = np.minimum((q * 10).astype(int), 9)
    return [{"from": i / 10, "n": int((g == i).sum()), "promised": q[g == i].mean(), "observed": o[g == i].mean()} for i in range(10) if (g == i).sum() >= 50]


def synthetic(f: dict) -> list[dict]:
    """Made-up results on real club ids: new clubs, a skipped week and the next season."""
    rng, cases, P = np.random.default_rng(13), [], f["params"]
    for league in (2, 3):
        st = f["leagues"].get(str(league))
        clubs = (st["corners"]["clubs"][:6] if st else [11, 12, 13, 14, 15, 16]) + [900001, 900002]
        G = {k: restore(st[k], {**DEFAULTS, **P[k]}) if st else League({**DEFAULTS, **P[k]}) for k in ("corners", "shots")}
        results, last = [], None
        for w, season in enumerate(["2026/2027"] * 6 + ["2027/2028"] * 3):
            week = pd.Timestamp("2026-08-18" if season == "2026/2027" else "2027-06-08") + pd.Timedelta(weeks=w + (w > 3))
            order = rng.permutation(clubs).tolist(); home, away = order[:4], order[4:]
            y = {"corners": rng.poisson(5, 8), "shots": rng.poisson(13, 8)}
            for k, g in G.items():
                if g.season != season: g.start_season(season)
                else: g.drift((week - last).days / 7)
                for t in home + away: g.add(t)
                for t in home + away: g.see_manager(t, None, {})
                g.update(home, away, y[k].astype(float))
            last = week
            results += [{"id": 1000 * w + i, "season": season, "kickoff": (week + pd.Timedelta(days=4, hours=15)).isoformat() + "Z", "home": h, "away": a,
                         "yh": int(y["corners"][2 * i]), "ya": int(y["corners"][2 * i + 1]), "sh": int(y["shots"][2 * i]), "sa": int(y["shots"][2 * i + 1])} for i, (h, a) in enumerate(zip(home, away))]
        for g in G.values():
            g.drift(2.0)                           # the forecast is for the week after next
        out = []
        for h, a in ((clubs[0], clubs[1]), (clubs[6], clubs[2]), (clubs[3], clubs[7])):
            eta, V = G["corners"].predict([h], [a]); var = V[0, [0, 1], [0, 1]]
            eta = eta[0] - P["a"] * strengths(G["corners"], h, a) + P["b"] * strengths(G["shots"], h, a)
            ph, pa = count(eta, var, P["size"])
            out.append({"home": h, "away": a, "eta": eta.tolist(), "var": var.tolist(), "p_home": ph.tolist(), "p_away": pa.tolist(), "p_total": total(ph, pa, P["rho"]).tolist()})
        cases.append({"competition": league, "results": results, "season": "2027/2028", "kickoff": (last + pd.Timedelta(days=18, hours=12)).isoformat() + "Z", "forecasts": out})
    return cases


def main(research: Path, out: Path, report: Path) -> None:
    raw = (research / "rows.csv").read_bytes(); rows = pd.read_csv(research / "rows.csv")
    m = matches(rows[rows[["h_s", "a_s"]].notna().all(axis=1)]); F = (m.season == W.CURRENT).to_numpy()
    c, s, blend, links, bases, score = (json.loads((research / "out" / f"{k}.json").read_text()) for k in ("base_c", "base_s", "corners", "links", "bases", "score"))
    p = {"corners": {k: {**DEFAULTS, **c}[k] for k in PARAMS}, "shots": {k: {**DEFAULTS, **s}[k] for k in PARAMS}, **blend, "links": links}
    cl = (m.competition.astype(str) + m.week.astype(str)).to_numpy()[F]
    Y = {"home": m.yh.to_numpy()[F], "away": m.ya.to_numpy()[F]}; Y["total"] = Y["home"] + Y["away"]

    def three(h, a) -> dict:
        return {"home": h, "away": a, "total": np.array([total(x, y, p["rho"]) for x, y in zip(h, a)])}
    eta, var, _ = run(m, p)
    tables = {"Corners": three(count(eta[F, 0], var[F, 0], p["size"]), count(eta[F, 1], var[F, 1], p["size"]))}
    for name, kind in AVERAGES.items():
        _, kt, kl, size = bases[kind]; mu, k = average(m, W.batches(m), kind, kt, kl, PRIOR)[F], np.arange(KMAX + 1)[None]
        q = [np.exp(log_count(k, mu[:, [j]], size)) for j in (0, 1)]; tables[name] = three(*(x / x.sum(1, keepdims=True) for x in q))
    S = {n: {x: scores(t[x], Y[x]) for x in SIDES} for n, t in tables.items()}
    comp = m.competition[F].to_numpy(); use = {"all": np.ones(F.sum(), bool), **{LEAGUES[x]: comp == x for x in LEAGUES}}
    M = {n: {u: {"matches": int(x.sum()), **{q: summary(v[q][x]) for q in SIDES}} for u, x in use.items()} for n, v in S.items()}
    own = S["Corners"]
    versus = {b: {u: {q: {**W.compare(own[q].crps[x], S[b][q].crps[x], cl[x]), "percent": 100 * (own[q].crps[x].mean() / S[b][q].crps[x].mean() - 1)} for q in SIDES} for u, x in use.items()} for b in AVERAGES}
    note = "Retrospective: every setting comes from 2024/25 and 2025/26 alone, but the 2026/27 matches scored here had already been looked at. Not an independent proof."
    L, names = score["links"], ("over_over", "under_under", "over_under", "under_over")
    pairs = {k: {"rho": links[k], "nll": L[k]["nll"], **{q: dict(zip(names, L[k][q])) for q in ("promised", "product", "observed")}} for k in RELATIONS}
    rep = tidy({"note": note, "data_sha256": hashlib.sha256(raw).hexdigest(), "test_matches": int(F.sum()), "settings": {**p, "averages": bases}, "models": M, "crps_against": versus,
                "reliability": {q: reliability(tables["Corners"][q], Y[q]) for q in SIDES},
                "links": {"matches": L["n"], "shots": "VORTEX C4, refitted every week", "note": "Average share of each combination at the four pairs of x.5 lines next to both medians. Names give the shots first.", **pairs}})
    report.parent.mkdir(exist_ok=True, parents=True); report.write_bytes((json.dumps(rep, ensure_ascii=False, indent=1) + "\n").encode())

    _, _, g = run(m, p, until=W.CURRENT); old, R = m[~F], rep["models"]
    f = {"engine": "corners", "version": "corners-1.0", "name": "Corners", "about": ABOUT, "market": "team_corners", "params": p,
         "history": {"seasons": sorted(old.season.unique()), "until": old.k.max().isoformat(), "matches": {LEAGUES[x]: int((old.competition == x).sum()) for x in LEAGUES}},
         "leagues": {str(x): {k: dump(g[k][x]) for k in ("corners", "shots")} for x in sorted(g["corners"])},
         "test": {"season": W.CURRENT, "retrospective": True, "until": m.k.max().isoformat(), **R["Corners"]["all"],
                  "versus": {b: {q: {y: rep["crps_against"][b]["all"][q][y] for y in ("percent", "lo90", "hi90")} for q in SIDES} for b in AVERAGES},
                  "by_league": {n: {"matches": R["Corners"][n]["matches"], "total": {"crps": R["Corners"][n]["total"]["crps"]}, "twoTeamAverage": {"crps": R["Two-team average"][n]["total"]["crps"]}} for n in LEAGUES.values()},
                  "links": {"matches": rep["links"]["matches"], **{k: {q: rep["links"][k][q] for q in ("promised", "product", "observed")} for k in RELATIONS}}},
         "data_sha256": rep["data_sha256"]}
    text = json.dumps(f, ensure_ascii=False, separators=(",", ":")) + "\n"
    (out / "models").mkdir(parents=True, exist_ok=True)
    target = out / "models" / f"{f['version']}-{hashlib.sha256(text.encode()).hexdigest()[:12]}.json"
    target.write_bytes(text.encode()); print(target.name, len(text))
    cases = synthetic(f); x = cases[0]["forecasts"]
    link = {"shots": x[0]["p_total"], "corners": x[1]["p_home"], "tables": [{"r": r, "p": pair(x[0]["p_total"], x[1]["p_home"], r)[:16, :12].tolist()} for r in links.values()]}
    (out / "parity.json").write_bytes((json.dumps({"cases": cases, "link": link}, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    print({q: round(M["Corners"]["all"][q]["crps"], 4) for q in SIDES})
    for b, v in versus.items():
        print(b, {q: [round(v["all"][q][y], 4) for y in ("percent", "diff", "lo90", "hi90")] for q in SIDES})


if __name__ == "__main__":
    main(*(Path(x) for x in sys.argv[1:4]))
