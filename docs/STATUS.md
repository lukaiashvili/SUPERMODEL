# Status — 18 Dec 2026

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
