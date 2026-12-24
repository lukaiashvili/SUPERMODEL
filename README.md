# Football Analytics Platform — Premier League 2026/2027

A self-contained platform that collects WhoScored match data, stores it in PostgreSQL,
validates it, and serves an analytics website. This project is new and fully separate from
earlier projects: it has no Firebase, no shared credentials and no shared databases.

## Architecture

```
apps/
  api/        Fastify REST API (+ serves the built website in production)
  web/        React + Vite + TypeScript dashboard (custom design system, no UI kit)
packages/
  db/         PostgreSQL pool, transaction helper, forward-only SQL migrations
  importer/   WhoScored capture script, normalizer, store, validator, worker, CLIs
  analytics/  Count-model framework (Poisson / Negative Binomial baselines, walk-forward evaluation)
  shared/     Stat labels, status enums, zod query schemas
scripts/      local-db.mjs (local PostgreSQL for development), inspect-raw.ts
```

**Why this stack:** a single language (TypeScript) is used from the database to the UI, so one
person can maintain the whole system. PostgreSQL holds the relational data, and its JSONB columns keep the
raw source data. Fastify is fast and has good validation hooks. React and Vite give a quick, typed frontend.
The code is plain SQL with no ORM, so you can read every query that touches the data.

### Data flow

```
WhoScored match page (normal browser tab)
   └─ capture script reads the page's own `matchCentreData`
        └─ POST /api/admin/ingest (Bearer ADMIN_TOKEN)
             ├─ raw_match_data   (append-only, SHA-256 de-duplicated, never modified)
             ├─ data_import_jobs (status, attempts, timestamps, record counts, log)
             └─ normalize → store (one transaction) → validate → data_audit + matches.completeness
```

**Why the capture happens in a browser.** WhoScored is behind Cloudflare. We tested plain server
requests and headless Chrome, and both get `403 Attention Required`. The importer does not try to get
around this. Instead, someone opens the match page in a normal browser and completes any "Verify you
are human" check. The capture then reads the data the page has already loaded. The old Firebase
project worked the same way, through browser-driven extraction. It had no standalone scraper script to
reuse, so the extraction logic was written again and kept independent of any storage.

## Database

The migrations are in `packages/db/migrations` and run in order, each one in a transaction:

| table | purpose |
|---|---|
| competitions, seasons, teams, players, referees | entities, `UNIQUE (source, source_id)`. Players are identified by WhoScored ID, never by name |
| matches | metadata, scores (FT/HT/ET/PK), managers, venue, attendance, `import_status`, `completeness` |
| raw_match_data | the original payload as JSONB plus page metadata and a SHA-256 hash |
| team_match_stats / player_match_stats | every stat the source returns (tall format, `by_minute` source breakdown kept), `provenance` = source or derived |
| stat_definitions | the catalogue of every stat key seen, with label and aggregation rule |
| match_lineups | starters and bench, shirt number, position, captain, MOTM, sub minutes, minutes played, `played` |
| match_formations, substitutions | formation periods with slots and positions; who came on for whom |
| match_events | every event with coordinates, qualifiers (JSONB) and source event ID |
| shot_events | outcome, body part, situation, big chance, in box, on target, assist, xG (only if the source has it) |
| data_import_jobs, data_audit | import jobs and logs; validation results per match (collected / unavailable / failed / not processed) |
| markets, bookmakers, odds_quotes, model_runs, model_predictions | prepared for odds and predictions (settlement rules are kept per market) |

Rules that apply everywhere:
- A missing value is stored as NULL and is never turned into 0.
- An unused substitute has `played = false` and has no statistics rows.
- Values that are derived, such as possession %, saves, cards from events and goals from events, are labelled `derived`. They never overwrite a source key.
- A re-import replaces a match's child rows inside one transaction, so you never get duplicates or half-written matches.

## Running locally (Windows/macOS/Linux)

Requires Node.js 20+.

