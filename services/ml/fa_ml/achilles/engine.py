"""ACHILLES: throw-ins of both teams and the match, with the likely course of the match (the reference for packages/analytics/src/achilles.ts).

A team that is behind takes more throw-ins per minute than at level score, a team that is ahead fewer. Two states of the class League per league:

    goals       attack and defence on goals (Poisson)
    throw-ins   as in MAXIMUS, but at level score: a result is learned with the effect of its real score path taken out (`offset`)

Forecast: the goal rates give the exact distribution of (steps behind, steps ahead) of the home side; every course has its own two means of
throw-ins; the joint table is the mixture over all courses and over the uncertainty of both states. Nothing is drawn at random.
"""
from __future__ import annotations

import numpy as np

from fa_ml.kairos.engine import League, log_count, nodes
from fa_ml.maximus.engine import DEFAULTS as _MAXIMUS, KMAX

STEPS, DIFF, JUMP = 15, 8, 3          # equal steps of throw-in intensity; goal difference and goals of one side in a step are cut here
BIN, LAST = 300, (468, 648)           # seconds; the last segment of a half includes its stoppage time (average of the tuning seasons)
DEFAULTS = dict(_MAXIMUS)
GOALS = {**_MAXIMUS, "sd_att": .25, "sd_def": .25, "carry_att": .7, "carry_def": .7, "drift": .01, "level": .2, "sd_level": .1, "carry_level": .5,
         "home": .2, "sd_home": .05, "new_att": -.15, "new_def": .15, "size": 1e6, "latent_cov": 0.0}
GX3, GW3 = np.array([-np.sqrt(3), 0, np.sqrt(3)]), np.array([1, 4, 1]) / 6
_B, _A = np.meshgrid(np.arange(STEPS + 1), np.arange(STEPS + 1), indexing="ij")
KEEP = (_B + _A) <= STEPS
BEHIND, AHEAD = _B[KEEP], _A[KEEP]    # the courses, seen from the home side


def clock(profile) -> np.ndarray:
    """Share of the throw-in intensity of a match that has passed at the borders of its 18 segments. profile: rate per second of each segment."""
    sec = np.array(([BIN] * 8 + [LAST[0]]) + ([BIN] * 8 + [LAST[1]]), float)
    return np.r_[0, np.cumsum(sec * np.asarray(profile, float))] / (sec * np.asarray(profile, float)).sum()


