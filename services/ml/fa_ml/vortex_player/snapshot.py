"""The frozen data of vortex-player: one row per player who played in a verified, finished match.

    python -m fa_ml.vortex_player.snapshot sql                       prints the SELECT (READ ONLY transaction, save the CSV)
    python -m fa_ml.vortex_player.snapshot freeze <raw.csv> <dir>    checks it, writes <dir>/player-<fingerprint>.csv, prints the manifest

Shots come from canonical_player_stats: a count WhoScored left out is 0 only where the complete event stream proves it (value_status
verified_zero). An unknown count stays empty and its row is never used as a zero. Players and teams are WhoScored ids; no names are kept.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

INTS = ("source_match_id", "competition_id", "team_id", "opp_id", "is_home", "player_id", "is_starter")
COLUMNS = ["source_match_id", "competition_id", "season", "kickoff_at", "calendar_kickoff_at", "team_id", "opp_id", "is_home",
           "player_id", "position", "is_starter", "minutes", "shots", "shots_status", "team_shots"]
STATUSES = {"source", "verified_zero", "unknown"}


def sql() -> str:
    iso = "YYYY-MM-DD\"T\"HH24:MI:SS\"+00:00\""
    return f"""SELECT m.source_id AS source_match_id, l.source_id AS competition_id, s.name AS season,
  to_char(m.kickoff_at AT TIME ZONE 'UTC', '{iso}') AS kickoff_at, to_char(f.start_time_utc AT TIME ZONE 'UTC', '{iso}') AS calendar_kickoff_at,
  t.source_id AS team_id, o.source_id AS opp_id, (x.team_id = m.home_team_id)::int AS is_home, p.source_id AS player_id,
  x.position, x.is_starter::int AS is_starter, x.minutes_played AS minutes, c.value AS shots, coalesce(c.value_status, 'unknown') AS shots_status, ts.value AS team_shots
FROM matches m
JOIN stats_verified_matches v ON v.match_id = m.id
JOIN competitions l ON l.id = m.competition_id
JOIN seasons s ON s.id = m.season_id
JOIN match_lineups x ON x.match_id = m.id AND x.played
JOIN players p ON p.id = x.player_id
JOIN teams t ON t.id = x.team_id
JOIN teams o ON o.id = CASE WHEN x.team_id = m.home_team_id THEN m.away_team_id ELSE m.home_team_id END
LEFT JOIN canonical_player_stats c ON c.match_id = m.id AND c.player_id = x.player_id AND c.stat_key = 'shotsTotal'
LEFT JOIN team_match_stats ts ON ts.match_id = m.id AND ts.team_id = x.team_id AND ts.stat_key = 'shotsTotal'
LEFT JOIN season_fixtures f ON f.source = m.source AND f.source_match_id = m.source_id
WHERE m.status = 'finished' AND m.source = 'whoscored'
ORDER BY m.source_id, is_home DESC, p.source_id"""


def parse(text: str) -> list[dict]:
    rows = list(csv.DictReader(io.StringIO(text)))
    for r in rows:
        if set(r) != set(COLUMNS):
            raise ValueError(f"unexpected columns: {sorted(set(r) ^ set(COLUMNS))}")
        for k in INTS:
            r[k] = int(r[k])
        for k in ("minutes", "shots", "team_shots"):
            r[k] = None if r[k] == "" else float(r[k])
        a = datetime.fromisoformat(r["kickoff_at"])
        b = datetime.fromisoformat(r["calendar_kickoff_at"]) if r["calendar_kickoff_at"] else a
        r["kickoff"] = max(a, b)            # as in vortex-team: sources that disagree can only make a match usable later
    check(rows)
    return sorted(rows, key=lambda r: (r["kickoff"], r["source_match_id"], -r["is_home"], r["player_id"]))


def check(rows) -> None:
    """Refuses duplicates, a side without eleven starters, and players whose shots do not add up to the team's. Repairs nothing."""
    dup = [k for k, n in Counter((r["source_match_id"], r["player_id"]) for r in rows).items() if n > 1]
    if dup:
        raise ValueError(f"duplicate rows: {dup[:3]}")
    side = defaultdict(list)
    for r in rows:
        if r["shots_status"] not in STATUSES or (r["shots"] is None) != (r["shots_status"] == "unknown"):
            raise ValueError(f"shots and their status disagree: {r}")
        if r["minutes"] is None or r["minutes"] < 0:
            raise ValueError(f"no minutes: match {r['source_match_id']} player {r['player_id']}")
        side[(r["source_match_id"], r["team_id"])].append(r)
    for k, rs in side.items():
        if sum(r["is_starter"] for r in rs) != 11:
            raise ValueError(f"{k} does not have 11 starters")
        if all(r["shots"] is not None for r in rs) and sum(r["shots"] for r in rs) != rs[0]["team_shots"]:
            raise ValueError(f"{k}: player shots {sum(r['shots'] for r in rs)} are not the team's {rs[0]['team_shots']}")


def dump(rows) -> str:
    def cell(v):
        return "" if v is None else str(int(v)) if isinstance(v, float) and v == int(v) else str(v)
    body = [",".join(cell(r[k]) for k in COLUMNS) for r in sorted(rows, key=lambda r: (r["source_match_id"], -r["is_home"], r["player_id"]))]
    return "\n".join([",".join(COLUMNS), *body]) + "\n"


def fingerprint(rows) -> str:
    return hashlib.sha256(dump(rows).encode()).hexdigest()


def manifest(rows) -> dict:
    per = Counter(r["competition_id"] for r in {(r["source_match_id"]): r for r in rows}.values())
    return {"fingerprint": fingerprint(rows), "rows": len(rows), "matches": len({r["source_match_id"] for r in rows}), "players": len({r["player_id"] for r in rows}),
            "matches_by_competition": {str(k): v for k, v in sorted(per.items())}, "seasons": sorted({r["season"] for r in rows}),
            "shots_status": dict(sorted(Counter(r["shots_status"] for r in rows).items())),
            "first_kickoff": rows[0]["kickoff"].isoformat(), "last_kickoff": rows[-1]["kickoff"].isoformat()}


def load(path, expected: str | None = None) -> list[dict]:
    rows = parse(Path(path).read_text(encoding="utf-8"))
    if expected and fingerprint(rows) != expected:
        raise ValueError("this is not the frozen snapshot")
    return rows


if __name__ == "__main__":
    if sys.argv[1] == "sql":
        print(sql())
    else:
        data = parse(Path(sys.argv[2]).read_text(encoding="utf-8"))
        m = manifest(data)
        with open(Path(sys.argv[3]) / f"player-{m['fingerprint'][:16]}.csv", "x", encoding="utf-8", newline="") as f:
            f.write(dump(data))
        print(json.dumps(m, indent=1))
