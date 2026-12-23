"""Scores the frozen HECTOR on 2026/27 and writes what the site needs. Nothing is tuned here.

    python -m fa_ml.hector.release <research folder> <packages/analytics/hector> <services/ml/reports/hector.json>

The research folder holds rows.csv (one row per match), out/base.json and out/bases.json (settings of the model and of the averages, found on 2024/25
and 2025/26 alone) and out/tested.json (what was tried and left out). The model file holds the settings and the state of every league at the end of
2025/26. It holds no match and no result: the site learns the current season from its own database.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from fa_ml.kairos.engine import total
from fa_ml.maximus import walk as W
from fa_ml.maximus.release import LEAGUES, PARAMS, dump, reliability, restore, summary, tidy

from .engine import DEFAULTS, League, average, joint, run

SIDES = ("home", "away", "total")
NEED = 1.645 + .842                        # one-sided 5%, power 80%
AVERAGES = {"League average": "league", "Team average": "team", "Two-team average": "two"}
ABOUT = "How many fouls every club commits and how many its opponents commit against it, adjusted for the opponents it met. Part of last season is carried over and every finished match updates it."


def synthetic(f: dict) -> list[dict]:
    """Made-up results on real club ids: new clubs, a skipped week and the next season."""
    rng, cases, p = np.random.default_rng(11), [], {**DEFAULTS, **f["params"]}
    for league in (2, 3):
        st = f["leagues"].get(str(league))
        clubs = (st["clubs"][:6] if st else [11, 12, 13, 14, 15, 16]) + [900001, 900002]
        g = restore(st, p) if st else League(p)
        results, last = [], None
        for w, season in enumerate(["2026/2027"] * 6 + ["2027/2028"] * 3):
            week = pd.Timestamp("2026-08-18" if season == "2026/2027" else "2027-06-08") + pd.Timedelta(weeks=w + (w > 3))
            order = rng.permutation(clubs).tolist(); home, away = order[:4], order[4:]
            y = rng.poisson(12, 8)
            if g.season != season: g.start_season(season)
            else: g.drift((week - last).days / 7)
            for t in home + away: g.add(t)
            for t in home + away: g.see_manager(t, None, {})
            g.update(home, away, y.astype(float))
            last = week
            results += [{"id": 1000 * w + i, "season": season, "kickoff": (week + pd.Timedelta(days=4, hours=15)).isoformat() + "Z", "home": h, "away": a,
                         "yh": int(y[2 * i]), "ya": int(y[2 * i + 1])} for i, (h, a) in enumerate(zip(home, away))]
        g.drift(2.0)                               # the forecast is for the week after next
        out = []
        for h, a in ((clubs[0], clubs[1]), (clubs[6], clubs[2]), (clubs[3], clubs[7])):
            eta, V = g.predict([h], [a]); t = joint(eta, V, p["size"])
            out.append({"home": h, "away": a, "eta": eta[0].tolist(), "V": [V[0, 0, 0], V[0, 0, 1], V[0, 1, 1]], "p_home": t[0].sum(1).tolist(), "p_away": t[0].sum(0).tolist(), "p_total": total(t)[0].tolist()})
        cases.append({"competition": league, "results": results, "season": "2027/2028", "kickoff": (last + pd.Timedelta(days=18, hours=12)).isoformat() + "Z", "forecasts": out})
    return cases


def main(research: Path, out: Path, report: Path) -> None:
    raw = (research / "rows.csv").read_bytes()
    m = W.matches(pd.read_csv(research / "rows.csv")); bs = W.batches(m); F = (m.season == W.CURRENT).to_numpy()
    base, bases, tested = (json.loads((research / "out" / f"{k}.json").read_text(encoding="utf-8")) for k in ("base", "bases", "tested"))
    p = {**DEFAULTS, **base}; yh, ya = m.yh.to_numpy()[F], m.ya.to_numpy()[F]; cl = (m.competition.astype(str) + m.week.astype(str)).to_numpy()[F]
    eta, V, _ = run(bs, len(m), p)
    tables = {"Hector": joint(eta[F], V[F], p["size"])}
    for name, kind in AVERAGES.items():
        _, kt, kl, size = bases[kind]; tables[name] = W.independent(average(m, bs, kind, kt, kl)[F], size)
    S = {k: W.scores(t, yh, ya) for k, t in tables.items()}
    comp, weeks = m.competition[F].to_numpy(), m[F].groupby("competition").week.rank(method="dense").to_numpy()
    use = {"all": np.ones(F.sum(), bool), "from week 5": weeks > 4, **{LEAGUES[c]: comp == c for c in LEAGUES}}

    def versus(b: str, u: np.ndarray) -> dict:
        r = {"joint_nll": W.compare(S["Hector"].joint_nll[u], S[b].joint_nll[u], cl[u])}
        for s in SIDES:
            d, own = (S["Hector"][f"{s}_crps"] - S[b][f"{s}_crps"])[u], S[b][f"{s}_crps"][u].mean()
            r[s] = {**W.compare(S["Hector"][f"{s}_crps"][u], S[b][f"{s}_crps"][u], cl[u]), "percent": 100 * d.mean() / own, "sd": d.std(), "matches_for_1_percent": int(np.ceil((NEED * d.std() / (.01 * own)) ** 2))}
        return r
    rep = tidy({"note": "Retrospective: every setting comes from 2024/25 and 2025/26 alone, but earlier research had already looked at the 2026/27 matches scored here. Not an independent proof.",
                "data_sha256": hashlib.sha256(raw).hexdigest(), "test_matches": int(F.sum()), "settings": {"hector": base, "averages": bases}, "tested_and_left_out": tested,
                "models": {k: {u: summary(s[x]) for u, x in use.items()} for k, s in S.items()},
                "crps_against": {b: {u: versus(b, x) for u, x in use.items()} for b in AVERAGES}, "reliability": reliability(tables["Hector"], yh, ya)})
    report.parent.mkdir(exist_ok=True, parents=True); report.write_bytes((json.dumps(rep, ensure_ascii=False, indent=1) + "\n").encode())

    _, _, g = run(bs, len(m), p, until=W.CURRENT)
    old, M = m[~F], rep["models"]
    f = {"engine": "hector", "version": "hector-1.0", "name": "Hector", "about": ABOUT, "market": "team_fouls", "statKey": "foulsCommited", "params": {k: p[k] for k in PARAMS},
         "history": {"seasons": sorted(old.season.unique()), "until": old.k.max().isoformat(), "matches": {LEAGUES[c]: int((old.competition == c).sum()) for c in LEAGUES}},
         "leagues": {str(c): dump(x) for c, x in sorted(g.items())},
         "test": {"season": W.CURRENT, "retrospective": True, "until": m.k.max().isoformat(), **M["Hector"]["all"],
                  "baselines": {k: {s: {y: M[k]["all"][s][y] for y in ("mae", "crps")} for s in SIDES} for k in AVERAGES},
                  "versus": {k: {s: {y: rep["crps_against"][k]["all"][s][y] for y in ("percent", "lo90", "hi90")} for s in SIDES} for k in AVERAGES},
                  "by_league": {LEAGUES[c]: {"matches": M["Hector"][LEAGUES[c]]["matches"], "total": {y: M["Hector"][LEAGUES[c]]["total"][y] for y in ("mae", "crps")}, "twoTeamAverage": {y: M["Two-team average"][LEAGUES[c]]["total"][y] for y in ("mae", "crps")}} for c in LEAGUES}},
         "data_sha256": rep["data_sha256"]}
    text = json.dumps(f, ensure_ascii=False, separators=(",", ":")) + "\n"
    (out / "models").mkdir(parents=True, exist_ok=True)
    target = out / "models" / f"{f['version']}-{hashlib.sha256(text.encode()).hexdigest()[:12]}.json"
    target.write_bytes(text.encode()); print(target.name, len(text))
    (out / "parity.json").write_bytes((json.dumps(synthetic(f), ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    for b in AVERAGES:
        print(b, {s: rep["crps_against"][b]["all"][s] for s in SIDES})


if __name__ == "__main__":
    main(*(Path(x) for x in sys.argv[1:4]))
