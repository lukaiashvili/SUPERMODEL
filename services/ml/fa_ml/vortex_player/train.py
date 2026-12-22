"""Trains the vortex-player models on the whole snapshot and writes one immutable file per run.

    python -m fa_ml.vortex_player.train <player.csv> <vortex forecasts.pickle> <vortex protocol.json> <protocol.json> <report.json> <packages/analytics/vortex-player>

The settings are the grid member with the best likelihood over every forecast week, the step after the last week of the test. The run ID is
the sha256 of the file. Files are never overwritten; training again on more matches adds new files.
"""
from __future__ import annotations

import hashlib
import json
import platform
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from ..metrics import quantile
from ..walkforward import week_start
from . import evaluate as ev
from . import model as md
from . import snapshot

RELEASE = "1.0"
# code -> (name, what it does)
MODELS = {
    "P0": ("Position average", "Every starter gets the average of his position. Knows nothing about the player, his team or the opponent."),
    "P1": ("Player average", "The player's own shots per match, pulled toward his position. Ignores team, opponent and team-mates."),
    "P2": ("Line-up share, fixed total", "The chosen team forecast is divided among the eleven and the substitutes. The players always add up to the team forecast."),
    "P3": ("Line-up share, open total", "As P2, but a stronger or weaker eleven also moves the total, and the position you assign counts by half."),
}


def best_member(t, M, name) -> tuple:
    mode, grid, _ = ev.CANDIDATES[name]
    ll = defaultdict(float)
    for _, train, week, now in ev.weeks(t):
        ix, got = ev.forecast_week(t, train, week, now, M, mode, grid) if train.any() else ([], {})
        for g, (mu, d, nd, *_) in got.items():
            ok = ~np.isnan(t.y[ix])
            ll[g] += float(md.log_pmf(t.y[ix][ok], mu[ok], d[ok], nd[ok]).sum())
    return max(grid, key=lambda g: ll[g])


def params(s: md.State) -> dict:
    r = lambda x: round(float(x), 8)  # noqa: E731
    return {"level": r(s.level), "position_rate": dict(zip(md.GROUPS, map(r, s.q0))), "position_stay": dict(zip(md.GROUPS, map(r, s.stay))),
            "stay_nodes": {g: [r(x) for x in n] for g, n in zip(md.GROUPS, s.nodes)}, "substitute_rate": r(s.sub_rate),
            "substitutes_share": {str(k): r(v) for k, v in sorted(s.subs.items())}, "substitutes_share_mean": r(s.subs_mean),
            # id: [shots, exposure, usual position, expected stay, starts, appearances]; shots and exposure are weighted by age if half_life is set
            "players": {str(k): [r(a), r(b), md.GROUPS[u] if u >= 0 else None, r(m) if n else None, n, c] for k, (a, b, u, m, n, c) in sorted(s.players.items())}}


def rebuilt(p: dict, mode, k) -> md.State:
    """The state as the file holds it, so that the parity numbers come from the rounded values the site reads."""
    v = lambda d: np.array([d[g] for g in md.GROUPS])  # noqa: E731
    pl = {int(i): (a, b, md.GROUPS.index(u) if u else -1, m if m is not None else np.nan, n, c) for i, (a, b, u, m, n, c) in p["players"].items()}
    return md.State(mode, k, p["level"], v(p["position_rate"]), p["substitute_rate"], v(p["position_stay"]), v(p["stay_nodes"]), pl, {int(i): x for i, x in p["substitutes_share"].items()}, p["substitutes_share_mean"])


def evidence(rep, name) -> dict:
    p = rep["primary"]
    keep = ("n", "crps", "log_loss", "mae", "rmse", "bias", "coverage", "over")
    vs = p["vs_P1"].get(name)
    return {"test": "walk-forward on 2026/27, actual starting elevens assumed known before kickoff", "matches": p["matches"], "scores": {k: p["scores"][name][k] for k in keep},
            "vs_P1": vs and {"crps_pct": vs["crps_pct"]["value"], "ci": vs["crps_pct"]["ci"], "p_holm": vs.get("p_holm"), "proven": vs.get("proven", False)},
            "by_league": {k: {"n": v["n"], "crps": v[name]["crps"], "mae": v[name]["mae"]} for k, v in rep["groups"]["league"].items()},
            "by_position": {k: {"n": v["n"], "crps": v[name]["crps"], "mae": v[name]["mae"]} for k, v in rep["groups"]["position"].items()}}


