"""The vortex-player model: shots of each starter, given the starting eleven and a team forecast.

A team's shots are one pie. A player's SHARE is his shots divided by his team's shots while he was on the pitch. It has a gamma prior at
the average share of his position, so his posterior is gamma as well and a player with little history keeps a wide one:

    a = K * m * q0[position] + shots                m   = average team shots per match
    b = K * m + sum(team shots * part of the match he played)
    share = a / b

    raw_i  = share_i * expected part of the match he plays when he starts
    L      = sum of raw over the eleven + the share the team's substitutes usually take          (about 1)
    mean_i = M * raw_i * L ** -kappa                 M   = expected shots of the team from the chosen vortex-team run

kappa = 1: the players share exactly M, so a stronger eleven only divides the shots differently. kappa = 0: nothing ties them to M. In
between, the players of an eleven add up to M * L ** (1 - kappa): 1 - kappa is how much of a line-up's strength moves the team total.

The count is Poisson, averaged over (1) the gamma posterior of the share, (2) the minutes a starter really plays and (3) match-to-match
spread alpha: a negative binomial with dispersion (1 + alpha)(1 + 1/a) - 1 for each of five equally likely lengths of stay.

mode "rate" replaces team shots by 1: then it is the plain shots-per-match average of the player, without team, opponent or line-up.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass

import numpy as np
from scipy import special

GROUPS = ("GK", "CB", "FB", "DM", "CM", "WM", "AM", "FW")
GROUP = {"GK": "GK", "DC": "CB", "DL": "FB", "DR": "FB", "DML": "FB", "DMR": "FB", "DMC": "DM", "MC": "CM", "ML": "WM", "MR": "WM",
         "AML": "WM", "AMR": "WM", "FWL": "WM", "FWR": "WM", "AMC": "AM", "FW": "FW"}
MINUTES_PRIOR = 3.0         # matches; the value phase_b fixed for minutes of a known line-up
SUBS_PRIOR = 60.0           # team shots at the common share of substitutes
NODES = 5                   # equally likely lengths of stay


@dataclass
class Table:
    """The snapshot as arrays, in time order."""
    rows: list
    match: np.ndarray
    team: np.ndarray
    player: np.ndarray
    league: np.ndarray
    start: np.ndarray
    group: np.ndarray           # index into GROUPS, -1 for a substitute
    part: np.ndarray            # share of the match on the pitch
    y: np.ndarray               # NaN = unknown
    team_shots: np.ndarray
    day: np.ndarray             # kickoff in days


def table(rows) -> Table:
    longest = defaultdict(float)
    for r in rows:
        longest[r["source_match_id"]] = max(longest[r["source_match_id"]], r["minutes"])
    a = lambda f, t=float: np.array([f(r) for r in rows], dtype=t)  # noqa: E731
    unknown = {r["position"] for r in rows if r["is_starter"] and r["position"] not in GROUP}
    if unknown:
        raise ValueError(f"unknown positions of starters: {unknown}")
    return Table(rows, a(lambda r: r["source_match_id"], int), a(lambda r: r["team_id"], int), a(lambda r: r["player_id"], int), a(lambda r: r["competition_id"], int),
                 a(lambda r: r["is_starter"], bool), a(lambda r: GROUPS.index(GROUP[r["position"]]) if r["is_starter"] else -1, int),
                 a(lambda r: r["minutes"] / longest[r["source_match_id"]]), a(lambda r: np.nan if r["shots"] is None else r["shots"]),
                 a(lambda r: r["team_shots"]), a(lambda r: r["kickoff"].timestamp() / 86400))


@dataclass
class State:
    """Everything learned from the matches in `train`; nothing else is needed to forecast."""
    mode: str
    k: float
    level: float                # m above, 1 in mode "rate"
    q0: np.ndarray              # per position group
    sub_rate: float             # how much more a substitute shoots per minute than a starter of his kind
    stay: np.ndarray            # average part of the match a starter of this position group plays
    nodes: np.ndarray           # group x NODES: lengths of stay relative to the expected one
    players: dict               # id -> (shots, exposure, usual group or -1, expected stay, starts, appearances)
    subs: dict                  # team -> share of the team's shots taken by substitutes
    subs_mean: float


def fit(t: Table, train: np.ndarray, now: float, k: float, half_life: float | None, mode: str = "share") -> State:
    i = np.flatnonzero(train & ~np.isnan(t.y))
    y, st, g, pl = t.y[i], t.start[i], t.group[i], t.player[i]
    size = t.team_shots[i] if mode == "share" else np.ones(len(i))
    ex = size * t.part[i]
    level = float(size.mean())
    q0 = np.array([(y[g == j].sum() + 1e-3) / (ex[g == j].sum() + 1e-9) if (g == j).any() else np.nan for j in range(len(GROUPS))])
    q0 = np.where(np.isnan(q0), y[st].sum() / ex[st].sum(), q0)
    ids, at = np.unique(pl, return_inverse=True)
    usual = np.full(len(ids), -1)
    votes = np.zeros((len(ids), len(GROUPS)))
    np.add.at(votes, (at[st], g[st]), 1)
    has = votes.sum(1) > 0
    usual[has] = votes[has].argmax(1)
    s = ~st & (usual[at] >= 0)                                  # substitutes whose usual position is known
    sub_rate = float(y[s].sum() / (ex[s] * q0[usual[at[s]]]).sum()) if s.sum() > 200 else 1.0
    w = 0.5 ** ((now - t.day[i]) / half_life) if half_life else np.ones(len(i))
    shots = np.bincount(at, w * y, len(ids))
    seen = np.bincount(at, w * ex * np.where(st, 1.0, sub_rate), len(ids))
    stay = np.array([t.part[i][g == j].mean() if (g == j).any() else t.part[i][st].mean() for j in range(len(GROUPS))])
    total, starts, apps = np.bincount(at[st], t.part[i][st], len(ids)), votes.sum(1), np.bincount(at, minlength=len(ids))
    prior = np.where(has, stay[usual], 0.0)
    mine = np.where(has, (total + MINUTES_PRIOR * prior) / (starts + MINUTES_PRIOR), np.nan)
    nodes = np.ones((len(GROUPS), NODES))
    for j in range(len(GROUPS)):
        r = np.sort(t.part[i][g == j] / mine[at[g == j]])
        if len(r) >= 50:
            nodes[j] = [b.mean() for b in np.array_split(r, NODES)]
            nodes[j] /= nodes[j].mean()
    by, sub = defaultdict(float), defaultdict(float)
    for team, v, x in zip(t.team[i], y, st):
        by[int(team)] += v
        sub[int(team)] += 0.0 if x else v
    common = sum(sub.values()) / sum(by.values())
    subs = {k_: (sub[k_] + SUBS_PRIOR * common) / (v + SUBS_PRIOR) for k_, v in by.items()}
    players = {int(p): (float(a), float(b), int(u), float(m), int(n), int(c)) for p, a, b, u, m, n, c in zip(ids, shots, seen, usual, mine, starts, apps)}
    return State(mode, k, level, q0, sub_rate, stay, nodes, players, subs, common)


def eleven(s: State, team: int, starters: list[tuple[int, int]], delta: float = 0.0):
    """raw share, shape of the posterior, expected stay and its nodes for (player, position group) pairs, and the substitutes' share.

    A player whose usual position is unknown gets the prior of the position he is given. For the others the given position counts by
    `delta`: 0 = not at all, 1 = as much as the average difference between the two positions. Never applied to or from goalkeeper."""
    raw, shape, stay, nodes = [], [], [], []
    for p, g in starters:
        shots, seen, usual, mine, starts, _ = s.players.get(p, (0.0, 0.0, -1, np.nan, 0, 0))
        base = usual if usual >= 0 else g
        a = s.k * s.level * s.q0[base] + shots
        q = a / (s.k * s.level + seen)
        if usual >= 0 and usual != g and 0 not in (usual, g):
            q *= (s.q0[g] / s.q0[usual]) ** delta
        m = mine if starts else s.stay[g]
        raw.append(q * m)
        shape.append(a)
        stay.append(m)
        nodes.append(s.nodes[g])
    return np.array(raw), np.array(shape), np.array(stay), np.array(nodes), s.subs.get(team, s.subs_mean)


def means(raw, subs, M, kappa):
    """Expected shots of the starters and of all substitutes together."""
    f = M * (raw.sum() + subs) ** -kappa
    return f * raw, f * subs


def dispersion(shape, alpha):
    return (1 + alpha) * (1 + 1 / shape) - 1


def log_pmf(y, mean, disp, nodes):
    """log P(y): average of a negative binomial over the lengths of stay. mean, disp: n; nodes: n x NODES."""
    mu, r = np.maximum(mean, 1e-9)[:, None] * nodes, (1 / disp)[:, None]
    y = y[:, None]
    lp = special.gammaln(y + r) - special.gammaln(r) - special.gammaln(y + 1) + r * np.log(r / (r + mu)) + special.xlogy(y, mu / (r + mu))
    return special.logsumexp(lp, axis=1) - np.log(nodes.shape[1])


def pmf(mean: float, disp: float, nodes, size: int = 16) -> np.ndarray:
    """P(0), P(1), ... long enough to leave out less than 1e-9."""
    while True:
        k = np.arange(size, dtype=float)
        n = len(k)
        p = np.exp(log_pmf(k, np.full(n, mean), np.full(n, disp), np.tile(nodes, (n, 1))))
        if 1 - p.sum() < 1e-9 or size >= 512:
            return p
        size *= 2


def usual_position(s: State, player: int) -> str | None:
    u = s.players.get(player, (0, 0, -1))[2]
    return GROUPS[u] if u >= 0 else None


def counts(rows) -> dict:
    return dict(Counter(GROUP[r["position"]] for r in rows if r["is_starter"]))
