"""Forecasts before the line-up is known (specification 6.4): P(Y | I) = sum over line-ups X of P(X | I) P(Y | X).

P(X | I) uses only how often each player started in the team's earlier matches: one goalkeeper and ten others are drawn without
replacement with odds (starts + 0.5) / (matches - starts + 0.5), in the position each man started in most often. Injuries and bans are
unknown to it. Every model gets the same draws. The outcome of a player is his shots as a starter, 0 when he does not start; this
table is never mixed with the one for known line-ups.
"""
from __future__ import annotations

import math
from collections import Counter, defaultdict

import numpy as np

from ..vortex_player import model as md
from . import dist, inputs

DRAWS, EXPONENT = 60, .25


def draw(squad, n, draws, rng) -> np.ndarray:
    """squad: (player, position group, starts). Rows of eleven positions in `squad`."""
    st, gk = np.array([x[2] for x in squad], float), np.array([x[1] == 0 for x in squad])
    odds = np.log((np.minimum(st, n) + .5) / (np.maximum(n - st, 0) + .5))
    out = []
    for _ in range(draws):
        k = odds + rng.gumbel(size=len(squad))
        a, b = np.flatnonzero(gk), np.flatnonzero(~gk)
        out.append(np.concatenate([a[np.argsort(-k[a])[:1]], b[np.argsort(-k[b])[:10]]]))
    return np.array(out)


def histories(t: md.Table, train) -> dict:
    """team -> (earlier matches, [(player, usual group, starts)])"""
    by, games = defaultdict(lambda: defaultdict(Counter)), defaultdict(set)
    for i in np.flatnonzero(train & t.start):
        by[int(t.team[i])][int(t.player[i])][int(t.group[i])] += 1
        games[int(t.team[i])].add(int(t.match[i]))
    return {k: (len(games[k]), [(p, min(g for g in c if c[g] == max(c.values())), sum(c.values())) for p, c in sorted(v.items())]) for k, v in by.items()}


def _bins(v, n):
    return [b.mean() for b in np.array_split(np.sort(v), min(n, len(v)))]


def score_side(line: md.State, member, S_bar, squad, n, M, alpha, c5, x_games, phi, started: dict, T, seed):
    """c5(log R array) -> pmf per value. started: player -> shots of those who really started. None if no eleven can be drawn."""
    if sum(x[1] == 0 for x in squad) < 1 or sum(x[1] != 0 for x in squad) < 10:
        return None
    X = draw(squad, n, DRAWS, np.random.default_rng(seed))
    kappa, delta, spread = member[2:5]
    x, share, mean, disp, node = [], defaultdict(list), defaultdict(list), {}, {}
    for xi in X:
        raw, shape, _, nodes, q = md.eleven(line, x_games, [squad[k][:2] for k in xi], delta)
        S = raw.sum() + q
        x.append(math.log(S / S_bar))
        m = md.means(raw, q, M, kappa)[0]
        for a, k in enumerate(xi):
            share[k].append(raw[a] / S), mean[k].append(m[a])
            disp[k], node[k] = md.dispersion(shape[a:a + 1], spread), nodes[a:a + 1]
    lx = np.array(_bins(np.array(x), 5))
    k_ = np.arange(dist.SIZE)
    team = {"A1": np.exp(dist.nb2(k_, M * np.exp(EXPONENT * lx)[:, None], alpha)).mean(0), "C5.0": c5(lx).mean(0), "C4-P3": np.exp(dist.nb2(k_, M, alpha))}
    crps = lambda P, y: float(((np.cumsum(P) - (np.arange(len(P)) >= y)) ** 2).sum())  # noqa: E731
    top = int(max(np.flatnonzero(P > 1e-12).max() for P in team.values())) + 1
    out = {m: {"team": crps(P, T), "players": 0.0} for m, P in team.items()}
    names = {s[0]: k for k, s in enumerate(squad)}
    ks = np.arange(48.0)
    for k, v in share.items():
        y, pi = started.get(squad[k][0], 0), len(v) / DRAWS
        B = sum(w * dist.part_given_total(p, f, top, 48) for p in _bins(np.array(v), 3) for w, f in zip(phi.w, phi.x)) / min(3, len(v))
        old = np.mean([np.exp(md.log_pmf(ks, np.full(48, m), np.full(48, disp[k][0]), np.repeat(node[k], 48, 0))) for m in _bins(np.array(mean[k]), 3)], 0)
        for m in out:
            P = pi * (old if m == "C4-P3" else team[m][:top] @ B)
            P[0] += 1 - pi
            out[m]["players"] += crps(P, y)
    # starters nobody drew: every model says 0 shots
    miss = sum(y for p, y in started.items() if p not in names or names[p] not in share)
    for m in out:
        out[m]["players"] += miss
    return {"scores": out, "x_sd": float(np.std(x)), "found": sum(p in names for p in started), "squad": len(share)}


def score_week(a):
    """Known elevens replaced by draws, for the matches of one retrospective week."""
    t, r, s, chosen, phi = a
    from ..vortex_player import evaluate as ev
    train, now = next((tr, d) for w, tr, _, d in ev.weeks(t) if w == r.week)
    member = chosen[r.week]
    line, past = md.fit(t, train, now, *member[:2]), histories(t, train)
    elevens = defaultdict(lambda: defaultdict(list))
    for i in np.flatnonzero(t.start):
        elevens[int(t.team[i])][int(t.match[i])].append((int(t.player[i]), int(t.group[i]), t.y[i], bool(train[i])))
    from . import model as jm
    out = []
    for a_, j in enumerate(r.now):
        for h in (0, 1):
            k = int(s.g.team[j, h])
            old = [md.eleven(line, k, [x[:2] for x in xi], member[3]) for xi in elevens[k].values() if xi[0][3]]
            if not old:
                continue
            bar = (inputs.PSEUDO + sum(o[0].sum() + o[4] for o in old)) / (inputs.PSEUDO + len(old))

            def c5(lx):
                got = []
                for v in lx:
                    F = r.c5.predict(jm.Games(s.g.league[[j]], s.g.team[[j]], s.g.y[[j]], np.full((1, 2), v)), slice(a_, a_ + 1))
                    mean, sh, so, _ = F.parts()
                    got.append(np.einsum("k,ky->y", F.w, np.exp(dist.pln(np.arange(dist.SIZE), mean[:, 0, h, None], (so if h else sh)[:, 0, None], 20))))
                return np.array(got)
            q = score_side(line, member, bar, past[k][1], past[k][0], r.M[a_, h], r.alpha, c5, k, phi, {x[0]: int(x[2]) for x in elevens[k][int(s.match[j])]}, int(s.g.y[j, h]), [7, int(s.match[j]), k])
            if q:
                out.append((int(s.match[j]), r.week, h, q))
    return out