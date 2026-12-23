"""Expected results for packages/analytics/test/value.test.ts, worked out another way than value.ts does it: every payout count by count,
the distribution from KAIROS's own Python code, the conservative EV from a distribution moved to the limits of the band.

    python -m fa_ml.kairos_value.parity        (in services/ml; rewrites packages/analytics/kairos-value/parity.json)

The fixture and its prices are examples, not real odds.
"""
import json
from pathlib import Path

import numpy as np

from fa_ml.kairos.engine import joint, total

FOLDER = Path(__file__).resolve().parents[4] / "packages" / "analytics" / "kairos-value"
CASES = [("home", 1.5, 1.60, 2.19), ("total", 3.5, 2.25, 1.58), ("away", 1.5, 1.58, 2.25), ("home", 2.5, 2.50, 1.47), ("total", 3.5, 2.30, 1.56),
         ("total", 4, 2.60, 1.45), ("total", 3.75, 2.25, 1.58), ("total", 3.25, 1.85, 1.85), ("total", 3.5, 1.75, 1.70), ("total", 3.5, 2.10, 1.66),
         ("home", 2.5, 3.10, 1.33), ("away", .5, 1.30, 3.20), ("total", 4.5, 3.05, 1.35), ("home", 1, 1.30, 3.4), ("away", .75, 1.5, 2.5)]


def pay(count, line, side, odds):
    """Net return of one unit. A quarter line is two half bets on the lines beside it."""
    lines = [line] if (line * 4) % 2 == 0 else [line - .25, line + .25]
    ahead = [count - x if side == "over" else x - count for x in lines]
    return sum(odds - 1 if d > 0 else 0 if d == 0 else -1 for d in ahead) / len(lines)


def moved(pmf, band, market, side):
    """The distribution with P(more than k) moved against the bet, for every k inside the band's range."""
    m, out = band["markets"][market], [1.0]
    for s in 1 - np.cumsum(pmf):
        if band["range"][0] <= s <= band["range"][1]:
            x = np.array([1, np.log(s / (1 - s))])
            c = 1 / (1 + np.exp(-(m["a"] * x[0] + m["b"] * x[1])))
            var = max(x @ np.array([[v[0], v[1]], [v[1], v[2]]]) @ x for v in m["cov"].values())
            h = band["critical"] * c * (1 - c) * var ** .5
            s = min(s, c) - h if side == "over" else max(s, c) + h
        out.append(s)
    return np.array(out[:-1]) - np.array(out[1:])


def main():
    band = json.loads((FOLDER / "band-1.0.json").read_text(encoding="utf-8"))
    table = joint(np.log([[2.0, 1.7]]), np.array([[[.05, .0005], [.0005, .05]]]), 23.398113339285747)
    pmf, cases = {"home": table[0].sum(1), "away": table[0].sum(0), "total": total(table)[0]}, []
    for market, line, over, under in CASES:
        p, overround = pmf[market], 1 / over + 1 / under - 1
        row = [market, line, over, under, overround]
        for side, odds in (("over", over), ("under", under)):
            returns = np.array([pay(k, line, side, odds) for k in range(len(p))])
            unit = np.array([pay(k, line, side, 2) for k in range(len(p))])
            win, lose = (p * np.maximum(unit, 0)).sum(), (p * np.maximum(-unit, 0)).sum()
            row.append([float(x) for x in (win / (win + lose), 1 - win - lose, (1 / odds) / (1 + overround), p @ returns, moved(p, band, market, side) @ returns)])
        cases.append(row)
    with open(FOLDER / "parity.json", "w", encoding="utf-8", newline="\n") as f:
        json.dump({"pmf": {k: [float(x) for x in v] for k, v in pmf.items()}, "cases": cases}, f)


if __name__ == "__main__":
    main()
