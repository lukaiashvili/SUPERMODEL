"""Posteriors of vortex-joint. Everything takes only matches from before the cutoff of the week that is forecast.

Team model of C5.0, side s of a match (specification 2.1):

    log mu_s = b_league + h_league * home + attack[team] + concession[opponent] + e * log R_s
    log Lambda_s = log mu_s + eps_s,  (eps_h, eps_o) ~ N(-sigma^2/2, sigma^2 [[1, rho], [rho, 1]]),  T_s ~ Poisson(Lambda_s)

eps is integrated by adaptive Gauss-Hermite quadrature, the location effects by a Laplace approximation for each (e, sigma, rho), and
(e, sigma, rho) by a 5 x 5 x 5 quadrature around their mode with exact importance weights.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy import linalg, optimize, special, stats

from . import dist

# ---------------------------------------------------------------- priors
E_PRIORS = {
    "beta22": lambda e: stats.beta.logpdf(e, 2, 2), "beta24": lambda e: stats.beta.logpdf(e, 2, 4), "uniform": lambda e: 0.0 * e,
    "normal01": lambda e: stats.norm.logpdf(e, .5, .5) - math.log(stats.norm.cdf(1) - stats.norm.cdf(-1)),
    "normal": lambda e: stats.norm.logpdf(e, .5, .5),           # Luka's first proposal, may leave [0, 1]
}
RHO_PRIORS = {
    "wide": lambda r: stats.norm.logpdf(r, 0, .75),             # r = atanh(rho)
    "narrow": lambda r: stats.norm.logpdf(np.tanh(r), 0, .3) + np.log1p(-np.tanh(r) ** 2),      # rho ~ N(0, .3) on (-1, 1)
}
SIGMA_SCALE = 0.3
SIGMA_TOP = math.log(1.2)      # the prior leaves 6e-5 above
LOG_PHI = (4.0, 1.0)


# ---------------------------------------------------------------- one-parameter posteriors on a grid
@dataclass
class Grid:
    """Points and weights; points that hold less than 1e-4 of the largest weight are dropped."""
    x: np.ndarray
    w: np.ndarray

    @staticmethod
    def of(x, lp):
        w = np.exp(lp - lp.max())
        keep = w > 1e-4
        return Grid(np.asarray(x)[keep], w[keep] / w[keep].sum())

    @property
    def mean(self):
        return self.w @ self.x

    def gauss(self, n=5):
        """n points of log x with the same first 2n - 1 moments as the grid (Lanczos)."""
        z = np.log(self.x)
        if len(z) <= n:
            return self
        c, sd = self.w @ z, math.sqrt(self.w @ (z - self.w @ z) ** 2)
        z, a, b, q0, q = (z - c) / sd, [], [], np.zeros(len(z)), np.sqrt(self.w)
        for i in range(n):
            v = z * q - (b[-1] * q0 if b else 0)
            a.append(q @ v)
            v = v - a[-1] * q
            b.append(math.sqrt(v @ v))
            q0, q = q, v / b[-1]
        val, vec = np.linalg.eigh(np.diag(a) + np.diag(b[:-1], 1) + np.diag(b[:-1], -1))
        return Grid(np.exp(c + sd * val), vec[0] ** 2)


PHI = np.exp(np.arange(math.log(5), math.log(2000), .04))


def phi_loglik(sides) -> np.ndarray:
    """log likelihood of the shares for every phi; add over weeks."""
    if not sides:
        return np.zeros(len(PHI))
    Y, p = np.array([np.append(s.y, s.T - s.y.sum()) for s in sides], float), np.array([s.p for s in sides])
    return np.array([dist.dirmult(Y, p, f).sum() for f in PHI])


def phi_posterior(ll) -> Grid:
    return Grid.of(PHI, ll + stats.norm.logpdf(np.log(PHI), *LOG_PHI))


def omega_posterior(yh, yo, mh, mo, a) -> Grid:
    x = np.concatenate([[0.0], np.arange(.0125, 1, .025)])      # 0: the independent end of the flat prior, a point of no weight of its own
    if not len(yh):
        return Grid(x[1:], np.full(len(x) - 1, 1 / (len(x) - 1)))
    return Grid.of(x[1:], np.array([dist.pair_gamma(yh, yo, mh, mo, a, o).sum() for o in x[1:]]))


R_GRID = np.linspace(-2.4, 2.4, 97)


def rho_posterior(yh, yo, mh, mo, s, prior="wide", n=16) -> Grid:
    """X2: rho = tanh(r) with known means and sigma. Points are r."""
    lp = RHO_PRIORS[prior](R_GRID)
    if len(yh):
        lp = lp + np.array([dist.pair_pln(yh, yo, mh, mo, s, s, math.tanh(r), n).sum() for r in R_GRID])
    return Grid.of(R_GRID, lp)


def e_rho_posterior(yh, yo, mh, mo, xh, xo, s, e_prior="beta22", rho_prior="wide", n=16) -> Grid:
    """X3: the exponent of R and rho with C4's means. Points are pairs (e, r)."""
    E = np.linspace(-1, 2, 61) if e_prior == "normal" else np.linspace(.025, .975, 20)
    pts = np.array([(e, r) for e in E for r in R_GRID[::3]])
    lp = E_PRIORS[e_prior](pts[:, 0]) + RHO_PRIORS[rho_prior](pts[:, 1])
    if len(yh):
        lp = lp + np.array([dist.pair_pln(yh, yo, mh * np.exp(e * xh), mo * np.exp(e * xo), s, s, math.tanh(r), n).sum() for e, r in pts])
    return Grid.of(pts, lp)


