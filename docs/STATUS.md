# Status — 18 Dec 2026

## Steps 1–4 done — 18 Dec 2026, 20:55 UTC

- ADMIN_TOKEN and CORS_ORIGINS (https://www.whoscored.com) are set on SUPERMODEL. The admin check returns 401 without the token.
- The 6 existing matches were reprocessed from their stored raw payloads, and all are at 100%. Reprocessing is idempotent:
  two passes gave identical content with no duplicates. LaLiga 1994095 is now fully imported.
- fa-cron (`npm run cron`, every 6 hours) and a private bucket `fa-backups` are running. The first weekly backup ran and a local
  restore test on a throwaway database passed. Railway is now on the Hobby plan.
- EPL 2026/27 rounds 1–15: 148 new matches were captured from WhoScored, so the database now holds all 150 EPL matches
  (10 per round). Every one is `imported` at 100%, with 0 duplicate matches and 154 raw rows from 154 distinct payloads.
  Totals: 28 teams, 724 players, 239,846 events, 4,299 shots, 113,945 player stats and 14,212 team stats.
  The 6 original matches are byte-identical to their state before capture.
- Incident at 20:30 UTC: the Postgres volume filled up on the Trial plan's 500 MB limit (each match takes about 2.5 MB including WAL)
  and Postgres crash-looped. After the upgrade to Hobby the volume was resized to 5,000 MB and Postgres
  recovered from WAL with no data lost. The two matches cut off by the crash, 1983814 and 1983815, were
  reprocessed from their stored raw payloads. Database size is now 274 MB.
- Leftover job rows: #114 (cancelled) and #115 (stuck in `running`). Both were superseded by successful jobs #120 and #121,
  so their matches are fine.
- The capture token for this run (#7) has been revoked. The production smoke test passed 40/40.

## Migration update — 18 Dec 2026, 20:00 UTC

- Code: github.com/lukaiashvili/SUPERMODEL (identical to the old Analytics repo at a8ca6e3; history squashed).
- Railway: new project with services SUPERMODEL (Railpack build, does not read railway.json) and Postgres 18.7.
  Database restored from `football_analytics_2026-12-18.dump`; 29 tables, migrations 001–009, counts verified.
- Data: 6 matches. EPL 1983546 (round 1, the owner's test match) and 1983845 (round 13, five-league trial);
  one trial match each from LaLiga 1994095 (import failed on a reused event id, fixed in code, needs reprocess),
  Serie A 1980953, Bundesliga 1995489, Ligue 1 1984113. Season calendars for all five leagues (1,752 fixtures).
- Scope: real data collection and ML training on the Premier League only. ML reads `ML_COMPETITION_SOURCE_IDS`
  (default `2` = EPL); the team prediction page uses the team's own competition for the league mean.
- Missing on Railway: ADMIN_TOKEN and CORS_ORIGINS on SUPERMODEL; fa-cron, fa-backups bucket and fa-ml services.
  Each needs the owner's approval. The sections below describe the state before the Railway deployment.

Status labels: VERIFIED = implemented and tested · IMPLEMENTED = code exists, not fully tested ·
NOT IMPLEMENTED · UNAVAILABLE = the source does not provide it · BLOCKED = cannot proceed (reason given).

## Test match 1983546 — Arsenal 3–0 Coventry (Premier League 2026/2027, 21 Aug 2026)

This match was captured from the real WhoScored page and imported into the **local** PostgreSQL. It has not yet been imported into Railway (see Deployment).

| Item | Status | Detail |
|---|---|---|
| Raw payload preserved | VERIFIED | raw #1, 1,080,288 bytes, SHA-256 stored. Re-processing it gives identical results |
| Match metadata | VERIFIED | Emirates Stadium, attendance 60,098, referee Thomas Bramall, Arteta / Lampard, FT 3–0, HT 2–0, kickoff 20:00 UK (19:00 UTC) |
| Competition / season | VERIFIED | Premier League (WhoScored tournament 2, region 252), season 2026/2027 (WhoScored season 11141) |
| Round / matchday | UNAVAILABLE | Not in the match-centre payload or the page breadcrumb |
| Team statistics | VERIFIED | 36 home / 34 away source keys stored, plus derived keys |
| Possession % | IMPLEMENTED | Computed as 64.1 / 35.9 from the source's possession counts. Not yet compared with the percentage shown on the WhoScored page |
| Goalkeeper saves | IMPLEMENTED (derived) | WhoScored team totals have no saves key. Saves are counted from the opponent's saved shots |
| Lineups | VERIFIED | 11 + 9 for each team, with shirt numbers, positions, captain and MOTM |
| Formations | VERIFIED | 4-2-3-1 and 4-1-4-1, 10 formation periods |
| Substitutions | VERIFIED | 9, matched to SubstitutionOn/Off events |
| Player statistics | VERIFIED | 413 source values for the 31 players who played, plus derived values. Unused substitutes have none |
| Events | VERIFIED | 1,495 events, no duplicates |
| Shots | VERIFIED | 24 shots. Total shots and shots on target match the source team totals for both teams. Goal events add up to 3–0 |
| xG | UNAVAILABLE | The WhoScored payload has no xG field. Nothing is estimated |
| Duplicate prevention | VERIFIED | The match was re-processed 4 times. The counts stayed the same and the integrity checks found 0 duplicates |
| Match Center | VERIFIED | Header, metadata, key stats, timeline, all team stats, lineups, player stat table, events, shot map and quality tab all render the stored data |
| Data Quality page | VERIFIED | 21 checks collected, 2 unavailable (round, xG), 0 failed |

Notes:
- **Minutes played** use WhoScored's expanded minutes, so they include stoppage time (a full match is 97 here).
- **Stats the source leaves out:** when a player who played has no entry for a stat, WhoScored's per-player stats normally mean zero. We store NULL to follow the "never convert to zero" rule. Each player market will need a settlement rule that decides how to read this.

## Application

| Feature | Status |
|---|---|
| Database schema and migrations (4) | VERIFIED on local PostgreSQL 19 |
| Import pipeline (raw → normalize → store → validate) | VERIFIED |
| Local capture through the loopback receiver | VERIFIED |
| Bookmarklet capture to `/api/admin/ingest` (token) | IMPLEMENTED (needs the deployed HTTPS domain) |
| Worker (retries, backoff, stale-job recovery) | IMPLEMENTED |
| Dashboard, Matches, Match Center, Teams, Players, Statistics (CSV), Data Quality, Predictions, Settings | VERIFIED with the single imported match |
| Data Import page | IMPLEMENTED. The admin endpoints return 401 without a token; the token-authenticated UI is not yet tested |
| Unit tests (normalizer) | VERIFIED (7 of 7 pass) |
| Season fixture discovery and full-season import | NOT IMPLEMENTED. Waiting for test-match approval |
| Odds integration | NOT IMPLEMENTED (tables are prepared) |

## Deployment

| Item | Status |
|---|---|
| Dockerfile, railway.json, railway.worker.json | IMPLEMENTED. Docker is not installed locally, so the image build is untested |
| GitHub repository | BLOCKED: needs your GitHub login (git is available through GitHub Desktop) |
| Railway project and PostgreSQL | BLOCKED: needs your Railway login |
