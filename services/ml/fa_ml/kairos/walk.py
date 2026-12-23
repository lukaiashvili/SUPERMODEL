"""Walk-forward: every week is forecast from the weeks before it, then learned. Also tuning, scores and the simple baselines."""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
from scipy.optimize import minimize

from .engine import DEFAULTS, KMAX, League, joint, log_joint, total

FINAL_FROM = pd.Timestamp("2026-11-03")
CURRENT = "2026/2027"
BURN_IN_UNTIL = pd.Timestamp("2024-09-17")        # first five weeks of the first season: history only


@dataclass
class Batch:
    league: int
    season: str
    week: pd.Timestamp
    idx: np.ndarray            # rows of the match table
    home: list
    away: list
    y: np.ndarray              # home, away, home, away, ...
    managers: list
    weeks: float               # since the league's previous batch in the same season


def matches(rows: pd.DataFrame) -> pd.DataFrame:
    """Two mirrored rows per match -> one row per match, in time order."""
    h, a = rows[rows.home == 1].set_index("match_id"), rows[rows.home == 0].set_index("match_id")
    if set(h.index) != set(a.index) or not (h.team == a.loc[h.index, "opp"]).all() or not (h.opp == a.loc[h.index, "team"]).all():
        raise ValueError("a match is not two mirrored rows")
    a = a.loc[h.index]
    if h.offsides.isna().any() or a.offsides.isna().any():
        raise ValueError("unknown offsides: a missing value is never read as 0")
    m = pd.DataFrame({"competition": h.competition, "season": h.season, "k": h.k, "week": h.week, "home": h.team, "away": a.team,
                      "yh": h.offsides.astype(int), "ya": a.offsides.astype(int), "mh": h.manager, "ma": a.manager})
    return m.reset_index().sort_values(["k", "match_id"], ignore_index=True)


def batches(m: pd.DataFrame) -> list[Batch]:
    out, last = [], {}
    for (w, c, s), g in m.groupby(["week", "competition", "season"], sort=True):
        prev = last.get((c, s))
        out.append(Batch(int(c), s, w, g.index.to_numpy(), g.home.tolist(), g.away.tolist(), g[["yh", "ya"]].to_numpy(float).ravel(),
                         list(zip(g.mh.where(g.mh.notna(), None), g.ma.where(g.ma.notna(), None))), (w - prev).days / 7 if prev is not None else 0.0))
        last[(c, s)] = w
    return out


def block(m: pd.DataFrame) -> np.ndarray:
    """T tuning, V selection, F final, H history only."""
    return np.where(m.season == CURRENT, np.where(m.week >= FINAL_FROM, "F", "V"), np.where(m.week < BURN_IN_UNTIL, "H", "T"))


def run(bs: list[Batch], n: int, p: dict, offset: np.ndarray | None = None, until: pd.Timestamp | None = None, fresh: bool = False):
    """Forecast then learn, week by week. offset (n, 2): feature part of the log means, already built from earlier matches only.
    fresh: forget everything at a season start (the baseline without history)."""
    p = {**DEFAULTS, **p}
    eta, V = np.full((n, 2), np.nan), np.full((n, 2, 2), np.nan)
    leagues: dict[int, League] = {}
    bench: dict[str, tuple[float, float]] = {}         # manager -> what his last club showed under him
    for b in bs:
        if until is not None and b.week >= until:
            break
        g = leagues.get(b.league)
        if g is None or (fresh and g.season != b.season):
            g = leagues[b.league] = League(p)
        if g.season != b.season:
            g.start_season(b.season)
        elif b.weeks:
            g.drift(b.weeks)
        for t in b.home + b.away:
            g.add(t)
        off = 0.0 if offset is None else offset[b.idx].ravel()
        eta[b.idx], V[b.idx] = g.predict(b.home, b.away, off)
        for t, name in zip([x for q in zip(b.home, b.away) for x in q], [x for q in b.managers for x in q]):
            g.see_manager(t, name, bench)
        g.update(b.home, b.away, b.y, off)
        if p["mgr_move"]:
            for t, name in zip([x for q in zip(b.home, b.away) for x in q], [x for q in b.managers for x in q]):
                if name is not None:
                    bench[name] = (g.m[g.clubs[t]], g.m[g.clubs[t] + 1])
    return eta, V, leagues


