"""Matchup predictions: how the home side, the away side and the whole match should look when T meets O.

Extends the Phase B model (models.fit); offline, reads CSV files, never connects to a database.

    python -m fa_ml.matchup <dir with team.csv and teams.csv> <report.json> <model.json> <parity.json>

In this repository: reports/matchup.json, packages/analytics/src/matchup-model.json (read by the API) and
packages/analytics/test/matchup-parity.json (checks the API arithmetic against this file).

Expected value of a stat for team T against O:
    league level * home effect * T's attack * O's defence          (percentages: the same terms, added)
attack = how much T produces compared with what its opponents usually allow, defence = how much O allows compared
with what its opponents usually produce. Both are estimated together, so a team is not rewarded for an easy schedule.

Everything that is tuned is tuned on earlier weeks only. At each week:
  1. the shrinkage of the team effects is the grid value with the best forecasts in the weeks before
  2. the spread of the distribution comes from the errors of those earlier forecasts, not from the fit
  3. the correlation between the two teams' errors, used for match totals, comes from the same errors
The final model repeats the same step after the last match, so what is served is what was tested.

Rules fixed before the results of this module were seen:
  feature kept   CRPS gain over the plain matchup model has Holm p < .05 over all feature tests, both halves of the
                 test period improve, and MAE is not worse
  VALIDATED      beats the best simple baseline: Holm p < .05, MAE not worse, interval coverage consistent
  UNAVAILABLE    no better than the league average, coverage inconsistent, or fewer than MIN_NONZERO non-zero rows
  PRELIMINARY    everything else
One rule was added after the first run and only makes the labels stricter: a forecast that is significantly WORSE than
the best simple baseline is UNAVAILABLE (first run: match-total clearances had passed as PRELIMINARY).
"""
from __future__ import annotations

import csv
import json
import math
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from pathlib import Path

import numpy as np
from scipy import optimize, special, stats

from . import baselines as b
from .dataset import TEAM_STATS, apply_zero_rule, read_csv
from .metrics import quantile
from .models import Observations, fit
from .phase_b_audit import direct_totals, holm, stress, venue_means

GRID = (1.0, 3.0, 10.0, 30.0, 100.0)        # shrinkage of the team effects; 1.0 is Phase B
VENUE_GRID = (10.0, 30.0, 100.0)
DEFAULT_L2, DEFAULT_VENUE = 10.0, 30.0      # until there are MIN_HISTORY earlier forecasts
MIN_HISTORY = 40
FORMS = (3, 5, 10)
FORM_SD = 0.5                               # prior sd of the form coefficient
RHO_PRIOR = 20                              # matches' worth of "no correlation"
MIN_NONZERO = 50
COVERAGE_Z = 2.5
RESAMPLES = 100_000                         # enough that a Holm-corrected p near .05 does not depend on the seed
FEATURES = ("venue", "form3", "form5", "form10")
TEAM_BASELINES = (*b.BASELINES, "league_venue")
SKIP = {"aerials"}                          # equals the two teams' aerials won added up: it is that stat's match total


# ---------------------------------------------------------------- one time step
def observations(rows, y, teams):
    i = {t: k for k, t in enumerate(teams)}
    return Observations(np.array([i[r["team_id"]] for r in rows]), np.array([i[r["opp_id"]] for r in rows]),
                        np.array([float(r["is_home"]) for r in rows]), np.array([float(r[y]) for r in rows]))


def nb_nll(y, mu, alpha):
    mu = np.maximum(mu, b.EPS_MU)
    if alpha < 1e-6:
        return -stats.poisson.logpmf(y, mu).sum()
    r = 1 / alpha
    return -stats.nbinom.logpmf(y, r, r / (r + mu)).sum()


def spread_of(hist, share) -> float:
    """Dispersion (counts) or standard deviation (shares) of earlier forecasts' errors."""
    if len(hist) < MIN_HISTORY:
        return 5.0 if share else 0.0
    y, mu = np.array([h[:2] for h in hist]).T
    if share:
        return float(math.sqrt(np.mean((y - mu) ** 2)))
    res = optimize.minimize_scalar(lambda la: nb_nll(y, mu, math.exp(la)), bounds=(math.log(1e-6), math.log(5)), method="bounded")
    return float(math.exp(res.x)) if nb_nll(y, mu, math.exp(res.x)) < nb_nll(y, mu, 0.0) else 0.0


