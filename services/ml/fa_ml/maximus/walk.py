"""Walk-forward for MAXIMUS: every week is forecast from the weeks before it, then learned. Also tuning, baselines and scores."""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
from scipy.optimize import minimize

from fa_ml.kairos.engine import total

from .engine import DEFAULTS, League, Style, joint, log_count, log_joint, KMAX

CURRENT = "2026/2027"
HISTORY_UNTIL = pd.Timestamp("2024-09-17")        # first five weeks of the first season: history only
LINES = np.arange(9.5, 60)
STYLE = ("comp", "tempo", "aerials", "long", "cross", "flank", "wideprog")


@dataclass
class Batch:
    league: int
    season: str
    week: pd.Timestamp
    idx: np.ndarray
    home: list
    away: list
    y: np.ndarray              # home, away, home, away, ...
    managers: list
    weeks: float               # since the league's previous batch in the same season


def matches(rows: pd.DataFrame) -> pd.DataFrame:
    if rows[["h_y", "a_y"]].isna().any().any():
        raise ValueError("unknown throw-ins: a missing value is never read as 0")
    m = rows.copy()
    m["k"] = pd.to_datetime(m.kickoff, utc=True)
    day = m.k.dt.tz_convert(None).dt.normalize()
    m["week"] = day - pd.to_timedelta((day.dt.dayofweek - 1) % 7, unit="D")      # Tuesday to Monday, UTC
    m["yh"], m["ya"] = m.h_y.astype(int), m.a_y.astype(int)
    return m.sort_values(["k", "match_id"], ignore_index=True)


def batches(m: pd.DataFrame) -> list[Batch]:
    out, last = [], {}
    for (w, c, s), g in m.groupby(["week", "competition", "season"], sort=True):
        prev = last.get((c, s))
        out.append(Batch(int(c), s, w, g.index.to_numpy(), g.home.tolist(), g.away.tolist(), g[["yh", "ya"]].to_numpy(float).ravel(),
                         [x for q in zip(g.h_manager, g.a_manager) for x in q], (w - prev).days / 7 if prev is not None else 0.0))
        last[(c, s)] = w
    return out


def tuning(m: pd.DataFrame) -> np.ndarray:
    return ((m.season < CURRENT) & (m.week >= HISTORY_UNTIL)).to_numpy()


def values(m: pd.DataFrame, names) -> np.ndarray:
    """(n, 2, f): what each side did in the match itself. Only ever used for later matches."""
    return np.stack([m[[f"{p}_{x}" for x in names]].to_numpy(float) for p in "ha"], axis=1).reshape(len(m), 2, len(names))


def scale(m: pd.DataFrame, names) -> tuple[np.ndarray, np.ndarray]:
    v = values(m, names)[(m.season < CURRENT).to_numpy()].reshape(-1, len(names))
    return v.mean(0), v.std(0)


def styles(m, bs, names, base, sd, until=None) -> tuple[np.ndarray, dict]:
    """(n, 2, f): style of the home and of the away team before each match; and the standing of every league afterwards."""
    v, z, lg = values(m, names), np.full((len(m), 2, len(names)), np.nan), {}
    for b in bs:
        if until is not None and b.season >= until:
            continue
        s = lg.setdefault(b.league, Style(base, sd))
        s.start_season(b.season)
        for i, h, a in zip(b.idx, b.home, b.away):
            z[i] = s.of(h), s.of(a)
        for i, h, a in zip(b.idx, b.home, b.away):
            s.learn(h, v[i, 0]); s.learn(a, v[i, 1])
    return z, lg


def offset(z: np.ndarray, own, opp) -> np.ndarray:
    """(n, 2): part of the log means that comes from style."""
    return z @ np.asarray(own) + z[:, ::-1] @ np.asarray(opp)


def run(bs, n: int, p: dict, off: np.ndarray | None = None, until: str | None = None):
    """Forecast then learn, week by week. Leagues do not know of each other."""
    p = {**DEFAULTS, **p}
    eta, V, leagues = np.full((n, 2), np.nan), np.full((n, 2, 2), np.nan), {}
    for b in bs:
        if until is not None and b.season >= until:
            continue
        g = leagues.setdefault(b.league, League(p))
        if g.season != b.season:
            g.start_season(b.season)
        elif b.weeks:
            g.drift(b.weeks)
        clubs = [x for q in zip(b.home, b.away) for x in q]
        for t in clubs:
            g.add(t)
        o = 0.0 if off is None else off[b.idx].ravel()
        eta[b.idx], V[b.idx] = g.predict(b.home, b.away, o)
        for t, name in zip(clubs, b.managers):
            g.see_manager(t, name, {})
        g.update(b.home, b.away, b.y, o)
    return eta, V, leagues


# ---------------------------------------------------------------- tuning
_pos = (np.log, np.exp)
_unit = (lambda x: np.log(x / (1 - x)), lambda z: 1 / (1 + np.exp(-z)))
_real = (float, float)
# transform to the real line, back, and a weak prior (centre, width) on that scale
SPACE = {"sd_att": (*_pos, np.log(.08), .7), "sd_def": (*_pos, np.log(.12), .7), "carry_att": (*_unit, 0., 1.2), "carry_def": (*_unit, 0., 1.2),
         "drift": (*_pos, np.log(.01), .8), "level": (*_real, 2.87, .1), "sd_level": (*_pos, np.log(.08), .5), "home": (*_real, .05, .04),
         "new_att": (*_real, 0., .05), "new_def": (*_real, 0., .1), "size": (*_pos, np.log(25.), .7), "latent_cov": (*_pos, np.log(.004), 1.),
         "mgr_keep_att": (*_unit, 1.5, 1.5), "mgr_keep_def": (*_unit, 1.5, 1.5)}