def passed(c: np.ndarray, period, t) -> np.ndarray:
    """Share of the match that has passed at second t of the match clock (the second half starts at 2700)."""
    second = (np.asarray(period) == 2).astype(int)
    s = np.asarray(t, float) - 2700 * second
    b = np.clip(s // BIN, 0, 8).astype(int)
    length = np.where(b == 8, np.array(LAST)[second], BIN)
    i = b + 9 * second
    return c[i] + (c[i + 1] - c[i]) * np.clip((s - BIN * b) / length, 0, 1)


def shares(at, home) -> tuple[float, float]:
    """Share of a finished match in which the home side was behind and ahead. at: moments of the goals (passed), home: 1 for a goal of the home side."""
    behind = ahead = last = 0.0
    d = 0
    for x, h in sorted(zip(at, home)):
        behind += (x - last) * (d < 0); ahead += (x - last) * (d > 0)
        d += 1 if h else -1; last = x
    return behind + (1 - last) * (d < 0), ahead + (1 - last) * (d > 0)


def multipliers(behind, ahead, b: float, a: float):
    """Throw-ins of (home, away) relative to a match that stays level, for shares seen from the home side."""
    return 1 + behind * (np.exp(b) - 1) + ahead * (np.exp(a) - 1), 1 + ahead * (np.exp(b) - 1) + behind * (np.exp(a) - 1)


def _jumps(l: np.ndarray, m: np.ndarray) -> np.ndarray:
    """(n, 2 JUMP + 1): distribution of the change of the goal difference when both sides score l and m goals on average."""
    f = np.array([1, 1, 2, 6.])
    k = np.arange(JUMP + 1)
    h, a = (np.exp(-x)[:, None] * x[:, None] ** k / f for x in (l, m))
    out = np.zeros((len(l), 2 * JUMP + 1))
    for i in k:
        for j in k:
            out[:, JUMP + i - j] += h[:, i] * a[:, j]
    return out / out.sum(1, keepdims=True)


def courses(lh: np.ndarray, la: np.ndarray, pace: np.ndarray) -> np.ndarray:
    """(n, len(BEHIND)): probability of every (steps behind, steps ahead) of the home side, for goal means lh and la. pace: share of the goals in each step."""
    n, D = len(lh), 2 * DIFF + 1
    p = np.zeros((n, D, STEPS + 1, STEPS + 1)); p[:, DIFF, 0, 0] = 1
    half = np.r_[0, pace, 0] / 2                                   # goals between the middles of two steps
    for s in range(STEPS):
        g = half[s] + half[s + 1]
        w, q = _jumps(lh * g, la * g), np.zeros_like(p)
        for j in range(-JUMP, JUMP + 1):
            for d in range(D):
                q[:, min(max(d + j, 0), D - 1)] += w[:, JUMP + j, None, None] * p[:, d]
        p = np.zeros_like(q)
        p[:, DIFF] = q[:, DIFF]
        p[:, :DIFF, 1:, :] = q[:, :DIFF, :-1, :]
        p[:, DIFF + 1:, :, 1:] = q[:, DIFF + 1:, :, :-1]
    return p.sum(1)[:, KEEP]


def expected_courses(eta: np.ndarray, V: np.ndarray, pace: np.ndarray, chunk: int = 60) -> np.ndarray:
    """courses(), averaged over the uncertainty of the two log goal means."""
    a = np.sqrt(V[:, 0, 0]); b = V[:, 0, 1] / a; c = np.sqrt(np.maximum(V[:, 1, 1] - b ** 2, 0))
    out = np.zeros((len(eta), len(BEHIND)))
    for i in range(3):
        for j in range(3):
            lh, la = np.exp(eta[:, 0] + a * GX3[i]), np.exp(eta[:, 1] + b * GX3[i] + c * GX3[j])
            for s in range(0, len(eta), chunk):
                out[s:s + chunk] += GW3[i] * GW3[j] * courses(lh[s:s + chunk], la[s:s + chunk], pace)
    return out


def sharpened(eta: np.ndarray, home: np.ndarray, k: float) -> np.ndarray:
    """Log goal means with the difference between the teams, beyond home advantage, k times as large. Attack and defence of a club are learned
    separately, which makes the state too cautious about good and bad teams."""
    d = (k - 1) * (eta[:, 0] - eta[:, 1] - home) / 2
    return eta + np.c_[d, -d]


def log_joint(eta, V, P, M, size: float, yh, ya) -> np.ndarray:
    """log P(home = yh, away = ya) of every match. P (n, c): weights of the courses; M: (c,), (c,) or (n, c), (n, c) multipliers."""
    mh, ma, w = nodes(eta, V)
    out = np.empty(len(eta))
    Lh, La = (np.broadcast_to(x, P.shape) for x in M)
    for s in range(0, len(eta), 100):
        e = slice(s, s + 100)
        h, a = mh[e][:, :, None] * Lh[e][:, None], ma[e][:, :, None] * La[e][:, None]
        f = log_count(yh[e][:, None, None], h, size) + log_count(ya[e][:, None, None], a, size)
        out[e] = np.log(np.einsum("nqc,q,nc->n", np.exp(f), w, P[e]))
    return out


def joint(eta, V, P, M, size: float) -> np.ndarray:
    """Joint table (n, KMAX+1, KMAX+1) of home and away throw-ins."""
    mh, ma, w = nodes(eta, V)
    k = np.arange(KMAX + 1)
    out = np.empty((len(eta), KMAX + 1, KMAX + 1))
    Lh, La = (np.broadcast_to(x, P.shape) for x in M)
    for i in range(len(eta)):
        ph, pa = (np.exp(log_count(k[None], (mu[i][:, None] * L[i][None]).reshape(-1, 1), size)) for mu, L in ((mh, Lh), (ma, La)))
        t = (ph * (w[:, None] * P[i][None]).reshape(-1, 1)).T @ pa
        out[i] = t / t.sum()
    return out


__all__ = ["DEFAULTS", "GOALS", "KMAX", "League", "STEPS", "BEHIND", "AHEAD", "clock", "passed", "shares", "multipliers", "courses", "expected_courses", "sharpened", "log_joint", "joint"]