def loss(hist, share) -> float:
    y, mu = np.array([h[:2] for h in hist]).T
    return float(np.mean((y - mu) ** 2)) if share else nb_nll(y, mu, spread_of(hist, False))


def pick(hists: dict, default, share):
    """The candidate with the best earlier forecasts."""
    if min(len(h) for h in hists.values()) < MIN_HISTORY:
        return default
    return min(hists, key=lambda k: loss(hists[k], share))


def form_table(train, y, model, k, share) -> tuple[dict, dict]:
    """Actual against expected over each team's last k matches: what it produced, and what it allowed.
    Expected already accounts for opponent and venue. One average match of 'as expected' is added to calm small k."""
    made, allowed = defaultdict(list), defaultdict(list)
    for r in sorted(train, key=lambda r: r["kickoff_at"]):
        e = (r[y], model.mean(r["team_id"], r["opp_id"], bool(r["is_home"])))
        made[r["team_id"]].append(e)
        allowed[r["opp_id"]].append(e)

    def score(rs):
        a, m = np.array(rs[-k:]).T
        return float((a - m).sum() / (len(a) + 1)) if share else float(math.log((a.sum() + m.mean()) / (m.sum() + m.mean())))
    return {t: score(v) for t, v in made.items()}, {t: score(v) for t, v in allowed.items()}


def form_weight(hist, share) -> float:
    """Coefficient of the form score, fitted on earlier forecasts (y, mean, score) and shrunk to 0."""
    if len(hist) < MIN_HISTORY:
        return 0.0
    y, mu, x = np.array(hist).T
    if share:
        return float((x * (y - mu)).sum() / ((x * x).sum() + np.mean((y - mu) ** 2) / FORM_SD ** 2))
    a = spread_of(hist, False)
    return float(optimize.minimize_scalar(lambda g: nb_nll(y, mu * np.exp(g * x), a) + g * g / (2 * FORM_SD ** 2), bounds=(-2, 2), method="bounded").x)


class State:
    """Earlier forecasts of every candidate, in time order. Only .step() and .add() are used, in that order, week by week."""

    def __init__(self, share: bool):
        self.share, self.family = share, "gaussian" if share else "negbin"
        self.grid = {g: [] for g in GRID}
        self.team_grid = {g: [] for g in GRID}
        self.venue_grid = {g: [] for g in VENUE_GRID}
        self.form = {k: [] for k in FORMS}
        self.used = defaultdict(list)           # method -> [(y, mean)]
        self.pairs = defaultdict(list)          # method -> [((y, mean) home, (y, mean) away)]

    def step(self, train, y):
        """Fits every candidate on the training rows. Returns the tuned settings and a mean function per method."""
        teams = sorted({r["team_id"] for r in train} | {r["opp_id"] for r in train})
        obs = observations(train, y, teams)
        l2 = pick(self.grid, DEFAULT_L2, self.share)
        l2_team = pick(self.team_grid, DEFAULT_L2, self.share)
        l2_venue = pick(self.venue_grid, DEFAULT_VENUE, self.share)
        full = {g: fit(obs, teams, self.family, g) for g in GRID}
        alone = {g: fit(obs, teams, self.family, g, opponent=False) for g in GRID}
        venue = {g: fit(obs, teams, self.family, l2, g) for g in VENUE_GRID}
        base = full[l2]
        forms = {k: form_table(train, y, base, k, self.share) for k in FORMS}
        weights = {k: form_weight(self.form[k], self.share) for k in FORMS}
        return {"l2": l2, "l2_team": l2_team, "l2_venue": l2_venue, "full": full, "alone": alone, "venue": venue, "base": base, "forms": forms, "weights": weights}

    def form_score(self, s, k, r):
        made, allowed = s["forms"][k]
        return made.get(r["team_id"], 0.0) + allowed.get(r["opp_id"], 0.0)

    def means(self, s, r) -> dict[str, float]:
        key = (r["team_id"], r["opp_id"], bool(r["is_home"]))
        mu = s["base"].mean(*key)
        out = {"matchup": mu, "team_only": s["alone"][s["l2_team"]].mean(*key), "venue": s["venue"][s["l2_venue"]].mean(*key)}
        for k in FORMS:
            e = s["weights"][k] * self.form_score(s, k, r)
            out[f"form{k}"] = mu + e if self.share else mu * math.exp(e)
        return out

    def add(self, s, week, y):
        by = defaultdict(dict)
        for r in week:
            key = (r["team_id"], r["opp_id"], bool(r["is_home"]))
            for g in GRID:
                self.grid[g].append((r[y], s["full"][g].mean(*key)))
                self.team_grid[g].append((r[y], s["alone"][g].mean(*key)))
            for g in VENUE_GRID:
                self.venue_grid[g].append((r[y], s["venue"][g].mean(*key)))
            for k in FORMS:
                self.form[k].append((r[y], s["base"].mean(*key), self.form_score(s, k, r)))
            for name, mu in self.means(s, r).items():
                self.used[name].append((r[y], mu))
                by[(r["match_id"], name)][r["is_home"]] = (r[y], mu)
        for (_, name), p in by.items():
            if len(p) == 2:
                self.pairs[name].append((p[1], p[0]))


