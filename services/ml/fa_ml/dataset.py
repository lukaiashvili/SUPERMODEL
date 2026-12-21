"""Read layer for the match/team/player models: SELECT only, never writes to the database.

WhoScored leaves a count out of its totals when it did not happen, so a NULL source value can mean 0.
A NULL becomes 0 here ONLY when both hold:
  1. the event count behind the stat equals the source value on every row where the source value exists
     (so the event definition is the same thing the source counts), and
  2. the event count for this row is 0.
Every other NULL stays NULL (unknown) and the row is left out of that stat's training and scoring.
Nothing is written back: the raw payloads and the database keep their NULLs.

    python -m fa_ml.dataset team|player        prints the SQL (run it read-only and save the CSV)
"""
from __future__ import annotations

import csv
import sys
from dataclasses import dataclass
from datetime import datetime

EPL = 2   # WhoScored tournament id


@dataclass(frozen=True)
class Stat:
    key: str
    label: str
    source: str                    # team_match_stats.stat_key
    kind: str = "count"            # 'count' | 'share' (0-100)
    events: str | None = None      # event count that proves a zero (SQL, aliases: m = match, s = side)


_SHOT = "(SELECT count(*) FROM shot_events e WHERE e.match_id = m.id AND e.team_id = s.team_id AND {})"
_EVENT = "(SELECT count(*) FROM match_events e WHERE e.match_id = m.id AND e.team_id = s.team_id AND {})"

TEAM_STATS = [
    Stat("shots", "Total Shots", "shotsTotal"),
    Stat("shots_on_target", "Shots on Target", "shotsOnTarget", events=_SHOT.format("e.is_on_target")),
    Stat("shots_off_target", "Shots off Target", "shotsOffTarget", events=_SHOT.format("e.outcome IN ('missed','post') AND NOT coalesce(e.is_own_goal, false)")),
    Stat("shots_blocked", "Blocked Shots", "shotsBlocked", events=_SHOT.format("e.outcome = 'blocked' AND e.is_on_target IS NOT TRUE")),
    Stat("corners", "Corners", "cornersTotal", events=_EVENT.format("e.type_name = 'CornerAwarded' AND e.outcome = 'Successful'")),
    Stat("offsides", "Offsides", "offsidesCaught", events=_EVENT.format("e.type_name = 'OffsidePass'")),
    Stat("dribbles_won", "Dribbles Won", "dribblesWon"),
    Stat("dribbles_attempted", "Dribbles Attempted", "dribblesAttempted"),
    Stat("fouls", "Fouls", "foulsCommited"),
    Stat("yellow_cards", "Yellow Cards", "derived:yellowCards"),
    Stat("red_cards", "Red Cards", "derived:redCards"),
    Stat("passes", "Total Passes", "passesTotal"),
    Stat("passes_accurate", "Accurate Passes", "passesAccurate"),
    Stat("pass_accuracy", "Pass Accuracy %", "passSuccess", kind="share"),
    Stat("tackles", "Tackles", "tacklesTotal"),
    Stat("tackles_won", "Tackles Won", "tackleSuccessful"),
    Stat("interceptions", "Interceptions", "interceptions"),
    Stat("clearances", "Clearances", "clearances"),
    Stat("saves", "Saves", "derived:goalkeeperSaves"),
    Stat("aerials", "Aerial Duels", "aerialsTotal"),
    Stat("aerials_won", "Aerials Won", "aerialsWon"),
    Stat("possession", "Possession %", "derived:possessionPct", kind="share"),
]
PLAYER_STATS = {"shots": "Player Shots", "shots_on_target": "Player Shots on Target", "yellow_cards": "Player Yellow Cards"}


def team_sql() -> str:
    cols = []
    for st in TEAM_STATS:
        cols.append(f"(SELECT t.value FROM team_match_stats t WHERE t.match_id = m.id AND t.team_id = s.team_id AND t.stat_key = '{st.source}') AS v_{st.key}")
        if st.events:
            cols.append(f"{st.events} AS e_{st.key}")
    return f"""SELECT m.id AS match_id, m.source_id,
  (SELECT r.payload_sha256 FROM raw_match_data r WHERE r.source = m.source AND r.source_match_id = m.source_id ORDER BY r.captured_at DESC, r.id DESC LIMIT 1) AS payload_sha256,
  m.kickoff_at, m.round, m.referee_id, s.team_id, s.opp_id, s.is_home::int AS is_home,
  {', '.join(cols)}
FROM matches m
JOIN competitions c ON c.id = m.competition_id AND c.source = 'whoscored' AND c.source_id = {EPL}
CROSS JOIN LATERAL (VALUES (m.home_team_id, m.away_team_id, true), (m.away_team_id, m.home_team_id, false)) s(team_id, opp_id, is_home)
WHERE m.status = 'finished' ORDER BY m.kickoff_at, m.id, s.is_home DESC"""