CORE = ["sd_att", "sd_def", "carry_att", "carry_def", "drift", "level", "sd_level", "home", "new_att", "new_def", "size", "latent_cov"]
BETA_WIDTH = .05


def tune(bs, m, names, fixed: dict, use: np.ndarray, start: dict | None = None, z: np.ndarray | None = None, beta0=None):
    """Settings (and style coefficients, own team first, then opponent) with the lowest joint NLL of the forecasts in `use`, plus the weak prior."""
    start, f = {**DEFAULTS, **{k: SPACE[k][1](SPACE[k][2]) for k in names}, **(start or {})}, 0 if z is None else z.shape[2]
    yh, ya = m.yh.to_numpy(float), m.ya.to_numpy(float)
    x0 = np.r_[[SPACE[k][0](start[k]) for k in names], np.zeros(2 * f) if beta0 is None else beta0]
    centre = np.r_[[SPACE[k][2] for k in names], np.zeros(2 * f)]
    width = np.r_[[SPACE[k][3] for k in names], np.full(2 * f, BETA_WIDTH)]

    def unpack(x):
        return {**fixed, **{k: float(SPACE[k][1](v)) for k, v in zip(names, x)}}, x[len(names):]

    def cost(u):                               # in units of the prior, so that every setting has a similar scale
        p, b = unpack(centre + width * u)
        eta, V, _ = run(bs, len(m), p, offset(z, b[:f], b[f:]) if f else None, CURRENT)
        v = -log_joint(eta[use], V[use], {**DEFAULTS, **p}["size"], yh[use], ya[use]).sum() + .5 * (u ** 2).sum()
        return v if np.isfinite(v) else 1e9
    r = minimize(cost, (x0 - centre) / width, method="L-BFGS-B", options={"maxiter": 40, "eps": 1e-3, "ftol": 1e-7})
    return (*unpack(centre + width * r.x), r)


# ---------------------------------------------------------------- baselines
def baseline(m: pd.DataFrame, bs, kind: str, k_team: float = 10., k_level: float = 10.) -> np.ndarray:
    """(n, 2) means. league: average of the league and season at home and away; team: the team's own average at any venue, shrunk to it."""
    mu, hist, last = np.empty((len(m), 2)), {}, {}
    y = m[["yh", "ya"]].to_numpy(float)
    for b in bs:
        a = hist.setdefault((b.league, b.season), {"s": np.zeros(2), "n": 0, "t": {}, "base": last.get(b.league, np.array([18.3, 17.3]))})
        lv = (a["s"] + k_level * a["base"]) / (a["n"] + k_level)
        for i, pair in zip(b.idx, zip(b.home, b.away)):
            for j, t in enumerate(pair):
                s, n = a["t"].get(t, (0., 0))
                mu[i, j] = lv[j] * ((s / lv.mean() + k_team) / (n + k_team) if kind == "team" else 1)
        for i, pair in zip(b.idx, zip(b.home, b.away)):
            a["s"] = a["s"] + y[i]; a["n"] += 1
            for j, t in enumerate(pair):
                s, n = a["t"].get(t, (0., 0)); a["t"][t] = (s + y[i, j], n + 1)
        last[b.league] = a["s"] / a["n"]
    return mu


def independent(mu: np.ndarray, size: float) -> np.ndarray:
    """Joint table of two independent Negative Binomial counts."""
    k = np.arange(KMAX + 1)
    ph, pa = (np.exp(log_count(k[None], mu[:, [j]], size)) for j in (0, 1))
    t = ph[:, :, None] * pa[:, None, :]
    return t / t.sum((1, 2), keepdims=True)


# ---------------------------------------------------------------- scores
def scores(t: np.ndarray, yh: np.ndarray, ya: np.ndarray) -> pd.DataFrame:
    n = np.arange(len(t))
    out = {"joint_nll": -np.log(np.maximum(t[n, yh, ya], 1e-12))}
    for name, pmf, y in (("home", t.sum(2), yh), ("away", t.sum(1), ya), ("total", total(t), yh + ya)):
        k = np.arange(pmf.shape[1]); cdf = pmf.cumsum(1); mean = pmf @ k
        out[f"{name}_nll"] = -np.log(np.maximum(pmf[n, y], 1e-12))
        out[f"{name}_crps"] = ((cdf - (k >= y[:, None])) ** 2).sum(1)
        out[f"{name}_mean"], out[f"{name}_err"] = mean, mean - y
        out[f"{name}_lo"], out[f"{name}_hi"] = np.where(y > 0, cdf[n, np.maximum(y - 1, 0)], 0.), cdf[n, y]
        for lev in (50, 80, 95):
            q = (1 - lev / 100) / 2
            a, b = (cdf < q - 1e-12).sum(1), (cdf < 1 - q - 1e-12).sum(1)
            out[f"{name}_in{lev}"] = ((a <= y) & (y <= b)).astype(float)
            out[f"{name}_pr{lev}"] = cdf[n, b] - np.where(a > 0, cdf[n, np.maximum(a - 1, 0)], 0.)
    return pd.DataFrame(out)


def compare(a, b, cluster, draws=5000, seed=1) -> dict:
    """Mean of a - b per match (negative = a better) with a bootstrap of whole league-weeks."""
    d = np.asarray(a) - np.asarray(b)
    _, c = np.unique(cluster, return_inverse=True)
    s, n = np.bincount(c, d), np.bincount(c)
    pick = np.random.default_rng(seed).integers(0, len(n), (draws, len(n)))
    x = s[pick].sum(1) / n[pick].sum(1)
    return {"diff": float(d.mean()), "lo90": float(np.quantile(x, .05)), "hi90": float(np.quantile(x, .95)), "p_better": float((x < 0).mean()), "n": len(d)}