# ---------------------------------------------------------------- the team model of C5.0
@dataclass
class Games:
    """One row per match, home side first."""
    league: np.ndarray
    team: np.ndarray        # n x 2, ids
    y: np.ndarray           # n x 2
    x: np.ndarray           # n x 2, log R

    def take(self, i):
        return Games(self.league[i], self.team[i], self.y[i], self.x[i])


class Team:
    """Location effects: b0, h0, league levels, league home effects, attack, concession."""

    def __init__(self, leagues, teams, tau, tau_h):
        self.leagues, self.teams = list(leagues), list(teams)
        self.nl, self.nt = len(self.leagues), len(self.teams)
        self.size = 2 + 2 * self.nl + 2 * self.nt
        self.m0 = np.zeros(self.size)
        self.m0[0] = 2.5
        self.P = np.concatenate([[1.0, 4.0], np.full(self.nl, 16.0), np.full(self.nl, tau_h ** -2), np.full(2 * self.nt, tau ** -2)])

    def columns(self, g: Games):
        """n x 2 x 6 column numbers and values."""
        lg, tm = {k: i for i, k in enumerate(self.leagues)}, {k: i for i, k in enumerate(self.teams)}
        L = np.array([lg[k] for k in g.league])
        T = np.array([[tm[a], tm[b]] for a, b in g.team]).reshape(-1, 2)
        n = len(L)
        c, v = np.zeros((n, 2, 6), int), np.ones((n, 2, 6))
        for s in (0, 1):
            c[:, s] = np.stack([np.zeros(n, int), np.ones(n, int), 2 + L, 2 + self.nl + L, 2 + 2 * self.nl + T[:, s], 2 + 2 * self.nl + self.nt + T[:, 1 - s]], 1)
        v[:, 1, 1] = v[:, 1, 3] = 0
        return c, v


