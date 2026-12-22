"""One fit of C5.0 on every match of the snapshot, for any later match of the season.

    python -m fa_ml.vortex_joint_site.fit <player.csv> <vortex forecasts.pickle> <vortex protocol.json> <new output folder>

The model's own weekly walk makes the fit: a last, made-up week holds every possible pair of teams of each league, without results. So tau
and tau_h are chosen by the frozen rule, and the posterior rests on the finished matches only. The fit runs once per output folder.

The run on the site (parameters 8fc28a0df87e) was made on 2026-12-23 with these steps, started from a local script that held the paths; its
description lists the checksum of every file of fa_ml that was read.
"""
from __future__ import annotations

import hashlib
import json
import platform
import sys
import time
from datetime import timedelta
from pathlib import Path

import numpy as np
import scipy

from ..vortex_joint import inputs, shadow, synth
from ..vortex_joint import model as jm
from ..vortex_joint import walk as wk
from ..vortex_player import evaluate as ev
from ..vortex_player import model as md
from ..walkforward import week_start

ML = Path(__file__).parent.parent.parent


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def checksums() -> dict:
    """LF line ends, so the numbers are the same in git on every computer. This folder only calls the model and is left out."""
    return {str(f.relative_to(ML)).replace("\\", "/"): sha(f.read_bytes().replace(b"\r\n", b"\n")) for f in sorted((ML / "fa_ml").rglob("*"))
            if f.suffix in (".py", ".json") and f.parent.name != "vortex_joint_site"}


def combined(c: dict) -> str:
    return sha("".join(f"{h}  {n}\n" for n, h in sorted(c.items())).encode())


def strengths(line, t, delta) -> dict:
    """S-bar of every team: the average strength of its elevens so far, pulled toward 1 (specification 2.2)."""
    elevens = {}
    for i in np.flatnonzero(t.start):
        elevens.setdefault(int(t.team[i]), {}).setdefault(int(t.match[i]), []).append((int(t.player[i]), int(t.group[i])))
    bar = {}
    for k, v in sorted(elevens.items()):
        old = [(r := md.eleven(line, k, xi, delta))[0].sum() + r[4] for xi in v.values()]
        bar[str(k)] = float((inputs.PSEUDO + sum(old)) / (inputs.PSEUDO + len(old)))
    return bar


def with_all_pairs(s: wk.Season, week: str, day: float) -> tuple[wk.Season, list]:
    """The season and one more week with every pair of teams of each league, at log R = 0."""
    league = {}
    for l, pair in zip(s.g.league, s.g.team):  # noqa: E741
        league.setdefault(int(l), set()).update(int(x) for x in pair)
    pairs = [(l, h, o) for l in sorted(league) for h in sorted(league[l]) for o in sorted(league[l]) if h != o]  # noqa: E741
    n, teams = len(pairs), np.array([p[1:] for p in pairs])
    g = jm.Games(np.append(s.g.league, [p[0] for p in pairs]), np.concatenate([s.g.team, teams]), np.concatenate([s.g.y, np.zeros((n, 2), int)]), np.concatenate([s.g.x, np.zeros((n, 2))]))
    return wk.Season(np.append(s.match, -np.arange(1, n + 1)), np.append(s.day, np.full(n, day)), np.append(s.week, [week] * n), g,
                     np.concatenate([s.p, np.full((n, 2, 12), np.nan)]), np.concatenate([s.y, np.zeros((n, 2, 11), int)])), pairs


def main(argv) -> None:
    out, before, a = Path(argv[4]), checksums(), time.time()
    out.mkdir(parents=True)                     # refuses a folder that exists: a fit is never overwritten
    rows, blob, blob_sha, _ = ev.load(argv[1:4])
    t, M = md.table(rows), ev.team_means(blob, "C4")
    s = wk.Season.of(inputs.build(t, dict(ev.walk(t, M, "P3")["chosen"])))
    member = shadow._next_member(t, M, "P3")
    when = week_start(rows[-1]["kickoff"]) + timedelta(days=7)
    now = when.timestamp() / 86400
    line = md.fit(t, np.ones(len(rows), bool), now, *member[:2])
    S, pairs = with_all_pairs(s, when.date().isoformat(), now)
    r = wk.walk(S, c4=False)[-1]
    n = len(s.match)
    assert r.scored and np.array_equal(r.train, np.arange(n)) and len(r.now) == len(pairs)
    d, phi = r.c5.d, jm.phi_posterior(synth.phi_loglik(s).sum((0, 1)))
    if not all(np.isfinite(x).all() for x in (d["w"], d["m"], d["V"], d["e"], d["sigma"], d["rho"], phi.w)):
        raise SystemExit("a value is not finite")
    np.savez(out / "fit.npz", pairs=np.array(pairs), w=d["w"], e=d["e"], sigma=d["sigma"], rho=d["rho"], m=d["m"], V=d["V"])
    after = checksums()
    if after != before:
        raise SystemExit("the code changed during the fit")
    head = {"model": "C5.0 Joint", "specification": shadow.recipe()["specification"], "matches": n, "last_kickoff": rows[-1]["kickoff"].isoformat(), "member": r.c5_key, "points": len(d["w"]), "pairs": len(pairs),
            "summary": d["summary"], "phi": {"mean": float(phi.mean), "points": len(phi.x)}, "line_up": {"member": member, "state": shadow._state(line), "S_bar": strengths(line, t, member[3])}, "phi_grid": {"x": phi.x, "w": phi.w},
            "data": {"player_csv": sha(Path(argv[1]).read_bytes()), "c4_forecasts": blob_sha}, "software": {"python": platform.python_version(), "numpy": np.__version__, "scipy": scipy.__version__},
            "code_combined": combined(before), "code": before, "seconds": time.time() - a, "prior": {"e": "beta22", "rho": "wide"}, "parameters_sha256": sha((out / "fit.npz").read_bytes())}
    (out / "fit.json").write_text(json.dumps(head, default=shadow._plain) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps({k: head[k] for k in ("matches", "member", "points", "pairs", "summary", "phi", "seconds", "parameters_sha256")}, indent=1))


if __name__ == "__main__":
    main(sys.argv)
