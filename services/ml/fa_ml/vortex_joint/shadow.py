"""Shadow evaluation (specification 6.3): the state of every candidate is frozen before the first kickoff of a week and scored later.

    python -m fa_ml.vortex_joint.shadow recipe <shadow dir>                                       freezes code, priors, grids: recipe.json
    python -m fa_ml.vortex_joint.shadow freeze <shadow dir> <player.csv> <fixtures.csv>           one week: <week>.json, before its first kickoff
    python -m fa_ml.vortex_joint.shadow score  <shadow dir> <week> <player.csv>                   after the week: class L, the line-ups that really started
    python -m fa_ml.vortex_joint.shadow verify <shadow dir>                                       every file against the chain of hashes

fixtures.csv: source_match_id, competition_id, kickoff_at (ISO, UTC), home_id, away_id. A file is written once and never opened for
writing again. ledger.jsonl gets one line per file with its sha256 and the hash of the line before, so a later change of any file or
line breaks the chain. The hash of each week is also posted to the project thread, outside this computer, before the first kickoff.
"""
from __future__ import annotations

import csv
import hashlib
import json
import platform
import sys
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import scipy

from ..vortex_player import evaluate as ev
from ..vortex_player import model as md
from ..walkforward import week_start
from . import evaluate as el
from . import inputs, synth
from . import model as jm
from . import walk as wk

VERSION = "shadow-1"
ML = Path(__file__).parent.parent
CODE = ["vortex_joint/*.py", "vortex_joint/protocol.json", "vortex_player/model.py", "vortex_player/evaluate.py", "vortex_player/snapshot.py", "vortex_player/protocol.json",
        "vortex/*.py", "vortex/protocol.json", "matchup.py", "walkforward.py", "metrics.py", "models.py", "baselines.py", "phase_b_audit.py", "dataset.py"]


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def code() -> dict:
    return {str(f.relative_to(ML)).replace("\\", "/"): sha(f.read_bytes().replace(b"\r\n", b"\n")) for p in CODE for f in sorted(ML.glob(p))}


def utcnow():
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------- append-only files
def ledger(d: Path) -> list[dict]:
    f = d / "ledger.jsonl"
    return [json.loads(x) for x in f.read_text(encoding="utf-8").splitlines()] if f.exists() else []


def add(d: Path, name: str, data: dict, **more) -> dict:
    raw = (json.dumps(data, indent=None, separators=(",", ":"), default=_plain) + "\n").encode()
    with open(d / name, "xb") as f:             # x: refuses a name that exists
        f.write(raw)
    old = ledger(d)
    line = {"n": len(old), "file": name, "sha256": sha(raw), "written_at": utcnow().isoformat(timespec="seconds"), **more, "previous": old[-1]["line"] if old else ""}
    line["line"] = sha(json.dumps(line, sort_keys=True).encode())
    with open(d / "ledger.jsonl", "a", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(line) + "\n")
    return line


def verify(d: Path) -> list[str]:
    bad, prev = [], ""
    for i, x in enumerate(ledger(d)):
        body = {k: v for k, v in x.items() if k != "line"}
        if x["n"] != i or x["previous"] != prev or sha(json.dumps(body, sort_keys=True).encode()) != x["line"]:
            bad.append(f"line {i} of the ledger")
        f = d / x["file"]
        if not f.exists() or sha(f.read_bytes()) != x["sha256"]:
            bad.append(x["file"])
        prev = x["line"]
    return bad


def _plain(v):
    if isinstance(v, np.ndarray):
        return v.tolist()
    if isinstance(v, np.generic):
        return v.item()
    raise TypeError(type(v))


def recipe() -> dict:
    return {"version": VERSION, "specification": json.loads((Path(__file__).parent / "protocol.json").read_text(encoding="utf-8"))["specification"], "code": code(),
            "models": ["C4-P2", "C4-P3", *[m for m in ("T0", "T1", "T2", "T3", "A1", "C5.0", "X1", "X2", "X3", "X4")]],
            "refit": "every week, on the matches that finished before its first kickoff; C4 is refitted the same way outside Production",
            "classes": {"L": "state frozen before the week, line-ups that really started added afterwards", "P": "line-up entered by hand and frozen before kickoff"},
            "late": "a week that is frozen after its first kickoff, or missed, does not count in L or P", "looks": [100, 300], "claims": "difference and 95% interval only",
            "software": {"python": platform.python_version(), "numpy": np.__version__, "scipy": scipy.__version__}}


