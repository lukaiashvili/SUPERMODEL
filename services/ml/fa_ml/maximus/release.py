"""Scores the frozen MAXIMUS once on 2026/27 and writes what the site needs. Nothing is tuned here.

    python -m fa_ml.maximus.release <research folder> <packages/analytics/maximus> <services/ml/reports/maximus.json>

The research folder holds rows.csv (one row per match) and out/{m2,m3,m3m,base}.json, the settings found on 2024/25 and 2025/26 alone. The model
file holds those settings and, as the starting point for 2026/27, the state of every league at the end of 2025/26. It holds no match and no
result: the site learns the current season from its own database.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from fa_ml.kairos.engine import total

from . import walk as W
from .engine import DEFAULTS, League, joint

CHOSEN = "Team + opponent"      # by the rule of the protocol: style and manager did not lower the joint NLL of 2026/27 and worsened the Total
LEAGUES = {2: "Premier League", 4: "LaLiga", 5: "Serie A", 3: "Bundesliga", 22: "Ligue 1"}
PARAMS = ("sd_att", "sd_def", "carry_att", "carry_def", "drift", "level", "sd_level", "carry_level", "home", "sd_home", "new_att", "new_def", "size", "latent_cov")
ABOUT = "How many throw-ins every club takes and concedes, adjusted for the opponents it met. Part of last season is carried over and every finished match updates it."


def dump(g: League) -> dict:
    n = len(g.m)
    return {"season": g.season, "seasons": g.seasons, "clubs": list(g.clubs), "lastSeason": [g.last_season[c] for c in g.clubs],
            "m": g.m.tolist(), "P": [g.P[i, j] for i in range(n) for j in range(i + 1)]}


def restore(d: dict, p: dict) -> League:
    g, n = League(p), len(d["m"])
    g.season, g.seasons, g.m = d["season"], d["seasons"], np.array(d["m"])
    g.clubs = {c: 2 + 2 * i for i, c in enumerate(d["clubs"])}
    g.last_season = dict(zip(d["clubs"], d["lastSeason"]))
    g.P = np.zeros((n, n)); g.P[np.tril_indices(n)] = d["P"]; g.P = np.tril(g.P) + np.tril(g.P, -1).T
    return g


def pit(lo, hi, bins=5) -> list[float]:
    """Share of results in each fifth of their own forecast distribution: 0.2 everywhere when calibrated."""
    e = np.linspace(0, 1, bins + 1); lo, hi = np.asarray(lo)[:, None], np.asarray(hi)[:, None]
    return (np.clip(np.minimum(hi, e[1:]) - np.maximum(lo, e[:-1]), 0, None) / (hi - lo)).mean(0).tolist()


def tidy(x):
    return json.loads(json.dumps(x, default=float), parse_float=lambda v: round(float(v), 5))


def summary(s: pd.DataFrame) -> dict:
    r = {"matches": len(s), "joint_nll": s.joint_nll.mean()}
    for k in ("home", "away", "total"):
        r[k] = {"mae": s[f"{k}_err"].abs().mean(), "nll": s[f"{k}_nll"].mean(), "crps": s[f"{k}_crps"].mean(), "bias": s[f"{k}_err"].mean(),
                "coverage": {str(c): {"observed": s[f"{k}_in{c}"].mean(), "promised": s[f"{k}_pr{c}"].mean()} for c in (50, 80, 95)}, "pit": pit(s[f"{k}_lo"], s[f"{k}_hi"])}
    return tidy(r)


def reliability(t: np.ndarray, yh, ya) -> list[dict]:
    """Over probabilities of the ten x.5 lines around each median, grouped by what was promised."""
    out = []
    for name, pmf, y in (("home", t.sum(2), yh), ("away", t.sum(1), ya), ("total", total(t), yh + ya)):
        cdf = pmf.cumsum(1); mid = (cdf < .5).sum(1); n = np.arange(len(y)); p, o = [], []
        for d in range(-5, 5):
            p.append(1 - cdf[n, mid + d]); o.append(y > mid + d)
        p, o = np.concatenate(p), np.concatenate(o); g = np.minimum((p * 10).astype(int), 9)
        out += [{"side": name, "from": i / 10, "n": int((g == i).sum()), "promised": round(float(p[g == i].mean()), 4), "observed": round(float(o[g == i].mean()), 4)} for i in range(10) if (g == i).sum() >= 50]
    return out


def synthetic(f: dict) -> list[dict]:
    """Made-up results on real club ids: new clubs, a skipped week and the next season."""
    rng, cases, p = np.random.default_rng(7), [], {**DEFAULTS, **f["params"]}
    for league in (2, 3):
        st = f["leagues"].get(str(league))
        clubs = (st["clubs"][:6] if st else [11, 12, 13, 14, 15, 16]) + [900001, 900002]
        g = restore(st, p) if st else League(p)
        results, last = [], None
        for w, season in enumerate(["2026/2027"] * 6 + ["2027/2028"] * 3):
            week = pd.Timestamp("2026-08-18" if season == "2026/2027" else "2027-06-08") + pd.Timedelta(weeks=w + (w > 3))
            order = rng.permutation(clubs).tolist(); home, away = order[:4], order[4:]
            y = rng.poisson(18, 8)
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
    cfg = {k: json.loads((research / "out" / f"{k}.json").read_text()) for k in ("m2", "m3", "m3m", "base")}
    yh, ya = m.yh.to_numpy(), m.ya.to_numpy(); cl = (m.competition.astype(str) + m.week.astype(str)).to_numpy()
    names = cfg["m3m"]["features"]; base, sd = (np.array(cfg["m3m"][k]) for k in ("base", "sd"))
    z, _ = W.styles(m, bs, names, base, sd)
    tables, runs = {}, {}
    for name, kind in (("League average", "league"), ("Team average", "team")):
        _, kt, kl, size = cfg["base"][kind]; tables[name] = W.independent(W.baseline(m, bs, kind, kt, kl)[F], size)
    for name, c in (("Team + opponent", {"params": cfg["m2"]}), ("+ style", cfg["m3"]), ("+ style + manager", cfg["m3m"])):
        off = W.offset(z, c["own"], c["opp"]) if "own" in c else None
        eta, V, _ = W.run(bs, len(m), c["params"], off); runs[name] = (eta, V)
        tables[name] = joint(eta[F], V[F], {**DEFAULTS, **c["params"]}["size"])
    S = {k: W.scores(t, yh[F], ya[F]) for k, t in tables.items()}
    comp, weeks = m.competition[F].to_numpy(), m[F].groupby("competition").week.rank(method="dense").to_numpy()
    use = {"all": np.ones(F.sum(), bool), "from week 5": weeks > 4, **{LEAGUES[c]: comp == c for c in LEAGUES}}
    pairs = [("Team average", "League average"), ("Team + opponent", "Team average"), ("+ style", "Team + opponent"), ("+ style + manager", "Team + opponent"), ("+ style + manager", "+ style"), ("+ style + manager", "Team average"), ("+ style + manager", "League average")]
    versus = lambda a, b, u: {**{q: W.compare(S[a][q][u], S[b][q][u], cl[F][u]) for q in ("joint_nll", "home_nll", "away_nll", "total_nll")},
                              **{f"{q}_mae": W.compare(S[a][f"{q}_err"][u].abs(), S[b][f"{q}_err"][u].abs(), cl[F][u]) for q in ("home", "away", "total")}}
    rep = tidy({"note": "Retrospective: every setting comes from 2024/25 and 2025/26 alone, but earlier research had already looked at the 2026/27 matches scored here. Not an independent proof.",
                "data_sha256": hashlib.sha256(raw).hexdigest(), "test_matches": int(F.sum()), "settings": cfg,
                "models": {k: {u: summary(s[x]) for u, x in use.items()} for k, s in S.items()},
                "comparisons": {f"{a} v {b}": {u: versus(a, b, x) for u, x in use.items()} for a, b in pairs},
                "reliability": {k: reliability(tables[k], yh[F], ya[F]) for k in ("Team + opponent", "+ style + manager")}})
    report.parent.mkdir(exist_ok=True, parents=True); report.write_bytes((json.dumps(rep, ensure_ascii=False, indent=1) + "\n").encode())
    pd.DataFrame({"match_id": m.match_id[F], "eta_h": runs[CHOSEN][0][F][:, 0], "eta_a": runs[CHOSEN][0][F][:, 1]}).to_csv(research / "out" / "walk.csv", index=False)

    p = {**DEFAULTS, **cfg["m2"]}
    _, _, g = W.run(bs, len(m), p, until=W.CURRENT)
    old = m[~F]; q = rep["models"][CHOSEN]["all"]
    f = {"engine": "maximus", "version": "maximus-1.0", "name": "MAXIMUS", "about": ABOUT, "market": "team_throw_ins", "statKey": "throwInsTotal", "params": {k: p[k] for k in PARAMS},
         "history": {"seasons": sorted(old.season.unique()), "until": old.k.max().isoformat(), "matches": {LEAGUES[c]: int((old.competition == c).sum()) for c in LEAGUES}},
         "leagues": {str(c): dump(x) for c, x in sorted(g.items())},
         "test": {"season": W.CURRENT, "retrospective": True, "until": m.k.max().isoformat(), **q, "by_league": {LEAGUES[c]: {**{k: rep["models"][CHOSEN][LEAGUES[c]][k] for k in ("matches", "home", "away", "total")}, "teamAverage": rep["models"]["Team average"][LEAGUES[c]]["total"]["mae"]} for c in LEAGUES},
                  "baselines": {k: {x: {y: rep["models"][k]["all"][x][y] for y in ("mae", "nll")} for x in ("home", "away", "total")} for k in ("League average", "Team average")}},
         "data_sha256": rep["data_sha256"]}
    text = json.dumps(f, ensure_ascii=False, separators=(",", ":")) + "\n"
    (out / "models").mkdir(parents=True, exist_ok=True)
    target = out / "models" / f"{f['version']}-{hashlib.sha256(text.encode()).hexdigest()[:12]}.json"
    target.write_bytes(text.encode()); print(target.name, len(text))
    (out / "parity.json").write_bytes((json.dumps(synthetic(f), ensure_ascii=False, separators=(",", ":")) + "\n").encode())


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))