def _sites(y, eta, sigma, rho, eps, n=7):
    """Per match: log integral over eps, its gradient and negative Hessian in eta, and the mode of eps for the next call."""
    d = sigma ** 2 * (1 - rho * rho)
    q, o = 1 / d, -rho / d
    m = -sigma ** 2 / 2
    for _ in range(50):
        lam = np.exp(eta + eps)
        a, b = eps[:, 0] - m, eps[:, 1] - m
        g0, g1 = y[:, 0] - lam[:, 0] - q * a - o * b, y[:, 1] - lam[:, 1] - o * a - q * b
        h0, h1 = lam[:, 0] + q, lam[:, 1] + q
        det = h0 * h1 - o * o
        s0, s1 = (h1 * g0 - o * g1) / det, (h0 * g1 - o * g0) / det
        big = np.maximum(1, np.maximum(abs(s0), abs(s1)))
        eps = eps + np.stack([s0 / big, s1 / big], 1)
        if max(abs(s0).max(), abs(s1).max()) < 1e-6:
            break
    lam = np.exp(eta + eps)
    h0, h1 = lam[:, 0] + q, lam[:, 1] + q
    det = h0 * h1 - o * o
    v00, v11, v01 = h1 / det, h0 / det, -o / det
    c00 = np.sqrt(v00)
    c10 = v01 / c00
    c11 = np.sqrt(v11 - c10 ** 2)
    z, w = dist.gh(n)
    u, v = (k.ravel() for k in np.meshgrid(z, z))
    lw = np.log(np.outer(w, w)).ravel()
    e0, e1 = eps[:, :1] + c00[:, None] * u, eps[:, 1:] + c10[:, None] * u + c11[:, None] * v
    l0, l1 = np.exp(eta[:, :1] + e0), np.exp(eta[:, 1:] + e1)
    a, b = e0 - m, e1 - m
    f = y[:, :1] * (eta[:, :1] + e0) - l0 + y[:, 1:] * (eta[:, 1:] + e1) - l1 - .5 * (q * a * a + 2 * o * a * b + q * b * b) + .5 * (u * u + v * v) + lw
    top = f.max(1, keepdims=True)
    k = np.exp(f - top)
    s = k.sum(1)
    k /= s[:, None]
    logL = top[:, 0] + np.log(s) + np.log(c00 * c11) - .5 * math.log(d * sigma ** 2) - dist.gl(y + 1).sum(1)
    r0, r1 = y[:, :1] - l0, y[:, 1:] - l1
    g0, g1 = (k * r0).sum(1), (k * r1).sum(1)
    H = np.empty((len(y), 2, 2))
    H[:, 0, 0] = (k * l0).sum(1) - (k * r0 * r0).sum(1) + g0 * g0
    H[:, 1, 1] = (k * l1).sum(1) - (k * r1 * r1).sum(1) + g1 * g1
    H[:, 0, 1] = H[:, 1, 0] = -(k * r0 * r1).sum(1) + g0 * g1
    return logL, np.stack([g0, g1], 1), H, eps


class Fitter:
    def __init__(self, model: Team, g: Games):
        self.m, self.g, (self.c, self.v) = model, g, model.columns(g)
        n = len(g.league)
        k = self.c.reshape(n, 12)
        self.flat = (k[:, :, None] * model.size + k[:, None, :]).ravel()
        self.vv = self.v.reshape(n, 12)
        self.beta, self.eps, self.y = model.m0.copy(), np.zeros((n, 2)), g.y.astype(float)

    def eta(self, beta):
        return (beta[self.c] * self.v).sum(2)

    def at(self, e, sigma, rho, tol=1e-6):
        """Laplace evidence of (e, sigma, rho), the mode of the location effects and the Cholesky factor of their precision."""
        m, off = self.m, e * self.g.x
        beta, eps = self.beta, self.eps

        def value(b, ep):
            L, g, H, ep = _sites(self.y, self.eta(b) + off, sigma, rho, ep)
            return L.sum() - .5 * (m.P * (b - m.m0) ** 2).sum(), g, H, ep
        cur, g, H, eps = value(beta, eps)
        for _ in range(40):
            gr = np.bincount(self.c.ravel(), (g[:, :, None] * self.v).ravel(), m.size) - m.P * (beta - m.m0)
            B = np.repeat(np.repeat(H, 6, 1), 6, 2) * self.vv[:, :, None] * self.vv[:, None, :]
            A = np.bincount(self.flat, B.ravel(), m.size ** 2).reshape(m.size, m.size)
            A[np.arange(m.size), np.arange(m.size)] += m.P
            C = linalg.cholesky(A, lower=True, check_finite=False)
            step = linalg.cho_solve((C, True), gr, check_finite=False)
            if abs(step).max() < tol:
                break
            size = 1.0
            while True:
                new = value(beta + size * step, eps)
                if new[0] >= cur - 1e-9 or abs(step).max() < 1e-4:       # so close, a lower value is only rounding
                    break
                size /= 2
                if size < 1e-6:
                    raise RuntimeError("no convergence")
            beta = beta + size * step
            cur, g, H, eps = new
        else:
            raise RuntimeError("no convergence")
        self.beta, self.eps = beta, eps
        return cur + .5 * np.log(m.P).sum() - np.log(np.diag(C)).sum(), beta, C