def player_sql() -> str:
    def stat(k):
        return f"(SELECT p.value FROM player_match_stats p WHERE p.match_id = m.id AND p.player_id = l.player_id AND p.stat_key = '{k}')"

    def shots(cond):
        return f"(SELECT count(*) FROM shot_events e WHERE e.match_id = m.id AND e.player_id = l.player_id AND NOT coalesce(e.is_own_goal, false) AND {cond})"
    return f"""SELECT m.id AS match_id, m.kickoff_at, m.round, l.player_id, l.team_id,
  CASE WHEN l.team_id = m.home_team_id THEN m.away_team_id ELSE m.home_team_id END AS opp_id,
  (l.team_id = m.home_team_id)::int AS is_home, l.is_starter::int AS is_starter, l.played::int AS played, l.minutes_played, l.position,
  {stat('shotsTotal')} AS v_shots, {shots('true')} AS e_shots,
  {stat('shotsOnTarget')} AS v_shots_on_target, {shots('e.is_on_target')} AS e_shots_on_target,
  {stat('derived:yellowCards')} AS v_yellow_cards
FROM match_lineups l
JOIN matches m ON m.id = l.match_id AND m.status = 'finished'
JOIN competitions c ON c.id = m.competition_id AND c.source = 'whoscored' AND c.source_id = {EPL}
ORDER BY m.kickoff_at, m.id, l.team_id, l.player_id"""


@dataclass
class ZeroProof:
    stat: str
    source_present: int
    source_equals_events: int
    null_rows: int
    proven_zero: int
    left_unknown: int

    @property
    def valid(self) -> bool:
        return self.source_present > 0 and self.source_present == self.source_equals_events


def _num(x: str) -> float | None:
    return None if x is None or x == "" else float(x)


def resolve_zeros(values: list[float | None], events: list[float | None], stat: str) -> tuple[list[float | None], ZeroProof]:
    """Applies the NULL -> 0 rule to one stat. Returns the values the models may use and the evidence."""
    present = [(v, e) for v, e in zip(values, events) if v is not None]
    proof = ZeroProof(stat, len(present), sum(v == e for v, e in present), sum(v is None for v in values), 0, 0)
    out: list[float | None] = []
    for v, e in zip(values, events):
        if v is None and proof.valid and e == 0:
            out.append(0.0)
            proof.proven_zero += 1
        else:
            if v is None:
                proof.left_unknown += 1
            out.append(v)
    return out, proof


def read_csv(path: str) -> list[dict]:
    with open(path, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    for r in rows:
        r["kickoff_at"] = datetime.fromisoformat(r["kickoff_at"].replace(" ", "T"))
        for k in ("match_id", "team_id", "opp_id", "is_home", "player_id", "is_starter", "played"):
            if k in r:
                r[k] = int(r[k])
        for k in r:
            if k[:2] in ("v_", "e_") or k == "minutes_played":
                r[k] = _num(r[k])
    return rows


def apply_zero_rule(rows: list[dict], stats: list[tuple[str, bool]]) -> list[ZeroProof]:
    """Adds rows[i]['y_<stat>'] (usable value or None) for each (stat, has_event_proof)."""
    proofs = []
    for key, has_events in stats:
        vals = [r[f"v_{key}"] for r in rows]
        if has_events:
            vals, proof = resolve_zeros(vals, [r[f"e_{key}"] for r in rows], key)
        else:
            n = sum(v is not None for v in vals)
            proof = ZeroProof(key, n, 0, len(vals) - n, 0, len(vals) - n)
        for r, v in zip(rows, vals):
            r[f"y_{key}"] = v
        proofs.append(proof)
    return proofs


if __name__ == "__main__":
    print({"team": team_sql, "player": player_sql}[sys.argv[1]]())