def correlation(pairs, alpha) -> float:
    """Correlation of the two sides' standardized errors in earlier matches, shrunk toward 0."""
    if len(pairs) < MIN_HISTORY // 2:
        return 0.0
    a = np.array(pairs)                         # match, side, (y, mean)
    z = (a[..., 0] - a[..., 1]) / np.sqrt(np.maximum(a[..., 1], b.EPS_MU) * (1 + alpha * a[..., 1]))
    r = float((z[:, 0] * z[:, 1]).sum() / (0.5 * (z ** 2).sum()))
    return float(np.clip(r * len(a) / (len(a) + RHO_PRIOR), -0.95, 0.95))


# ---------------------------------------------------------------- match totals
NODES, NODE_W = np.polynomial.legendre.leggauss(5)
WIDE = 200      # distributions with more possible values than this need one node per value


def joint_total(p: np.ndarray, q: np.ndarray, rho: float) -> np.ndarray:
    """Distribution of X + Y when X ~ p, Y ~ q and their ranks have normal correlation rho (Gaussian copula).
    Both sides keep exactly the distributions shown for them, so the mean of the total is the sum of the two means."""
    if abs(rho) < 1e-9:
        return np.convolve(p, q)
    p, q = p / p.sum(), q / q.sum()
    cp = np.concatenate([[0.0], np.cumsum(p)])
    zy = special.ndtri(np.clip(np.cumsum(q), 0, 1))
    zy[-1] = np.inf
    out = np.zeros(len(p) + len(q) - 1)
    nodes, w = (NODES, NODE_W / 2) if len(p) <= WIDE else (np.zeros(1), np.ones(1))
    root = math.sqrt(1 - rho * rho)
    for x in np.nonzero(p > 1e-10)[0]:
        u = cp[x] + p[x] * (nodes + 1) / 2
        cdf = special.ndtr((zy[None, :] - rho * special.ndtri(np.clip(u, 1e-15, 1 - 1e-15))[:, None]) / root)
        out[x:x + len(q)] += p[x] * (w @ np.diff(cdf, axis=1, prepend=0.0))
    return out / out.sum()


def total_means(train, row, y):
    """Average match total of the home team's and the away team's earlier matches."""
    def avg(t):
        v = [r[y] for r in train if t in (r["team_id"], r["opp_id"])]
        return float(np.mean(v)) if v else float(np.mean([r[y] for r in train]))
    return {"total_teams": (avg(row["team_id"]) + avg(row["opp_id"])) / 2}


def match_rows(rows, y):
    by = defaultdict(dict)
    for r in rows:
        by[r["match_id"]][r["is_home"]] = r
    return [{**m[1], "t": m[1][y] + m[0][y]} for m in by.values()]


def total_model(tot) -> list[b.Pred]:
    """The total modelled directly as one number per match, with the same tuning as the team model."""
    grid, out = {g: [] for g in GRID}, []
    for blk, (train, week) in enumerate(b.blocks_of(tot)):
        if len(train) < b.WARMUP:
            continue
        teams = sorted({r["team_id"] for r in train} | {r["opp_id"] for r in train})
        o = observations(train, "t", teams)
        o.home[:] = 0
        l2 = pick(grid, DEFAULT_L2, False)
        a = spread_of(grid[l2], False)
        models = {g: fit(o, teams, "negbin", g) for g in GRID}
        for r in week:
            if len(train) >= b.MIN_TRAIN:
                mu = models[l2].mean(r["team_id"], r["opp_id"], False)
                out.append(b.Pred(r["match_id"], -1, blk, r["t"], mu, b.count_pmf(mu, a), None, 0.5))
            for g in GRID:
                grid[g].append((r["t"], models[g].mean(r["team_id"], r["opp_id"], False)))
    return out