@dataclass
class Posterior:
    """Quadrature points of (e, sigma, rho) with their weights, and for each the normal posterior of the location effects."""
    model: Team
    w: np.ndarray
    e: np.ndarray
    sigma: np.ndarray
    rho: np.ndarray
    beta: np.ndarray
    chol: list
    start: np.ndarray

    def predict(self, g: Games):
        """Per match and point: mean (n x 2) and covariance (n x 2 x 2) of log mu, before eps."""
        c, v = self.model.columns(g)
        n = len(g.league)
        X = np.zeros((2 * n, self.model.size))
        np.add.at(X, (np.repeat(np.arange(2 * n), 6), c.ravel()), v.ravel())
        M, V = [], []
        for e, b, C in zip(self.e, self.beta, self.chol):
            M.append((X @ b).reshape(n, 2) + e * g.x)
            Z = linalg.solve_triangular(C, X.T, lower=True, check_finite=False)
            Z = Z.T.reshape(n, 2, -1)
            V.append(np.einsum("nsk,ntk->nst", Z, Z))
        return Forecast(self.w, np.array(M), np.array(V), self.sigma, self.rho)

    def summary(self):
        q = lambda x: (float(self.w @ x), float(math.sqrt(max(self.w @ x ** 2 - (self.w @ x) ** 2, 0))))  # noqa: E731
        return {"e": q(self.e), "sigma": q(self.sigma), "rho": q(self.rho)}

    def interval(self, x, back, z=1.6448536269514722):
        """Central 90% interval of a parameter from the first three moments of its unbounded form x."""
        m = self.w @ x
        s = math.sqrt(self.w @ (x - m) ** 2)
        k = self.w @ ((x - m) / s) ** 3
        return tuple(float(back(m + s * (v + k * (v * v - 1) / 6))) for v in (-z, z))


    def freeze(self, g: Games):
        """The same forecasts for these matches without the large matrices; log R may still be set later."""
        F = self.predict(Games(g.league, g.team, g.y, np.zeros_like(g.x)))
        return Frozen({"w": F.w, "e": self.e, "sigma": F.sigma, "rho": F.rho, "m": F.m, "V": F.V, "summary": self.summary()})


class Frozen:
    """C5.0 for fixed matches: predict() needs the same matches in the same order, with their log R."""

    def __init__(self, d):
        self.d = {k: np.array(v) if isinstance(v, list) else v for k, v in d.items()}

    def predict(self, g: Games, at=slice(None)):
        d = self.d
        return Forecast(d["w"], d["m"][:, at] + d["e"][:, None, None] * g.x, d["V"][:, at], d["sigma"], d["rho"])

    def summary(self):
        return self.d["summary"]


@dataclass
class Forecast:
    """A mixture of bivariate Poisson-lognormals: the uncertainty of log mu simply adds to eps."""
    w: np.ndarray
    m: np.ndarray           # K x n x 2
    V: np.ndarray           # K x n x 2 x 2
    sigma: np.ndarray
    rho: np.ndarray

    def parts(self):
        s2 = self.sigma[:, None] ** 2
        vh, vo, c = self.V[..., 0, 0] + s2, self.V[..., 1, 1] + s2, self.V[..., 0, 1] + self.rho[:, None] * s2
        mean = np.exp(self.m + .5 * np.stack([self.V[..., 0, 0], self.V[..., 1, 1]], -1))
        return mean, np.sqrt(vh), np.sqrt(vo), c / np.sqrt(vh * vo)

    def mean(self):
        return np.einsum("k,knj->nj", self.w, self.parts()[0])

    def pmf(self, n=40, size=dist.SIZE):
        """n x 2 x size."""
        mean, sh, so, _ = self.parts()
        k = np.arange(size)
        return np.stack([np.stack([np.einsum("k,ky->y", self.w, np.exp(dist.pln(k, mean[:, i, j, None], s[:, i, None], n))) for i in range(mean.shape[1])]) for j, s in ((0, sh), (1, so))], 1)

    def pair(self, y, n=20):
        mean, sh, so, r = self.parts()
        lp = dist.pair_pln(y[None, :, 0], y[None, :, 1], mean[..., 0], mean[..., 1], sh, so, r, n)
        return special.logsumexp(lp + np.log(self.w)[:, None], axis=0)


