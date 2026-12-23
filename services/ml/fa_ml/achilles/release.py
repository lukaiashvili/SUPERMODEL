"""Scores the frozen ACHILLES against MAXIMUS 1.0 on the same matches of 2026/27 and writes what the site needs. Nothing is tuned here.

    python -m fa_ml.achilles.release <MAXIMUS research folder> <ACHILLES research folder> <packages/analytics/achilles> <services/ml/reports/achilles.json>

The ACHILLES folder holds goals.csv (every goal of every match) and out/{bins.npy, goals.json, achilles.json}: the state effects with the minute
profile, the goal settings and the throw-in settings, all found on 2024/25 and 2025/26 alone.
"""
from __future__ import annotations

import hashlib
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd

from fa_ml.kairos.engine import total
from fa_ml.maximus import walk as W
from fa_ml.maximus.engine import DEFAULTS as MAXIMUS, joint as maximus_joint
from fa_ml.maximus.release import LEAGUES, PARAMS, dump, reliability, restore, summary, tidy

from . import engine as E
from .walk import Pair, courses_seen, run

ABOUT = ("MAXIMUS with the likely course of the match. A team that is behind takes more throw-ins than at level score, a team that is ahead fewer. "
         "Past scores say how likely each course is; the forecast weighs all of them.")
SIDES, NEED = ("home", "away", "total"), 1.645 + .842        # 90% two-sided interval, 80% power


def parallel(f, n: int, parts: int = 3) -> np.ndarray:
    with ThreadPoolExecutor(parts) as ex:
        return np.concatenate(list(ex.map(f, np.array_split(np.arange(n), parts))))


def table(p: Pair, home: int, away: int, pace):
    eg, Vg, eta, V = p.predict([home], [away])
    P = E.expected_courses(eg, Vg, pace)
    return eg, eta, V, P, E.joint(eta, V, P, E.multipliers(E.BEHIND / E.STEPS, E.AHEAD / E.STEPS, *p.effect), p.f["params"]["size"])[0]


def synthetic(f: dict) -> list[dict]:
    """Made-up results on real club ids: new clubs, a skipped week and the next season."""
    rng, cases, clock, pace = np.random.default_rng(11), [], np.array(f["clock"]), np.array(f["pace"])
    for league in (2, 3):
        st = f["leagues"].get(str(league))
        clubs = (st["throws"]["clubs"][:6] if st else [11, 12, 13, 14, 15, 16]) + [900001, 900002]
        p = Pair(f)
        if st:
            p.goals, p.throws = restore(st["goals"], {**E.GOALS, **f["goals"]}), restore(st["throws"], {**E.DEFAULTS, **f["params"]})
        results, last = [], None
        for w, season in enumerate(["2026/2027"] * 6 + ["2027/2028"] * 3):
            week = pd.Timestamp("2026-08-18" if season == "2026/2027" else "2027-06-08") + pd.Timedelta(weeks=w + (w > 3))
            order = rng.permutation(clubs).tolist(); home, away = order[:4], order[4:]
            y, goals = rng.poisson(18, 8), []
            for _ in home:
                g = [(int(q), int(rng.integers(0, 2950) + 2700 * (q == 2)), int(rng.random() < .55)) for q in rng.integers(1, 3, rng.poisson(2.7))]
                goals.append(sorted(g))
            p.move(season, (week - last).days / 7 if last is not None else 0.0)
            seen = np.array([E.shares(E.passed(clock, [q[0] for q in g], [q[1] for q in g]), [q[2] for q in g]) if g else (0., 0.) for g in goals])
            p.learn(home, away, y, [c for g in goals for c in (sum(q[2] for q in g), sum(1 - q[2] for q in g))], seen[:, 0], seen[:, 1])
            last = week
            results += [{"id": 1000 * w + i, "season": season, "kickoff": (week + pd.Timedelta(days=4, hours=15)).isoformat() + "Z", "home": h, "away": a,
                         "yh": int(y[2 * i]), "ya": int(y[2 * i + 1]), "goals": goals[i]} for i, (h, a) in enumerate(zip(home, away))]
        p.move("2027/2028", 2.0)                       # the forecast is for the week after next
        out = []
        for h, a in ((clubs[0], clubs[1]), (clubs[6], clubs[2]), (clubs[3], clubs[7])):
            eg, eta, V, P, t = table(p, h, a, pace)
            out.append({"home": h, "away": a, "goals_eta": eg[0].tolist(), "eta": eta[0].tolist(), "V": [V[0, 0, 0], V[0, 0, 1], V[0, 1, 1]],
                        "behind": float(P[0] @ E.BEHIND / E.STEPS), "ahead": float(P[0] @ E.AHEAD / E.STEPS),
                        "p_home": t.sum(1).tolist(), "p_away": t.sum(0).tolist(), "p_total": total(t[None])[0].tolist()})
        cases.append({"competition": league, "results": results, "season": "2027/2028", "kickoff": (last + pd.Timedelta(days=18, hours=12)).isoformat() + "Z", "forecasts": out})
    return cases