# ---------------------------------------------------------------- walk-forward
def walk(rows, y, share, lines):
    """Out-of-sample forecasts of every method, and the state after the last match."""
    st, team, total = State(share), defaultdict(list), defaultdict(list)
    for blk, (train, week) in enumerate(b.blocks_of(rows)):
        n = len({r["match_id"] for r in train})
        if n < b.WARMUP:
            continue
        assert max(r["kickoff_at"] for r in train) < min(r["kickoff_at"] for r in week), "leakage"
        s = st.step(train, y)
        if n >= b.MIN_TRAIN:
            spread = {m: spread_of(st.used[m], share) for m in ("matchup", "team_only", *FEATURES)}
            rho = {m: 0.0 if share else correlation(st.pairs[m], spread[m]) for m in spread}
            by = defaultdict(dict)
            for r in week:
                for m, mu in st.means(s, r).items():
                    p = b.Pred(r["match_id"], r["team_id"], blk, r[y], mu, None if share else b.count_pmf(mu, spread[m]), spread[m] if share else None, lines[blk][0])
                    team[m].append(p)
                    by[(r["match_id"], m)][r["is_home"]] = p
            if not share:
                for (mid, m), p in by.items():
                    h, a = p[1], p[0]
                    t = (mid, -1, blk, h.y + a.y, h.mean + a.mean)
                    total[m].append(b.Pred(*t, joint_total(h.pmf, a.pmf, rho[m]), None, lines[blk][1]))
                    if m == "matchup":
                        total["independent_sum"].append(b.Pred(*t, np.convolve(h.pmf, a.pmf), None, lines[blk][1]))
        st.add(s, week, y)
    return dict(team), dict(total), st


def coverage(preds) -> dict:
    """Observed share inside the 80% and 95% intervals, the share the forecasts promise, and how surprising the gap is."""
    out = {}
    for name, tail in (("80", 0.1), ("95", 0.025)):
        seen, promised = [], []
        for p in preds:
            if p.pmf is None:
                h = stats.norm.ppf(1 - tail) * p.sd
                seen.append(abs(p.y - p.mean) <= h)
                promised.append(1 - 2 * tail)
            else:
                lo, hi = quantile(p.pmf, tail), quantile(p.pmf, 1 - tail)
                seen.append(lo <= p.y <= hi)
                promised.append(p.pmf[lo:hi + 1].sum())
        o, e = float(np.mean(seen)), float(np.mean(promised))
        out[name] = {"observed": o, "expected": e, "z": (o - e) / math.sqrt(e * (1 - e) / len(preds))}
    return out


def pit_bins(preds, bins=5) -> list[float]:
    """Share of outcomes in each fifth of their forecast distribution; 0.2 each if calibrated."""
    out = np.zeros(bins)
    e = np.linspace(0, 1, bins + 1)
    for p in preds:
        if p.pmf is None:
            u = float(stats.norm.cdf(p.y, p.mean, p.sd))
            out[min(int(u * bins), bins - 1)] += 1
        else:
            k = int(p.y)
            lo, hi = float(p.pmf[:k].sum()), float(p.pmf[:k + 1].sum())
            out += np.clip(np.minimum(hi, e[1:]) - np.maximum(lo, e[:-1]), 0, None) / max(hi - lo, 1e-300)
    return [float(v) for v in out / len(preds)]


def short(preds) -> dict:
    s = b.summarize(preds)
    return {k: s[k] for k in ("n", "mae", "rmse", "bias", "crps", "log_loss", "ece")} | {"coverage": coverage(preds), "pit": pit_bins(preds)}


def versus(model, base) -> dict:
    s = stress(model, base, n=RESAMPLES)
    s["mae_pct"] = 100 * (b.summarize(model)["mae"] / b.summarize(base)["mae"] - 1)
    return s


