// Round numbers from the WhoScored season calendar (WhoScored itself gives no round number).
// Rule (decided by the project owner): a match gets round N only when it is the N-th league match of BOTH
// teams in the full season calendar. Anything that cannot be determined exactly stays NULL with a reason;
// nothing is guessed.
//
// Safeguards on top of that rule, because a rescheduled match can make two ordinals agree by coincidence.
// A derived round is withdrawn (NULL) when:
//  - round_conflict: the round would hold a team twice or more than n/2 matches; or more than one match of the
//    round cannot be accounted for; or a mismatched match elsewhere says one of its teams played its K-th match
//    there while that team already has a derived round K (one of the two must be wrong);
//  - out_of_round_window: the match kicks off nearer to the previous or next round than to its own (its two
//    teams' neighbouring rounds are withdrawn as well, since their matches may have swapped order).
// The only mismatch with a known cause is a team owing postponed games; it does not cast doubt on its opponent.
// The checks repeat until nothing changes. Tested on synthetic seasons with random reschedules
// (scripts/rounds-stress.mts): 12,000 seasons, 0 wrong rounds.
export interface CalendarFixture {
  sourceMatchId: number;
  homeTeamId: number;
  awayTeamId: number;
  startTimeUtc: string; // ISO
  /** WhoScored "elapsed" text: 'FT', 'Post', 'Can', 'Abd', 'Susp', a minute, or '' for not started. */
  elapsed: string | null;
}

export type RoundReason =
  | 'derived'
  | 'calendar_incomplete'
  | 'postponed_or_cancelled'
  | 'ordinal_mismatch'
  | 'round_conflict'
  | 'out_of_round_window';

export interface RoundResult { round: number | null; reason: RoundReason; homeOrdinal: number | null; awayOrdinal: number | null }

const DISRUPTING = new Set(['post', 'can', 'abd', 'susp']);
/** A match whose kickoff is over 2 days past but is not finished is treated as postponed (its date no longer tells its round). */
const FINISHED = new Set(['ft', 'aet', 'pen']);
const STALE_MS = 2 * 24 * 3600 * 1000;
/** How many matches of a round may be unaccounted for before the whole round is withheld (see the round checks). */
const MAX_UNACCOUNTED_PER_ROUND = 1;