def main(old: Path, research: Path, out: Path, report: Path) -> None:
    raw, goals = (old / "rows.csv").read_bytes(), (research / "goals.csv").read_bytes()
    m = W.matches(pd.read_csv(old / "rows.csv")); bs = W.batches(m); F = (m.season == W.CURRENT).to_numpy(); N = int(F.sum())
    G = pd.read_csv(research / "goals.csv")
    bins = np.load(research / "out" / "bins.npy"); clock = E.clock(np.exp(np.insert(bins[:17], 4, 0)))
    before = G[G.match_id.isin(m.match_id[~F])]
    pace = np.histogram(E.passed(clock, before.period, before.t), np.linspace(0, 1, E.STEPS + 1))[0] / len(before)
    pg, pt = (json.loads((research / "out" / f"{k}.json").read_text()) for k in ("goals", "achilles"))
    f = {"engine": "achilles", "version": "achilles-1.0", "name": "Achilles", "about": ABOUT, "market": "team_throw_ins", "statKey": "throwInsTotal",
         "params": {k: {**E.DEFAULTS, **pt}[k] for k in PARAMS}, "goals": {**{k: {**E.GOALS, **pg}[k] for k in PARAMS}, "sharpen": pg["sharpen"]},
         "effect": {"behind": float(bins[17]), "ahead": float(bins[18])}, "clock": clock.tolist(), "pace": pace.tolist()}
    effect = (f["effect"]["behind"], f["effect"]["ahead"])
    n, seen = courses_seen(m, G, clock)
    eg, Vg, eta, V, _ = run(bs, m, f, n, seen)
    eg, Vg, eta, V = eg[F], Vg[F], eta[F], V[F]
    P = parallel(lambda i: E.expected_courses(eg[i], Vg[i], pace), N)
    M = E.multipliers(E.BEHIND / E.STEPS, E.AHEAD / E.STEPS, *effect)
    pm = {**MAXIMUS, **json.loads((old / "out" / "m2.json").read_text())}; em, Vm, _ = W.run(bs, len(m), pm)
    one, real = np.ones((N, 1)), E.multipliers(seen[F, 0], seen[F, 1], *effect)

    def mix(weights, L):
        return parallel(lambda i: E.joint(eta[i], V[i], weights[i], tuple(x[i] if x.ndim == 2 else x for x in L), pt["size"]), N)
    tables = {"MAXIMUS 1.0": maximus_joint(em[F], Vm[F], pm["size"]), "Achilles": mix(P, M),
              "Average correction only": mix(one, tuple((P @ x)[:, None] for x in M)), "Knows the real course": mix(one, tuple(x[:, None] for x in real))}
    yh, ya = m.yh[F].to_numpy(), m.ya[F].to_numpy(); cl = (m.competition.astype(str) + m.week.astype(str)).to_numpy()[F]; comp = m.competition[F].to_numpy()
    S = {k: W.scores(t, yh, ya) for k, t in tables.items()}; use = {"all": np.ones(N, bool), **{LEAGUES[c]: comp == c for c in LEAGUES}}

    def versus(k: str, u: np.ndarray) -> dict:
        r = {}
        for s in SIDES:
            a, b = S[k][f"{s}_crps"][u], S["MAXIMUS 1.0"][f"{s}_crps"][u]
            sd, base = float((a - b).std()), float(b.mean())
            r[s] = {**W.compare(a, b, cl[u]), "percent": 100 * float((a - b).mean()) / base, "sd": sd, "matches_for_1_percent": int(np.ceil((NEED * sd / (.01 * base)) ** 2))}
        return {**r, "joint_nll": W.compare(S[k]["joint_nll"][u], S["MAXIMUS 1.0"]["joint_nll"][u], cl[u])}
    rep = tidy({"note": "Retrospective: every setting comes from 2024/25 and 2025/26 alone and this comparison was made once, but earlier research had already looked at all these matches. Not an independent proof.",
                "data_sha256": hashlib.sha256(raw).hexdigest(), "goals_sha256": hashlib.sha256(goals).hexdigest(), "test_matches": N,
                "settings": {k: f[k] for k in ("params", "goals", "effect", "clock", "pace")}, "models": {k: {x: summary(s[u]) for x, u in use.items()} for k, s in S.items()},
                "against_maximus": {k: {x: versus(k, u) for x, u in use.items()} for k in tables if k != "MAXIMUS 1.0"},
                "reliability": {k: reliability(tables[k], yh, ya) for k in ("MAXIMUS 1.0", "Achilles")}})
    report.parent.mkdir(exist_ok=True, parents=True); report.write_bytes((json.dumps(rep, ensure_ascii=False, indent=1) + "\n").encode())

    *_, g = run(bs, m, f, n, seen, until=W.CURRENT)
    prev = m[~F]; q = rep["models"]["Achilles"]; o = rep["models"]["MAXIMUS 1.0"]; d = rep["against_maximus"]["Achilles"]["all"]
    f |= {"history": {"seasons": sorted(prev.season.unique()), "until": prev.k.max().isoformat(), "matches": {LEAGUES[c]: int((prev.competition == c).sum()) for c in LEAGUES}},
          "leagues": {str(c): {"goals": dump(x.goals), "throws": dump(x.throws)} for c, x in sorted(g.items())},
          "test": {"season": W.CURRENT, "retrospective": True, "until": m.k.max().isoformat(), **q["all"],
                   "maximus": {s: {k: o["all"][s][k] for k in ("mae", "crps", "nll")} for s in SIDES}, "versus": {s: d[s] for s in SIDES},
                   "by_league": {LEAGUES[c]: {"matches": q[LEAGUES[c]]["matches"], "total": q[LEAGUES[c]]["total"], "maximus": o[LEAGUES[c]]["total"]["mae"]} for c in LEAGUES}},
          "data_sha256": rep["data_sha256"]}
    text = json.dumps(f, ensure_ascii=False, separators=(",", ":")) + "\n"
    (out / "models").mkdir(parents=True, exist_ok=True)
    target = out / "models" / f"{f['version']}-{hashlib.sha256(text.encode()).hexdigest()[:12]}.json"
    target.write_bytes(text.encode()); print(target.name, len(text))
    (out / "parity.json").write_bytes((json.dumps(synthetic(f), ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    for s in SIDES:
        print(s, d[s])


if __name__ == "__main__":
    main(*(Path(x) for x in sys.argv[1:5]))
