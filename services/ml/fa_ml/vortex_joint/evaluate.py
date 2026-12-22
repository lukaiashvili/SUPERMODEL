"""Retrospective walk-forward comparison (specification 6). Class R, exploratory: the 714 matches were used to build C4 and P3.

    python -m fa_ml.vortex_joint.evaluate <player.csv> <vortex forecasts.pickle> <work dir> <report.json>
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import pickle
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from ..vortex_player import evaluate as ev
from ..vortex_player import model as md
from . import candidates as cd
from . import dist, inputs
from . import model as jm
from . import synth
from . import walk as wk

HERE = Path(__file__).parent
C5 = {"C5.0": ("beta22", "wide"), **{f"C5.0 e:{n}": (n, "wide") for n in cd.E_NAMES}, "C5.0 rho:narrow": ("beta22", "narrow")}
OLD = ("C4-P2", "C4-P3")
SIZE_Y = 48


def load(argv):
    vortex = json.loads((HERE.parent / "vortex" / "protocol.json").read_text(encoding="utf-8"))
    rows = ev.snapshot.load(argv[0])
    blob = pickle.loads(Path(argv[1]).read_bytes())
    t, M = md.table(rows), ev.team_means(blob, "C4")
    old = {n: ev.walk(t, M, n[3:]) for n in OLD}
    sides = inputs.build(t, dict(old["C4-P3"]["chosen"]))
    return t, sides, wk.Season.of(sides), old, set(vortex["primary"])


# ---------------------------------------------------------------- one week
def crps(pmf, y):
    """last axis: counts"""
    k = np.arange(pmf.shape[-1])
    return ((np.cumsum(pmf, -1) - (k >= np.asarray(y)[..., None])) ** 2).sum(-1)


def pit(pmf, y):
    c = np.cumsum(pmf, -1)
    hi = np.take_along_axis(c, np.asarray(y)[..., None], -1)[..., 0]
    return hi - np.take_along_axis(pmf, np.asarray(y)[..., None], -1)[..., 0], hi


def minutes_shares(side, part=None, draws=40, seed=0):
    """Shares when each starter's length of stay varies: with real minutes (part, earlier matches only) or draws of the usual spread."""
    stay = side.stay
    if part is not None:
        n = (part / stay)[None]
    else:
        r = np.random.default_rng([seed, side.match, side.team])
        n = np.stack([np.repeat(side.nodes[k], draws // side.nodes.shape[1])[r.permutation(draws)] for k in range(11)], 1)
    q = side.p[11] * side.S
    free = np.maximum(11 - (stay * n).sum(1), 0) / max(11 - stay.sum(), .05)
    x = np.maximum(np.concatenate([side.raw * n, (q * free)[:, None]], 1), 1e-7)
    return x / x.sum(1, keepdims=True)


def score_week(a):
    """All candidates for one week: scores per side and per starter."""
    r, s, sides, phi, phi_played, posts = a
    g, now = s.g, r.now
    y = g.y[now]
    team = {n: cd.simple(n, r, g) for n in cd.SIMPLE}
    team.update({f"X3 e:{n}": cd.simple("X3", r, g, n) for n in cd.E_NAMES})
    team.update({n: cd.c5(p, g, now) for n, p in posts.items()})
    out = {n: defaultdict(list) for n in team}
    for v in ("A1 minutes", "C5.0 minutes"):
        out[v] = defaultdict(list)
    for n, f in team.items():
        out[n]["pair"] = f.pair
        out[n]["mean"], out[n]["crps"], out[n]["ll"] = f.mean, crps(f.pmf, y), cd._own(f.pmf, y)
        out[n]["pit"] = np.stack(pit(f.pmf, y), -1)
        out[n]["mass"] = f.pmf.sum(2)
        out[n]["info"] = {k: v for k, v in (f.info or {}).items() if k != "grid"}
    for a_, j in enumerate(now):
        for h in (0, 1):
            sd, p, ys = sides[a_][h], s.p[j, h], s.y[j, h]
            top = int(max(np.flatnonzero(f.pmf[a_, h] > 1e-13).max() for f in team.values())) + 1
            tab = {True: cd.shares_table(p, phi, SIZE_Y, top), False: cd.shares_table(p, None, SIZE_Y, top)}
            wt = {True: cd.starters_weight(ys, dist.SIZE, p, phi), False: cd.starters_multinomial(ys, dist.SIZE, p)}
            for n, f in team.items():
                own, tot = tab[f.dirichlet]
                P, pT = f.pmf[a_, h] @ own, f.pmf[a_, h]
                k, w = wt[f.dirichlet]
                o = out[n]
                o["joint"].append(math.log(pT[k:] @ w))
                o["sum_gap"].append((f.mean[a_, h] * p).sum() - f.mean[a_, h])
                S = pT @ tot
                o["sum_crps"].append(crps(S, ys.sum())), o["sum_pit"].append(pit(S, ys.sum()))
                players(o, P, ys, f.mean[a_, h] * p[:11])
            # minutes vary: the same team forecasts, other shares
            q = np.sort(minutes_shares(sd), 0)
            bins = [b.mean(0) for b in np.array_split(q[:, :11], 5)]
            g3 = phi_played.gauss(3)
            own = np.zeros((11, dist.SIZE, SIZE_Y))
            own[:, :top] = np.stack([sum(w / 5 * dist.part_given_total(b[k], x, top, SIZE_Y) for b in bins for w, x in zip(g3.w, g3.x)) for k in range(11)])
            for n in ("A1", "C5.0"):
                players(out[f"{n} minutes"], team[n].pmf[a_, h] @ own, ys, team[n].mean[a_, h] * q[:, :11].mean(0))
    return r.week, now, {n: {k: v if isinstance(v, dict) else np.array(v) for k, v in o.items()} for n, o in out.items()}


def players(o, P, ys, mean):
    o["p_mean"].append(mean), o["p_crps"].append(crps(P, ys)), o["p_ll"].append(-np.log(np.maximum(P[np.arange(11), ys], 1e-300)))
    c = np.cumsum(P, 1)
    for m in (1, 2, 3):
        q = np.clip(1 - c[:, m - 1], 1e-12, 1 - 1e-12)
        o[f"p_ll{m}"].append(-np.where(ys >= m, np.log(q), np.log1p(-q)))
    o["p_y"].append(ys)


def score_old(t, r, s, team, name):
    """C4-P2 and C4-P3: starters are independent; their team model is C4 (T1's margin)."""
    at = {}
    for n, i in enumerate(r["i"]):
        at.setdefault((int(t.match[i]), int(t.team[i])), []).append(n)
    ks, o = np.arange(SIZE_Y), defaultdict(list)
    for j in team["now"]:
        for h in (0, 1):
            ix = np.array(at[int(s.match[j]), int(s.g.team[j, h])])
            P = np.exp(np.stack([md.log_pmf(np.full(11, float(k)), r["mean"][ix], r["disp"][ix], r["nodes"][ix]) for k in ks], 1))
            ys = t.y[r["i"][ix]].astype(int)
            players(o, P, ys, r["mean"][ix])
            o["joint"].append(np.log(P[np.arange(11), ys]).sum())
            S = np.ones(1)
            for q in P:
                S = np.convolve(S, q)[:dist.SIZE]
            o["sum_crps"].append(crps(S, ys.sum())), o["sum_pit"].append(pit(S, ys.sum()))
    return {k: np.array(v) for k, v in o.items()}


def played_loglik(t, s, sides):
    """match x side x PHI for shares after the minutes really played; used for later weeks only."""
    part = {(int(t.match[i]), int(t.team[i]), int(t.player[i])): t.part[i] for i in np.flatnonzero(t.start)}
    out = np.zeros((len(s.match), 2, len(jm.PHI)))
    for j, m in enumerate(s.match):
        for h in (0, 1):
            sd = sides[int(m), int(s.g.team[j, h])]
            if sd.p is not None:
                x = minutes_shares(sd, np.array([part[int(m), sd.team, int(k)] for k in sd.players]))[0]
                Y = np.append(sd.y, sd.T - sd.y.sum()).astype(float)
                out[j, h] = [dist.dirmult(Y, x, f) for f in jm.PHI]
    return out


def _kept(f: Path, make):
    """The result in f, or a new one written there in one step: an interrupted run goes on where it stopped."""
    if not f.exists():
        x = make()
        f.with_suffix(".tmp").write_bytes(pickle.dumps(x))
        os.replace(f.with_suffix(".tmp"), f)
    return pickle.loads(f.read_bytes())


def _walk(a):
    s, name, work = a
    return name, _kept(work / f"walk-{name.replace(':', '_').replace(' ', '_')}.pkl", lambda: wk.walk(s, c4=name == "C5.0", e_prior=C5[name][0], rho_prior=C5[name][1]))


def _scored(a):
    job, work = a
    return _kept(work / f"week-{job[0].week}.pkl", lambda: score_week(job))


def compute(argv, workers=4):
    work = Path(argv[2])
    t, sides, s, old, primary = load(argv)
    with ProcessPoolExecutor(workers) as ex:
        W = dict(ex.map(_walk, [(s, n, work) for n in C5]))
    ll, lp = synth.phi_loglik(s), played_loglik(t, s, sides)
    jobs, phis = [], {}
    for k, r in enumerate(W["C5.0"]):
        if r.scored:
            phi = jm.phi_posterior(ll[r.train].sum((0, 1)))
            pl = jm.phi_posterior(lp[r.train].sum((0, 1)))
            phis[r.week] = float(phi.mean), float(pl.mean)
            jobs.append((r, s, [[sides[int(s.match[j]), int(s.g.team[j, h])] for h in (0, 1)] for j in r.now], phi.gauss(), pl, {n: w[k].c5 for n, w in W.items()}))
    with ProcessPoolExecutor(workers) as ex:
        got = list(ex.map(_scored, [(j, work) for j in jobs]))
    now = np.concatenate([x[1] for x in got])
    res = {n: {k: np.concatenate([x[2][n][k] for x in got]) for k in got[0][2][n] if k != "info"} for n in got[0][2]}
    info = {n: {x[0]: x[2][n].get("info", {}) for x in got} for n in got[0][2]}
    for n in OLD:
        res[n] = score_old(t, old[n], s, {"now": now}, n)
        res[n].update({k: res["T1"][k] for k in ("mean", "crps", "ll", "pit")})
    return s, W, res, info, phis, now, primary


# ---------------------------------------------------------------- report
def inside(p, level):
    """Chance that a randomized PIT falls into the central interval, averaged over its randomness."""
    lo, hi = p[..., 0], p[..., 1]
    a, b = (1 - level) / 2, (1 + level) / 2
    return np.clip(np.minimum(hi, b) - np.maximum(lo, a), 0, None) / np.maximum(hi - lo, 1e-300)


def fifths(m, y):
    o = np.argsort(m, kind="stable")
    return [{"expected": float(m[b].mean()), "actual": float(y[b].mean()), "ratio": float(y[b].mean() / m[b].mean())} for b in np.array_split(o, 5)]


def summary(o, y, keep):
    """keep: rows of matches"""
    two = np.repeat(keep, 2)
    out = {"player_crps": o["p_crps"][two].mean(), "player_log_loss": o["p_ll"][two].mean(), **{f"over_{m - .5}": o[f"p_ll{m}"][two].mean() for m in (1, 2, 3)},
           "fifths": fifths(o["p_mean"][two].ravel(), o["p_y"][two].ravel())}
    if "crps" in o:
        out.update(team_crps=o["crps"][keep].mean(), team_log_score=o["ll"][keep].mean(), team_bias=(o["mean"] - y)[keep].mean(), joint=o["joint"][two].mean(), starters_crps=o["sum_crps"][two].mean(),
                   team_80=inside(o["pit"][keep], .8).mean(), team_95=inside(o["pit"][keep], .95).mean(), starters_80=inside(o["sum_pit"][two], .8).mean())
    if "pair" in o:
        out["pair"] = o["pair"][keep].mean()
        out["parts_per_match"] = {"L_M": o["ll"][keep].sum(1).mean(), "L_D": (o["pair"] - o["ll"].sum(1))[keep].mean()}
    return json.loads(json.dumps(out, default=float))


def compare(a, b, week, keep):
    """a minus b with weeks as the unit; CRPS in percent of b, log scores in nats (positive: a better)."""
    two, w = np.repeat(keep, 2), week[keep]
    w2 = np.repeat(w, 2)
    out = {"player_crps_pct": ev.by_week((a["p_crps"] - b["p_crps"])[two].mean(1), w2, b["p_crps"][two].mean())}
    if "crps" in a and "crps" in b:
        out["team_crps_pct"] = ev.by_week((a["crps"] - b["crps"])[keep].mean(1), w, b["crps"][keep].mean())
        out["joint_per_side"] = ev.by_week((a["joint"] - b["joint"])[two], w2)
        out["starters_crps_pct"] = ev.by_week((a["sum_crps"] - b["sum_crps"])[two], w2, b["sum_crps"][two].mean())
    if "pair" in a and "pair" in b:
        out["pair_per_match"] = ev.by_week((a["pair"] - b["pair"])[keep], w)
        out["L_M"] = ev.by_week((a["ll"] - b["ll"])[keep].sum(1), w)
        out["L_D"] = ev.by_week((a["pair"] - a["ll"].sum(1) - b["pair"] + b["ll"].sum(1))[keep], w)
    return out


PAIRS = [("X1", "T0"), ("T1", "X1"), ("A1", "T1"), ("T2", "A1"), ("A1", "X4"), ("T3", "X4"), ("X2", "A1"), ("X3", "X2"), ("C5.0", "X3"), ("C5.0", "A1"), ("A1 minutes", "A1"), ("C5.0 minutes", "C5.0")]


def calibration(x):
    return {"team_80": .75 <= x["team_80"] <= .85, "starters_80": .75 <= x["starters_80"] <= .85, "team_95": .92 <= x["team_95"] <= .98, "team_bias": abs(x["team_bias"]) <= .4, "players": all(abs(f["ratio"] - 1) <= .1 for f in x["fifths"])}


def report(s, W, res, info, phis, now, primary):
    y, week = s.g.y[now], s.week[now]
    masks = {"primary": np.isin(s.match[now], list(primary)), "secondary": np.ones(len(now), bool)}
    out = {"label": "class R, exploratory", "matches": {k: int(m.sum()) for k, m in masks.items()}, "weeks": {k: len(set(week[m])) for k, m in masks.items()}, "phi": phis, "weekly": info,
           "c5_member": {n: {r.week: r.c5_key for r in w if r.scored} for n, w in W.items()}, "c4": {r.week: [r.c4_key, r.alpha, r.rho_c] for r in W["C5.0"] if r.scored}}
    for k, m in masks.items():
        out[k] = {"scores": {n: summary(o, y, m) for n, o in res.items()}, "versus_C4-P3": {n: compare(o, res["C4-P3"], week, m) for n, o in res.items() if n not in ("C4-P3", "A1 minutes", "C5.0 minutes")},
                  "components": {f"{a} - {b}": compare(res[a], res[b], week, m) for a, b in PAIRS}}
    gates = {}
    for n in [*C5, "A1", "T0", "T1", "T2", "T3", "X1", "X2", "X3", "X4"]:
        v, x = out["primary"]["versus_C4-P3"][n], out["primary"]["scores"][n]
        cal = calibration(x)
        gates[n] = {"G2": v["team_crps_pct"]["value"] <= 1, "G3": v["player_crps_pct"]["value"] <= .5, "G4_joint": v["joint_per_side"]["value"] >= 0, "calibration": cal, "G4": v["joint_per_side"]["value"] >= 0 and all(cal.values())}
    out["gates"] = gates
    out["numerical"] = {n: {"pmf_sum": float(abs(o["mass"] - 1).max()), "sum_of_means": float(abs(o["sum_gap"]).max())} for n, o in res.items() if "mass" in o}
    return out


if __name__ == "__main__":
    r = report(*compute(sys.argv[1:]))
    r["sha256"] = {"code": {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(HERE.glob("*.py"))}, "protocol": hashlib.sha256((HERE / "protocol.json").read_bytes()).hexdigest()}
    Path(sys.argv[4]).write_text(json.dumps(r, indent=1, default=float) + "\n", encoding="utf-8", newline="\n")