"""ML service entry point (Railway cron): train, backtest, forecast and evaluate, then exit.

    python -m fa_ml.run [--force] [--market team_corners]

For every team-level market:
  1. If the finished-match data is unchanged since the last run (same fingerprint), do nothing.
  2. If there are fewer than MIN_TRAIN_MATCHES finished matches with the stat, record a 'skipped' run.
  3. Otherwise: walk-forward backtest of league_mean (baseline), Poisson and Negative Binomial; every
     backtest forecast and its score go to forecast_history / forecast_evaluations; summary metrics go to
     model_runs. Then each model is fitted on all finished matches and forecasts the scheduled ones (live).
Past live forecasts whose match has finished are scored (forecast_evaluations).
Data comes only from this project's database (imported from WhoScored). Missing stats are skipped, never 0.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone

import numpy as np
import psycopg
from psycopg.types.json import Jsonb

from .metrics import brier_over, crps, log_loss, prob_over, quantile, summarize
from .models import fit, league_mean_baseline
from .walkforward import Forecast, TeamRow, score, to_observations, walk_forward

FEATURE_SNAPSHOT = "team-counts-v1"
MIN_TRAIN_MATCHES = int(os.environ.get("ML_MIN_TRAIN_MATCHES", "60"))
FEW_TEAM_MATCHES = 5
# Competitions the models may train and forecast on, as WhoScored tournament ids. Default: Premier League (2) only.
# Matches of other competitions can exist in the database (sample captures) and are never used unless listed here.
ML_COMPETITIONS = [int(x) for x in os.environ.get("ML_COMPETITION_SOURCE_IDS", "2").split(",") if x.strip()]
MODELS = {
    "league_mean": lambda o, t: league_mean_baseline(o, t),
    "poisson_team": lambda o, t: fit(o, t, "poisson", l2=1.0),
    "negbin_team": lambda o, t: fit(o, t, "negbin", l2=1.0),
}
# WhoScored leaves a stat out when it did not happen; for these counts a missing value can mean 0.
# They stay NULL (excluded) until a verified event-derived zero exists, and forecasts are flagged.
ZERO_OMITTED = {"offsidesCaught", "derived:goalkeeperSaves", "derived:yellowCards", "cornersTotal"}


def log(msg: str) -> None:
    print(f"[ml] {msg}", flush=True)


def load_rows(cur, stat_key: str, finished: bool) -> list[TeamRow]:
    cur.execute(
        """SELECT m.id, m.kickoff_at, m.competition_id, s.team_id, s.opp_id, s.is_home, t.value
             FROM matches m
             JOIN competitions c ON c.id = m.competition_id AND c.source = 'whoscored' AND c.source_id = ANY(%s)
             CROSS JOIN LATERAL (VALUES (m.home_team_id, m.away_team_id, true), (m.away_team_id, m.home_team_id, false)) s(team_id, opp_id, is_home)
             LEFT JOIN team_match_stats t ON t.match_id = m.id AND t.team_id = s.team_id AND t.stat_key = %s
            WHERE m.kickoff_at IS NOT NULL AND m.home_team_id IS NOT NULL AND m.away_team_id IS NOT NULL
              AND (CASE WHEN %s THEN m.status = 'finished' ELSE m.status = 'scheduled' AND m.kickoff_at > now() END)
            ORDER BY m.kickoff_at, m.id""",
        (ML_COMPETITIONS, stat_key, finished),
    )
    return [TeamRow(r[0], r[1], r[2], r[3], r[4], r[5], None if r[6] is None else float(r[6])) for r in cur.fetchall()]


def fingerprint(rows: list[TeamRow]) -> str:
    h = hashlib.sha256()
    for r in rows:
        h.update(f"{r.match_id}|{r.team_id}|{r.value}\n".encode())
    return h.hexdigest()


def distribution_json(pmf) -> dict:
    probs = [round(float(p), 8) for p in pmf]
    return {"p": probs, "tail": round(max(0.0, 1.0 - float(sum(pmf))), 10)}


def line_probabilities(pmf) -> dict:
    return {f"{k + 0.5:g}": round(prob_over(pmf, k + 0.5), 6) for k in range(len(pmf) - 1) if prob_over(pmf, k + 0.5) > 1e-6}


def flags_for(f: Forecast, team_counts: Counter, stat_key: str, market_key: str) -> list[str]:
    flags = []
    if team_counts[f.row.team_id] == 0:
        flags.append("unseen_team")
    elif team_counts[f.row.team_id] < FEW_TEAM_MATCHES:
        flags.append("few_team_matches")
    if team_counts[f.row.opp_id] < FEW_TEAM_MATCHES:
        flags.append("few_opponent_matches")
    if stat_key in ZERO_OMITTED:
        flags.append("source_omits_zero_counts")
    if market_key == "goalkeeper_saves":
        flags.append("team_level_saves_not_individual_goalkeeper")
    return flags


def insert_run(cur, model_key, market_id, trained_until, purpose, status, fp, params=None, metrics=None, notes=None, version="1.0.0") -> int:
    cur.execute(
        """INSERT INTO model_runs (model_key, market_id, trained_until, params, metrics, model_version, purpose, status, data_fingerprint, notes)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
        (model_key, market_id, trained_until, Jsonb(params) if params is not None else None,
         Jsonb(metrics) if metrics is not None else None, version, purpose, status, fp, notes),
    )
    return cur.fetchone()[0]


