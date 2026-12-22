"""The frozen training data of vortex-team: one row per finished match and team, with the values themselves.

    python -m fa_ml.vortex.snapshot sql                       prints the SELECT (run it in a READ ONLY transaction, save the CSV)
    python -m fa_ml.vortex.snapshot freeze <raw.csv> <dir>    checks it, writes <dir>/<fingerprint>.csv and returns the manifest

The CSV stays outside the repository; only its fingerprint and counts are committed. Rows are identified by WhoScored ids, not by
database ids, so a second season can be added to the same file format and a re-import cannot create a duplicate.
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

# snapshot column -> stat_key of canonical_team_stats. Possession is a share (0-100), the rest are counts.
STATS = {
    "shots": "shotsTotal", "sot": "shotsOnTarget", "off_target": "shotsOffTarget", "blocked": "shotsBlocked",
    "possession": "derived:possessionPct", "corners": "cornersTotal", "passes": "passesTotal", "passes_accurate": "passesAccurate",
    "dribbles": "dribblesAttempted", "tackles": "tacklesTotal", "interceptions": "interceptions", "clearances": "clearances",
    "aerials_won": "aerialsWon", "fouls": "foulsCommited", "offsides": "offsidesCaught",
}
KEYS = ("source", "source_match_id", "team_id")
COLUMNS = ["source", "source_match_id", "competition_id", "season", "kickoff_at", "calendar_kickoff_at", "team_id", "opp_id", "is_home",
           "payload_sha256", *STATS]


def sql() -> str:
    cols = ", ".join(f"max(c.value) FILTER (WHERE c.stat_key = '{k}') AS {n}" for n, k in STATS.items())
    keys = ", ".join(f"'{k}'" for k in STATS.values())
    names = ", ".join(f"c.{n}" for n in STATS)
    return f"""WITH c AS (SELECT c.match_id, c.team_id, {cols} FROM canonical_team_stats c WHERE c.stat_key IN ({keys}) GROUP BY 1, 2)
