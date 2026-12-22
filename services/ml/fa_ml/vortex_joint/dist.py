"""Distributions of vortex-joint. mu is always the mean of the count, also with a lognormal intensity."""
from __future__ import annotations

import math
from functools import lru_cache

import numpy as np
from scipy import special

gl = special.gammaln
SIZE = 320          # team counts 0 ... 319; leaves out far less than 1e-9


@lru_cache(None)
def gh(n):
    """Nodes and weights of a standard normal."""
    z, w = np.polynomial.hermite_e.hermegauss(n)
    return z, w / w.sum()


@lru_cache(None)
def gauss_legendre(n):
    z, w = np.polynomial.legendre.leggauss(n)
    return (z + 1) / 2, w / 2


def poisson(y, mu):
    return special.xlogy(y, mu) - mu - gl(y + 1)


def nb2(y, mu, a):
    """log P(y), variance mu + a mu^2; a = 0 is Poisson."""
    if np.all(np.asarray(a) < 1e-9):
        return poisson(y, mu)
    r = 1 / a
    return gl(y + r) - gl(r) - gl(y + 1) + r * np.log(r / (r + mu)) + special.xlogy(y, mu / (r + mu))


def pln(y, mu, s, n=40):
    """log P(y) when log intensity ~ N(log mu - s^2/2, s^2). The nodes sit around the peak of each count's own integrand."""
    z, w = gh(n)
    y, mu, s = np.broadcast_arrays(np.asarray(y, float), np.asarray(mu, float), np.asarray(s, float))
    v, c = s * s, np.log(mu) - s * s / 2
    x = np.where(y > 0, np.minimum(np.log(np.maximum(y, .5)), c + v * y), c)        # to the right or left of the peak; Newton is safe on a concave function
    for _ in range(60):
        lam = np.exp(x)
        step = np.clip((y - lam - (x - c) / v) / (lam + 1 / v), -1, 1)
        x = x + step
        if abs(step).max() < 1e-9:
            break
    d = 1 / np.sqrt(np.exp(x) + 1 / v)
    x = x[..., None] + d[..., None] * z
    f = y[..., None] * x - np.exp(x) - (x - c[..., None]) ** 2 / (2 * v[..., None]) + z * z / 2 + np.log(w)
    return special.logsumexp(f, axis=-1) + np.log(d / s) - gl(y + 1)


def pair_pln(yh, yo, mh, mo, sh, so, rho, n=20):
    """log P(yh, yo): two lognormal intensities with latent correlation rho, nodes around the joint peak."""
    z, w = gh(n)
    u, v = (x.ravel() for x in np.meshgrid(z, z))
    lw = np.log(np.outer(w, w)).ravel() + (u * u + v * v) / 2
    yh, yo, mh, mo, sh, so, rho = (np.asarray(x, float) for x in np.broadcast_arrays(yh, yo, mh, mo, sh, so, rho))
    k = 1 - rho * rho
    q0, q1, o = 1 / (sh * sh * k), 1 / (so * so * k), -rho / (sh * so * k)
    c0, c1 = np.log(mh) - sh * sh / 2, np.log(mo) - so * so / 2
    x0, x1 = c0.copy(), c1.copy()
    for _ in range(80):
        l0, l1 = np.exp(x0), np.exp(x1)
        a, b = x0 - c0, x1 - c1
        g0, g1 = yh - l0 - q0 * a - o * b, yo - l1 - o * a - q1 * b
        h0, h1 = l0 + q0, l1 + q1
        det = h0 * h1 - o * o
        s0, s1 = (h1 * g0 - o * g1) / det, (h0 * g1 - o * g0) / det
        big = np.maximum(1, np.maximum(abs(s0), abs(s1)))
        x0, x1 = x0 + s0 / big, x1 + s1 / big
        if max(abs(s0).max(), abs(s1).max()) < 1e-8:
            break
    h0, h1 = np.exp(x0) + q0, np.exp(x1) + q1
    det = h0 * h1 - o * o
    r00 = np.sqrt(h1 / det)
    r10 = -o / det / r00
    r11 = np.sqrt(h0 / det - r10 * r10)
    e = lambda m: m[..., None]  # noqa: E731
    x0, x1 = e(x0) + e(r00) * u, e(x1) + e(r10) * u + e(r11) * v
    a, b = x0 - e(c0), x1 - e(c1)
    f = e(yh) * x0 - np.exp(x0) + e(yo) * x1 - np.exp(x1) - (e(q0) * a * a + 2 * e(o) * a * b + e(q1) * b * b) / 2 + lw
    return special.logsumexp(f, axis=-1) + np.log(r00 * r11) - np.log(sh * so) - np.log(k) / 2 - gl(yh + 1) - gl(yo + 1)