def insert_forecast(cur, run_id, purpose, f: Forecast, market_key, flags) -> int:
    pmf = f.pmf
    q = {"0.1": quantile(pmf, 0.1), "0.5": quantile(pmf, 0.5), "0.9": quantile(pmf, 0.9)}
    cur.execute(
        """INSERT INTO forecast_history (model_run_id, purpose, match_id, competition_id, market_type, team_id, model_name, model_version,
             training_cutoff, feature_snapshot_version, predicted_mean, predicted_variance, predictive_distribution, predicted_quantiles,
             line_probabilities, data_quality_flags)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
        (run_id, purpose, f.row.match_id, f.row.competition_id, market_key, f.row.team_id, f.model.name, f.model.version,
         f.training_cutoff, FEATURE_SNAPSHOT, f.mean, f.variance, Jsonb(distribution_json(pmf)), Jsonb(q),
         Jsonb(line_probabilities(pmf)), Jsonb(flags)),
    )
    return cur.fetchone()[0]


def insert_evaluation(cur, forecast_id, s: dict) -> None:
    cur.execute(
        """INSERT INTO forecast_evaluations (forecast_id, actual_value, abs_error, squared_error, log_loss, crps, brier, in_80_interval)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (forecast_id) DO NOTHING""",
        (forecast_id, s["actual_value"], s["abs_error"], s["squared_error"], s["log_loss"], s["crps"], s["brier"], s["in_80_interval"]),
    )


def evaluate_past_live(cur) -> int:
    """Scores live forecasts whose match has since finished (once)."""
    cur.execute(
        """SELECT f.id, f.predictive_distribution, f.predicted_mean, f.predicted_quantiles, f.market_line, t.value
             FROM forecast_history f
             JOIN matches m ON m.id = f.match_id AND m.status = 'finished'
             JOIN markets k ON k.market_key = f.market_type
             JOIN team_match_stats t ON t.match_id = f.match_id AND t.team_id = f.team_id AND t.stat_key = k.stat_key
            WHERE f.purpose = 'live' AND t.value IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM forecast_evaluations e WHERE e.forecast_id = f.id)""")
    n = 0
    for fid, dist, mean, qs, line, value in cur.fetchall():
        pmf = np.array(dist["p"], dtype=float)
        y = int(round(float(value)))
        mean = float(mean)
        insert_evaluation(cur, fid, {
            "actual_value": y, "abs_error": abs(mean - y), "squared_error": (mean - y) ** 2, "log_loss": log_loss(pmf, y),
            "crps": crps(pmf, y), "brier": brier_over(pmf, float(line), y) if line is not None else None,
            "in_80_interval": int(qs["0.1"]) <= y <= int(qs["0.9"])})
        n += 1
    return n


def run_market(conn, market_id: int, market_key: str, stat_key: str, force: bool) -> dict:
    with conn.cursor() as cur:
        rows = load_rows(cur, stat_key, finished=True)
        fp = fingerprint(rows)
        cur.execute("SELECT data_fingerprint FROM model_runs WHERE market_id=%s AND purpose='backtest' ORDER BY id DESC LIMIT 1", (market_id,))
        last = cur.fetchone()
        if last and last[0] == fp and not force:
            return {"market": market_key, "status": "unchanged"}
        known = [r for r in rows if r.value is not None]
        n_matches = len({r.match_id for r in known})
        missing = sum(r.value is None for r in rows)
        latest = max((r.kickoff for r in rows), default=datetime.now(timezone.utc))
        if n_matches < MIN_TRAIN_MATCHES:
            insert_run(cur, "all", market_id, latest, "backtest", "skipped", fp,
                       params={"min_train_matches": MIN_TRAIN_MATCHES}, metrics={"finished_matches_with_stat": n_matches, "team_rows_missing_stat": missing},
                       notes=f"insufficient data: {n_matches} finished matches with {stat_key} (need {MIN_TRAIN_MATCHES})")
            conn.commit()
            return {"market": market_key, "status": "skipped", "matches": n_matches, "missing": missing}

        summary = {}
        for name, fitter in MODELS.items():
            fc = walk_forward(rows, fitter, MIN_TRAIN_MATCHES)
            scored = [(f, score(f, None)) for f in fc]
            scored = [(f, s) for f, s in scored if s is not None]
            per_comp = defaultdict(list)
            for f, s in scored:
                per_comp[str(f.row.competition_id)].append(s)
            metrics = {"overall": summarize([s for _, s in scored]), "by_competition": {k: summarize(v) for k, v in per_comp.items()},
                       "folds": len({f.training_cutoff for f, _ in scored}), "team_rows_missing_stat": missing}
            run_id = insert_run(cur, name, market_id, latest, "backtest", "succeeded", fp,
                                params={"min_train_matches": MIN_TRAIN_MATCHES, "feature_snapshot": FEATURE_SNAPSHOT}, metrics=metrics)
            for f, s in scored:
                fid = insert_forecast(cur, run_id, "backtest", f, market_key, flags_for(f, f.team_counts, stat_key, market_key))
                insert_evaluation(cur, fid, s)
            summary[name] = metrics["overall"]

            # Live: fit on everything finished, forecast scheduled matches.
            upcoming = load_rows(cur, stat_key, finished=False)
            if upcoming:
                teams = sorted({r.team_id for r in known} | {r.opp_id for r in known})
                model = fitter(to_observations(known, teams), teams)
                cutoff = max(r.kickoff for r in known)
                counts = Counter(r.team_id for r in known)
                live_id = insert_run(cur, name, market_id, cutoff, "live", "succeeded", fp, params={"feature_snapshot": FEATURE_SNAPSHOT},
                                     metrics={"fitted_on_matches": n_matches, "alpha": model.alpha})
                for r in upcoming:
                    mu = model.mean(r.team_id, r.opp_id, r.is_home)
                    f = Forecast(r, model, cutoff, n_matches, mu, model.variance(mu), model.distribution(mu), counts)
                    insert_forecast(cur, live_id, "live", f, market_key, flags_for(f, counts, stat_key, market_key))
        conn.commit()
        return {"market": market_key, "status": "trained", "matches": n_matches, "metrics": summary}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--market")
    args = ap.parse_args(argv)
    url = os.environ.get("DATABASE_URL")
    if not url:
        log("DATABASE_URL is not set")
        return 2
    with psycopg.connect(url) as conn:
        with conn.cursor() as cur:
            cur.execute("SET TimeZone='UTC'")
            cur.execute("INSERT INTO ops_runs (task, status) VALUES ('ml-train', 'running') RETURNING id")
            ops_id = cur.fetchone()[0]
            conn.commit()
        results, error = [], None
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT id, market_key, stat_key FROM markets WHERE scope IN ('team','goalkeeper') AND stat_key IS NOT NULL ORDER BY id")
                markets = cur.fetchall()
            for mid, key, stat in markets:
                if args.market and key != args.market:
                    continue
                res = run_market(conn, mid, key, stat, args.force)
                log(json.dumps(res, default=str))
                results.append(res)
            with conn.cursor() as cur:
                n = evaluate_past_live(cur)
            conn.commit()
            results.append({"evaluated_live_forecasts": n})
        except Exception as e:  # noqa: BLE001
            conn.rollback()
            error = str(e)
            log(f"FAILED: {error}")
        with conn.cursor() as cur:
            status = "failed" if error else ("succeeded" if any(r.get("status") == "trained" for r in results) else "skipped")
            cur.execute("UPDATE ops_runs SET status=%s, finished_at=now(), detail=%s, error=%s WHERE id=%s", (status, Jsonb(results), error, ops_id))
            conn.commit()
        return 1 if error else 0


if __name__ == "__main__":
    sys.exit(main())
