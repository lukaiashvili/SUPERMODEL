"""vortex-joint on made-up matches: exact distributions, no leakage, C4 refitted as it is, records that cannot be changed unnoticed."""
import copy
import hashlib
import json
import math
from datetime import timedelta
from pathlib import Path

import numpy as np
import pytest
from scipy import integrate, stats
from test_vortex_player import season

from fa_ml.vortex.candidates import hierarchical
from fa_ml.vortex_joint import candidates as cd
from fa_ml.vortex_joint import dist, evaluate, inputs, lineup, shadow, synth
from fa_ml.vortex_joint import model as jm
from fa_ml.vortex_joint import walk as wk
from fa_ml.vortex_player import evaluate as ev
from fa_ml.vortex_player import model as md

G = np.array(np.meshgrid(np.arange(70), np.arange(70), indexing="ij")).reshape(2, -1)
ONE = np.ones(G.shape[1])


@pytest.fixture(scope="module")
def rows():
    return season(26, 10)


@pytest.fixture(scope="module")
def world(rows):
    t = md.table(rows)
    M = {(int(a), int(b)): 13.0 for a, b in zip(t.match, t.team)}
    sides = inputs.build(t, dict(ev.walk(t, M, "P3")["chosen"]))
    s = wk.Season.of(sides)
    return t, sides, s, wk.walk(s, keys={w: "10/22" for w in set(s.week)})


# ---------------------------------------------------------------- distributions
def test_lognormal_poisson_is_exact():
    for y, mu, s in ((0, 13, .25), (13, 13, .25), (60, 13, .3), (5, 20, .05), (40, 8, .9)):
        f = lambda x: math.exp(stats.poisson.logpmf(y, mu * math.exp(s * x - s * s / 2)) + stats.norm.logpdf(x))  # noqa: E731
        want = integrate.quad(f, -12, 12, epsabs=1e-15, epsrel=1e-11, limit=400, points=[(math.log(max(y, .3) / mu) + s * s / 2) / s])[0]
        assert math.exp(dist.pln(y, mu, s)) == pytest.approx(want, rel=1e-9)
        assert abs(math.exp(dist.pln(y, mu, s, 40)) - math.exp(dist.pln(y, mu, s, 80))) < 1e-12


@pytest.mark.parametrize("pair, own", [
    (lambda: dist.pair_copula(*G, 13 * ONE, 11 * ONE, .062, -.25), lambda k, m: dist.nb2(k, m, .062)),
    (lambda: dist.pair_gamma(*G, 13 * ONE, 11 * ONE, .062, .3), lambda k, m: dist.nb2(k, m, .062)),
    (lambda: dist.pair_pln(*G, 13, 11, .25, .25, -.6), lambda k, m: dist.pln(k, m, .25))])
def test_the_two_sides_keep_their_own_distribution(pair, own):
    q, k = np.exp(pair()).reshape(70, 70), np.arange(70)
    assert abs(q.sum(1) - np.exp(own(k, 13))).max() < 1e-8 and abs(q.sum(0) - np.exp(own(k, 11))).max() < 1e-8


def test_dependence_has_the_stated_size():
    cov = lambda lp: (np.exp(lp) * G[0] * G[1]).sum() - 143  # noqa: E731
    assert cov(dist.pair_gamma(*G, 13 * ONE, 11 * ONE, .062, .3)) == pytest.approx(.3 * .062 * 143, abs=1e-4)
    assert cov(dist.pair_pln(*G, 13, 11, .25, .25, -.6)) == pytest.approx(143 * (math.exp(-.6 * .0625) - 1), abs=1e-4)
    y = G[:, :900]
    assert np.allclose(dist.pair_gamma(*y, 13 * ONE[:900], 11 * ONE[:900], .062, 0.0), dist.nb2(y[0], 13, .062) + dist.nb2(y[1], 11, .062))


@pytest.mark.parametrize("phi", [None, 87.0])
def test_shares_of_a_total(phi):
    p = np.array([.05, .1, .25, .6])
    T = 6
    all_ = np.array([(a, b, c, T - a - b - c) for a in range(7) for b in range(7 - a) for c in range(7 - a - b)], float)
    P = np.exp(dist.dirmult(all_, p, phi))
    assert P.sum() == pytest.approx(1, abs=1e-12)
    for k in range(4):
        own = dist.part_given_total(p[k], phi, 10, 10)[T]
        assert np.allclose(own[:7], np.bincount(all_[:, k].astype(int), P, 7))
        assert own @ np.arange(10) == pytest.approx(T * p[k])


def test_every_simulated_side_adds_up(world):
    s = synth.season_a1(world[2], 0)
    ok = ~np.isnan(s.p[..., 0])
    left = (s.g.y - s.y.sum(2))[ok]
    assert s.y.dtype.kind == "i" and (left >= 0).all() and ok.sum() > 200


