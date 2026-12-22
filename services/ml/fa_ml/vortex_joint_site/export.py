"""Turns one finished fit into the two files the site reads, and writes control forecasts made by the Python model. Fits nothing.

    python -m fa_ml.vortex_joint_site.export <fit.npz> <fit.json> <player.csv> <created_at, ISO> <packages/analytics/vortex-joint>

runs/<version>-<id>.json   everything small: posterior weights, phi, line-up parameters, where each pair of teams is found. The ID is the file's sha256.
runs/<version>-<id>.f64    the location effects of every pair of teams: for each pair and posterior point m_home, m_away, V_home, V_away, V_between
                           as little-endian float64, bit for bit as fitted. Its sha256 is inside the .json, so the ID covers both files.
parity.json                control forecasts for test/vortex-joint.test.ts: whole distributions of teams, starters and match total.

Files are never overwritten.
"""
from __future__ import annotations

import hashlib
import json
import math
import sys
from pathlib import Path

import numpy as np

from ..vortex_joint import candidates as cd
from ..vortex_joint import dist, shadow
from ..vortex_joint import model as jm
from ..vortex_player import model as md
from ..vortex_player import snapshot

NODES = 40          # as candidates.c5
SHOTS = 48          # P(Y = 0 ... 47) of a starter, as lineup.py and evaluate.py
TOTAL = 2 * dist.SIZE
RELEASE, MODEL = "1.0", "C5.0"
ABOUT = ("One model for the team and its players. Each team's shots depend on both teams, home advantage and the strength of the starting eleven against that team's usual one; "
         "the shots of the two teams are linked, and each total is divided among the eleven and the substitutes. Players therefore always add up to the team.")


def match_total(F: jm.Forecast, size: int = TOTAL, n: int = NODES) -> np.ndarray:
    """P(T_home + T_away = t), one row per match: a derived quantity of the same posterior, no new parameter.

    Given both intensities the sum is Poisson, so only the two correlated normals are integrated (n x n nodes for every point)."""
    z, w = dist.gh(n)
    mean, sh, so, r = F.parts()
    k, out = np.arange(size), np.zeros((mean.shape[1], size))
    u, v = (x.ravel() for x in np.meshgrid(z, z, indexing="ij"))
    W = np.outer(w, w).ravel()
    for i in range(mean.shape[1]):
        for j, wj in enumerate(F.w):
            a, b, c = sh[j, i], so[j, i], r[j, i]
            lam = mean[j, i, 0] * np.exp(a * u - a * a / 2) + mean[j, i, 1] * np.exp(b * (c * u + math.sqrt(1 - c * c) * v) - b * b / 2)
            out[i] += wj * (W @ np.exp(dist.poisson(k, lam[:, None])))
    return out


def shares(line: md.State, bar: dict, team: int, xi, delta):
    """As shadow.side: the shares of eleven and substitutes, S and log R."""
    raw, _, stay, _, q = md.eleven(line, team, xi, delta)
    S = float(raw.sum() + q)
    p = np.maximum(np.append(raw, q) / S, 1e-9)
    return p / p.sum(), S, math.log(S / bar[str(team)]), stay


def forecast(fit: dict, at: int, line: md.State, bar: dict, delta, phi: jm.Grid, teams, elevens) -> dict:
    """Both teams, their starters and the match total, by the research code itself."""
    side = [shares(line, bar, k, xi, delta) for k, xi in zip(teams, elevens)]
    g = jm.Games(np.zeros(1, int), np.array([teams]), np.zeros((1, 2), int), np.array([[s[2] for s in side]]))
    F = jm.Frozen(fit).predict(g, slice(at, at + 1))
    P, mean = F.pmf(NODES)[0], F.mean()[0]
    players = [cd.shares_table(s[0], phi, SHOTS)[0] for s in side]
    return {"mean": mean, "pmf": P, "total": match_total(F)[0], "players": [[P[h] @ B for B in players[h]] for h in (0, 1)], "shares": [s[0] for s in side], "strength": [s[1] for s in side], "stay": [s[3] for s in side]}


def controls(fit, head, line, phi, t, pairs, ids) -> list[dict]:
    """Real elevens in pairings of every league, some changed: an unknown player, two who swap positions, eleven players nobody knows."""
    delta, bar, out = head["line_up"]["member"][3], head["line_up"]["S_bar"], []
    last = {}
    for i in np.flatnonzero(t.start):
        last.setdefault(int(t.team[i]), {}).setdefault(int(t.match[i]), []).append((int(t.player[i]), int(t.group[i])))
    for n, at in enumerate(np.linspace(0, len(pairs) - 1, 12).astype(int)):
        league, h, o = (int(x) for x in pairs[at])
        el = [list(last[k].values())[-1 - n % 3][:] for k in (h, o)]
        if n % 3 == 1:
            el[0][3] = (999_999_999, el[0][3][1])
            el[1][8], el[1][10] = (el[1][8][0], el[1][10][1]), (el[1][10][0], el[1][8][1])
        if n == 11:
            el[1] = [(999_999_000 + j, g) for j, (_, g) in enumerate(el[1])]
        f = forecast(fit, at, line, bar, delta, phi, (h, o), el)
        cut = lambda p: [float(x) for x in p[:int(np.flatnonzero(p > 1e-14).max()) + 1]]  # noqa: E731
        out.append({"run": ids, "competition": league, "teams": [h, o], "lineups": [[{"id": p, "group": md.GROUPS[g]} for p, g in xi] for xi in el], "strength": f["strength"], "mean": f["mean"].tolist(),
                    "shares": [s.tolist() for s in f["shares"]], "minutes": [(90 * s).tolist() for s in f["stay"]], "pmf": [cut(p) for p in f["pmf"]], "total": cut(f["total"]), "players": [[cut(p) for p in side] for side in f["players"]]})
    return out


