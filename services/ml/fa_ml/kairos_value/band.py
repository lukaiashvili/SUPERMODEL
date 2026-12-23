"""How far the probabilities of KAIROS I may be off on average: the uncertainty behind the conservative EV of packages/analytics/src/value.ts.

    python -m fa_ml.kairos_value.band <research folder> <KAIROS I model file> <out.json>

Reads the research table of KAIROS and its frozen settings, repeats its week-by-week forecasts and writes one file. KAIROS itself is not fitted,
tuned or changed, and no bookmaker price is used: there is no history of offside prices yet.

For every market the calibration curve logit P(over) = a + b logit p is fitted on all half lines with 0.1 <= p <= 0.9 of the final block (weeks from
2026-11-03) only: its matches were used neither to tune KAIROS nor to choose its structure. They were seen once, when KAIROS I was preferred to
KAIROS II. The earlier matches of the season (block V) were tuned on, so they would make KAIROS look better than it is and are left out here.
Only the league check against a team average uses both blocks: a league has too few matches in the final one. It is not an independent test.
Matches of one league and week share clubs' form and learned state, so whole league-weeks are drawn again (bootstrap), and as a check for slower
drift whole league-months; the larger standard error counts. `critical` is the 95% quantile of the largest standardised deviation over the whole
range and all three markets together, from the same draws: both sides, every line and the choice of the best market are covered at once.
What this cannot measure: how far one single match is off, and what a bookmaker knows that KAIROS does not.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from ..kairos import walk as W
from ..kairos.engine import DEFAULTS, joint, total

LEAGUES = {2: "Premier League", 4: "LaLiga", 5: "Serie A", 3: "Bundesliga", 22: "Ligue 1"}
RANGE, DRAWS, LINES = (.1, .9), 3000, np.arange(.5, 9, 1)
logit, expit = lambda p: np.log(p / (1 - p)), lambda x: 1 / (1 + np.exp(-x))


def fit(x, y, w):
    """Weighted logistic regression of y on 1 and x."""
    X, be = np.c_[np.ones(len(x)), x], np.array([0., 1.])
    for _ in range(40):
        p = expit(X @ be)
        step = np.linalg.solve((X * (w * p * (1 - p))[:, None]).T @ X, X.T @ (w * (y - p)))
        be = be + step
        if abs(step).max() < 1e-9:
            break
    return be


def curves(over, counts, key):
    """Per market a, b and their covariance over resampled clusters, and the simultaneous critical value."""
    c = np.unique(key, return_inverse=True)[1]
    n, rng, grid = c.max() + 1, np.random.default_rng(7), logit(np.linspace(*RANGE, 41))
    draws = [np.bincount(rng.integers(0, n, n), minlength=n).astype(float) for _ in range(DRAWS)]
    out, dev = {}, []
    for side, P in over.items():
        y, ok = (counts[side][:, None] > LINES).astype(float), (P >= RANGE[0]) & (P <= RANGE[1])
        cc, x, y = np.repeat(c[:, None], len(LINES), 1)[ok], logit(P[ok]), y[ok]
        be, bs = fit(x, y, np.ones(len(x))), np.array([fit(x, y, w[cc]) for w in draws])
        cur = expit(bs[:, :1] + bs[:, 1:] * grid)
        dev.append(np.abs(cur - expit(be[0] + be[1] * grid)) / cur.std(0))
        v = np.cov(bs.T)
        out[side] = {"a": be[0], "b": be[1], "cov": [v[0, 0], v[0, 1], v[1, 1]]}
    return out, float(np.quantile(np.concatenate(dev, 1).max(1), .95)), int(n)


def main(folder: str, model_file: str, target: str):
    H, model_id = Path(folder), hashlib.sha256(Path(model_file).read_bytes()).hexdigest()
    r = pd.read_csv(H / "rows.csv", low_memory=False)
    r["k"], r["week"] = pd.to_datetime(r.k, utc=True), pd.to_datetime(r.week)
    r["manager"] = r.manager.where(r.manager.notna(), None)
    m = W.matches(r)
    use, final, prm = np.isin(W.block(m), ["V", "F"]), W.block(m) == "F", json.loads((H / "frozen.json").read_text())["params"]
    eta, V, _ = W.run(W.batches(m), len(m), prm["KAIROS I"], fresh=False)
    t, team = joint(eta, V, prm["KAIROS I"]["size"]), W.baseline(m, "team", *prm["B_team"])
    yh, ya = m.yh.to_numpy(), m.ya.to_numpy()
    pmf = {"home": t.sum(2), "away": t.sum(1), "total": total(t)}
    over = {s: np.stack([1 - p[final][:, :int(q + .5)].sum(1) for q in LINES], 1) for s, p in pmf.items()}
    counts = {"home": yh[final], "away": ya[final], "total": (yh + ya)[final]}
    comp = m.competition.to_numpy()
    week = np.array([f"{c}/{w:%Y-%m-%d}" for c, w in zip(comp, m.week)])
    month = np.array([k[:-3] for k in week])
    a, ca, na = curves(over, counts, week[final])
    b, cb, nb = curves(over, counts, month[final])
    gain = -np.log(t[np.arange(len(t)), yh, ya]) + np.log(team[np.arange(len(t)), yh, ya])
    leagues = {}
    for c, name in LEAGUES.items():
        u = use & (comp == c)
        g = np.unique(week[u], return_inverse=True)[1]
        s, n = np.bincount(g, gain[u]), np.bincount(g)
        pick = np.random.default_rng(7).integers(0, len(n), (20000, len(n)))
        up = float(np.quantile(s[pick].sum(1) / n[pick].sum(1), .95))
        leagues[str(c)] = {"name": name, "matches": int(u.sum()), "logScoreVsTeamAverage": round(float(gain[u].mean()), 4), "upper95": round(up, 4), "demonstrated": up < 0}
    cut = lambda v: [float(f"{x:.8g}") for x in v]
    out = {
        "version": "kairos-band-1.1", "modelId": model_id,
        "method": "Simultaneous 95% band of the average calibration curve (all half lines, both sides, all three markets), larger of league-week and league-month bootstrap, on matches KAIROS was not tuned on",
        "evidence": {"matches": int(final.sum()), "from": m.k[final].min().isoformat(), "until": m.k[final].max().isoformat(), "leagueWeeks": na, "leagueMonths": nb, "draws": DRAWS},
        "range": list(RANGE), "critical": round(max(ca, cb), 4),
        "markets": {s: {"a": cut([a[s]["a"]])[0], "b": cut([a[s]["b"]])[0], "cov": {"leagueWeek": cut(a[s]["cov"]), "leagueMonth": cut(b[s]["cov"])}} for s in pmf},
        "leagues": leagues,
    }
    Path(target).write_text(json.dumps(out, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:4])