def same_order(preds, ref):
    d = {(p.match_id, p.unit): p for p in preds}
    assert len(d) == len(ref), "methods scored on different rows"
    out = [d[(p.match_id, p.unit)] for p in ref]
    for p, q in zip(out, ref):
        p.line = q.line
    return out


def run_stat(args):
    rows, key, share = args
    y = f"y_{key}"
    assert all(r[y] is not None for r in rows), f"{key}: unknown values"
    base, _ = b.run_means(rows, y, b.team_means, b.BASELINES, share)
    base |= b.run_means(rows, y, venue_means, ("league_venue",), share)[0]
    tl = {} if share else b.total_lines(rows, y)
    lines = {p.block: (p.line, tl.get(p.block)) for p in base["league_mean"]}
    team, total, st = walk(rows, y, share, lines)
    if not share:
        team["phase_b_negbin"] = b.existing_models(rows, y, base["league_mean"])["negbin_team"]
    ref = base["league_mean"]
    team = {m: same_order(p, ref) for m, p in (base | team).items()}
    tot = {}
    if not share:
        one = match_rows(rows, y)
        tot = {f"sum_{n}": b.match_totals(base[n], tl) for n in b.BASELINES}
        tot["total_league"] = direct_totals(rows, y)
        tot["total_teams"] = [replace(p, unit=-1) for p in b.run_means(one, "t", total_means, ("total_teams",))[0]["total_teams"]]
        tot["direct_total_model"] = total_model(one)
        tot |= total
        tot = {m: same_order(p, tot["sum_league_mean"]) for m, p in tot.items()}
    final = st.step(rows, y)
    return key, team, tot, st, final


# ---------------------------------------------------------------- decisions
def decide(rows, results) -> dict:
    home = {(r["match_id"], r["team_id"]): bool(r["is_home"]) for r in rows}
    kind = {s.key: s for s in TEAM_STATS}
    rep, pf, ps = {}, {}, {}
    for key, (team, tot, st, final) in results.items():
        r = rep[key] = {"label": kind[key].label, "kind": kind[key].kind, "mean": float(np.mean([x[f"y_{key}"] for x in rows])),
                        "nonzero_rows": sum(x[f"y_{key}"] > 0 for x in rows)}
        r["team"] = {"methods": {m: short(p) for m, p in team.items()}}
        r["features"] = {"opponent_adjustment": versus(team["matchup"], team["team_only"])} | {f: versus(team[f], team["matchup"]) for f in FEATURES}
        for f, v in r["features"].items():
            pf[f"{key}/{f}"] = v["p"]
    for k, v in holm(pf).items():
        key, f = k.split("/")
        rep[key]["features"][f]["p_holm"] = v
    for key, (team, tot, st, final) in results.items():
        r = rep[key]
        for f, v in r["features"].items():
            v["improves"] = v["pct"] < 0 and v["p_holm"] < 0.05 and v["first_half_pct"] < 0 and v["second_half_pct"] < 0 and v["mae_pct"] <= 0
        kept = [f for f in FEATURES if r["features"][f]["improves"]]
        use = r["final"] = min(kept, key=lambda f: r["team"]["methods"][f]["crps"]) if kept else "matchup"
        t = r["team"]
        t["best_baseline"] = min(TEAM_BASELINES, key=lambda m: t["methods"][m]["crps"])
        t["vs_best"] = versus(team[use], team[t["best_baseline"]])
        t["vs_league"] = versus(team[use], team["league_venue"])
        t["vs_season_avg"] = versus(team[use], team["season_avg"])
        if "phase_b_negbin" in team:
            t["vs_phase_b"] = versus(team[use], team["phase_b_negbin"])
        t["sides"] = {n: short([p for p in team[use] if home[(p.match_id, p.unit)] == h]) for n, h in (("home", True), ("away", False))}
        ps[f"{key}/team"] = t["vs_best"]["p"]
        if tot:
            o = r["total"] = {"methods": {m: short(p) for m, p in tot.items()}}
            names = [m for m in tot if m.startswith("sum_") or m in ("total_league", "total_teams")]
            o["best_baseline"] = min(names, key=lambda m: o["methods"][m]["crps"])
            o["vs_best"] = versus(tot[use], tot[o["best_baseline"]])
            o["vs_league"] = versus(tot[use], tot["total_league"])
            o["joint_vs_independent"] = versus(tot["matchup"], tot["independent_sum"])
            o["joint_vs_direct_model"] = versus(tot["matchup"], tot["direct_total_model"])
            ps[f"{key}/total"] = o["vs_best"]["p"]
    for k, v in holm(ps).items():
        key, part = k.split("/")
        rep[key][part]["vs_best"]["p_holm"] = v
    for r in rep.values():
        for part in ("team", "total"):
            if part in r:
                r[part]["status"], r[part]["reasons"] = status(r[part], r["final"], r["nonzero_rows"])
    return rep