SELECT m.source, m.source_id AS source_match_id, l.source_id AS competition_id, s.name AS season,
  to_char(m.kickoff_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"') AS kickoff_at,
  to_char(f.start_time_utc AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"') AS calendar_kickoff_at,
  t.source_id AS team_id, o.source_id AS opp_id, a.is_home::int AS is_home,
  (SELECT r.payload_sha256 FROM raw_match_data r WHERE r.source = m.source AND r.source_match_id = m.source_id ORDER BY r.captured_at DESC, r.id DESC LIMIT 1) AS payload_sha256,
  {names}
FROM matches m
JOIN stats_verified_matches v ON v.match_id = m.id
JOIN competitions l ON l.id = m.competition_id
JOIN seasons s ON s.id = m.season_id
CROSS JOIN LATERAL (VALUES (m.home_team_id, m.away_team_id, true), (m.away_team_id, m.home_team_id, false)) a(team_id, opp_id, is_home)
JOIN teams t ON t.id = a.team_id
JOIN teams o ON o.id = a.opp_id
LEFT JOIN c ON c.match_id = m.id AND c.team_id = a.team_id
LEFT JOIN season_fixtures f ON f.source = m.source AND f.source_match_id = m.source_id
WHERE m.status = 'finished' AND m.source = 'whoscored'
ORDER BY m.kickoff_at, m.source_id, a.is_home DESC"""


def check(rows: list[dict]) -> None:
    """Refuses a file with duplicates, half matches, unknown shots or a pairing that does not mirror. Never repairs anything."""
    dup = [k for k, n in Counter(tuple(r[k] for k in KEYS) for r in rows).items() if n > 1]
    if dup:
        raise ValueError(f"duplicate rows: {dup[:3]}")
    by = defaultdict(list)
    for r in rows:
        by[(r["source"], r["source_match_id"])].append(r)
        if r["shots"] is None or r["shots"] < 0 or r["shots"] != int(r["shots"]):
            raise ValueError(f"unusable shots in match {r['source_match_id']}")
    for m, p in by.items():
        same = all(p[0][k] == p[-1][k] for k in ("competition_id", "season", "kickoff_at", "calendar_kickoff_at"))
        if len(p) != 2 or p[0]["team_id"] != p[1]["opp_id"] or p[1]["team_id"] != p[0]["opp_id"] or p[0]["is_home"] + p[1]["is_home"] != 1 or not same:
            raise ValueError(f"match {m} is not two mirrored rows")


def parse(text: str) -> list[dict]:
    rows = list(csv.DictReader(io.StringIO(text)))
    for r in rows:
        if set(r) != set(COLUMNS):
            raise ValueError(f"unexpected columns: {sorted(set(r) ^ set(COLUMNS))}")
        for k in ("source_match_id", "competition_id", "team_id", "opp_id", "is_home"):
            r[k] = int(r[k])
        for k in STATS:
            r[k] = None if r[k] == "" else float(r[k])        # an unknown value stays unknown
        r["kickoff_at"] = datetime.fromisoformat(r["kickoff_at"])
        r["calendar_kickoff_at"] = datetime.fromisoformat(r["calendar_kickoff_at"]) if r["calendar_kickoff_at"] else None
        # Sources that disagree about the kickoff: the later one counts, so a match can only become usable later, never earlier.
        r["kickoff"] = max(r["kickoff_at"], r["calendar_kickoff_at"] or r["kickoff_at"])
    return rows


def dump(rows: list[dict]) -> str:
    def cell(v):
        if v is None:
            return ""
        if isinstance(v, datetime):
            return v.isoformat()
        return str(int(v)) if isinstance(v, float) and v == int(v) else str(v)
    lines = [",".join(cell(r[k]) for k in COLUMNS) for r in sorted(rows, key=lambda r: tuple(r[k] for k in KEYS))]
    return "\n".join([",".join(COLUMNS), *lines]) + "\n"


def fingerprint(rows: list[dict]) -> str:
    """sha256 of the values in a fixed order: independent of the order in which matches were read."""
    return hashlib.sha256(dump(rows).encode()).hexdigest()


def merge(*parts: list[dict]) -> list[dict]:
    """Several seasons or imports into one data set. The same match twice is kept once; different values for it are an error."""
    out = {}
    for r in (r for p in parts for r in p):
        old = out.setdefault(tuple(r[k] for k in KEYS), r)
        if old is not r and any(old[k] != r[k] for k in COLUMNS):
            raise ValueError(f"match {r['source_match_id']} has two different versions")
    rows = sorted(out.values(), key=lambda r: (r["kickoff"], r["source_match_id"], -r["is_home"]))
    check(rows)
    return rows


def manifest(rows: list[dict]) -> dict:
    n = Counter((r["season"], r["competition_id"]) for r in rows)
    return {"fingerprint": fingerprint(rows), "rows": len(rows), "matches": len({r["source_match_id"] for r in rows}),
            "matches_by_season_and_competition": {f"{s} / {c}": k // 2 for (s, c), k in sorted(n.items())},
            "first_kickoff": min(r["kickoff"] for r in rows).isoformat(), "last_kickoff": max(r["kickoff"] for r in rows).isoformat(),
            "unknown_values": {k: v for k in STATS if (v := sum(r[k] is None for r in rows))},
            "kickoff_differs_from_calendar": sorted({r["source_match_id"] for r in rows if r["calendar_kickoff_at"] and r["calendar_kickoff_at"] != r["kickoff_at"]})}


def load(path: str | Path, expected: str | None = None) -> list[dict]:
    rows = merge(parse(Path(path).read_text(encoding="utf-8")))
    if expected and fingerprint(rows) != expected:
        raise ValueError("this is not the frozen snapshot")
    return rows


if __name__ == "__main__":
    if sys.argv[1] == "sql":
        print(sql())
    else:
        data = merge(parse(Path(sys.argv[2]).read_text(encoding="utf-8")))
        m = manifest(data)
        target = Path(sys.argv[3]) / f"{m['fingerprint'][:16]}.csv"
        with open(target, "x", encoding="utf-8", newline="") as f:      # never overwrites
            f.write(dump(data))
        print(json.dumps(m, indent=1))