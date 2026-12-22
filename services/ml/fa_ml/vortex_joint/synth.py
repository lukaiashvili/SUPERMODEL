"""Synthetic seasons on the real calendar (specification 8.2). Line-ups, R and p are the real ones; shots are simulated.

(a) recovery: 100 seasons from C5.0, fitted with the true tau. (b) false wins: 400 other seasons from A1; C4 and C5.0 are refitted week
by week on each and A1 and C5.0 are compared by the joint log score of the starters with the sign flip over weeks.
"""
from __future__ import annotations

import math
from dataclasses import replace

import numpy as np
from scipy import special, stats

from . import dist
from . import model as jm
from . import walk as wk

SEED = 20261222
TRUE = {"sigma": .247, "rho": -.55, "phi": 87.0, "b0": 2.5, "h0": .15}
A1 = {"alpha": .063, "rho_c": -.25, "phi": 87.0, "key": "30/200", "b0": 2.5, "h0": .15}
E_FIXED = .25


def rng(part, i):
    return np.random.default_rng(np.random.SeedSequence([SEED, part, i]))


def effects(r, m: jm.Team, b0, h0):
    b = r.normal(0, 1 / np.sqrt(m.P))
    b[0], b[1] = b0, h0
    return b


def shares(r, s: wk.Season, T, phi):
    """Splits T among the eleven and the substitutes."""
    y = np.zeros_like(s.y)
    for i, j in zip(*np.nonzero(~np.isnan(s.p[..., 0]))):
        y[i, j] = r.multinomial(T[i, j], r.dirichlet(phi * s.p[i, j]))[:11]
    return y


def season_c5(s, i, key="10/200"):
    r, all_ = rng(1, i), np.arange(len(s.match))
    m = wk._model(s.g, all_, all_, key)
    b, e = effects(r, m, TRUE["b0"], TRUE["h0"]), float(r.beta(2, 2))
    c, v = m.columns(s.g)
    z = r.normal(size=(len(all_), 2))
    z[:, 1] = TRUE["rho"] * z[:, 0] + math.sqrt(1 - TRUE["rho"] ** 2) * z[:, 1]
    mu = np.exp((b[c] * v).sum(2) + e * s.g.x)
    T = r.poisson(mu * np.exp(TRUE["sigma"] * z - TRUE["sigma"] ** 2 / 2))
    return replace(s, g=replace(s.g, y=T), y=shares(r, s, T, TRUE["phi"])), m, b, e


def season_a1(s, i):
    r, all_ = rng(2, i), np.arange(len(s.match))
    m = wk._model(s.g, all_, all_, A1["key"])
    b = effects(r, m, A1["b0"], A1["h0"])
    c, v = m.columns(s.g)
    mu = np.exp((b[c] * v).sum(2) + E_FIXED * s.g.x)
    z = r.normal(size=(len(all_), 2))
    z[:, 1] = A1["rho_c"] * z[:, 0] + math.sqrt(1 - A1["rho_c"] ** 2) * z[:, 1]
    a = A1["alpha"]
    T = stats.nbinom.ppf(special.ndtr(z), 1 / a, 1 / (1 + a * mu)).astype(int)
    return replace(s, g=replace(s.g, y=T), y=shares(r, s, T, A1["phi"]))


def phi_loglik(s):
    """match x side x PHI"""
    Y = np.concatenate([s.y, (s.g.y - s.y.sum(2))[..., None]], 2).astype(float)
    ok = ~np.isnan(s.p[..., 0])
    out = np.zeros((*ok.shape, len(jm.PHI)))
    out[ok] = np.stack([dist.dirmult(Y[ok], s.p[ok], f) for f in jm.PHI], 1)
    return out


def recovery(s0, i):
    s, m, b, e = season_c5(s0, i)
    P = jm.fit_team(m, s.g)
    phi = jm.phi_posterior(phi_loglik(s).sum((0, 1)))
    lp, unb = np.log(phi.x), {"e": special.logit(P.e), "sigma": np.log(P.sigma), "rho": np.arctanh(P.rho)}
    back, true = {"e": special.expit, "sigma": np.exp, "rho": np.tanh}, {"e": e, "sigma": TRUE["sigma"], "rho": TRUE["rho"], "phi": TRUE["phi"]}
    iv = {k: P.interval(unb[k], back[k]) for k in unb}
    iv["phi"] = jm.Posterior.interval(phi, lp, np.exp)
    mean = {"e": float(P.w @ P.e), "sigma": float(P.w @ P.sigma), "rho": float(P.w @ P.rho), "phi": float(phi.mean)}
    c, v = m.columns(s.g)
    F = P.predict(s.g)
    lm = np.einsum("k,knj->nj", P.w, F.m)
    sd = np.sqrt(np.einsum("k,knj->nj", P.w, np.stack([F.V[..., 0, 0], F.V[..., 1, 1]], -1) + (F.m - lm) ** 2))
    hit = abs(lm - ((b[c] * v).sum(2) + e * s.g.x)) <= 1.6448536269514722 * sd
    return {"i": i, "true": true, "mean": mean, "interval": iv, "log_mu_coverage": float(hit.mean())}


def starters_weight(y, T_max, p, phi: jm.Grid):
    """g[r]: P(y_1..y_11, r shots of the substitutes | total = sum y + r), averaged over phi."""
    n = int(y.sum())
    r = np.arange(T_max - n)
    Y = np.concatenate([np.repeat(y[None].astype(float), len(r), 0), r[:, None]], 1)
    return n, sum(w * np.exp(dist.dirmult(Y, p, f)) for w, f in zip(phi.w, phi.x))


def flip(d, week):
    """Mean difference and two-sided sign-flip p over weeks."""
    ws = sorted(set(week))
    tot = np.array([d[week == w].sum() for w in ws])
    signs = 1 - 2 * ((np.arange(2 ** len(ws))[:, None] >> np.arange(len(ws))) & 1)
    return float(d.mean()), float((abs(signs @ tot) >= abs(tot.sum()) - 1e-12).mean())


def false_win(s0, i, primary):
    s = season_a1(s0, i)
    W = wk.walk(s)
    ll, k = phi_loglik(s), np.arange(dist.SIZE)
    d, wk_, pair, e = [], [], [], None
    for r in W:
        if not r.scored:
            continue
        keep = np.isin(s.match[r.now], primary)
        if not keep.any():
            continue
        now = r.now[keep]
        phi = jm.phi_posterior(ll[r.train].sum((0, 1))).gauss()
        F = r.c5.predict(s.g.take(now), keep)
        p5, mu = F.pmf(12), r.M[keep] * np.exp(E_FIXED * s.g.x[now])
        for a, j in enumerate(now):
            for h in (0, 1):
                n, g = starters_weight(s.y[j, h], dist.SIZE, s.p[j, h], phi)
                q = np.exp(dist.nb2(k, mu[a, h], r.alpha))
                d.append(math.log(p5[a, h, n:] @ g) - math.log(q[n:] @ g))
                wk_.append(r.week)
        pair += list(F.pair(s.g.y[now], 12) - dist.pair_copula(s.g.y[now, 0], s.g.y[now, 1], mu[:, 0], mu[:, 1], r.alpha, r.rho_c))
        e = r.c5.summary()
    v, p = flip(np.array(d), np.array(wk_))
    return {"i": i, "diff": v, "p": p, "false_win": bool(v > 0 and p <= .05), "loss": bool(v < 0 and p <= .05), "pair_diff": float(np.mean(pair)), "last": e, "sides": len(d), "keys": [r.c5_key for r in W]}