def main(argv) -> None:
    npz, js, created, out = Path(argv[1]), Path(argv[2]), argv[4], Path(argv[5])
    head, z = json.loads(js.read_text(encoding="utf-8")), np.load(npz)
    sha = lambda b: hashlib.sha256(b).hexdigest()  # noqa: E731
    rows = snapshot.load(argv[3])
    if sha(npz.read_bytes()) != head["parameters_sha256"] or sha(Path(argv[3]).read_bytes()) != head["data"]["player_csv"]:
        raise SystemExit("the parameters or the data are not those of this fit")
    changed = [n for n, h in head["code"].items() if sha((shadow.ML.parent / n).read_bytes().replace(b"\r\n", b"\n")) != h]
    if changed:
        raise SystemExit(f"the code is not the one of this fit: {changed}")
    fit, pairs = {k: z[k] for k in ("w", "e", "sigma", "rho", "m", "V")}, z["pairs"]
    man, line = snapshot.manifest(rows), shadow._back({**head["line_up"]["state"]})
    phi = jm.Grid(np.array(head["phi_grid"]["x"]), np.array(head["phi_grid"]["w"])).gauss()
    nodes = dist.gh(NODES)
    leagues = {}
    for i, (c, h, _) in enumerate(pairs.tolist()):
        leagues.setdefault(str(c), {"first": i, "teams": []})["teams"] += [] if h in leagues[str(c)]["teams"] else [h]
    for v in leagues.values():
        n = len(v["teams"])
        assert pairs[v["first"]:v["first"] + n * (n - 1), 1:].tolist() == [[h, o] for h in v["teams"] for o in v["teams"] if h != o]
    V = fit["V"]
    assert np.allclose(V[..., 0, 1], V[..., 1, 0], rtol=0, atol=1e-15)
    raw = np.stack([fit["m"][..., 0], fit["m"][..., 1], V[..., 0, 0], V[..., 1, 1], V[..., 0, 1]], -1).transpose(1, 0, 2).astype("<f8").tobytes()
    st, by = head["line_up"]["state"], lambda v: dict(zip(md.GROUPS, v))
    k, h, _, delta, _ = head["line_up"]["member"]
    version = f"vortex-joint-{RELEASE}-{MODEL}"
    run = {"engine": "vortex-joint", "release": RELEASE, "model": MODEL, "version": version, "name": "Joint", "status": "Experimental", "about": ABOUT, "markets": ["team_shots_total", "player_shots"], "stat_key": "shotsTotal",
           "training": {"seasons": man["seasons"], "matches": man["matches"], "matches_by_competition": man["matches_by_competition"], "players": man["players"], "first_kickoff": man["first_kickoff"], "trained_until": man["last_kickoff"], "snapshot": man["fingerprint"]},
           "settings": {"prior_matches": k, "half_life_days": h, "position_weight": delta, "team_member": head["member"], "prior_e": head["prior"]["e"], "prior_rho": head["prior"]["rho"]},
           "summary": {**head["summary"], "phi": head["phi"]["mean"]},
           "provenance": {"created_at": created, "specification": head["specification"], "fit_sha256": head["parameters_sha256"], "fit_description_sha256": sha(js.read_bytes()), "code_sha256": head["code_combined"], "data": head["data"], "software": head["software"]},
           "numbers": {"sha256": sha(raw), "bytes": len(raw), "pairs": len(pairs), "points": len(fit["w"]), "order": ["m_home", "m_away", "v_home", "v_away", "v_between"]},
           "leagues": leagues,
           "posterior": {n: fit[n].tolist() for n in ("w", "e", "sigma", "rho")}, "phi": {"x": phi.x.tolist(), "w": phi.w.tolist()}, "normal": {"x": nodes[0].tolist(), "w": nodes[1].tolist()},
           "line_up": {"level": st["level"], "position_rate": by(st["q0"]), "position_stay": by(st["stay"]), "substitutes_share": st["subs"], "substitutes_share_mean": st["subs_mean"], "usual_strength": head["line_up"]["S_bar"],
                       # id: [shots, exposure, usual position, expected stay, starts, appearances]; shots and exposure are weighted by age
                       "players": {i: [a, b, md.GROUPS[u] if u >= 0 else None, m if n else None, n, c] for i, (a, b, u, m, n, c) in st["players"].items()}}}
    text = json.dumps(run, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    rid = sha(text)
    (out / "runs").mkdir(parents=True, exist_ok=True)
    for end, b in ((".f64", raw), (".json", text)):
        with open(out / "runs" / f"{version}-{rid[:12]}{end}", "xb") as f:
            f.write(b)
    with open(out / "parity.json", "x", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(controls(fit, head, line, phi, md.table(rows), pairs, rid)) + "\n")
    print(rid, len(text), len(raw), sha(raw))


if __name__ == "__main__":
    main(sys.argv)