# ---------------------------------------------------------------- freeze
def fixtures(path) -> list[dict]:
    out = []
    for r in csv.DictReader(open(path, encoding="utf-8-sig")):
        out.append({"match": int(r["source_match_id"]), "league": int(r["competition_id"]), "kickoff": datetime.fromisoformat(r["kickoff_at"]).astimezone(timezone.utc), "home": int(r["home_id"]), "away": int(r["away_id"])})
    out.sort(key=lambda r: (r["kickoff"], r["match"]))
    if not out or len({week_start(r["kickoff"]) for r in out}) != 1 or len({r["match"] for r in out}) != len(out):
        raise ValueError("fixtures of exactly one week are needed, each once")
    return out


def _state(s: md.State) -> dict:
    return {k: getattr(s, k) for k in ("mode", "k", "level", "sub_rate", "subs_mean")} | {"q0": s.q0, "stay": s.stay, "nodes": s.nodes, "players": {str(k): list(v) for k, v in s.players.items()}, "subs": {str(k): v for k, v in s.subs.items()}}


def _back(d) -> md.State:
    return md.State(d["mode"], d["k"], d["level"], np.array(d["q0"]), d["sub_rate"], np.array(d["stay"]), np.array(d["nodes"]), {int(k): tuple(v) for k, v in d["players"].items()}, {int(k): v for k, v in d["subs"].items()}, d["subs_mean"])


def state(rows, fx: list[dict]) -> dict:
    """Everything the candidates know at the week's first kickoff. Rows of the week itself or later are refused."""
    first = fx[0]["kickoff"]
    if any(r["kickoff"] + timedelta(hours=3) > first for r in rows):
        raise ValueError("the player file holds matches that had not finished before the week's first kickoff")
    t = md.table(rows)
    week = week_start(first).date().isoformat()
    # earlier weeks give C4's forecasts, from which P2 and P3 choose their members, and these give S, R and p
    base = wk.Season.of(inputs.build(t, {}))
    g0 = base.g
    team = np.array([[f["home"], f["away"]] for f in fx])
    day = np.array([f["kickoff"].timestamp() / 86400 for f in fx])
    blank = np.zeros((len(fx), 2))

    def extended(s):
        g = jm.Games(np.append(s.g.league, [f["league"] for f in fx]), np.concatenate([s.g.team, team]), np.concatenate([s.g.y, blank.astype(int)]), np.concatenate([s.g.x, blank]))
        return wk.Season(np.append(s.match, [f["match"] for f in fx]), np.append(s.day, day), np.append(s.week, [week] * len(fx)), g, np.concatenate([s.p, np.full((len(fx), 2, 12), np.nan)]), np.concatenate([s.y, np.zeros((len(fx), 2, 11), int)]))
    C4 = wk.walk(extended(base), c5=False)
    M = {(int(base.match[i]), int(g0.team[i, h])): float(r.M[k, h]) for r in C4[:-1] if r.scored for k, i in enumerate(r.now) for h in (0, 1)}
    members, chosen = {}, {}
    for n in ("P2", "P3"):
        res = ev.walk(t, M, n)
        chosen[n], members[n] = dict(res["chosen"]), _next_member(t, M, n)
    sides = inputs.build(t, chosen["P3"])
    s = extended(wk.Season.of(sides))
    last = wk.walk(s, c4=False)[-1]
    r = C4[-1]
    if last.week != week or not last.scored:
        raise ValueError("this week cannot be forecast")
    train = np.arange(len(base.match))
    if not np.array_equal(last.train, train):
        raise ValueError("some earlier matches were left out")
    hist = wk.Season.of(sides)
    ll, lp = synth.phi_loglik(hist), el.played_loglik(t, hist, sides)
    K, H = members["P3"][:2]
    line = md.fit(t, np.ones(len(rows), bool), day.min(), K, H)
    bar = {}
    past = {}
    for i in np.flatnonzero(t.start):
        past.setdefault(int(t.team[i]), {}).setdefault(int(t.match[i]), []).append((int(t.player[i]), int(t.group[i])))
    for k in sorted({*team.ravel().tolist()}):
        old = []
        for xi in past.get(k, {}).values():
            raw, _, _, _, q = md.eleven(line, k, xi, members["P3"][3])
            old.append(raw.sum() + q)
        bar[str(k)] = float((inputs.PSEUDO + sum(old)) / (inputs.PSEUDO + len(old)))
    kh2 = members["P2"][:2]
    pi, pM = r.past
    return {"version": VERSION, "week": week, "first_kickoff": first.isoformat(), "matches_known": len(base.match), "last_known_kickoff": max(x["kickoff"] for x in rows).isoformat(),
            "fixtures": [{**f, "kickoff": f["kickoff"].isoformat()} for f in fx],
            "C4": {"member": r.c4_key, "M": r.M, "alpha": r.alpha, "rho_c": r.rho_c, "past": {"y": g0.y[pi], "x": s.g.x[pi], "M": pM}},
            "C5.0": {"member": last.c5_key, **last.c5.d},          # log R is added when the line-up is known
            "phi": _grid(jm.phi_posterior(ll.sum((0, 1)))), "phi_played": _grid(jm.phi_posterior(lp.sum((0, 1)))),
            "line_up": {"member": members["P3"], "state": _state(line), "S_bar": bar}, "P2": {"member": members["P2"], "state": None if kh2 == (K, H) else _state(md.fit(t, np.ones(len(rows), bool), day.min(), *kh2))}}