# ---------------------------------------------------------------- inputs
def test_a_result_never_reaches_its_own_or_an_earlier_forecast(rows, world):
    cut = sorted({r["kickoff"] for r in rows})[18]
    changed = copy.deepcopy(rows)
    for r in changed:
        if r["kickoff"] >= cut:
            r["shots"], r["minutes"], r["team_shots"] = 5.0 * r["is_starter"], 30.0, 55.0
    t = md.table(changed)
    a, b = world[1], inputs.build(t, dict(ev.walk(t, {(int(x), int(y)): 13.0 for x, y in zip(t.match, t.team)}, "P3")["chosen"]))
    day = cut.timestamp() / 86400
    same = [k for k in a if a[k].day <= day and a[k].p is not None]
    assert len(same) > 100 and all(a[k].S == b[k].S and a[k].R == b[k].R and np.array_equal(a[k].p, b[k].p) for k in same)
    s = wk.Season.of(b)
    w = [r for r in wk.walk(s, keys={w: "10/22" for w in set(s.week)}) if s.day[r.now].max() <= day]
    for x, y in zip(world[3], w):
        assert np.array_equal(x.M, y.M) and (x.alpha, x.rho_c) == (y.alpha, y.rho_c)
        assert x.c5 is None or np.array_equal(x.c5.d["m"], y.c5.d["m"])
    assert w[-1].c5 is not None


def test_strength_is_the_one_of_vortex_player(world):
    t, sides, *_ = world
    r = ev.walk(t, {(int(a), int(b)): 13.0 for a, b in zip(t.match, t.team)}, "P3")
    assert max(abs(sides[x[0], x[1]].S - x[4]) for x in r["side"]) < 1e-12
    first = min(s.week for s in sides.values())
    assert all((s.R == 1 and s.p is None) == (s.week == first) for s in sides.values())
    assert all(abs(s.p.sum() - 1) < 1e-12 for s in sides.values() if s.p is not None)


def test_unknown_shots_are_refused(rows):
    r2 = copy.deepcopy(rows)
    r2[40]["shots"] = None
    with pytest.raises(ValueError):
        inputs.build(md.table(r2), {})


# ---------------------------------------------------------------- C4 and C5.0
def test_c4_is_refitted_as_it_is(world):
    s = world[2]
    team = lambda i: [{"competition_id": s.g.league[k], "season": "2026/2027", "team_id": s.g.team[k, h], "opp_id": s.g.team[k, 1 - h], "is_home": 1 - h, "shots": float(s.g.y[k, h])} for k in i for h in (0, 1)]  # noqa: E731
    r = world[3][-1]
    got = wk.c4_means(s.g, r.train, r.now)
    for key, (a, h) in wk.GRID.items():
        assert np.allclose(got[key].ravel(), hierarchical(a, h)(team(r.train), team(r.now), None), rtol=1e-5), key


def test_the_mode_does_not_depend_on_the_start(world):
    s, rng = world[2], np.random.default_rng(0)
    m = wk._model(s.g, np.arange(len(s.match)), np.arange(len(s.match)), "10/22")
    ev_ = []
    for _ in range(4):
        p = jm.fit_team(m, s.g, start=[rng.normal(), math.log(rng.uniform(.05, .6)), rng.normal(0, .75)])
        ev_.append(jm.Fitter(m, s.g).at(*jm._outer(p.start, "beta22"))[0])
    assert np.ptp(ev_) < 1e-4


def test_the_players_add_up_in_every_candidate(world):
    t, sides, s, W = world
    r = W[-1]
    phi = jm.phi_posterior(synth.phi_loglik(s)[r.train].sum((0, 1))).gauss()
    for f in [*(cd.simple(n, r, s.g) for n in cd.SIMPLE), cd.c5(r.c5, s.g, r.now)]:
        assert abs(f.pmf.sum(2) - 1).max() < 1e-9 and abs(f.pmf @ cd.K - f.mean).max() < 1e-7 and np.isfinite(f.pair).all()
        p = s.p[r.now[0], 0]
        own, tot = cd.shares_table(p, phi if f.dirichlet else None, 100)
        e = (f.pmf[0, 0] @ own) @ np.arange(100)
        assert np.allclose(e, f.mean[0, 0] * p[:11], atol=1e-7)
        assert (f.pmf[0, 0] @ tot) @ cd.K == pytest.approx(e.sum(), abs=1e-6)
    T3 = cd.simple("T3", r, s.g)
    assert np.array_equal(T3.pmf, cd.simple("X4", r, s.g).pmf)


# ---------------------------------------------------------------- probable line-ups
def test_probable_line_ups_are_elevens_with_one_goalkeeper():
    squad = [(i, 0 if i < 3 else 1 + i % 7, 9 - i % 9) for i in range(24)]
    X = lineup.draw(squad, 9, 200, np.random.default_rng(0))
    assert X.shape == (200, 11) and all(len(set(x)) == 11 for x in X) and ((X < 3).sum(1) == 1).all()
    n = np.bincount(X.ravel(), minlength=24)
    assert n[3 + 6] > n[3 + 5 + 9]          # a regular is drawn more often