def pair_copula(yh, yo, mh, mo, a, rho, n=40):
    """log P(yh, yo): NB2 margins joined by a Gaussian copula, the probability of the cell of the two counts."""
    k = np.arange(SIZE)
    t, w = gauss_legendre(n)
    root, out = math.sqrt(1 - rho * rho), np.empty(len(yh))

    def edges(y, mu):
        """Normal scores of the lower and upper end of the cell, each from the tail that keeps its digits."""
        p = np.exp(nb2(k, mu, a))
        low, up = np.cumsum(p), np.append(np.cumsum(p[::-1])[::-1], 0.0)
        z = lambda j: -np.inf if j < 0 else special.ndtri(low[j]) if low[j] < .5 else -special.ndtri(max(up[j + 1], 1e-300))  # noqa: E731
        return z(y - 1), z(y)
    for i, (y, x, m, q) in enumerate(zip(yh, yo, mh, mo)):
        (l1, h1), (l2, h2) = edges(int(y), m), edges(int(x), q)
        l1, h1 = max(l1, -12.0), min(h1, 12.0)
        z = l1 + (h1 - l1) * t
        lo, hi = (l2 - rho * z) / root, (h2 - rho * z) / root
        flip = lo > 0
        inner = np.where(flip, special.ndtr(-lo) - special.ndtr(-hi), special.ndtr(hi) - special.ndtr(lo))
        out[i] = math.log(max((h1 - l1) * (w * np.exp(-z * z / 2) / math.sqrt(2 * math.pi)) @ inner, 1e-300))
    return out

def pair_gamma(yh, yo, mh, mo, a, omega):
    """log P(yh, yo): T_s ~ Poisson(mu_s a (G0 + G_s)), G0 ~ Gamma(omega/a), G_s ~ Gamma((1-omega)/a). Exact finite sum."""
    if omega < 1e-9:
        return nb2(yh, mh, a) + nb2(yo, mo, a)
    s, r, out = omega / a, max((1 - omega) / a, 1e-12), np.empty(len(yh))
    for i, (y, x, m, q) in enumerate(zip(np.asarray(yh, int), np.asarray(yo, int), mh, mo)):
        A, B = np.arange(y + 1), np.arange(x + 1)
        ch, co = m * a, q * a
        # shared parts: negative multinomial; own parts: negative binomial with shape r
        sh = gl(s + A[:, None] + B) - gl(s) - gl(A + 1)[:, None] - gl(B + 1) + A[:, None] * math.log(ch) + B * math.log(co) - (s + A[:, None] + B) * math.log1p(ch + co)
        own = lambda k, c: gl(k + r) - gl(r) - gl(k + 1) + k * math.log(c) - (k + r) * math.log1p(c)  # noqa: E731
        out[i] = special.logsumexp(sh + own(y - A, ch)[:, None] + own(x - B, co))
    return out


def dirmult(Y, p, phi):
    """log P(Y | sum Y): Dirichlet-Multinomial with concentration phi p; phi = None is the multinomial. Categories on the last axis."""
    N = Y.sum(-1)
    if phi is None:
        return gl(N + 1) - gl(Y + 1).sum(-1) + special.xlogy(Y, p).sum(-1)
    a = phi * p
    return gl(N + 1) - gl(Y + 1).sum(-1) + gl(phi) - gl(N + phi) + (gl(Y + a) - gl(a)).sum(-1)


def part_given_total(p, phi, top=SIZE, size=SIZE):
    """P(Y = y | T = t) of one category with share p: array t x y, Beta-Binomial, or Binomial when phi is None."""
    t, y = np.arange(top)[:, None], np.arange(size)[None]
    ok = y <= t
    r = np.where(ok, t - y, 0)
    if phi is None:
        lp = gl(t + 1) - gl(y + 1) - gl(r + 1) + special.xlogy(y, p) + special.xlog1py(r, -p)
    else:
        a, b = phi * p, phi * (1 - p)
        lp = gl(t + 1) - gl(y + 1) - gl(r + 1) + gl(y + a) - gl(a) + gl(r + b) - gl(b) + gl(phi) - gl(t + phi)
    return np.exp(np.where(ok, lp, -np.inf))


def starters_log(y, p, pT, phi):
    """log P(y_1..y_11): the substitutes' count is summed out. p has 12 shares, the last one the substitutes'."""
    n = int(y.sum())
    r = np.arange(len(pT) - n)
    Y = np.concatenate([np.repeat(np.asarray(y, float)[None], len(r), 0), r[:, None]], 1)
    return float(special.logsumexp(np.log(np.maximum(pT[n:], 1e-300)) + dirmult(Y, p, phi)))