def _grid(g):
    return {"x": g.x, "w": g.w}


def _next_member(t, M, name):
    """The member the coming week would use: ev.walk's choice after the last known week."""
    fake = replace(t, day=np.append(t.day, 0)[:-1])
    from collections import defaultdict
    mode, grid, default = ev.CANDIDATES[name]
    ll, n = defaultdict(float), 0
    for w, train, week, now in ev.weeks(fake):
        if not train.any():
            continue
        ix, got = ev.forecast_week(t, train, week, now, M, mode, grid)
        if not len(ix):
            continue
        ok = ~np.isnan(t.y[ix])
        for k, (mu, d, nd, *_) in got.items():
            ll[k] += float(md.log_pmf(t.y[ix][ok], mu[ok], d[ok], nd[ok]).sum())
        n += int(ok.sum())
    return max(grid, key=lambda k: ll[k]) if n >= ev.MIN_ROWS else default


# ---------------------------------------------------------------- score
def side(st, line, fx, home, xi, y, T, day=0.0) -> inputs.Side:
    """xi: (player, position group) of the eleven."""
    team, opp = (fx["home"], fx["away"]) if home else (fx["away"], fx["home"])
    raw, _, stay, nodes, q = md.eleven(line, team, xi, st["line_up"]["member"][3])
    S = float(raw.sum() + q)
    p = np.maximum(np.append(raw, q) / S, 1e-9)
    bar = st["line_up"]["S_bar"][str(team)]
    return inputs.Side(fx["match"], team, opp, fx["league"], int(home), st["week"], day, 0, S, bar, S / bar, p / p.sum(), raw, stay, nodes, np.array([k for k, _ in xi]), np.array([g for _, g in xi]), np.array(y, int), int(T))