```bash
npm install
npm run db:local        # starts a local PostgreSQL on 127.0.0.1:5433 and writes .env (leave running)
npm run migrate
npm run build           # builds the website
npm start               # API + website on http://localhost:4000
npm run worker          # optional: background job worker (retries/backoff)
npm test                # unit tests for the normalizer
```

Development with hot reload: run `npm run dev:api` and `npm run dev:web` (http://localhost:5173).

### Importing a match

1. Open **Settings** and enter the `ADMIN_TOKEN`.
2. On **Data Import**, drag **Capture to Football Analytics** onto your bookmarks bar.
3. Open a WhoScored match page (`/matches/<id>/live/...`) and click the bookmark.

Other ways to import:
- `npm run import:file -- capture.json` imports a saved `{payload, meta}` file.
- `npm run reprocess -- 1983546` rebuilds a match from its stored raw payload, with no source access.
- `npm run stats:check` compares the `canonical_team_stats` / `canonical_player_stats` views with the stored values, the events and WhoScored's calendar, league by league (read-only).
  `-- --sql` prints the same check for `psql`.
- Local development only: with `LOCAL_CAPTURE=true`, a loopback-only endpoint `/api/local/capture` and a `/capture-receiver` page are enabled. Browsers can block public pages from calling `localhost`, and these let the capture go through a local page instead. Never set this on Railway.

## Railway deployment

1. Create a new Railway project (new, not an existing one) and add **PostgreSQL**.
2. Add a service from the GitHub repository. It uses `railway.json`: a Dockerfile build, `npm start` (migrations, then the API and website), and a health check at `/api/health`.
3. Set these variables on that service:
   - `DATABASE_URL = ${{Postgres.DATABASE_URL}}`
   - `ADMIN_TOKEN` = a long random string
   - `CORS_ORIGINS = https://www.whoscored.com`
4. Optional: add a second service from the same repository with the config file path `railway.worker.json` (start command `npm run worker`) and the same `DATABASE_URL`.
5. Generate a public domain for the web service. The bookmarklet on the deployed Data Import page posts captures to that domain.
6. Turn on backups in Railway's PostgreSQL settings. Raw payloads live in the database, so no other persistent volume is needed.

Migrations run automatically on every deploy. They are forward-only and serialized with an advisory lock.

## Analytics and predictions

`packages/analytics` defines a `CountModel` interface with Poisson and Negative Binomial baselines.
These are shrunk toward the league mean. A walk-forward evaluator reports MAE, RMSE, Brier score, log loss
and 80% interval coverage, and it only uses earlier matches for each prediction. GLMs with opponent
strength, hierarchical models, zero-inflated models and boosting will plug into the same interface. Results
are research output. They are not evidence of profitability.

### Prediction archive

The `matchup-archive` task of the cron service stores the Matchup forecast of every calendar match that has not started, once per
fitted model, in `matchup_predictions`. `matchup_models` keeps the exact parameters and code behind each one. The database sets the
time, refuses matches that have started, and blocks changes and duplicates. Each run lists in `ops_runs.detail` which leagues have a
calendar and which have none.

- Score only rows of `matchup_predictions_checked` with `pre_match AND match_finished`. `pre_match` is NULL when the calendar and the
  imported match disagree about the kickoff and the forecast lies between the two.
- Deploy fa-cron (`scripts/deploy-cron.ps1`) together with the site whenever the model changes. It is deployed separately, and until
  then it archives the old model's forecasts.

### Saving by hand, and Results

Shots (Team), Offsides and Throw Ins have the same **Save** under every forecast: REAL or TEST, and for each side, if wanted, an x.5 line with Over or
Under. **Results** on the Predictions page lists everything saved, Players included, with the result, the 80% range and right or wrong for the lines.

- `POST /api/admin/saved` (`apps/api/src/saved.ts`) stores no new numbers. It marks a forecast of the archive with rows of the same table under the
  markets `saved/<archive market>/<REAL|TEST>` and `.../<line>`, each naming its forecast (`predictionId`). The archive's own rules therefore hold:
  only before kickoff, no change, no duplicate, no deletion. No migration was needed. Readers of the archive ask for their own market and never see marks.
- If the forecast is not archived yet, the usual archive run comes first, for all matches, so the Record never consists of picked matches. Offsides
  and throw-ins can be saved from 10 days before kickoff, team shots at any time.
- `GET /api/saved` reads the results from the imported matches. Of several saves of one model for a match the last one counts. Player forecasts are
  still saved with their line-ups by VORTEX Player and are only read here.

### Bookmaker odds for Throw Ins and Fouls

On a match under Throw Ins or Fouls: any number of lines with Over and Under prices for the home team, the away team and the match, typed once and
compared at once with every model of the market. Offsides keep their own section (see KAIROS); its table, rows and calculation are unchanged.

- `packages/analytics/src/odds.ts` does the arithmetic for the page and the API: the bookmaker's chance without its margin, the model's chance and EV,
  with refunds on whole lines. There is no error band and no "value candidate": nothing has been measured that would justify one for these models.
- `POST /api/admin/odds` (`apps/api/src/odds.ts`) stores REAL or TEST prices in `market_odds` (migration 017) with the ids of the archived forecasts.
  If those are not archived yet, the usual archive run comes first, so saving does not depend on fa-cron. Possible from 10 days before kickoff until
  kickoff. The comparison itself is not stored; it is calculated from the archive on every read.
- Rows never change. A typing error can be marked until kickoff (`market_odds_mistakes`) and then no longer counts.
- The Record view compares model and bookmaker by squared error on REAL prices, the last one before kickoff for each bookmaker, side and line. The lines
  of a match share one result, so a match counts once.
- No model reads prices. Counts are WhoScored's; a bookmaker may settle by another source.
- Another market of `saved.ts` joins through `ODDS_MARKETS`, with `OddsPanel` and `OddsRecord` on its page. No migration is needed for it.

### VORTEX Team

Forecasts of `team_shots_total` (WhoScored `shotsTotal`) for five leagues, on the Predictions page under Shots, Team. The user chooses the
model run for every prediction. There is no default, no champion and no fallback: an unavailable run is an error.

- A run is one file in `packages/analytics/vortex/runs`, named by the SHA-256 of its content, which is its run ID. Runs are only added,
  never changed or removed; `packages/analytics/test/vortex.test.ts` lists them. Their data is described in `vortex/snapshots`.
- `python -m fa_ml.vortex.train <snapshot.csv> <protocol.json> <report.json> packages/analytics/vortex` (in `services/ml`) trains them.
- B2, C4 and C5 are also archived for every match from 10 days before kickoff (after an import and by the cron task `vortex-archive`), so that they can
  be compared on the same matches. Their rows carry `forecast.by = 'archive'`. None of them is a default. C5.0 needs line-ups and is saved by hand.
- Predictions go into the prediction archive above with market `team_shots_total`. Making one needs the admin token; reading is public.
- Results are read from the imported match, only if it is in `stats_verified_matches`. Models are compared on matches all of them predicted.

### VORTEX Player

Shots of every starter of two line-ups that the user builds by hand, on the Predictions page under Shots, Players. The user chooses two
runs: the player run and the VORTEX Team run whose expected team shots are divided among the players. Neither has a default.

- The model and its frozen test: `services/ml/fa_ml/vortex_player` (`model.py`, `protocol.json`), results in
  `services/ml/reports/vortex_player.json`. A player's share of his team's shots is pulled toward the average of his position; the eleven and
  a pooled share for all substitutes compete for the team's shots. P0 and P1 are baselines, P2 always adds up to the team forecast, in P3 a
  stronger or weaker eleven also moves the total.
- Runs: `packages/analytics/vortex-player/runs`, under the same rules as VORTEX Team. They hold WhoScored player ids, no names.
  `packages/analytics/test/vortex-player.test.ts` compares the TypeScript code with the Python code.
- Training: `python -m fa_ml.vortex_player.snapshot sql` prints the query, `... snapshot freeze` checks its CSV, `python -m fa_ml.vortex_player.train` writes the runs.
- `POST /api/vortex-player/forecast` calculates and stores nothing. Saving needs the admin token and writes to `vortex_player_predictions`
  (migration 014), where the database refuses a match that has started, an incomplete line-up and every later change.
- Every saved prediction is REAL or TEST, chosen when saving and fixed afterwards. `DELETE /api/admin/vortex-player/predictions/:id` deletes one:
  before kickoff any, after kickoff only a TEST one. Migration 015 enforces this and logs number, type and time in `vortex_player_prediction_deletions`.
- `GET /api/vortex-player/comparison` compares REAL predictions; `kind=TEST` compares only TEST ones. The two are never mixed.
- Expected minutes come from earlier starts. Roles are notes and are not used. A selected player who did not start is not scored.

### C5.0 Joint (experimental)

One model for both teams, their starters and the match total. It is listed beside the other models under both Team and Players and needs both
starting line-ups; without them there is no forecast and no other model is used. **It has not been confirmed on real matches that it is
better than C4 or any other model.** C4 and P0-P3 are untouched by it.

- The model: `services/ml/fa_ml/vortex_joint`, unchanged since the fit. `fa_ml/vortex_joint_site` holds the fit on all finished matches
  (`fit.py`) and the export for the site (`export.py`, which fits nothing).
- A run is two files in `packages/analytics/vortex-joint/runs`: the `.json` (its SHA-256 is the run ID) and the `.f64` with the numbers of every
  pair of teams, whose SHA-256 is in the `.json`. Runs are only added, never changed.
- `packages/analytics/src/vortex-joint.ts` calculates the forecast; its test compares whole distributions with the Python code, to 1e-9.
- Forecasts are saved in `vortex_player_predictions`, under the same rules as VORTEX Player (TEST or REAL, deletion, protection after kickoff).
  Each holds the inputs it was calculated from, so it can be repeated exactly from the archive alone. No migration was needed.
- VORTEX Team shows the team part of the same rows. Its comparison counts only REAL ones and, of several line-ups for a match, the last saved.

### KAIROS (offsides)

Offsides of the home team, the away team and the match in five leagues, on the Predictions page under Offsides. An offside belongs to
the team that was caught (`offsidesCaught` = its `OffsidePass` events). The site calls the models Kairon I and Kairon II; code, archive rows and
model files keep their first name KAIROS, because archived names and hashes cannot change (`modelName` in `apps/web`).

- Every club has an attack (how often it is caught) and a defence (how often it catches opponents), adjusted for the opponents it met. Part of
  last season's knowledge is carried over and every finished match updates it. KAIROS I is the champion; KAIROS II adds manager changes and is
  the challenger. The roles follow one test on 262 unseen matches: `services/ml/reports/kairos.json`.
- A model is one file in `packages/analytics/kairos/models` (SHA-256 in its name): the tested settings and every league's state at the end of
  2025/26, no match data. Files are only added. `python -m fa_ml.kairos.release` (in `services/ml`) writes them; it fits nothing.
- `packages/analytics/src/kairos.ts` learns and forecasts; its test compares it with the Python code to 1e-9. The site learns from its own
  database: only matches in `stats_verified_matches` whose stored count equals their events. An unknown count is left out, never read as 0.
- Settings are never refitted by the site. A new season needs no new file, but a new test before settings change.
- Forecasts of the next 10 days go into the prediction archive with market `team_offsides`: a minute after an import, and in the cron task
  `kairos-archive`. Each league state is its own row in `matchup_models`, so new results add a snapshot and change none. No migration was needed.
- Opening a page stores and trains nothing. A club with fewer than 3 matches this season and none last season gets a reason instead of a number.

#### Bookmaker odds and betting value

On a fixture under Offsides: a bookmaker, a line and two prices for each of three separate markets (home, away, match total). **Calculate**
stores nothing. **Save** needs the admin token, an archived forecast and a match that has not started, and asks for TEST or REAL.

- `packages/analytics/src/value.ts` does the arithmetic on KAIROS I's finished distribution: settlement of half, whole and quarter lines,
  EV = W x (odds - 1) - L, fair odds, the market without its margin. KAIROS II is shown for comparison and has no say.
- The conservative EV (experimental) moves every probability against the bet by a 95% band around KAIROS's calibration, wide enough for all lines,
  both sides and all three markets together: `packages/analytics/kairos-value/band-1.1.json`, written by `python -m fa_ml.kairos_value.band`. It
  is measured on the 262 matches from 2026-11-03 on, which KAIROS was not tuned on (they were used once, to choose between KAIROS I and II). It
  bounds the average error over many matches, not the error of one match, and says nothing about what a bookmaker knows. No real odds have been
  tested, so a candidate is a price to watch, not a proven profit.
- No candidate: when earlier matches of the clubs are missing, where KAIROS has not been shown to beat a team average (Ligue 1; checked on all
  714 matches of the season, 452 of them used in tuning, so not an independent test), outside 10-90%,
  for another KAIROS model than the band was measured on, or when more than 50% trust in KAIROS is needed
  (`TRUST` in `value.ts`: an experimental judgement, not a measured limit).
- Saved prices are in `kairos_odds_snapshots` (migration 016): never changed or deleted; a typing error is corrected by a new row. Each names its
  archived forecast and calculation, so it can be repeated from the archive alone. Evaluate only through the view `kairos_odds_evaluation` (REAL,
  not corrected, before every known kickoff), and save poor prices too.
- KAIROS reads none of this: prices and results never reach its learning, forecasts or archive.
- KAIROS counts offsides as WhoScored does; a bookmaker may settle by another source.

### MAXIMUS (throw-ins)

Throw-ins taken by the home team, the away team and both together in five leagues, on the Predictions page under Throw Ins (`throwInsTotal`).

- Every club has a number for what it takes and one for what it concedes, adjusted for the opponents it met; counts are Negative Binomial. Part of
  last season is carried over (Premier League 2024/25 and 2025/26, LaLiga and Serie A 2025/26) and every finished match updates it. Bundesliga and
  Ligue 1 start without history. Home, away and total are sums over one joint table.
- Settings come from 2024/25 and 2025/26 alone. On the 743 matches of 2026/27 the model beat the league and team averages. Long balls, use of the
  flanks and manager changes did not improve it and are left out. **Those matches had been used in earlier research, so this is not an independent
  proof**: `services/ml/reports/maximus.json`. In LaLiga it was not better than a team average for the match total.
- The model is one file in `packages/analytics/maximus/models` (SHA-256 in its name): settings and every league's state at the end of 2025/26, no
  match data. `python -m fa_ml.maximus.release` (in `services/ml`) writes it and the report; it tunes nothing.
- `packages/analytics/src/maximus.ts` learns and forecasts; its test compares it with the Python code to 1e-9. The site learns from matches in
  `stats_verified_matches` that have both counts. A missing count is left out, never read as 0.
- Forecasts of the next 10 days go into the prediction archive with market `team_throw_ins`: after an import, and in the cron task
  `maximus-archive`. New results add a snapshot and change none. No migration was needed. The Record view scores the last forecast before kickoff.

### Achilles (throw-ins, with the course of the match)

The second model under Throw Ins, chosen beside MAXIMUS. MAXIMUS itself, its file and its archived rows are unchanged.

- A team that is behind takes about 19% more throw-ins than at level score, a team that is ahead 17% fewer (1,520 matches of 2024/25 and 2025/26).
  Achilles learns every result with the effect of its real score path taken out, forecasts the goals of both teams from earlier scores, and weighs
  every course of the match by its probability. The probabilities are calculated, not simulated.
- **It is not more accurate than MAXIMUS in a way that matters.** On the same 743 matches of 2026/27, scored once with frozen settings, CRPS changed by
  -0.53% (home), 0.00% (away) and -0.05% (total); LaLiga's total got slightly worse. Even with the real course known the total improves by only 0.27%.
  Those matches had been used in earlier research, so this is no independent proof either: `services/ml/reports/achilles.json`.
- `packages/analytics/achilles/models` holds the one model file, written by `python -m fa_ml.achilles.release`; `packages/analytics/src/achilles.ts` is the
  site's copy of `services/ml/fa_ml/achilles`, compared to 1e-9. In the model file, `pace` lacks 1.2% of the goals (those of the very last seconds). That was
  found after the test and moves a forecast by at most 0.0004 throw-ins, so the tested file was kept.
- A match counts for Achilles only if its goals in `match_events` add up to its score.
- Same market, archive, cron task and Save as MAXIMUS; the engine is in the archived model row. No migration. The Record view also compares both models on
  the same matches. If Achilles cannot learn or archive, MAXIMUS still does.

### Hector (fouls)

Fouls committed by the home team, the away team and both together in five leagues, on the Predictions page under Fouls (`foulsCommited`, spelled as
in the source).

- Every club has a number for what it commits and one for what its opponents commit against it. The calculation is that of MAXIMUS with settings of
  its own; `packages/analytics/src/hector.ts` calls `maximus.ts`, so a change there is a new Hector too (both files are archived with a forecast).
- In 2,263 matches the statistic equals the foul events, the raw payload and the fouls won by the other side, without exception.
- Settings come from 2024/25 and 2025/26 alone. On the 743 matches of 2026/27 the CRPS was 7% below the league average and 3-4% below a club's own
  average. **Against the average of both clubs it was only 1.3-1.4% lower, and the 90% intervals contain 0.** Those matches had been used in earlier
  research, so this is no independent proof: `services/ml/reports/hector.json`. Showing a 1% gain over that average needs about 3,500 matches.
- Tested and left out: a shared match effect, dribbles, offensive aerials, tackles, another start for promoted clubs. The referee does help (total CRPS
  -0.9%), but on 2026-12-24 WhoScored did not name him two and a half days before a match.
- `python -m fa_ml.hector.release` (in `services/ml`) writes the model file and the report; it tunes nothing. The test compares the site with the
  Python code to 1e-9.
- Archive market `team_fouls`, after an import and in the cron task `hector-archive`; Save and Record work as for MAXIMUS. No migration.

### Nemesis (cards)

Cards of the home team, the away team and both together in five leagues, on the Predictions page under Cards. Yellow 1, straight red 2, yellow and
second yellow 3 together. Only cards of players who are on the pitch count.

- Every club has a number for the yellow cards it gets and one for those its opponents get against it. A derby adds 25%, and a big difference in
  strength (learned from goals) takes some away, on both sides. Reds come at the rate of the league. `packages/analytics/src/nemesis.ts` stands alone.
- Counted straight from the card events of players in verified matches (`CARDS` in `apps/api/src/nemesis.ts`, the one place for that rule). Not
  counted: coaches, substitutes who have not come on, players already taken off (102 of 9,340 player cards, 86 of 2,263 matches). The canonical view
  `card_stat_evidence` does count those players, so its numbers can be higher. Counted: 78 cards after the final whistle for players on the pitch.
- Derbies are a list made by hand: `services/ml/fa_ml/nemesis/derbies.json`. After a change run the release below; that makes a new model file, and the
  old one must be deleted.
- Settings come from 2024/25 and 2025/26 alone. On the 743 matches of 2026/27 the CRPS of the total was 2.0% below the league average. **It was 1.4% below
  a club's own average and 0.9% below the average of both clubs, and both 90% intervals reach 0; for the away team there was no gain over the latter.**
  Those matches had been used in earlier research, so this is no independent proof: `services/ml/reports/nemesis.json`. Showing a 1% gain over that
  average needs about 2,800 matches. In that season the derby term itself did not help.
- Tested and left out: the league situation, forecast fouls, a shared match effect, reds that grow with yellows. The referee helps a little (total CRPS
  -0.5%), but WhoScored does not name one days before a match.
- `python -m fa_ml.nemesis.release` (in `services/ml`) writes the model file, the parity cases and the report; it tunes nothing. The test compares the
  site with the Python code to 1e-9.
- Archive market `team_cards`, after an import and in the cron task `nemesis-archive`; Save and Record work as for MAXIMUS. No migration.

## Corners, and shots with corners on one slip

Corners of the home team, the away team and the match in five leagues, on the Predictions page under Corners, together with a form for the bookmaker's
lines and odds for shots and for corners. "Corners" is a working label, not a final name.

- Every club has a number for the corners it wins and one for those it allows, and the same two for shots; the forecast uses both.
  `packages/analytics/src/corners.ts` learns them again from the finished matches after every import.
- WhoScored leaves `cornersTotal` empty when a team had none. It counts as 0 only in a verified match without a successful `CornerAwarded` event of that
  team; otherwise the match is left out.
- **Shots come from VORTEX C4**, unchanged: one model for all five leagues, and the one the link was measured with. That is no verdict on the others. A
  club C4 was not trained on gets corners but no combinations.
- Shots and corners of one match rise together. The link (`packages/analytics/src/combo.ts`) is one number for each of five relations: total + total, same
  team, opposite teams, team shots + all corners, all shots + team corners. It never changes the single chances.
- For each pair of saved or typed lines the page shows the chance of both, the fair price, the product of the two odds and the difference. Combinations are
  not stored: they are worked out from the saved prices and the last forecasts archived before kickoff. **Experimental**: whether a bookmaker takes
  a pair, and by whose count it settles, is not known here. Results are WhoScored counts.
- Settings and links come from 2024/25 and 2025/26 alone. On 743 matches of 2026/27 the CRPS of the total was 2.3% below the league average and 1.2% below
  the average of both clubs; **for the total in Ligue 1 and the Bundesliga there was no gain over the latter.** On 651 matches both totals went over
  their middle line in 33.5%; multiplied chances say 25.1%, the model 29.8%. Those matches had been used in earlier research, so this is no independent
  proof: `services/ml/reports/corners.json`.
- `python -m fa_ml.corners.release` (in `services/ml`) writes the model file, the parity cases and the report; it tunes nothing. The test compares the
  site with the Python code to 1e-9.
- Archive market `team_corners`, after an import and in the cron task `corners-archive`; Save and Record work as for MAXIMUS. No migration: prices are
  in `market_odds` with the markets `shots` and `corners`.

## Status

See `docs/STATUS.md`.

## Full backup to your own computer

**Settings → Download Full Backup** makes one AES-256 encrypted ZIP with the whole Production database, the code with its Git history, migrations, local `.env` files and the variables of every Railway service. The work is done by a small Windows helper in [`tools/argus-backup`](tools/argus-backup), not by the web service: the site only starts it and shows its progress, and never receives the password, a secret or the archive.

Install it once on the computer that has this repository, Node.js 22+, a signed-in Railway CLI with an SSH key registered at Railway, and PostgreSQL 18 (for the automatic restore test):

```powershell
powershell -ExecutionPolicy Bypass -File tools\argus-backup\install.ps1
```

Run it again after a change in `tools/argus-backup`; `-Uninstall` removes it. Backups are saved in `%USERPROFILE%\ARGUS-backups` as `ARGUS_BACKUP_YYYY-MM-DD_vVERSION.zip` (`_2`, `_3` for more on the same day). A file gets that name only after it was reopened with the password, every checksum matched, and the database in it was restored into a temporary local PostgreSQL and compared with Production.

To open one, double-click `OPEN-BACKUP.cmd` in the same folder; Windows Explorer's own "Extract All" cannot open AES-256 ZIPs. How to restore on another computer: [`tools/argus-backup/restore/RESTORE.md`](tools/argus-backup/restore/RESTORE.md), which is also inside every backup. A lost password cannot be recovered.