def status(part, use, nonzero) -> tuple[str, list[str]]:
    why = []
    if nonzero < MIN_NONZERO:
        why.append("too_rare")
    if part["vs_league"]["pct"] >= 0:
        why.append("no_better_than_league")
    if part["vs_best"]["match_ci"][0] > 0:
        why.append("worse_than_simple_average")
    if any(abs(c["z"]) > COVERAGE_Z for c in part["methods"][use]["coverage"].values()):
        why.append("intervals_unreliable")
    if why:
        return "unavailable", why
    v = part["vs_best"]
    if v["pct"] < 0 and v["p_holm"] < 0.05 and v["match_ci"][1] < 0 and v["mae_pct"] <= 0:
        return "validated", []
    return "preliminary", ["gain_not_proven" if v["pct"] < 0 else "simple_average_as_good"]


# ---------------------------------------------------------------- the served model
def export(rows, teams, report, results) -> dict:
    ids = sorted({r["team_id"] for r in rows})
    last = max(r["kickoff_at"] for r in rows)
    out = {"version": "matchup-1", "season": "2026/2027", "competition": "Premier League", "matches": len({r["match_id"] for r in rows}),
           "trainedUntil": last.isoformat(),
           # WhoScored match id -> hash of the raw payload (raw_match_data) each training match was read from
           "trainingMatches": {str(k): h for k, h in sorted({int(r["source_id"]): r["payload_sha256"] for r in rows}.items())},
           "testMatches": next(iter(report.values()))["team"]["methods"]["matchup"]["n"] // 2,
           "teams": [{"id": t, "name": teams[t], "matches": sum(r["team_id"] == t for r in rows)} for t in ids], "metrics": []}
    out["teams"].sort(key=lambda t: t["name"])

    def part(p, use):
        base = p["best_baseline"]
        return {"status": p["status"], "reasons": p["reasons"], "mae": p["methods"][use]["mae"], "rmse": p["methods"][use]["rmse"],
                "crpsGainPct": -p["vs_best"]["pct"], "pHolm": p["vs_best"]["p_holm"], "baseline": base, "baselineMae": p["methods"][base]["mae"],
                "coverage80": p["methods"][use]["coverage"]["80"], "coverage95": p["methods"][use]["coverage"]["95"]}
    for s in TEAM_STATS:
        if s.key in SKIP:
            continue
        r, (team, tot, st, f) = report[s.key], results[s.key]
        use, share, y = r["final"], s.kind == "share", f"y_{s.key}"
        m = f["venue"][f["l2_venue"]] if use == "venue" else f["base"]
        i = {t: k for k, t in enumerate(m.teams)}
        eff = lambda v: {str(t): float(v[i[t]]) if v is not None else 0.0 for t in ids}  # noqa: E731
        sd = spread_of(st.used[use], share)
        form = None
        if use.startswith("form"):
            k = int(use[4:])
            form = {"last": k, "weight": f["weights"][k], "made": {str(t): v for t, v in f["forms"][k][0].items()}, "allowed": {str(t): v for t, v in f["forms"][k][1].items()}}

        def avg(t, side, venue=None, n=None):
            v = [x[y] for x in sorted(rows, key=lambda x: x["kickoff_at"]) if x[side] == t and (venue is None or (x["is_home"] if side == "team_id" else 1 - x["is_home"]) == venue)]
            return round(float(np.mean(v[-n:] if n else v)), 3)
        out["metrics"].append({
            "key": s.key, "statKey": s.source, "label": s.label, "kind": s.kind, "method": use,
            "intercept": m.intercept, "home": m.home, "attack": eff(m.attack), "defence": eff(m.defence),
            "venueAttack": eff(m.venue_attack), "venueDefence": eff(m.venue_defence), "form": form,
            "shrinkage": f["l2"], "spread": sd, "rho": 0.0 if share else correlation(st.pairs[use], sd),
            "league": {"home": float(np.mean([x[y] for x in rows if x["is_home"]])), "away": float(np.mean([x[y] for x in rows if not x["is_home"]]))},
            "averages": {str(t): {"homeFor": avg(t, "team_id", 1), "homeAllowed": avg(t, "opp_id", 1), "awayFor": avg(t, "team_id", 0), "awayAllowed": avg(t, "opp_id", 0),
                                  **{f"last{n}For": avg(t, "team_id", None, n) for n in FORMS}, **{f"last{n}Allowed": avg(t, "opp_id", None, n) for n in FORMS}} for t in ids},
            "team": part(r["team"], use), "total": part(r["total"], use) if "total" in r else None})
    return out