def score(st, rows, only=None) -> tuple[dict, list[int]]:
    """Scores of every candidate for the matches of the week that have been played (class L)."""
    t = md.table([r for r in rows if r["source_match_id"] in {f["match"] for f in st["fixtures"]}])
    line, S, keep = _back(st["line_up"]["state"]), {}, []
    for j, f in enumerate(st["fixtures"]):
        if only is not None and f["match"] not in only:
            continue
        ok = []
        for home in (1, 0):
            k = f["home"] if home else f["away"]
            ix = np.flatnonzero((t.match == f["match"]) & (t.team == k) & t.start)
            if len(ix) == 11 and not np.isnan(t.y[ix]).any():
                ok.append(side(st, line, f, home, [(int(t.player[i]), int(t.group[i])) for i in ix], t.y[ix], t.team_shots[ix[0]], j))
        if len(ok) == 2:
            keep.append(j)
            for x in ok:
                S[f["match"], x.team] = x
    week = wk.Season.of(S)
    c4, n = st["C4"], len(st["C4"]["past"]["y"])
    p = {k: np.array(v) for k, v in c4["past"].items()}
    g = jm.Games(np.append(np.zeros(n, int), week.g.league), np.concatenate([np.zeros((n, 2), int), week.g.team]), np.concatenate([p["y"].reshape(n, 2), week.g.y]), np.concatenate([p["x"].reshape(n, 2), week.g.x]))
    s = wk.Season(np.append(np.zeros(n, int), week.match), np.append(np.zeros(n), week.day), np.append([""] * n, week.week), g, np.concatenate([np.full((n, 2, 12), np.nan), week.p]), np.concatenate([np.zeros((n, 2, 11), int), week.y]))
    now = np.arange(n, n + len(keep))
    order = [next(k for k in keep if st["fixtures"][k]["match"] == m) for m in week.match]
    c5 = {k: np.array(v) if isinstance(v, list) else v for k, v in st["C5.0"].items()}
    c5["m"], c5["V"] = c5["m"][:, order], c5["V"][:, order]
    M = np.array(c4["M"])[order]
    r = wk.Week(st["week"], np.arange(n), now, True, c4["member"], M, c4["alpha"], c4["rho_c"], past=(np.arange(n), p["M"].reshape(n, 2)))
    phi, pl = (jm.Grid(np.array(st[k]["x"]), np.array(st[k]["w"])) for k in ("phi", "phi_played"))
    _, _, res = el.score_week((r, s, [[S[int(m), int(s.g.team[n + a, h])] for h in (0, 1)] for a, m in enumerate(week.match)], phi.gauss(), pl, {"C5.0": jm.Frozen(c5)}))
    res = {k: v for k, v in res.items() if ":" not in k and "minutes" not in k}
    for name in el.OLD:
        res[name] = el.score_old(t, _old(st, t, name, S, {int(m): M[a] for a, m in enumerate(week.match)}, week), s, {"now": now}, name)
        res[name].update({k: res["T1"][k] for k in ("mean", "crps", "ll", "pit")})
    return res, [int(m) for m in week.match]


def _old(st, t, name, S, M, week):
    """Means and dispersions of C4-P2 or C4-P3 in the shape ev.walk returns them."""
    d = st["P2"] if name == "C4-P2" else st["line_up"]
    line = _back(d["state"] or st["line_up"]["state"])
    _, _, kappa, delta, alpha = d["member"]
    out = {k: [] for k in ("i", "mean", "disp", "nodes")}
    for a, m in enumerate(week.match):
        for h in (0, 1):
            k = int(week.g.team[a, h])
            ix = np.flatnonzero((t.match == m) & (t.team == k) & t.start)
            raw, shape, _, nodes, q = md.eleven(line, k, [(int(t.player[i]), int(t.group[i])) for i in ix], delta)
            out["i"].append(ix), out["mean"].append(md.means(raw, q, M[int(m)][h], kappa)[0]), out["disp"].append(md.dispersion(shape, alpha)), out["nodes"].append(nodes)
    return {k: np.concatenate(v) for k, v in out.items()}


def main(argv):
    d = Path(argv[1])
    if argv[0] == "recipe":
        d.mkdir(parents=True, exist_ok=True)
        print(json.dumps(add(d, "recipe.json", recipe())))
    elif argv[0] == "verify":
        bad = verify(d)
        print("broken: " + ", ".join(bad) if bad else f"{len(ledger(d))} files, chain intact")
        sys.exit(bool(bad))
    elif argv[0] == "freeze":
        if json.loads((d / "recipe.json").read_text(encoding="utf-8"))["code"] != code() or verify(d):
            raise SystemExit("the code is not the frozen recipe, or the records were changed")
        fx, rows = fixtures(argv[3]), ev.snapshot.load(argv[2])
        st = state(rows, fx)
        st["player_snapshot"], st["recipe_sha256"] = ev.snapshot.fingerprint(rows), sha((d / "recipe.json").read_bytes())
        on_time = utcnow() < fx[0]["kickoff"]
        print(json.dumps(add(d, f"{st['week']}.json", st, on_time=on_time, first_kickoff=st["first_kickoff"], matches=len(fx))))
    elif argv[0] == "score":
        st = json.loads((d / f"{argv[2]}.json").read_text(encoding="utf-8"))
        x = next(x for x in ledger(d) if x["file"] == f"{argv[2]}.json")
        if verify(d) or not x["on_time"]:
            raise SystemExit("this week does not count: late or changed")
        res, ids = score(st, ev.snapshot.load(argv[3]))
        print(json.dumps(add(d, f"{argv[2]}-L-{utcnow():%Y%m%dT%H%M%S}.json", {"class": "L", "week": argv[2], "matches": ids, "missing": [f["match"] for f in st["fixtures"] if f["match"] not in ids], "scores": res})))


if __name__ == "__main__":
    main(sys.argv[1:])