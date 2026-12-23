"""Tactical profiles of a team before a match, from its earlier matches only. Candidates for KAIROS II; see the report for what was kept.

A profile is a shrunk average of a per-match index, as a deviation from the league-season average in units of `sd` (spread between
match values, measured on the tuning block). Last season's profile is the starting point with the weight of `K * CARRY` matches.
Event positions are where actions happened, not where the defenders stood: `height` is an indirect index, not a measured line.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

K, CARRY = 6.0, 0.5
_r = lambda a, b: a / b.where(b > 0)          # no action of that kind: unknown, never 0

# index of a team's own match (row t of `rows`, o = the opponent's row of the same match)
INDEX = {
    "through": lambda t, o: 100 * _r(t.through, t.passes),          # through balls per 100 passes
    "long": lambda t, o: 100 * _r(t.longballs, t.passes),           # long balls (goalkeeper excluded) per 100 passes
    "deep": lambda t, o: 100 * _r(t.deep_forward, t.passes),        # forward passes of 15+ into the last third
    "direct": lambda t, o: _r(t.fwd_sum, t.passes),                 # forward metres per pass
    "tempo": lambda t, o: t.passes + o.passes,
    "share": lambda t, o: 100 * _r(t.passes, t.passes + o.passes),  # pass share, a stand-in for possession
    "shots": lambda t, o: t.shots,
    "height": lambda t, o: _r(t.def_x, t.def_n),                    # Defensive Action Height Index
    "cb_height": lambda t, o: _r(t.cb_x, t.cb_n),                   # the same for centre-backs
    "sweeper": lambda t, o: t.gk_out,                               # goalkeeper actions outside the box
    "press": lambda t, o: -np.log(_r(o.build_passes, t.press_n.clip(lower=1))),   # fewer opponent passes per action = more pressing
    "intercept": lambda t, o: 100 * _r(t.interceptions, o.passes),
    "trap_x": lambda t, o: _r(t.prov_x, t.provoked),                # where its offsides were provoked
    "through_allowed": lambda t, o: 100 * _r(o.through, o.passes),
    "back3": lambda t, o: t.formation.astype(str).str.match(r"[35]").astype(float),
}


def indices(rows: pd.DataFrame) -> pd.DataFrame:
    t = rows.set_index(["match_id", "team"])
    o = rows.set_index(["match_id", "opp"]).loc[t.index]
    return pd.DataFrame({k: f(t, o.set_axis(t.index)) for k, f in INDEX.items()})


def profiles(rows: pd.DataFrame, m: pd.DataFrame, tuning: np.ndarray) -> dict[str, np.ndarray]:
    """name -> (n, 2): profile of the home and of the away team before each match of m. Weeks are learned only after they are forecast."""
    ix = indices(rows)
    vh = ix.loc[list(zip(m.match_id, m.home))].to_numpy(float); va = ix.loc[list(zip(m.match_id, m.away))].to_numpy(float)
    names = list(ix.columns)
    sd = np.nanstd(np.vstack([vh[tuning], va[tuning]]), axis=0)
    out = np.zeros((len(m), 2, len(names)))
    lg, team, old = {}, {}, {}
    before = {"2025/2026": "2024/2025", "2026/2027": "2025/2026"}
    everything = [np.zeros(len(names)), np.zeros(len(names))]
    for (w, c, s), g in sorted(m.groupby(["week", "competition", "season"]), key=lambda x: x[0]):
        L = lg.setdefault((c, s), [np.zeros(len(names)), np.zeros(len(names))])
        with np.errstate(invalid="ignore", divide="ignore"):
            base = np.where(everything[1] > 0, everything[0] / everything[1], 0.)
        mean = (L[0] + 20 * base) / (L[1] + 20)
        i = g.index.to_numpy()
        for j, col in enumerate(("home", "away")):
            for r, t in zip(i, g[col]):
                a = team.get((s, t))
                p = old.get((before.get(s), t))
                z = np.zeros(len(names)) if p is None else CARRY * p
                n = np.zeros(len(names)) if a is None else a[1]
                x = 0 if a is None else (a[0] - a[1] * mean) / sd
                out[r, j] = (x + K * z) / (n + K)
        for j, (col, v) in enumerate((("home", vh), ("away", va))):
            for r, t in zip(i, g[col]):
                ok = np.isfinite(v[r]); x = np.where(ok, v[r], 0.)
                a = team.setdefault((s, t), [np.zeros(len(names)), np.zeros(len(names))])
                a[0] += x; a[1] += ok; L[0] += x; L[1] += ok; everything[0] += x; everything[1] += ok
        for t in set(g.home) | set(g.away):              # latest standing of the season, read only in the next one
            a = team[(s, t)]; mean = L[0] / np.maximum(L[1], 1)
            p = old.get((before.get(s), t))
            old[(s, t)] = ((a[0] - a[1] * mean) / sd + (K * CARRY * p if p is not None else 0.)) / (a[1] + K)
    return {k: out[:, :, q] for q, k in enumerate(names)}
