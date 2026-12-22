"""vortex-player on made-up matches: no leakage, zeros are not invented, the players share the team's shots."""
import copy
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from fa_ml.vortex_player import evaluate as ev
from fa_ml.vortex_player import model as md
from fa_ml.vortex_player import snapshot

XI = ["GK", "DL", "DC", "DC", "DR", "DMC", "MC", "MC", "AML", "FW", "AMR"]
RATE = {"GK": 0.01, "DL": 0.5, "DR": 0.5, "DC": 0.6, "DMC": 0.8, "MC": 1.2, "AML": 2.0, "AMR": 2.0, "FW": 2.8}


def season(n_weeks=14, teams=8, seed=1):
    rng = np.random.default_rng(seed)
    rows, mid, t0 = [], 1, datetime(2026, 8, 15, 15, tzinfo=timezone.utc)
    for w in range(n_weeks):
        order = [0, *(1 + (np.arange(teams - 1) + w) % (teams - 1))]
        for a in range(teams // 2):
            h, v = order[a], order[teams - 1 - a]
            for t, o, home in ((h, v, 1), (v, h, 0)):
                side = []
                for j, p in enumerate(XI):
                    out = 95 if j < 8 or rng.random() < 0.4 else int(rng.integers(55, 90))
                    side.append((100 * t + j, p, 1, out, rng.poisson(RATE[p] * (1.6 if j == 9 and t == 0 else 1) * out / 95)))
                side += [(100 * t + 20 + j, "Sub", 0, 95 - 70, rng.poisson(0.4)) for j in range(3)]
                tot = sum(s[4] for s in side)
                for p, pos, st, mins, y in side:
                    rows.append({"source_match_id": mid, "competition_id": 2, "season": "2026/2027", "kickoff_at": (t0 + timedelta(days=7 * w)).isoformat(), "calendar_kickoff_at": None,
                                 "team_id": t + 1, "opp_id": o + 1, "is_home": home, "player_id": p + 1, "position": pos, "is_starter": st, "minutes": float(mins), "shots": float(y),
                                 "shots_status": "source" if y else "verified_zero", "team_shots": float(tot), "kickoff": t0 + timedelta(days=7 * w)})
            mid += 1
    return sorted(rows, key=lambda r: (r["kickoff"], r["source_match_id"], -r["is_home"], r["player_id"]))


@pytest.fixture(scope="module")
def rows():
    return season()


def forecasts(rows, name="P3"):
    t = md.table(rows)
    return t, ev.walk(t, {(int(a), int(b)): 13.0 for a, b in zip(t.match, t.team)}, name)


def test_a_result_never_reaches_its_own_or_an_earlier_forecast(rows):
    changed = copy.deepcopy(rows)
    cut = sorted({r["kickoff"] for r in rows})[9]
    for r in changed:
        if r["kickoff"] >= cut:
            r["shots"], r["minutes"], r["team_shots"] = 5.0 * r["is_starter"], 30.0, 55.0
    (t, a), (_, b) = forecasts(rows), forecasts(changed)
    same = np.array([rows[i]["kickoff"] <= cut for i in a["i"]])
    assert same.sum() > 400
    for k in ("mean", "disp", "nodes", "stay"):
        assert np.array_equal(a[k][same], b[k][same]), k


def test_an_unknown_count_is_left_out_and_never_a_zero(rows):
    r2 = copy.deepcopy(rows)
    star = [r for r in r2 if r["player_id"] == 10]
    for r in star[:6]:
        r["shots"], r["shots_status"] = None, "unknown"
    snapshot.check(r2)
    s = md.fit(md.table(r2), np.ones(len(r2), bool), 0.0, 4.0, None)
    assert s.players[10][5] == len(star) - 6
    for r in star[:6]:
        r["shots_status"] = "source"
    with pytest.raises(ValueError):
        snapshot.check(r2)


def test_sharing(rows):
    t = md.table(rows)
    s = md.fit(t, np.ones(len(rows), bool), 0.0, 4.0, None)
    xi = [(100 * 2 + j + 1, md.GROUPS.index(md.GROUP[p])) for j, p in enumerate(XI)]
    raw, shape, stay, nodes, subs = md.eleven(s, 3, xi)
    assert 0.8 < raw.sum() + subs < 1.2 and (stay <= 1).all()
    mean, bench = md.means(raw, subs, 14.0, 1.0)
    assert mean.sum() + bench == pytest.approx(14.0)
    # another striker: his own forecast, his team-mates' and, below kappa 1, the total move
    raw2, *_ , subs2 = md.eleven(s, 3, [*xi[:9], (10, xi[9][1]), xi[10]])
    a, b = md.means(raw2, subs2, 14.0, 1.0)
    assert a[9] > mean[9] and (np.delete(a, 9) < np.delete(mean, 9)).all() and a.sum() + b == pytest.approx(14.0)
    c, d = md.means(raw2, subs2, 14.0, 0.5)
    e, f = md.means(raw, subs, 14.0, 0.5)
    assert c.sum() + d > e.sum() + f


def test_no_history_is_wide_not_invented(rows):
    s = md.fit(md.table(rows), np.ones(len(rows), bool), 0.0, 4.0, None)
    fw = md.GROUPS.index("FW")
    raw, shape, *_ = md.eleven(s, 3, [(999_999, fw), (210, fw)])
    assert shape[0] == pytest.approx(s.k * s.level * s.q0[fw]) and shape[1] > shape[0]
    assert md.dispersion(shape, 0.1)[0] > md.dispersion(shape, 0.1)[1]


def test_distribution():
    p = md.pmf(2.4, 0.3, np.array([0.7, 0.9, 1.05, 1.15, 1.2]))
    assert p.sum() == pytest.approx(1, abs=1e-8) and p @ np.arange(len(p)) == pytest.approx(2.4, abs=1e-5)
    assert md.pmf(0.004, 90.0, np.ones(5))[0] > 0.99


def test_evaluation_runs_and_knows_that_position_alone_is_worse(rows):
    ids = sorted({r["source_match_id"] for r in rows if r["kickoff"] > sorted({x["kickoff"] for x in rows})[5]})
    f = [(r["source_match_id"], r["team_id"], 2, "", r["is_home"], 0, 13.0) for r in rows if r["is_starter"]]
    rep = ev.run(rows, {"team": {"C4": f, "B2": f}}, {"primary": ids})
    assert rep["primary"]["rows"] == 22 * len(ids)
    assert set(rep["groups"]) == {"league", "position", "earlier_starts"}
    assert all(0 <= v["coverage"]["80"]["observed"] <= 1 for v in rep["primary"]["scores"].values())
