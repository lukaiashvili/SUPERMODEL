"""The match total of the site export: a derived quantity, checked against the joint distribution of the research code."""
from types import SimpleNamespace

import numpy as np

from fa_ml.vortex_joint import dist
from fa_ml.vortex_joint_site.export import match_total


def test_match_total_is_the_sum_of_the_joint_distribution():
    w = np.array([0.3, 0.7])
    mean = np.array([[[13.0, 9.5]], [[14.2, 11.0]]])
    sh, so, r = np.array([[0.22], [0.27]]), np.array([[0.25], [0.21]]), np.array([[-0.6], [-0.35]])
    F = SimpleNamespace(w=w, parts=lambda: (mean, sh, so, r))
    total = match_total(F, size=160)[0]
    y = np.arange(80)
    H, O = (a.ravel() for a in np.meshgrid(y, y, indexing="ij"))
    want = np.zeros(160)
    for j in range(2):
        p = np.exp(dist.pair_pln(H, O, *(np.full(len(H), v) for v in (*mean[j, 0], sh[j, 0], so[j, 0], r[j, 0])), n=40))
        np.add.at(want, H + O, w[j] * p)
    assert np.abs(total - want)[:80].max() < 1e-9
    assert abs(total.sum() - 1) < 1e-9
    assert abs(total @ np.arange(160) - w @ mean.sum(2)[:, 0]) < 1e-6