/** Checks the calendar is a complete double round robin: n teams (even), every team 2(n-1) fixtures, n(n-1) in all. */
export function calendarCompleteness(fixtures: CalendarFixture[]) {
  const per = new Map<number, number>();
  for (const f of fixtures) for (const t of [f.homeTeamId, f.awayTeamId]) per.set(t, (per.get(t) ?? 0) + 1);
  const teams = per.size;
  const expectedPerTeam = 2 * (teams - 1);
  const short = [...per].filter(([, n]) => n !== expectedPerTeam).map(([t, n]) => ({ teamId: t, fixtures: n }));
  const ids = new Set(fixtures.map((f) => f.sourceMatchId));
  const complete = teams >= 2 && teams % 2 === 0 && short.length === 0 && fixtures.length === teams * (teams - 1) && ids.size === fixtures.length;
  return { complete, teams, fixtures: fixtures.length, expectedFixtures: teams * (teams - 1), teamsWithWrongCount: short };
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export function deriveRounds(fixtures: CalendarFixture[], now: number = Date.now()): Map<number, RoundResult> {
  const out = new Map<number, RoundResult>();
  const { complete, teams } = calendarCompleteness(fixtures);
  if (!complete) {
    for (const f of fixtures) out.set(f.sourceMatchId, { round: null, reason: 'calendar_incomplete', homeOrdinal: null, awayOrdinal: null });
    return out;
  }
  const sorted = [...fixtures].sort((a, b) => Date.parse(a.startTimeUtc) - Date.parse(b.startTimeUtc) || a.sourceMatchId - b.sourceMatchId);
  const flagged = new Map<number, RoundReason>(); // matches rejected by a round-level check in an earlier pass

  for (let pass = 0; pass < 50; pass++) {
    out.clear();
    const count = new Map<number, number>();
    const outOfSeq = new Set<number>();
    const accounted = new Map<number, number>(); // round -> mismatches fully explained by a known postponement
    const owed = new Map<number, number>(); // known missing games: fixtures marked postponed/cancelled (or long overdue)
    const credible = new Map<number, [boolean, boolean]>(); // mismatch -> may [home, away] claim its ordinal as the round
    for (const f of sorted) {
      const h = f.homeTeamId, a = f.awayTeamId;
      const el = (f.elapsed ?? '').trim().toLowerCase();
      if (DISRUPTING.has(el) || (!FINISHED.has(el) && Date.parse(f.startTimeUtc) < now - STALE_MS)) {
        outOfSeq.add(h); outOfSeq.add(a);
        owed.set(h, (owed.get(h) ?? 0) + 1); owed.set(a, (owed.get(a) ?? 0) + 1);
        out.set(f.sourceMatchId, { round: null, reason: 'postponed_or_cancelled', homeOrdinal: null, awayOrdinal: null });
        continue;
      }
      const oh = (count.get(h) ?? 0) + 1, oa = (count.get(a) ?? 0) + 1;
      count.set(h, oh); count.set(a, oa);
      const flag = flagged.get(f.sourceMatchId);
      if (oh !== oa || flag) {
        // The only mismatch with a known cause: exactly one team owes postponed games and the debt accounts for the
        // whole difference. Then the other team keeps its place (if it had one) and the owing team claims nothing.
        // Any other mismatch puts both teams out of sequence and both ordinals are checked as claims.
        const dh = owed.get(h) ?? 0, da = owed.get(a) ?? 0;
        const explained = (dh === 0) !== (da === 0) && oh + dh === oa + da;
        if (explained) {
          credible.set(f.sourceMatchId, [dh === 0 && !outOfSeq.has(h), da === 0 && !outOfSeq.has(a)]);
          const k = dh === 0 ? oh : oa;
          accounted.set(k, (accounted.get(k) ?? 0) + 1);
          if (dh > 0) outOfSeq.add(h); else outOfSeq.add(a);
        } else {
          credible.set(f.sourceMatchId, [true, true]);
          outOfSeq.add(h); outOfSeq.add(a);
        }
        if (oh === oa) credible.delete(f.sourceMatchId); // flagged but agreeing: no claim to check
        out.set(f.sourceMatchId, { round: null, reason: flag ?? 'ordinal_mismatch', homeOrdinal: oh, awayOrdinal: oa });
        continue;
      }
      outOfSeq.delete(h); outOfSeq.delete(a); // the two ordinals agree: both teams count as in sequence again
      out.set(f.sourceMatchId, { round: oh, reason: 'derived', homeOrdinal: oh, awayOrdinal: oa });
    }

    // Round-level checks on the derived matches.
    const byRound = new Map<number, CalendarFixture[]>();
    for (const f of sorted) { const r = out.get(f.sourceMatchId)!; if (r.round !== null) (byRound.get(r.round) ?? byRound.set(r.round, []).get(r.round)!).push(f); }
    let changed = false;
    for (const [, ms] of byRound) {
      const seen = new Set<number>();
      // Each round is a full set of n/2 matches. A round in which more than one match cannot be accounted for
      // (derived, or late only because of a known postponement) is too disturbed to trust any of it.
      let ok = ms.length <= teams / 2 && ms.length + (accounted.get(ms[0] && out.get(ms[0].sourceMatchId)!.round!) ?? 0) >= teams / 2 - MAX_UNACCOUNTED_PER_ROUND;
      for (const m of ms) { if (seen.has(m.homeTeamId) || seen.has(m.awayTeamId)) ok = false; seen.add(m.homeTeamId); seen.add(m.awayTeamId); }
      if (!ok) for (const m of ms) if (!flagged.has(m.sourceMatchId)) { flagged.set(m.sourceMatchId, 'round_conflict'); changed = true; }
    }
    // A mismatched match is the K-th match of one team and the M-th of the other. If a team that was in sequence
    // there says it is round K while the other team already has a derived round K, one of the two is wrong and
    // we cannot tell which, so that derived round is withdrawn (e.g. a match brought forward between two teams).
    // A team whose ordinal is explained by its own postponed games makes no claim.
    const derivedOf = new Map<number, Map<number, number>>();
    for (const f of sorted) {
      const r = out.get(f.sourceMatchId)!;
      if (r.round === null) continue;
      for (const t of [f.homeTeamId, f.awayTeamId]) (derivedOf.get(t) ?? derivedOf.set(t, new Map()).get(t)!).set(r.round, f.sourceMatchId);
    }
    for (const f of sorted) {
      const r = out.get(f.sourceMatchId)!;
      const cred = credible.get(f.sourceMatchId);
      if (!cred) continue;
      const [hIn, aIn] = cred;
      for (const [o, t, cred] of [[r.homeOrdinal!, f.awayTeamId, hIn], [r.awayOrdinal!, f.homeTeamId, aIn]] as const) {
        if (!cred) continue;
        const d = derivedOf.get(t)?.get(o);
        if (d !== undefined && !flagged.has(d)) { flagged.set(d, 'round_conflict'); changed = true; }
      }
    }
    const med = new Map<number, number>();
    for (const [r, ms] of byRound) med.set(r, median(ms.map((m) => Date.parse(m.startTimeUtc))));
    for (const [r, ms] of byRound) {
      const own = med.get(r)!;
      for (const m of ms) {
        const t = Date.parse(m.startTimeUtc);
        const nearerElsewhere = [r - 1, r + 1].some((k) => med.has(k) && Math.abs(t - med.get(k)!) < Math.abs(t - own));
        if (nearerElsewhere && !flagged.has(m.sourceMatchId)) {
          flagged.set(m.sourceMatchId, 'out_of_round_window'); changed = true;
          // The two teams' matches may have swapped order around here, so their neighbouring rounds are withdrawn too.
          for (const team of [m.homeTeamId, m.awayTeamId]) for (const k of [r - 1, r + 1]) {
            const d = derivedOf.get(team)?.get(k);
            if (d !== undefined && !flagged.has(d)) flagged.set(d, 'out_of_round_window');
          }
        }
      }
    }
    if (!changed) return out;
  }
  // Did not settle: trust nothing rather than return a half-checked answer.
  for (const f of fixtures) out.set(f.sourceMatchId, { round: null, reason: 'round_conflict', homeOrdinal: null, awayOrdinal: null });
  return out;
}
