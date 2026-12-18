"""Walk-forward (expanding window) evaluation with no leakage.

Matches are grouped into blocks by kickoff date (one block = one calendar week, Monday-Sunday, UTC):
for each block, a model is trained only on matches whose kickoff is strictly before the block's first
kickoff, then predicts every match in the block. The training cutoff of each forecast is the latest kickoff
in its training set, so it is always before the predicted match (the database also enforces this).
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Callable

import numpy as np

from .metrics import brier_over, crps, log_loss, prob_over, quantile
from .models import FittedModel, Observations


@dataclass
class TeamRow:
    match_id: int
    kickoff: datetime
    competition_id: int | None
    team_id: int
    opp_id: int
    is_home: bool
    value: float | None          # None = not reported by the source (excluded, never zero)


@dataclass
class Forecast:
    row: TeamRow
    model: FittedModel
    training_cutoff: datetime
    n_train_matches: int
    mean: float
    variance: float
    pmf: np.ndarray
    team_counts: Counter = field(default_factory=Counter)   # matches per team in the training data


def week_start(d: datetime) -> datetime:
    d0 = d.replace(hour=0, minute=0, second=0, microsecond=0)
    return d0 - timedelta(days=d0.weekday())


def to_observations(rows: list[TeamRow], teams: list[int]) -> Observations:
    idx = {t: i for i, t in enumerate(teams)}
    known = [r for r in rows if r.value is not None]
    return Observations(
        team=np.array([idx[r.team_id] for r in known], dtype=int),
        opp=np.array([idx[r.opp_id] for r in known], dtype=int),
        home=np.array([1.0 if r.is_home else 0.0 for r in known]),
        y=np.array([r.value for r in known], dtype=float),
    )


def walk_forward(rows: list[TeamRow], fitter: Callable[[Observations, list[int]], FittedModel],
                 min_train_matches: int = 30) -> list[Forecast]:
    rows = sorted(rows, key=lambda r: (r.kickoff, r.match_id, r.team_id))
    blocks: dict[datetime, list[TeamRow]] = {}
    for r in rows:
        blocks.setdefault(week_start(r.kickoff), []).append(r)
    out: list[Forecast] = []
    for start in sorted(blocks):
        first_kickoff = min(r.kickoff for r in blocks[start])
        train = [r for r in rows if r.kickoff < first_kickoff]
        n_matches = len({r.match_id for r in train if r.value is not None})
        if n_matches < min_train_matches:
            continue
        teams = sorted({r.team_id for r in train} | {r.opp_id for r in train})
        model = fitter(to_observations(train, teams), teams)
        cutoff = max(r.kickoff for r in train)
        counts = Counter(r.team_id for r in train if r.value is not None)
        for r in blocks[start]:
            assert cutoff < r.kickoff, "leakage"
            mu = model.mean(r.team_id, r.opp_id, r.is_home)
            out.append(Forecast(r, model, cutoff, n_matches, mu, model.variance(mu), model.distribution(mu), counts))
    return out


def score(f: Forecast, line: float | None) -> dict | None:
    """Scores one forecast against the observed value (None when the source did not report the stat)."""
    if f.row.value is None:
        return None
    y = int(round(f.row.value))
    lo, hi = quantile(f.pmf, 0.1), quantile(f.pmf, 0.9)
    return {
        "actual_value": y,
        "abs_error": abs(f.mean - y),
        "squared_error": (f.mean - y) ** 2,
        "log_loss": log_loss(f.pmf, y),
        "crps": crps(f.pmf, y),
        "brier": brier_over(f.pmf, line, y) if line is not None else None,
        "in_80_interval": lo <= y <= hi,
        "prob_over": prob_over(f.pmf, line) if line is not None else None,
    }
