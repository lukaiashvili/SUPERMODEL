"""Phase B report runner (offline).

    python -m fa_ml.phase_b <dir with team.csv and player.csv> <output.json>
"""
from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

from .baselines import (BASELINES, PLAYER_METHODS, evaluate, existing_models, match_totals, player_means_factory, run_means, team_means, total_lines)
from .dataset import PLAYER_STATS, TEAM_STATS, apply_zero_rule, read_csv

MODELS = ("poisson_team", "negbin_team")
SHARED = {"aerials"}      # one number for the whole match, reported for both teams: summing it would count duels twice


def residual_correlation(preds) -> float:
    """Correlation of the two teams' errors in the same match; near 0 supports summing them independently."""
    by = defaultdict(list)
    for p in preds:
        by[p.match_id].append(p.y - p.mean)
    pairs = np.array([v for v in by.values() if len(v) == 2])
    return float(np.corrcoef(np.vstack([pairs, pairs[:, ::-1]]).T)[0, 1])


def data_summary(vals: list, proof) -> dict:
    known = np.array([v for v in vals if v is not None], dtype=float)
    return {"rows": len(vals), "source_present": proof.source_present, "source_null": proof.null_rows, "proven_zero": proof.proven_zero,
            "left_unknown": proof.left_unknown, "event_proof_valid": proof.valid, "mean": float(known.mean()), "var": float(known.var(ddof=1)),
            "share_zero": float((known == 0).mean())}


def main(src: str, out: str) -> None:
    src = Path(src)
    team = read_csv(src / "team.csv")
    proofs = apply_zero_rule(team, [(s.key, bool(s.events)) for s in TEAM_STATS])
    report = {"matches": len({r["match_id"] for r in team}), "team": {}, "match_total": {}, "player": {}}
    for st, proof in zip(TEAM_STATS, proofs):
        y = f"y_{st.key}"
        share = st.kind == "share"
        preds, info = run_means(team, y, team_means, BASELINES, share)
        if not share:
            preds |= existing_models(team, y, preds["league_mean"])
        res = evaluate(preds, BASELINES, MODELS)
        report["team"][st.key] = {"label": st.label, "kind": st.kind, "data": data_summary([r[y] for r in team], proof), "folds": info["folds"],
                                  "train_matches": [min(info["train_matches"]), max(info["train_matches"])], **res}
        if not share and st.key not in SHARED:
            lines = total_lines(team, y)
            tot = {n: match_totals(p, lines) for n, p in preds.items()}
            report["match_total"][st.key] = {"label": st.label, "error_correlation": residual_correlation(preds["season_avg"]), **evaluate(tot, BASELINES, MODELS)}
        print(st.key, res["best_baseline"], {k: v["verdict"] for k, v in res["vs_best"].items()}, flush=True)

    listed = read_csv(src / "player.csv")
    played = [r for r in listed if r["played"]]
    proofs = apply_zero_rule(played, [("shots", True), ("shots_on_target", True), ("yellow_cards", False)])
    for (key, label), proof in zip(PLAYER_STATS.items(), proofs):
        y = f"y_{key}"
        if key == "yellow_cards":       # probability of at least one card
            for r in played:
                r[y] = None if r[y] is None else float(r[y] > 0)
        preds, info = run_means(played, y, player_means_factory(), PLAYER_METHODS)
        res = evaluate(preds, BASELINES, ("position_rate", "per90_shrunk", "per90_shrunk_lineup"))
        report["player"][key] = {"label": label, "data": data_summary([r[y] for r in played], proof), "folds": info["folds"],
                                 "players_scored": len({p.unit for p in preds["league_mean"]}), **res}
        print(key, res["best_baseline"], {k: v["verdict"] for k, v in res["vs_best"].items()}, flush=True)
    Path(out).write_text(json.dumps(report, indent=1, default=float), encoding="utf-8")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
