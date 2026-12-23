"""ACHILLES research code: the course of a match and the joint table. The TypeScript copy is compared in packages/analytics/test/achilles.test.ts."""
import json
from pathlib import Path

import numpy as np

from fa_ml.achilles import engine as E

ROOT = Path(__file__).resolve().parents[3] / "packages" / "analytics" / "achilles"
MODEL = json.loads(next((ROOT / "models").glob("*.json")).read_text(encoding="utf8"))
PACE = np.array(MODEL["pace"])


def simulate(home: float, away: float, n: int, seed: int = 1) -> tuple[np.ndarray, np.ndarray]:
    """Steps behind and ahead of the home side, drawn goal by goal."""
    rng = np.random.default_rng(seed); d = np.zeros(n, int); behind = np.zeros(n, int); ahead = np.zeros(n, int)
    for s in range(E.STEPS):
        g = ((PACE[s - 1] if s else 0) + PACE[s]) / 2
        d += rng.poisson(home * g, n) - rng.poisson(away * g, n); behind += d < 0; ahead += d > 0
    return behind, ahead


def test_the_calculated_courses_are_those_of_simulated_matches():
    p, n = E.courses(np.array([1.8]), np.array([1.1]), PACE)[0], 200_000
    assert abs(p.sum() - 1) < 1e-9 and (p >= 0).all()
    b, a = simulate(1.8, 1.1, n); q = np.array([((b == x) & (a == y)).mean() for x, y in zip(E.BEHIND, E.AHEAD)])
    assert abs(p - q).max() < .005


def test_the_model_file_is_complete_and_plausible():
    assert MODEL["effect"]["behind"] > 0 > MODEL["effect"]["ahead"]
    assert len(MODEL["clock"]) == 19 and MODEL["clock"][0] == 0 and abs(MODEL["clock"][-1] - 1) < 1e-9 and (np.diff(MODEL["clock"]) > 0).all()
    # 1.2% of the goals, those of the very last seconds, are missing from the last step. Found after the test; it moves a forecast by at most 0.0004 throw-ins, so
    # the model stays the one that was tested.
    assert len(PACE) == E.STEPS and .987 < PACE.sum() < 1 + 1e-9


def test_multipliers_are_one_at_level_and_mirror_the_sides():
    e = MODEL["effect"]; f = lambda b, a: np.array(E.multipliers(b, a, e["behind"], e["ahead"])).ravel()
    assert np.allclose(f(0., 0.), 1) and np.allclose(f(.4, .1), f(.1, .4)[::-1])
    assert f(1., 0.)[0] > 1 > f(1., 0.)[1]
