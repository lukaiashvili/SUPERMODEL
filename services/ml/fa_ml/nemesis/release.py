"""Scores the frozen NEMESIS on 2026/27 and writes what the site needs. Nothing is tuned here.

    python -m fa_ml.nemesis.release <research folder> <packages/analytics/nemesis> <services/ml/reports/nemesis.json>

The research folder holds rows.csv (one row per match), out/final_v1.json and out/bases.json (settings of the model and of the averages, found on
2024/25 and 2025/26 alone) and out/tested.json (what was tried and left out). The derbies are in derbies.json beside this file, written by hand
before any card result was looked at; after a change there, run this again. The model file holds the settings, the derbies and the state of every
league at the end of 2025/26. It holds no match and no result: the site learns the current season from its own database.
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
from fa_ml.maximus.release import LEAGUES, dump, reliability, restore, summary, tidy

from .engine import GOALS, KD, KQ, PLAIN, Cards, average, is_derby, joint, pool, rates, run

SIDES = ("home", "away", "total")
NEED = 1.645 + .842                        # one-sided 5%, power 80%
AVERAGES = {"League average": "league", "Team average": "team", "Two-team average": "two"}
STATE = ("sd_att", "sd_def", "carry_att", "carry_def", "drift", "level", "sd_level", "carry_level", "home", "sd_home", "new_att", "new_def", "size")
ABOUT = "Cards of players on the pitch. How many yellow cards every club gets and how many its opponents get against it, adjusted for the opponents it met. More in a derby, fewer when one club is much stronger. Red cards are added at the rate of the league. Part of last season is carried over and every finished match updates it."


def settings(final: dict) -> dict:
    """The tuned numbers under the names of the engine."""
    return {**{k: final[k] for k in STATE if k in final}, "new_att": 0., "new_def": 0., "size": 1e6, "derby": final["b_derby"], "gap": final["b_absgap"]}


def synthetic(f: dict) -> list[dict]:
    """Made-up results on real club ids: new clubs, a derby, a skipped week and the next season."""
    rng, cases, p = np.random.default_rng(11), [], {**f["params"]["yellow"], "derby": f["params"]["derby"], "gap": f["params"]["gap"]}
    for league in (2, 3):
        st = f["leagues"].get(str(league))
        clubs = ([13, 30, 26, 31, 167, 32] if st else [44, 39, 13, 14, 15, 16]) + [900001, 900002]
        g = Cards(p)
        if st:
            g.yellow, g.goals, g.count = restore(st["yellow"], {**PLAIN, **p}), restore(st["goals"], GOALS), np.array(st["reds"], float)
        results, last = [], None

        def derbies(hs, as_):
            return [is_derby(f["derbies"], league, h, a) for h, a in zip(hs, as_)]
        for w, season in enumerate(["2026/2027"] * 6 + ["2027/2028"] * 3):
            week = pd.Timestamp("2026-08-18" if season == "2026/2027" else "2027-06-08") + pd.Timedelta(weeks=w + (w > 3))
            order = rng.permutation(clubs).tolist(); home, away = order[:4], order[4:]
            y, z = rng.poisson(2, 8), rng.poisson(1.4, 8)
            s, d = rng.binomial(y, .05), rng.poisson(.08, 8)
            g.advance(season, (week - last).days / 7 if last is not None else 0)
            g.learn(home, away, derbies(home, away), y, z, np.array([s.sum(), y.sum(), d.sum(), 8.]))
            last = week
            results += [{"id": 1000 * w + i, "season": season, "kickoff": (week + pd.Timedelta(days=4, hours=15)).isoformat() + "Z", "home": h, "away": a,
                         "yellow": y[2 * i:2 * i + 2].tolist(), "second": s[2 * i:2 * i + 2].tolist(), "straight": d[2 * i:2 * i + 2].tolist(), "goals": z[2 * i:2 * i + 2].tolist()}
                        for i, (h, a) in enumerate(zip(home, away))]
        g.advance(season, 2.0)                     # the forecast is for the week after next
        out = []
        for h, a in ((clubs[0], clubs[1]), (clubs[6], clubs[2]), (clubs[3], clubs[7])):
            eta, V, gap = g.before([h], [a], derbies([h], [a])); r = rates(g.count, f["pool"]); t = joint(eta, V, [r])
            out.append({"home": h, "away": a, "derby": derbies([h], [a])[0], "gap": float(gap[0]), "rates": r, "eta": eta[0].tolist(), "V": [V[0, 0, 0], V[0, 0, 1], V[0, 1, 1]],
                        "p_home": t[0].sum(1).tolist(), "p_away": t[0].sum(0).tolist(), "p_total": total(t)[0].tolist()})
        cases.append({"competition": league, "results": results, "season": "2027/2028", "kickoff": (last + pd.Timedelta(days=18, hours=12)).isoformat() + "Z", "forecasts": out})
    return cases


def main(research: Path, out: Path, report: Path) -> None:
    raw = (research / "rows.csv").read_bytes()
    m = W.matches(pd.read_csv(research / "rows.csv")); bs = W.batches(m); F = (m.season == W.CURRENT).to_numpy()
    final, bases, tested = (json.loads((research / "out" / f"{k}.json").read_text(encoding="utf-8")) for k in ("final_v1", "bases", "tested"))
    derbies = json.loads((Path(__file__).parent / "derbies.json").read_text(encoding="utf-8"))
    p, all_ = settings(final), pool(m[~F]); ch, ca = m.h_C.to_numpy(int)[F], m.a_C.to_numpy(int)[F]; cl = (m.competition.astype(str) + m.week.astype(str)).to_numpy()[F]
    eta, V, qd, _, _ = run(m, p, derbies, all_)
    tables = {"Nemesis": joint(eta[F], V[F], qd[F])}
    for name, kind in AVERAGES.items():
        _, kt, kl, size = bases[kind]; tables[name] = W.independent(average(m, bs, kind, kt, kl)[F], size)
    S = {k: W.scores(t, ch, ca) for k, t in tables.items()}
    comp, weeks = m.competition[F].to_numpy(), m[F].groupby("competition").week.rank(method="dense").to_numpy()
    derby = np.array([is_derby(derbies, c, h, a) for c, h, a in zip(m.competition[F], m.home[F], m.away[F])])
    use = {"all": np.ones(F.sum(), bool), "from week 5": weeks > 4, "derbies": derby, **{LEAGUES[c]: comp == c for c in LEAGUES}}

    def versus(b: str, u: np.ndarray) -> dict:
        r = {"joint_nll": W.compare(S["Nemesis"].joint_nll[u], S[b].joint_nll[u], cl[u])}
        for s in SIDES:
            d, own = (S["Nemesis"][f"{s}_crps"] - S[b][f"{s}_crps"])[u], S[b][f"{s}_crps"][u].mean()
            r[s] = {**W.compare(S["Nemesis"][f"{s}_crps"][u], S[b][f"{s}_crps"][u], cl[u]), "percent": 100 * d.mean() / own, "sd": d.std(), "matches_for_1_percent": int(np.ceil((NEED * d.std() / (.01 * own)) ** 2))}
        return r
    rep = tidy({"note": "Retrospective: every setting comes from 2024/25 and 2025/26 alone, but earlier research had already looked at the 2026/27 matches scored here. Not an independent proof.",
                "data_sha256": hashlib.sha256(raw).hexdigest(), "test_matches": int(F.sum()), "settings": {"nemesis": p, "goals": GOALS, "pool": all_, "averages": bases}, "tested_and_left_out": tested,
                "target": "Cards of players on the pitch. What enters the model was decided on an earlier count that also had the 102 cards of players on the bench or already taken off (86 of 2,263 matches); the settings were fitted again on this count, that choice was not repeated.",
                "models": {k: {u: summary(s[x]) for u, x in use.items()} for k, s in S.items()},
                "crps_against": {b: {u: versus(b, x) for u, x in use.items()} for b in AVERAGES}, "reliability": reliability(tables["Nemesis"], ch, ca)})
    report.parent.mkdir(exist_ok=True, parents=True); report.write_bytes((json.dumps(rep, ensure_ascii=False, indent=1) + "\n").encode())

    *_, g = run(m, p, derbies, all_, until=W.CURRENT)
    old, M = m[~F], rep["models"]
    f = {"engine": "nemesis", "version": "nemesis-1.0", "name": "Nemesis", "about": ABOUT, "market": "team_cards",
         "params": {"yellow": {k: p[k] for k in STATE}, "goals": {k: GOALS[k] for k in STATE}, "derby": p["derby"], "gap": p["gap"], "kq": KQ, "kd": KD}, "pool": all_, "derbies": derbies,
         "history": {"seasons": sorted(old.season.unique()), "until": old.k.max().isoformat(), "matches": {LEAGUES[c]: int((old.competition == c).sum()) for c in LEAGUES}},
         "leagues": {str(c): {"yellow": dump(x.yellow), "goals": dump(x.goals), "reds": x.count.astype(int).tolist()} for c, x in sorted(g.items())},
         "test": {"season": W.CURRENT, "retrospective": True, "until": m.k.max().isoformat(), **M["Nemesis"]["all"],
                  "versus": {k: {s: {y: rep["crps_against"][k]["all"][s][y] for y in ("percent", "lo90", "hi90")} for s in SIDES} for k in AVERAGES},
                  "by_league": {LEAGUES[c]: {"matches": M["Nemesis"][LEAGUES[c]]["matches"], "total": {y: M["Nemesis"][LEAGUES[c]]["total"][y] for y in ("mae", "crps")}, "twoTeamAverage": {y: M["Two-team average"][LEAGUES[c]]["total"][y] for y in ("mae", "crps")}} for c in LEAGUES}},
         "data_sha256": rep["data_sha256"]}
    text = json.dumps(f, ensure_ascii=False, separators=(",", ":")) + "\n"
    (out / "models").mkdir(parents=True, exist_ok=True)
    target = out / "models" / f"{f['version']}-{hashlib.sha256(text.encode()).hexdigest()[:12]}.json"
    target.write_bytes(text.encode()); print(target.name, len(text), "pool", all_)
    (out / "parity.json").write_bytes((json.dumps(synthetic(json.loads(text)), ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    print({s: (M["Nemesis"]["all"][s]["crps"], M["Nemesis"]["all"][s]["mae"]) for s in SIDES})
    for b in AVERAGES:
        print(b, {s: rep["crps_against"][b]["all"][s] for s in SIDES})


if __name__ == "__main__":
    main(*(Path(x) for x in sys.argv[1:4]))
