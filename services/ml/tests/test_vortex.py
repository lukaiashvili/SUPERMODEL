"""vortex-team: leakage, data merging, the multi-season path on synthetic seasons, and the scoring rule. No real match is read here."""
import hashlib
import json
import math
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest

pytest.importorskip("lightgbm")         # research dependency (requirements-research.txt), not part of the service image

from fa_ml import matchup  # noqa: E402
from fa_ml.models import fit  # noqa: E402
from fa_ml.vortex import candidates as c  # noqa: E402
from fa_ml.vortex import evaluate as e  # noqa: E402
from fa_ml.vortex import features, snapshot, train  # noqa: E402
from fa_ml.vortex.glm import Hierarchy, decay, fit_glm  # noqa: E402

START = datetime(2026, 8, 17, 12, tzinfo=timezone.utc)


def season(rng, name, year, league, strength, rounds=None, level=math.log(13), alpha=0.02):
    """A double round robin with known strengths {team: (attack, concession)}; one round a week."""
    ts, rows, mid = list(strength), [], league * 1_000_000 + year * 1000
    n = len(ts)
    order = ts[:]
    for rd in range(rounds or 2 * (n - 1)):
        for i in range(n // 2):
            h, a = order[i], order[-1 - i]
            if rd % 2:
                h, a = a, h
            k = START.replace(year=year) + timedelta(days=7 * rd, hours=i % 3)
            for t, o, home in ((h, a, 1), (a, h, 0)):
                mu = math.exp(level + 0.2 * home + strength[t][0] + strength[o][1])
                r = {"source": "whoscored", "source_match_id": mid, "competition_id": league, "season": name, "kickoff_at": k, "calendar_kickoff_at": None, "kickoff": k,
                     "team_id": t, "opp_id": o, "is_home": home, "payload_sha256": "x"}
                r |= {s: float(rng.integers(1, 20)) for s in snapshot.STATS}
                r["shots"] = float(rng.negative_binomial(1 / alpha, 1 / (1 + alpha * mu)))
                rows.append(r)
            mid += 1
        order = [order[0], order[-1], *order[1:-1]]
    return rows


def draws(rng, ids, sd=0.2):
    return {t: tuple(rng.normal(0, sd, 2)) for t in ids}


@pytest.fixture(scope="module")
def two_leagues():
    rng = np.random.default_rng(1)
    return snapshot.merge(season(rng, "2026/2027", 2026, 5, draws(rng, range(100, 110))), season(rng, "2026/2027", 2026, 22, draws(rng, range(200, 210)), level=math.log(12)))


# ---------------------------------------------------------------- leakage
def test_training_ends_before_the_week_starts(two_leagues):
    for train, week in features.weeks(two_leagues):
        first = min(r["kickoff"] for r in week)
        assert all(r["kickoff"] + features.FINISHED <= first for r in train)
        assert not {r["source_match_id"] for r in train} & {r["source_match_id"] for r in week}


def test_a_match_still_being_played_is_not_known():
    rng = np.random.default_rng(2)
    rows = season(rng, "2026/2027", 2026, 5, draws(rng, range(4)), rounds=2)
    monday = (START + timedelta(days=7)).replace(hour=0)
    late = rows[0]["source_match_id"]
    for r in rows:
        if r["source_match_id"] == late:
            r["kickoff"] = monday - timedelta(hours=1)
        elif r["kickoff"] >= monday:
            r["kickoff"] = monday + timedelta(minutes=30)
    train, _ = features.weeks(rows)[-1]
    assert train and late not in {r["source_match_id"] for r in train}


def test_the_later_kickoff_counts():
    head = ",".join(snapshot.COLUMNS)
    row = "whoscored,1,5,2026/2027,2026-10-01T12:00:00+00:00,2026-10-05T12:00:00+00:00,{},{},{},x," + ",".join(["1"] * len(snapshot.STATS))
    r = snapshot.parse("\n".join([head, row.format(1, 2, 1), row.format(2, 1, 0)]))
    assert r[0]["kickoff"].day == 5


NAMES = ["B0", "B1", "C1", "C2A", "C2I", "C3", "C4", "C5", "C6", "C7", "C4_no_league", "C4_laplace", "C4_league_spread"]


@pytest.mark.parametrize("name", NAMES)
def test_future_results_never_change_a_forecast(two_leagues, name, monkeypatch):
    """Every number of every match from some week on is replaced; the forecasts up to and including that week must stay bit-identical."""
    grid, default = e.members(name)
    small = {k: grid[k] for k in [default, *list(grid)[:2]]}
    monkeypatch.setattr(e, "members", lambda _n: (small, default))
    cut = min(r["kickoff"] for r in features.weeks(two_leagues)[12][1])
    rng = np.random.default_rng(3)
    other = [r if r["kickoff"] < cut else r | {s: float(rng.integers(0, 60)) for s in snapshot.STATS} for r in two_leagues]
    a, b = (e.walk((name, rows, features.table(rows))) for rows in (two_leagues, other))
    last = cut.date().isoformat()

    def keep(fs):
        return [(p.match, p.mean, p.pmf.tobytes()) for p in fs if p.week <= last]
    assert len(keep(a[1])) > 40 and keep(a[1]) == keep(b[1]) and keep(a[2]) == keep(b[2])
    assert any(p.mean != q.mean for p, q in zip(a[1], b[1])), "the test would not notice a change"


def test_the_reference_does_not_see_the_future(two_leagues):
    cut = min(r["kickoff"] for r in features.weeks(two_leagues)[15][1])
    other = [r if r["kickoff"] < cut else r | {"shots": 50.0} for r in two_leagues]
    a, b = (e.reference(rows)[0] for rows in (two_leagues, other))

    def keep(fs):
        return [(p.match, p.team, p.mean) for p in fs if p.week <= cut.date().isoformat()]
    assert keep(a) and keep(a) == keep(b)


# ---------------------------------------------------------------- merging seasons
def test_merge_keeps_one_row_per_match_and_any_order_gives_the_same_file():
    rng = np.random.default_rng(4)
    s = draws(rng, range(6))
    old, new = season(rng, "2025/2026", 2025, 5, s), season(rng, "2026/2027", 2026, 5, s)
    a, b = snapshot.merge(old, new), snapshot.merge(new, old[::-1], new)
    assert len(a) == len(old) + len(new) and snapshot.fingerprint(a) == snapshot.fingerprint(b)
    assert snapshot.fingerprint(old) != snapshot.fingerprint(a)
    with pytest.raises(ValueError, match="two different versions"):
        snapshot.merge(old, [old[0] | {"shots": 99.0}])


def test_broken_files_are_refused():
    rng = np.random.default_rng(5)
    rows = season(rng, "2026/2027", 2026, 5, draws(rng, range(4)))
    for bad in ([*rows, rows[0]], rows[1:], [rows[0] | {"shots": None}, *rows[1:]], [rows[0] | {"opp_id": 77}, *rows[1:]]):
        with pytest.raises(ValueError):
            snapshot.check(bad)


def test_round_trip(two_leagues):
    again = snapshot.merge(snapshot.parse(snapshot.dump(two_leagues)))
    assert snapshot.fingerprint(again) == snapshot.fingerprint(two_leagues)


# ---------------------------------------------------------------- the model
def test_same_optimum_as_models_py():
    """Without league terms this is the model of models.py; the dispersion is estimated in both."""
    rng = np.random.default_rng(6)
    rows = season(rng, "2026/2027", 2026, 5, draws(rng, range(12)), alpha=0.05)
    teams = sorted({r["team_id"] for r in rows})
    for r in rows:
        r["y"] = r["shots"]
    old = fit(matchup.observations(rows, "y", teams), teams, "negbin", 10.0)
    h = Hierarchy(rows, [], 10.0, league=False)
    new = fit_glm(h.matrix(rows), c.shots(rows), h.precision)
    mine = np.exp(h.matrix(rows) @ new.beta)
    theirs = np.array([old.mean(r["team_id"], r["opp_id"], bool(r["is_home"])) for r in rows])
    assert new.converged and np.abs(mine / theirs - 1).max() < 2e-3 and abs(new.alpha - old.alpha) < 2e-3


def test_one_season_is_the_plain_model(two_leagues):
    """With a single season neither phi nor a season weight can change anything: v1.0 is the one-season case of the same code."""
    train, week = features.weeks(two_leagues)[-1]
    base = c.hierarchical(10.0)(train, week, None)
    assert not Hierarchy(train, week, 10.0).seasons
    np.testing.assert_allclose(c.hierarchical(10.0, phi=0.8)(train, week, None), base, rtol=1e-9)
    np.testing.assert_allclose(c.hierarchical(10.0, omega=0.3)(train, week, None), base, rtol=1e-9)


def many_seasons(rng, phi, teams=60, n=4, sd=0.25):
    """Strengths that follow the assumed law, with three relegated and three promoted teams a year."""
    s, out, active, nxt = draws(rng, range(teams), sd), [], list(range(teams)), 1000
    for y in range(n):
        out += season(rng, f"{2023 + y}/{2024 + y}", 2023 + y, 5, {t: s[t] for t in active}, rounds=20)
        s = {t: tuple(phi * v + math.sqrt(1 - phi ** 2) * rng.normal(0, sd) for v in s[t]) for t in active}
        fresh = draws(rng, range(nxt, nxt + 3), sd)
        s, active, nxt = s | fresh, [*active[3:], *fresh], nxt + 3
    return out


def test_season_link_recovers_the_truth():
    """Data made with phi = 0.8: that value must predict the next season's opening better than 'forget everything' and 'nothing changes'."""
    loss = {0.0: 0.0, 0.8: 0.0, 0.99: 0.0}
    for seed in range(3):
        rows = snapshot.merge(many_seasons(np.random.default_rng(seed), 0.8))
        last = [r for r in rows if r["season"] == "2026/2027"]
        first = min(r["kickoff"] for r in last)
        week = [r for r in last if r["kickoff"] < first + timedelta(days=28)]
        train = [r for r in rows if r["season"] != "2026/2027"]
        for phi in loss:
            loss[phi] += matchup.nb_nll(c.shots(week), c.hierarchical(1 / (2 * 0.25 ** 2), phi=phi)(train, week, None), 0.02)
    assert loss[0.8] < loss[0.0] and loss[0.8] < loss[0.99]


def test_promoted_team_starts_at_the_league_average():
    rows = snapshot.merge(many_seasons(np.random.default_rng(9), 0.8, teams=12, n=2))
    train, week = ([r for r in rows if r["season"] == s] for s in ("2023/2024", "2024/2025"))
    h = Hierarchy(train, week, 8.0, phi=0.8)
    m = fit_glm(h.matrix(train), c.shots(train), h.precision)
    pos = {k: h.at["attack"] + j for j, k in enumerate(h.teams)}
    assert abs(m.beta[pos[(1000, "2024/2025")]]) < 1e-9
    np.testing.assert_allclose(m.beta[pos[(5, "2024/2025")]], 0.8 * m.beta[pos[(5, "2023/2024")]], rtol=1e-6)


def test_a_team_that_missed_a_season_is_linked_across_the_gap():
    rng = np.random.default_rng(10)
    a, b = season(rng, "2023/2024", 2023, 5, draws(rng, range(4))), season(rng, "2025/2026", 2025, 5, draws(rng, range(4)))
    h = Hierarchy(a, b, 8.0, phi=0.8)
    i = [h.at["attack"] + j for j, (t, _) in enumerate(h.teams) if t == 1]
    cov = np.linalg.inv(h.precision[np.ix_(i, i)]) * 16
    assert abs(cov[0, 1] - 0.8 ** 2) < 1e-9


def test_old_seasons_weigh_less_and_only_one_discount_is_allowed():
    rng = np.random.default_rng(11)
    rows = season(rng, "2025/2026", 2025, 5, draws(rng, range(4))) + season(rng, "2026/2027", 2026, 5, draws(rng, range(4)))
    w = decay(rows, max(r["kickoff"] for r in rows), None, 0.5)
    assert set(w) == {0.5, 1.0} and w[0] == 0.5
    with pytest.raises(ValueError):
        c.hierarchical(10.0, phi=0.5, omega=0.5)


# ---------------------------------------------------------------- the rule
def test_sets_follow_the_60_match_rule(two_leagues):
    primary, wide = e.test_sets(two_leagues)
    assert set(primary) < set(wide)
    when = {r["source_match_id"]: (r["kickoff"], r["competition_id"]) for r in two_leagues}
    k, lg = min(when[m] for m in primary)
    assert sum(a < k and b == lg for a, b in when.values()) >= 60


def test_paired_is_exact(two_leagues):
    f = e.walk(("B0", two_leagues, {}))[1]
    worse = [e.Forecast(p.match, p.team, p.league, p.week, p.home, p.y, p.mean * 1.8, e.count_pmf(p.mean * 1.8, 0.02)) for p in f]
    d = e.paired(worse, f)
    assert d["pct"] > 0 and d["ci"][0] > 0 and d["weeks_better"] == 0 and math.isclose(d["p"], 2 / 2 ** d["weeks"])
    assert e.paired(f, f)["pct"] == 0
    with pytest.raises(ValueError):
        e.paired(f[2:], f)


def test_scores_of_a_correct_forecast_are_calibrated():
    rng = np.random.default_rng(12)
    pmf = e.count_pmf(13.0, 0.03)
    f = [e.Forecast(i, 0, 5, "w", 1, int(rng.choice(len(pmf), p=pmf / pmf.sum())), 13.0, pmf) for i in range(4000)]
    s = e.scores(f)
    assert s["pit_p"] > 0.001 and all(abs(v["z"]) < 3.5 for v in s["coverage"].values())


def test_changed_rules_are_refused(two_leagues):
    p = e.freeze(two_leagues)
    with pytest.raises(ValueError, match="frozen"):
        e.run(two_leagues, p | {"primary": p["primary"][1:]})


# ---------------------------------------------------------------- the model runs the site serves
@pytest.mark.parametrize("name", ["B0", "B1", "C1", "C2D", "C4", "C6", "C7"])
def test_a_run_forecasts_what_the_walk_forward_test_would(two_leagues, name):
    """Training on everything before the last week and reading the pair table equals the tested forecast of that week."""
    ws = features.weeks(two_leagues)
    before, last = ws[-1]
    future, when = train.pairs(before)
    assert when == min(r["kickoff"] for r in last).replace(hour=0) and len(future) == 2 * 2 * 10 * 9
    whole, both = features.table(two_leagues), [*before, *future]
    tested = {(f.team, f.home): f for f in e.walk((name, two_leagues, whole))[1] if f.week == when.date().isoformat()}
    served = {(f.match, f.team): f for f in e.walk((name, both, features.table(both)))[1] if f.match < 0}
    for r in last:
        pair = next(p for p in future if (p["team_id"], p["opp_id"], p["is_home"]) == (r["team_id"], r["opp_id"], r["is_home"]))
        a, b = tested[(r["team_id"], r["is_home"])], served[(pair["source_match_id"], r["team_id"])]
        assert abs(a.mean / b.mean - 1) < 1e-9 and np.allclose(a.pmf, b.pmf[:len(a.pmf)], atol=1e-10)


def test_placeholders_of_the_pair_table_are_never_read(two_leagues, monkeypatch):
    base = {n: train.train((n, two_leagues, True))[1]["leagues"] for n in ("B1", "C4")}
    pairs = train.pairs
    monkeypatch.setattr(train, "pairs", lambda rows: ([p | {"shots": 40.0} for p in pairs(rows)[0]], pairs(rows)[1]))
    assert {n: train.train((n, two_leagues, True))[1]["leagues"] for n in base} == base


def test_the_per_league_run_is_the_final_step_of_matchup_1(two_leagues):
    got = train.train(("B2", two_leagues, True))[1]["leagues"]["5"]
    own = [{"match_id": r["source_match_id"], "team_id": r["team_id"], "opp_id": r["opp_id"], "is_home": r["is_home"], "kickoff_at": r["kickoff"], "y_shots": r["shots"]} for r in two_leagues if r["competition_id"] == 5]
    m = matchup.walk(own, "y_shots", False, e._Line())[2].step(own, "y_shots")["base"]
    assert got["home"][0][1] == m.mean(got["teams"][0], got["teams"][1], True) and got["away"][0][1] == m.mean(got["teams"][1], got["teams"][0], False)


def test_committed_runs_are_named_by_their_content_and_agree_on_the_data():
    root = Path(__file__).resolve().parents[3] / "packages" / "analytics" / "vortex"
    files = sorted((root / "runs").glob("*.json"))
    assert len(files) >= len(train.MODELS)
    for p in files:
        run = json.loads(p.read_bytes())
        assert p.name == f"{run['version']}-{hashlib.sha256(p.read_bytes()).hexdigest()[:12]}.json"
        assert (root / "snapshots" / f"{run['training']['snapshot'][:16]}.json").exists() and run["role"] != "champion"