def parity(t, runs) -> list[dict]:
    """Forecasts of real elevens by every run, for the test of the TypeScript code."""
    out, st = [], np.flatnonzero(t.start)
    sides = sorted({(int(t.match[i]), int(t.team[i])) for i in st})
    for n, (rid, run) in runs.items():
        se = run["settings"]
        s = rebuilt(run["parameters"], run["mode"], se["prior_matches"])
        for m, team in sides[::211]:
            ix = [i for i in st if t.match[i] == m and t.team[i] == team]
            xi = [(int(t.player[i]), int(t.group[i])) for i in ix]
            xi[3] = (999_999_999, xi[3][1])                                     # a player nobody has seen
            xi[8], xi[10] = (xi[8][0], xi[10][1]), (xi[10][0], xi[8][1])          # and two who swap positions
            raw, shape, stay, nodes, subs = md.eleven(s, team, xi, se["position_weight"])
            mean, bench = md.means(raw, subs, 13.7, se["kappa"]) if run["mode"] == "share" else (raw, raw.sum() * subs / (1 - subs))
            disp = md.dispersion(shape, se["alpha"])
            row = {"run": rid, "team": team, "team_expected": 13.7, "strength": float(raw.sum() + subs) if run["mode"] == "share" else None, "substitutes": float(bench), "players": []}
            for (p, g), a, d, v, c in zip(xi, mean, disp, stay, nodes):
                f = md.pmf(a, d, c)
                row["players"].append({"id": p, "group": md.GROUPS[g], "mean": float(a), "minutes": float(90 * v), "p0": float(f[0]), "over15": float(1 - f[:2].sum()), "q": [quantile(f, x) for x in (0.025, 0.1, 0.9, 0.975)]})
            out.append(row)
    return out


def main(argv) -> None:
    rows, blob, sha, vortex = ev.load(argv[1:4])
    proto, rep = Path(argv[4]), json.loads(Path(argv[5]).read_text(encoding="utf-8"))
    frozen = json.loads(proto.read_text(encoding="utf-8"))
    if rep["snapshot"] != snapshot.fingerprint(rows) or json.loads(json.dumps(ev.protocol(rows, sha, vortex))) != frozen:
        raise ValueError("the snapshot is not the one the recipes were tested on")
    out, src = Path(argv[6]), Path(__file__).parent
    man = snapshot.manifest(rows)
    t, M = md.table(rows), ev.team_means(blob, ev.TEAM_RUN)
    when = week_start(rows[-1]["kickoff"]) + timedelta(days=7)
    prov = {"created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "code_sha256": hashlib.sha256(b"".join(p.read_bytes().replace(b"\r", b"") for p in sorted(src.glob("*.py")))).hexdigest(),
            "protocol_sha256": rep["protocol_sha256"], "team_forecasts_sha256": sha, "python": platform.python_version(), "numpy": np.__version__}
    (out / "runs").mkdir(parents=True, exist_ok=True)
    runs = {}
    for name, (title, about) in MODELS.items():
        k, h, kappa, delta, alpha = best_member(t, M, name)
        mode = ev.CANDIDATES[name][0]
        s = md.fit(t, np.ones(len(rows), bool), when.timestamp() / 86400, k, h, mode)
        run = {"engine": "vortex-player", "release": RELEASE, "model": name, "version": f"vortex-player-{RELEASE}-{name}", "name": title, "about": about, "market": "player_shots", "stat_key": "shotsTotal", "mode": mode,
               "training": {"seasons": man["seasons"], "matches": man["matches"], "matches_by_competition": man["matches_by_competition"], "players": man["players"], "first_kickoff": man["first_kickoff"], "trained_until": man["last_kickoff"], "as_of": when.isoformat(), "snapshot": man["fingerprint"]},
               "settings": {"prior_matches": k, "half_life_days": h, "kappa": kappa, "position_weight": delta, "alpha": alpha}, "evaluation": evidence(rep, name), "provenance": prov, "parameters": params(s)}
        text = json.dumps(run, separators=(",", ":"), ensure_ascii=False).encode()
        rid = hashlib.sha256(text).hexdigest()
        with open(out / "runs" / f"{run['version']}-{rid[:12]}.json", "xb") as f:
            f.write(text)
        runs[name] = (rid, run)
        print(name, rid, run["settings"], len(text))
    (out / "parity.json").write_text(json.dumps(parity(t, runs)) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main(sys.argv)