# ---------------------------------------------------------------- shadow
def test_a_record_cannot_be_changed_unnoticed(tmp_path):
    shadow.add(tmp_path, "a.json", {"x": np.arange(3)})
    shadow.add(tmp_path, "b.json", {"x": 2})
    assert shadow.verify(tmp_path) == []
    with pytest.raises(FileExistsError):
        shadow.add(tmp_path, "a.json", {"x": 1})
    (tmp_path / "a.json").write_text('{"x":[0,1,3]}\n')
    assert shadow.verify(tmp_path) == ["a.json"]
    L = shadow.ledger(tmp_path)
    L[0]["sha256"] = shadow.sha((tmp_path / "a.json").read_bytes())
    (tmp_path / "ledger.jsonl").write_text("".join(json.dumps(x) + "\n" for x in L))
    assert shadow.verify(tmp_path) == ["line 0 of the ledger"]


def test_a_frozen_week_scores_like_the_walk_forward(rows):
    last = max(r["kickoff"] for r in rows)
    fx = {}
    for r in rows:
        if r["kickoff"] == last:
            fx.setdefault(r["source_match_id"], {"match": r["source_match_id"], "league": 2, "kickoff": last})["home" if r["is_home"] else "away"] = r["team_id"]
    fx = sorted(fx.values(), key=lambda f: f["match"])
    before = [r for r in rows if r["kickoff"] + timedelta(hours=3) <= last]
    with pytest.raises(ValueError):
        shadow.state(rows, fx)
    st = json.loads(json.dumps(shadow.state(before, fx), default=shadow._plain))
    res, ids = shadow.score(st, rows)
    # the same week, computed with the whole file at hand
    t = md.table(rows)
    base = wk.Season.of(inputs.build(t, {}))
    M = {(int(base.match[i]), int(base.g.team[i, h])): float(r.M[k, h]) for r in wk.walk(base, c5=False) if r.scored for k, i in enumerate(r.now) for h in (0, 1)}
    old = {n: ev.walk(t, M, n) for n in ("P2", "P3")}
    sides = inputs.build(t, dict(old["P3"]["chosen"]))
    s = wk.Season.of(sides)
    r = wk.walk(s)[-1]
    phi, pl = (jm.phi_posterior(x[r.train].sum((0, 1))) for x in (synth.phi_loglik(s), evaluate.played_loglik(t, s, sides)))
    want = evaluate.score_week((r, s, [[sides[int(s.match[j]), int(s.g.team[j, h])] for h in (0, 1)] for j in r.now], phi.gauss(), pl, {"C5.0": r.c5}))[2]
    want.update({f"C4-{n}": evaluate.score_old(t, o, s, {"now": r.now}, n) for n, o in old.items()})
    assert ids == [int(m) for m in s.match[r.now]]
    for n in ("T0", "T1", "T2", "T3", "A1", "C5.0", "X1", "X2", "X3", "X4", "C4-P2", "C4-P3"):
        for k in ("joint", "p_crps", "p_mean", "sum_crps", "pair", "crps"):
            if k in res[n] and k in want[n]:
                assert np.allclose(res[n][k], want[n][k], rtol=1e-6), (n, k)


def test_c4_and_vortex_player_are_untouched():
    """The code of the frozen models, as it was in main when this work began."""
    ml = Path(shadow.ML)
    sha = lambda f: hashlib.sha256((ml / f).read_bytes().replace(b"\r\n", b"\n")).hexdigest()  # noqa: E731
    assert {f: sha(f) for f in FROZEN} == FROZEN


FROZEN = {
    "matchup.py": "b4fc90a84467102a3e7940f611c0b316b923160d77f8f589f3bbdc89390ae3ca",
    "vortex/candidates.py": "67d571c127b1c7cf7928e09290ddc4256f046c05a792636c3ce4e7cb53d856e4",
    "vortex/glm.py": "b8df8860162b7996416065bf6bfc10c8c612bc7cf88ff71d89fa5fa4be25f119",
    "vortex/evaluate.py": "bc04fcadd34f32546d9400f85ed4d54261bc8aaa6de5f72a7709ea13f64a50b7",
    "vortex/features.py": "6dfff74c45e9f7c05c225965d7b80831eb51df5c0068533aa0161c9183cf28d7",
    "vortex/snapshot.py": "ad795a882ed2e1312f77031bf26656d8643f4fc431a6f6019b6c482b04ea4b69",
    "vortex/protocol.json": "8bc191a5ccd5b9262c2efb356f55f6cff3ec0360e5581880f6bb0c9d4c2ab6bb",
    "vortex_player/model.py": "a7a153007d3e304c7988e98880ef70ab4e7992478ce4672488ce7d19e9f2279a",
    "vortex_player/evaluate.py": "ca75af7ce98ccf16d2bea7ee1ef589c427cc076dcf1d50a701de3992c97c157f",
    "vortex_player/snapshot.py": "65cc8f745a9d44dc5e96dda8f2443576664ae9559c86ede28765894608e57179",
    "vortex_player/train.py": "168757079b41c42b59abef53f9e366f64ea5553a02b55f221c00564b0297ea9d",
    "vortex_player/protocol.json": "7aab439007e77656a295c88846953fe2f9c424a801532111ce9374d65962612e",
}