# ---------------------------------------------------------------- tuning
# name -> (transform to the real line, back, prior centre and width on that scale: weak, keeps a poorly informed value reasonable)
_pos = (np.log, np.exp)
_unit = (lambda x: np.log(x / (1 - x)), lambda z: 1 / (1 + np.exp(-z)))
_real = (float, float)
SPACE = {
    "sd_att": (*_pos, np.log(.25), .7), "sd_def": (*_pos, np.log(.2), .7), "carry_att": (*_unit, .4, 1.2), "carry_def": (*_unit, .4, 1.2),
    "drift": (*_pos, np.log(.02), .8), "level": (*_real, .5, .2), "sd_level": (*_pos, np.log(.15), .5), "home": (*_real, .08, .08),
    "new_att": (*_real, 0., .15), "new_def": (*_real, 0., .15), "size": (*_pos, np.log(12.), 1.), "latent": (*_pos, np.log(.25), .7),
    "latent_cov": (*_real, 0., .1), "mgr_keep_att": (*_unit, .8, 1.5), "mgr_keep_def": (*_unit, .8, 1.5), "mgr_move": (*_real, 0., .3), "interaction": (*_real, 0., 1.),
}


def tune(bs, m, names: list[str], fixed: dict, use: np.ndarray, start: dict | None = None, feats: np.ndarray | None = None, until=None, fresh=False):
    """Values of `names` with the lowest sum of joint NLL of the forecasts in `use`, plus a weak prior. feats (n, 2, f): coefficients are tuned too."""
    n, f = len(m), 0 if feats is None else feats.shape[2]
    yh, ya = m.yh.to_numpy(float), m.ya.to_numpy(float)
    x0 = np.array([SPACE[k][0]((start or {}).get(k, SPACE[k][1](SPACE[k][2]))) for k in names] + [(start or {}).get("beta", np.zeros(f))[i] if f else 0 for i in range(f)])
    centre = np.array([SPACE[k][2] for k in names] + [0.] * f)
    width = np.array([SPACE[k][3] for k in names] + [.1] * f)

    def unpack(z):
        return {**fixed, **{k: float(SPACE[k][1](v)) for k, v in zip(names, z)}}, z[len(names):]

    def cost(z):
        p, beta = unpack(z)
        eta, V, _ = run(bs, n, p, None if not f else feats @ beta, until, fresh)
        ll = log_joint(eta[use], V[use], {**DEFAULTS, **p}["size"], yh[use], ya[use])
        v = -ll.sum() + .5 * (((z - centre) / width) ** 2).sum()
        return v if np.isfinite(v) else 1e9
    r = minimize(cost, x0, method="L-BFGS-B", options={"maxiter": 60, "eps": 1e-3, "ftol": 1e-7})
    p, beta = unpack(r.x)
    return p, beta, r


# ---------------------------------------------------------------- scores
def scores(eta, V, size, yh, ya) -> pd.DataFrame:
    """Per match: joint NLL and, for home, away and total, CRPS, NLL, mean, error, Brier of every line, PIT bounds, interval hits."""
    t = joint(eta, V, size)
    return table_scores(t, yh, ya)


