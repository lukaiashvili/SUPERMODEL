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