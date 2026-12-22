"""Line-up inputs of every candidate: w_k, E_k, q_B, S, S-bar of the team, R and the shares p. Specification 2.2.

w, E and q_B are the ones of vortex-player (model.py, unchanged). K, half-life and the position weight of a week are those P3 chose from
earlier weeks. Of the match itself only the starting eleven and its positions are read. A side's inputs are computed once, at the cutoff
of its week, and never again.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass

import numpy as np

from ..vortex_player import evaluate as ev
from ..vortex_player import model as md

PSEUDO = 3.0        # matches of strength 1 in S-bar


@dataclass
class Side:
    match: int
    team: int
    opp: int
    league: int
    home: int
    week: str
    day: float
    n_before: int           # earlier matches of the team
    S: float
    S_bar: float
    R: float
    p: np.ndarray | None    # 11 starters and the substitutes; None in the first week
    raw: np.ndarray | None
    stay: np.ndarray | None
    nodes: np.ndarray | None
    players: np.ndarray
    group: np.ndarray
    y: np.ndarray           # result, read only by the scores and by later weeks
    T: int


def build(t: md.Table, chosen: dict[str, tuple]) -> dict[tuple[int, int], Side]:
    if np.isnan(t.y).any():
        raise ValueError("unknown shots: the shares of that match may not enter the likelihood")
    rows = defaultdict(list)
    for i in np.flatnonzero(t.start):
        rows[int(t.match[i]), int(t.team[i])].append(i)
    out, default = {}, ev.CANDIDATES["P3"][2]
    for w, train, week, now in ev.weeks(t):
        now_sides = [(k, np.array(ix)) for k, ix in rows.items() if week[ix[0]]]
        past = defaultdict(list)
        for k, ix in rows.items():
            if train[ix[0]]:
                past[k[1]].append(k)
        st, (K, H, _, eta, _) = None, chosen.get(w, default)
        if train.any():
            st = md.fit(t, train, now, K, H)
        cache = {}

        def strength(key):
            if key not in cache:
                raw, _, stay, nodes, q = md.eleven(st, key[1], [(int(t.player[i]), int(t.group[i])) for i in rows[key]], eta)
                cache[key] = raw, q, stay, nodes
            return cache[key]
        for key, ix in now_sides:
            r = t.rows[ix[0]]
            base = dict(match=key[0], team=key[1], opp=r["opp_id"], league=r["competition_id"], home=r["is_home"], week=str(w), day=float(t.day[ix[0]]), n_before=len(past[key[1]]),
                        players=t.player[ix], group=t.group[ix], y=t.y[ix].astype(int), T=int(t.team_shots[ix[0]]))
            if st is None:
                out[key] = Side(**base, S=1.0, S_bar=1.0, R=1.0, p=None, raw=None, stay=None, nodes=None)
                continue
            raw, q, stay, nodes = strength(key)
            S = float(raw.sum() + q)
            old = [strength(k)[0].sum() + strength(k)[1] for k in past[key[1]]]
            bar = float((PSEUDO + sum(old)) / (PSEUDO + len(old)))
            p = np.maximum(np.append(raw, q) / S, 1e-9)
            out[key] = Side(**base, S=S, S_bar=bar, R=S / bar, p=p / p.sum(), raw=raw, stay=stay, nodes=nodes)
    return out