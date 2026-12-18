"""Scores for count forecasts. Every function takes the full predictive distribution, not only the mean."""
from __future__ import annotations

import math

import numpy as np

EPS = 1e-12


def prob_of(pmf: np.ndarray, k: int) -> float:
    return float(pmf[k]) if 0 <= k < len(pmf) else 0.0


def log_loss(pmf: np.ndarray, y: int) -> float:
    """-log P(Y = y); floored so an impossible outcome costs a large but finite amount."""
    return -math.log(max(prob_of(pmf, y), EPS))


def crps(pmf: np.ndarray, y: int) -> float:
    """Continuous ranked probability score for a discrete distribution: sum_k (F(k) - 1{y <= k})^2."""
    n = max(len(pmf), y + 1)
    cdf = np.cumsum(np.pad(pmf, (0, n - len(pmf))))
    step = (np.arange(n) >= y).astype(float)
    return float(((cdf - step) ** 2).sum())


def prob_over(pmf: np.ndarray, line: float) -> float:
    """P(Y > line) for a half-integer line (e.g. 4.5): the mass above floor(line)."""
    k = math.floor(line)
    return float(max(0.0, 1.0 - pmf[: k + 1].sum()))


def brier_over(pmf: np.ndarray, line: float, y: int) -> float:
    p = prob_over(pmf, line)
    return (p - (1.0 if y > line else 0.0)) ** 2


def quantile(pmf: np.ndarray, q: float) -> int:
    """Smallest k with P(Y <= k) >= q."""
    cdf = np.cumsum(pmf)
    idx = int(np.searchsorted(cdf, q - 1e-12))
    return min(idx, len(pmf) - 1)


def summarize(rows: list[dict]) -> dict:
    """Aggregate per-forecast scores: MAE, RMSE, LogLoss, CRPS, Brier (at the market line), 80% coverage."""
    if not rows:
        return {"n": 0}
    a = lambda k: np.array([r[k] for r in rows if r.get(k) is not None], dtype=float)  # noqa: E731
    out = {
        "n": len(rows),
        "mae": float(a("abs_error").mean()),
        "rmse": float(math.sqrt(a("squared_error").mean())),
        "log_loss": float(a("log_loss").mean()),
        "crps": float(a("crps").mean()),
        "coverage_80": float(a("in_80_interval").mean()),
    }
    b = a("brier")
    if len(b):
        out["brier"] = float(b.mean())
    return out