def table_scores(t, yh, ya) -> pd.DataFrame:
    n = np.arange(len(t))
    out = {"joint": -np.log(np.maximum(t[n, np.minimum(yh, KMAX), np.minimum(ya, KMAX)], 1e-12))}
    for name, pmf, y in (("home", t.sum(2), yh), ("away", t.sum(1), ya), ("total", total(t), yh + ya)):
        k = np.arange(pmf.shape[1]); cdf = pmf.cumsum(1)
        out[f"{name}_crps"] = ((cdf - (k >= y[:, None])) ** 2).sum(1)
        out[f"{name}_nll"] = -np.log(np.maximum(pmf[n, y], 1e-12))
        out[f"{name}_mean"] = pmf @ k
        out[f"{name}_err"] = pmf @ k - y
        for line in (.5, 1.5, 2.5, 3.5, 4.5):
            over = 1 - cdf[:, int(line)]
            out[f"{name}_over{line}"] = over
            out[f"{name}_brier{line}"] = (over - (y > line)) ** 2
        out[f"{name}_lo"] = np.where(y > 0, cdf[n, np.maximum(y - 1, 0)], 0.)
        out[f"{name}_hi"] = cdf[n, y]
        for lev in (.5, .8, .95):
            a = (cdf < (1 - lev) / 2 - 1e-12).sum(1); b = (cdf < 1 - (1 - lev) / 2 - 1e-12).sum(1)
            out[f"{name}_in{int(lev*100)}"] = ((a <= y) & (y <= b)).astype(float)
            out[f"{name}_pr{int(lev*100)}"] = cdf[n, b] - np.where(a > 0, cdf[n, np.maximum(a - 1, 0)], 0.)
    return pd.DataFrame(out)


def compare(a: np.ndarray, b: np.ndarray, cluster: np.ndarray, draws=5000, seed=1) -> dict:
    """Mean of a - b per match (negative = a better) with a bootstrap of whole league-weeks."""
    d = a - b
    _, c = np.unique(cluster, return_inverse=True)
    s, n = np.bincount(c, d), np.bincount(c)
    pick = np.random.default_rng(seed).integers(0, len(n), (draws, len(n)))
    x = s[pick].sum(1) / n[pick].sum(1)
    return {"diff": float(d.mean()), "pct": float(100 * d.mean() / b.mean()), "lo": float(np.quantile(x, .025)), "hi": float(np.quantile(x, .975)),
            "upper95": float(np.quantile(x, .95)), "p_better": float((x < 0).mean()), "n": len(d)}


# ---------------------------------------------------------------- simple baselines (B0-B2; B3 is the engine without history)
def baseline(m: pd.DataFrame, kind: str, k_level: float, k_team: float, size: float) -> np.ndarray:
    """Joint tables. league: league-season average; venue: the same for home and away; team: shrunk average of the team at any venue."""
    from .engine import log_count
    mu = np.empty((len(m), 2))
    hist: dict = {}; everything = [0., 0., 0]
    for (w, c, s), g in sorted(m.groupby(["week", "competition", "season"]), key=lambda x: x[0]):
        a = hist.setdefault((c, s), {"h": 0., "a": 0., "n": 0, "team": {}})
        base = np.array(everything[:2]) / everything[2] if everything[2] else np.array([1.7, 1.55])
        lv = (np.array([a["h"], a["a"]]) + k_level * base) / (a["n"] + k_level)
        for i, r in zip(g.index, g.itertuples()):
            for j, t in enumerate((r.home, r.away)):
                x = lv.mean() if kind == "league" else lv[j]
                if kind == "team":
                    q = a["team"].get(t, (0., 0))
                    x *= (q[0] / lv.mean() + k_team) / (q[1] + k_team)
                mu[i, j] = x
        for r in g.itertuples():
            a["h"] += r.yh; a["a"] += r.ya; a["n"] += 1
            everything = [everything[0] + r.yh, everything[1] + r.ya, everything[2] + 1]
            for t, y in ((r.home, r.yh), (r.away, r.ya)):
                q = a["team"].get(t, (0., 0)); a["team"][t] = (q[0] + y, q[1] + 1)
    k = np.arange(KMAX + 1)
    ph, pa = (np.exp(log_count(k[None], mu[:, [j]], size)) for j in (0, 1))
    t = ph[:, :, None] * pa[:, None, :]
    return t / t.sum((1, 2), keepdims=True)
