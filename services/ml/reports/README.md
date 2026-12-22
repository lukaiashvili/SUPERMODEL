# Reports

**Status of every Phase B result: `PRELIMINARY BASELINE`.**
These numbers are the comparison point for later models. They are not final match-specific forecasts.

| File | Content |
| --- | --- |
| `phase_b.json` | Phase B results, unchanged since commit fdd4db7. Never overwrite; new runs get a new file. |
| `phase_b_audit.json` | Independent audit of `phase_b.json` (`python -m fa_ml.phase_b_audit`). |
| `feature_data.json` | What the stored matches can support per planned feature (`python -m fa_ml.feature_data`). |

Audit notes on `phase_b.json` (numbers are right, some conclusions were too strong):

- Match-total Passes and Accurate Passes `BEATS` holds only against sums of two independent team baselines.
  Against a direct match-total baseline the gain is not proven.
- Team Total Shots `BEATS` does not survive Holm correction over the 39 team and match-total comparisons (p = 0.14).
- Player results are scored only for players who played, so they are conditional on playing.

## Matchup model (`matchup.json`)

`python -m fa_ml.matchup` (usage and rules in its header). 150 matches, 81 scored in 8 weekly steps, same test period as Phase B.
The Phase B files are not changed. The fitted parameters the API serves are in `packages/analytics/src/matchup-model.json`.

- VALIDATED: team Total Shots, Shots on Target, Possession. No match total is validated.
- Kept: opponent adjustment, stronger shrinkage, joint match totals. Not kept (no gain): last 3/5/10 form, separate home/away strengths.
- The test period had already been used for Phase B, so confirm the VALIDATED labels on matches played after 14 Dec 2026.
- The six highest pass forecasts in the test were too high on average (642 against 547): read extreme matchups with care.

## VORTEX Stage 3 (`vortex_stage3.json`)

Candidates for `vortex-team` against the method of matchup-1 refitted per league (B2). The rule, the 382 test matches and the snapshot
fingerprint were committed in `fa_ml/vortex/protocol.json` before any candidate was scored. Usage: header of `fa_ml/vortex/evaluate.py`;
install `requirements-research.txt`. The snapshot and the forecasts are kept outside the repository.

- No candidate is proven better than B2. The pooled model with partial pooling (C4) has the lowest CRPS, 0.3% below B2 (95% interval -1.2% to +0.6%).
- The 622-match numbers are additional analysis and decide nothing.