def predict(model: dict, home: int, away: int) -> dict:
    """Forecasts for one fixture from the exported file; packages/analytics/src/matchup.ts must give the same."""
    out = {}
    for m in model["metrics"]:
        def mean(t, o, is_home):
            s, t, o = (0.5 if is_home else -0.5), str(t), str(o)
            eta = m["intercept"] + m["home"] * is_home + m["attack"][t] + m["defence"][o] + s * (m["venueAttack"][t] + m["venueDefence"][o])
            if m["form"]:
                eta += m["form"]["weight"] * (m["form"]["made"][t] + m["form"]["allowed"][o])
            return eta if m["kind"] == "share" else math.exp(eta)
        h, a = mean(home, away, True), mean(away, home, False)
        out[m["key"]] = {"home": h, "away": a}
        if m["kind"] != "share":
            ph, pa = b.count_pmf(h, m["spread"]), b.count_pmf(a, m["spread"])
            out[m["key"]] |= {"home_pmf": ph, "away_pmf": pa, "total_pmf": joint_total(ph, pa, m["rho"])}
    return out


def parity(model: dict) -> list[dict]:
    """Numbers for a few fixtures that the TypeScript code is tested against."""
    ids, out = [t["id"] for t in model["teams"]], []
    for home, away in ((ids[0], ids[6]), (ids[14], ids[10]), (ids[10], ids[14])):
        for key, f in predict(model, home, away).items():
            row = {"home_id": home, "away_id": away, "key": key, "means": [f["home"], f["away"]]}
            for side in ("home", "away", "total"):
                if f"{side}_pmf" in f:
                    p = f[f"{side}_pmf"]
                    k = np.arange(len(p))
                    mean = float(p @ k / p.sum())
                    row[side] = {"q": [quantile(p, q) for q in (0.025, 0.1, 0.5, 0.9, 0.975)], "mean": mean, "sd": math.sqrt(p @ k ** 2 / p.sum() - mean ** 2)}
            out.append(row)
    return out


def main(src: str, report_path: str, model_path: str, parity_path: str) -> None:
    rows = read_csv(Path(src) / "team.csv")
    apply_zero_rule(rows, [(s.key, bool(s.events)) for s in TEAM_STATS])
    with open(Path(src) / "teams.csv", newline="", encoding="utf-8") as f:
        teams = {int(r["team_id"]): r["name"] for r in csv.DictReader(f)}
    jobs = [(rows, s.key, s.kind == "share") for s in TEAM_STATS if s.key not in SKIP]
    results = {}
    with ProcessPoolExecutor() as ex:
        for key, *rest in ex.map(run_stat, jobs):
            results[key] = tuple(rest)
            print(key, flush=True)
    rep = decide(rows, results)
    first = results["shots"][0]["matchup"]
    out = {"status": "Match-specific model, tested walk-forward on 2026/27 only. phase_b.json is a different, earlier report.",
           "matches": len({r["match_id"] for r in rows}), "test_matches": len({p.match_id for p in first}), "test_weeks": len({p.block for p in first}),
           "feature_tests": len(rep) * (len(FEATURES) + 1), "status_tests": sum(1 + ("total" in r) for r in rep.values()), "metrics": rep}
    Path(report_path).write_text(json.dumps(out, indent=1, default=float), encoding="utf-8")
    model = json.loads(json.dumps(export(rows, teams, rep, results), default=float))
    Path(model_path).write_text(json.dumps(model, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    Path(parity_path).write_text(json.dumps(parity(model), indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main(*sys.argv[1:5])