def _outer(u, e_prior):
    e = u[0] if e_prior == "normal" else special.expit(u[0])
    return e, math.exp(u[1]), math.tanh(u[2])


def fit_team(model: Team, g: Games, start=None, e_prior="beta22", rho_prior="wide", points=5, mode_only=False):
    f = Fitter(model, g)

    def lp(u, keep=False):
        if abs(u[0]) > 12 or not -6 < u[1] < SIGMA_TOP or abs(u[2]) > 4:
            return (-1e10, None, None) if keep else -1e10
        e, s, r = _outer(u, e_prior)
        v, b, C = f.at(e, s, r)
        v += float(E_PRIORS[e_prior](e)) + (0 if e_prior == "normal" else math.log(e * (1 - e))) + stats.halfnorm.logpdf(s, scale=SIGMA_SCALE) + u[1] + float(RHO_PRIORS[rho_prior](u[2]))
        return (v, b, C) if keep else v
    u0 = np.array([.5 if e_prior == "normal" else 0.0, math.log(.25), -.5]) if start is None else np.array(start, float)
    def probe(u):
        try:
            return -lp(u)
        except RuntimeError:        # a far point of the search; the points that are used for the posterior may not fail
            f.beta, f.eps = model.m0.copy(), np.zeros_like(f.eps)
            return 1e10
    u = optimize.minimize(probe, u0, method="BFGS", options={"gtol": .05, "eps": 1e-3, "maxiter": 40}).x
    if mode_only:
        return u, lp(u, True)[1]
    h, I = np.array([.25, .1, .1]), np.diag([.25, .1, .1])

    def curvature(u, c):
        H = np.empty((3, 3))
        for i in range(3):
            H[i, i] = (lp(u + I[i]) + lp(u - I[i]) - 2 * c) / h[i] ** 2
            for j in range(i):
                H[i, j] = H[j, i] = (lp(u + I[i] + I[j]) + lp(u - I[i] - I[j]) - lp(u + I[i] - I[j]) - lp(u - I[i] + I[j])) / (4 * h[i] * h[j])
        return H
    c = lp(u)
    H = curvature(u, c)
    for _ in range(3):          # a few Newton steps make the mode independent of the start
        gr = np.array([(lp(u + .02 * I[i]) - lp(u - .02 * I[i])) / (.04 * h[i]) for i in range(3)])
        val, vec = np.linalg.eigh(-H)
        step = vec @ (vec.T @ gr / np.clip(val, .3, None))
        new = lp(u + step)
        if new < c - 1e-7:
            break
        u, c = u + step, new
        if abs(step).max() < 1e-4:
            break
    val, vec = np.linalg.eigh(-H)
    A = vec / np.sqrt(np.clip(val, .3, None))
    z, wz = dist.gh(points)
    Z = np.array(np.meshgrid(z, z, z, indexing="ij")).reshape(3, -1).T
    W = np.log(np.array(np.meshgrid(wz, wz, wz, indexing="ij"))).sum(0).ravel()
    got = [(lw + .5 * x @ x, u + A @ x) for lw, x in zip(W, Z)]
    full = [(a + r[0], v, r) for a, v in got if (r := lp(v, True))[1] is not None]
    L = np.array([x[0] for x in full])
    w = np.exp(L - L.max())
    keep = np.flatnonzero(w > 1e-4)
    out = np.array([_outer(full[i][1], e_prior) for i in keep])
    return Posterior(model, w[keep] / w[keep].sum(), out[:, 0], out[:, 1], out[:, 2], np.array([full[i][2][1] for i in keep]), [full[i][2][2] for i in keep], u)