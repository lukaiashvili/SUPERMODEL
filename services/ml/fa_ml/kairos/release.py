"""Writes what the site needs: one file per model, the parity cases of the TypeScript code, and the test report.

    python -m fa_ml.kairos.release <research folder> <packages/analytics/kairos> <services/ml/reports/kairos.json>

A model file holds the tested settings and, as the starting point for 2026/27, the state of every league at the end of 2025/26. It holds no
match and no result: the site learns the current season from its own database. Nothing is fitted or tuned here.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from . import walk as W
from .engine import DEFAULTS, League, joint, total

LEAGUES = {2: "Premier League", 4: "LaLiga", 5: "Serie A", 3: "Bundesliga", 22: "Ligue 1"}
LINES = (.5, 1.5, 2.5, 3.5, 4.5)
ABOUT = {
    "KAIROS I": ("I", "1.0", "champion", "Attack and defence of every club, adjusted for the opponent, with last season's knowledge carried over in part and updated after every match."),
    "KAIROS II": ("II", "1.0", "challenger", "KAIROS I plus tactical regimes: when a new manager appears, part of what was known about the club is forgotten and part of his last club's profile comes with him."),
}


def dump(g: League) -> dict:
    n = len(g.m)
    return {"season": g.season, "seasons": g.seasons, "clubs": list(g.clubs), "lastSeason": [g.last_season[c] for c in g.clubs], "managers": [g.manager.get(c) for c in g.clubs],
            "m": g.m.tolist(), "P": [g.P[i, j] for i in range(n) for j in range(i + 1)]}


def restore(d: dict, p: dict) -> League:
    g, n = League(p), len(d["m"])
    g.season, g.seasons, g.m = d["season"], d["seasons"], np.array(d["m"])
    g.clubs = {c: 2 + 2 * i for i, c in enumerate(d["clubs"])}
    g.last_season = dict(zip(d["clubs"], d["lastSeason"])); g.manager = {c: x for c, x in zip(d["clubs"], d["managers"]) if x is not None}
    g.P = np.zeros((n, n)); g.P[np.tril_indices(n)] = d["P"]; g.P = np.tril(g.P) + np.tril(g.P, -1).T
    return g


def bench(m: pd.DataFrame, bs, p: dict, before: str) -> dict:
    """manager -> attack and defence his last club showed under him, at the end of the season before `before` (KAIROS II)."""
    out: dict = {}
    if not p["mgr_move"]:
        return out
    leagues: dict = {}
    for b in bs:                                       # the same steps as walk.run, which does not return this
        if b.season >= before:
            break
        g = leagues.setdefault(b.league, League(p))
        g.start_season(b.season) if g.season != b.season else g.drift(b.weeks)
        for t in b.home + b.away:
            g.add(t)
        both = list(zip([x for q in zip(b.home, b.away) for x in q], [x for q in b.managers for x in q]))
        for t, name in both:
            g.see_manager(t, name, out)
        g.update(b.home, b.away, b.y)
        for t, name in both:
            if name is not None:
                out[name] = (g.m[g.clubs[t]], g.m[g.clubs[t] + 1])
    return out


def summary(s: pd.DataFrame) -> dict:
    r = {"matches": len(s), "joint_nll": s.joint.mean()}
    for k in ("home", "away", "total"):
        r[k] = {"crps": s[f"{k}_crps"].mean(), "nll": s[f"{k}_nll"].mean(), "mae": s[f"{k}_err"].abs().mean(), "rmse": float(np.sqrt((s[f"{k}_err"] ** 2).mean())), "bias": s[f"{k}_err"].mean(),
                "brier": {str(x): s[f"{k}_brier{x}"].mean() for x in LINES},
                "coverage": {str(c): {"observed": s[f"{k}_in{c}"].mean(), "promised": s[f"{k}_pr{c}"].mean()} for c in (50, 80, 95)}, "pit": pit(s[f"{k}_lo"], s[f"{k}_hi"])}
    return json.loads(json.dumps(r, default=float), parse_float=lambda x: round(float(x), 5))


def pit(lo, hi, bins=5) -> list[float]:
    """Share of results in each fifth of their own forecast distribution: 0.2 everywhere when calibrated."""
    e = np.linspace(0, 1, bins + 1); lo, hi = np.asarray(lo)[:, None], np.asarray(hi)[:, None]
    return (np.clip((np.minimum(hi, e[1:]) - np.maximum(lo, e[:-1])), 0, None) / (hi - lo)).mean(0).tolist()


def reliability(s: pd.DataFrame, actual: dict[str, np.ndarray]) -> list[dict]:
    """All Over probabilities of the five lines, grouped by what was promised."""
    out = []
    for k in ("home", "away", "total"):
        p = np.concatenate([s[f"{k}_over{x}"] for x in LINES]); y = np.concatenate([actual[k] > x for x in LINES]).astype(float)
        g = np.minimum((p * 10).astype(int), 9)
        out += [{"side": k, "from": i / 10, "n": int((g == i).sum()), "promised": round(float(p[g == i].mean()), 4), "observed": round(float(y[g == i].mean()), 4)} for i in range(10) if (g == i).sum() >= 20]
    return out


def synthetic(models: dict) -> list[dict]:
    """Made-up results on real club ids: new clubs, new managers, a manager who moves, a week in two parts, and the next season."""
    rng, cases = np.random.default_rng(7), []
    for name, f in models.items():
        p = f["params"]
        for league in (2, 3):
            st = f["leagues"].get(str(league))
            known = st["clubs"][:6] if st else [11, 12, 13, 14, 15, 16]
            clubs = known + [900001, 900002]
            mgr = {c: (st["managers"][st["clubs"].index(c)] if st and c in st["clubs"] else f"Coach {c}") for c in clubs}
            moved = next((x for x in f["bench"] if x not in mgr.values()), "Somebody New")
            g = restore(st, p) if st else League(p)
            b, results, last = {k: tuple(v) for k, v in f["bench"].items()}, [], None
            for w, season in enumerate(["2026/2027"] * 6 + ["2027/2028"] * 3):
                week = pd.Timestamp("2026-08-18" if season == "2026/2027" else "2027-06-08") + pd.Timedelta(weeks=w + (w > 3))
                order = rng.permutation(clubs).tolist(); home, away = order[:4], order[4:]
                if w == 2: mgr[clubs[0]] = "Somebody New"
                if w == 3: mgr[clubs[1]] = moved
                y = rng.poisson(1.8, 8)
                if g.season != season: g.start_season(season)
                else: g.drift((week - last).days / 7)
                for t in home + away: g.add(t)
                both = [(t, mgr[t]) for q in zip(home, away) for t in q]
                for t, x in both: g.see_manager(t, x, b)
                g.update(home, away, y.astype(float))
                if p["mgr_move"]:
                    for t, x in both: b[x] = (g.m[g.clubs[t]], g.m[g.clubs[t] + 1])
                last = week
                results += [{"id": 1000 * w + i, "season": season, "kickoff": (week + pd.Timedelta(days=4, hours=15)).isoformat() + "Z", "home": h, "away": a, "homeManager": mgr[h], "awayManager": mgr[a],
                             "yh": int(y[2 * i]), "ya": int(y[2 * i + 1])} for i, (h, a) in enumerate(zip(home, away))]
            g.drift(2.0)                               # the forecast is for the week after next
            pairs = [(clubs[0], clubs[1]), (clubs[6], clubs[2]), (clubs[3], clubs[7])]
            eta, V = g.predict([h for h, _ in pairs], [a for _, a in pairs])
            t = joint(eta, V, p["size"])
            cases.append({"model": name, "competition": league, "results": results, "season": "2027/2028", "kickoff": (last + pd.Timedelta(days=18, hours=12)).isoformat() + "Z",
                          "forecasts": [{"home": h, "away": a, "eta": eta[i].tolist(), "V": [V[i, 0, 0], V[i, 0, 1], V[i, 1, 1]], "p_home": t[i].sum(1).tolist(), "p_away": t[i].sum(0).tolist(),
                                         "p_total": total(t[i:i + 1])[0].tolist(), "corner": t[i, :4, :4].tolist()} for i, (h, a) in enumerate(pairs)]})
    return cases


def main(research: Path, out: Path, report: Path) -> None:
    fr = json.loads((research / "frozen.json").read_text()); fin = json.loads((research / "final.json").read_text())
    rows = pd.read_pickle(research / "rows.pkl"); m = W.matches(rows); b = W.block(m); bs = W.batches(m)
    res = {n: pd.read_pickle(research / "out" / f"final_{n.replace(' ', '_')}.pkl") for n in fr["params"]}
    actual = lambda u: {"home": m.yh[u].to_numpy(), "away": m.ya[u].to_numpy(), "total": (m.yh + m.ya)[u].to_numpy()}
    F, new = b == "F", pd.Timestamp("2026-08-01")
    cl = (m.competition.astype(str) + m.week.astype(str)).to_numpy()
    r5 = lambda d: {k: (round(v, 5) if isinstance(v, float) else v) for k, v in d.items()}
    rep = {"protocol": "Final block: weeks from 2026-11-03, five leagues, opened once after the freeze.", "frozen_at": fr["at"], "code_sha256": fr["code"], "data_sha256": fr["rows_sha256"],
           "matches": {q: int((b == q).sum()) for q in "HTVF"}, "params": fr["params"], "champion": fin["champion"],
           "final": {n: summary(s[F]) for n, s in res.items()}, "comparisons": {k: r5(v) for k, v in fin.items() if isinstance(v, dict)},
           "final_by_league": {n: {LEAGUES[c]: summary(res[n][F & (m.competition == c)]) for c in LEAGUES} for n in ("KAIROS I", "KAIROS II", "B3", "B_team")},
           "by_league_v_baselines": {LEAGUES[c]: {x: r5(W.compare(res["KAIROS I"].joint[(b != "H") & (b != "T") & (m.competition == c)].to_numpy(), res[x].joint[(b != "H") & (b != "T") & (m.competition == c)].to_numpy(),
                                                                  cl[(b != "H") & (b != "T") & (m.competition == c)])) for x in ("KAIROS II", "B3", "B_team")} for c in LEAGUES},
           "reliability_final": reliability(res["KAIROS I"][F], actual(F)), "reliability_2026_27": reliability(res["KAIROS I"][F | (b == "V")], actual(F | (b == "V"))),
           "screen": json.loads((research / "out" / "k2_screen.json").read_text()), "structure": json.loads((research / "out" / "k1_params.json").read_text())}
    models = {}
    for name, (gen, ver, role, about) in ABOUT.items():
        p = fr["params"][name]
        _, _, g = W.run(bs, len(m), p, until=new)
        champ = "champion" if fin["champion"] == name else "challenger"
        assert champ == role, "the role must follow the test"
        q = rep["final"][name]
        models[name] = {"engine": "kairos", "generation": gen, "version": f"kairos-{gen}-{ver}", "name": name, "role": role, "about": about, "market": "team_offsides", "statKey": "offsidesCaught",
                        "params": p, "history": {"seasons": ["2024/2025", "2025/2026"], "until": m.k[m.k < new.tz_localize("UTC")].max().isoformat(),
                                                 "matches": {LEAGUES[c]: int(((m.competition == c) & (m.k < new.tz_localize("UTC"))).sum()) for c in LEAGUES}},
                        "bench": {k: list(v) for k, v in bench(m, bs, p, "2026/2027").items()}, "leagues": {str(c): dump(x) for c, x in sorted(g.items())},
                        "test": {"from": "2026-11-03", "matches": q["matches"], "home": q["home"], "away": q["away"], "total": q["total"], "joint_nll": q["joint_nll"],
                                 "vs": {k: r5(fin[f"{name} v {x} | F | joint"]) for k, x in (("league average", "B_league"), ("team average", "B_team"), ("current season only", "B3"))}},
                        "code_sha256": fr["code"], "data_sha256": fr["rows_sha256"]}
    (out / "models").mkdir(parents=True, exist_ok=True)
    for f in models.values():
        text = json.dumps(f, ensure_ascii=False, separators=(",", ":")) + "\n"
        target = out / "models" / f"{f['version']}-{hashlib.sha256(text.encode()).hexdigest()[:12]}.json"
        target.write_bytes(text.encode()); print(target.name, len(text))
    (out / "parity.json").write_bytes((json.dumps(synthetic(models), ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    report.write_bytes((json.dumps(rep, ensure_ascii=False, indent=1) + "\n").encode())


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))
