// League tables from results alone, for now or for any moment in the past. No database access and no clock in here:
// the caller hands over the fixtures, the results and the cut-off.
//
// Tie-break rules of 2026/27, read in the leagues' own documents on 2026-12-24:
//   Premier League  Handbook C.5-C.7 as quoted by premierleague.com (2024/25 text; the 2026/27 text was not read): goal difference, goals
//                   scored, then a shared place. Head-to-head (C.17) only after the last match and only for title, relegation or Europe.
//   LaLiga          RFEF, normas de competición 2026/27, art. 10: head-to-head points and goal difference, goal difference, goals scored,
//                   fair play. (For two clubs the text names head-to-head goal difference only; over two matches the order is the same.)
//   Serie A         FIGC, comunicato 244/A of 27 May 2026: the same four, then a draw. Level for the title or for 17th place: play-off.
//   Bundesliga      DFL Spielordnung (6 March 2026), § 2: goal difference, goals scored, head-to-head score, away goals head-to-head,
//                   all away goals. Until both matches are played only the first two count, and clubs still level share a place.
//   Ligue 1         LFP, règlement des compétitions 2026/27, art. 518 ter: goal difference, head-to-head points and goal difference,
//                   goals scored, wins, away wins, cards.
// The Bundesliga and Ligue 1 say outright that head-to-head counts only once both matches are played. The Spanish and Italian texts
// describe the final table only; the same condition is used there, and until then goal difference and goals scored decide.

export type Criterion = 'gd' | 'gf' | 'won' | 'awayWon' | 'awayGf' | 'h2hPoints' | 'h2hGd' | 'h2hAwayGf';

/** By WhoScored tournament id. `open` says what the league would look at next; the table cannot, so those clubs share a place. */
export const TABLE_RULES: Record<number, { criteria: Criterion[]; open: string }> = {
  2: { criteria: ['gd', 'gf'], open: 'a shared place; head-to-head only at the end of the season, for the title, relegation or Europe' },
  4: { criteria: ['h2hPoints', 'h2hGd', 'gd', 'gf'], open: 'fair play points' },
  5: { criteria: ['h2hPoints', 'h2hGd', 'gd', 'gf'], open: 'a draw; at the end of the season a play-off for the title and for 17th place' },
  3: { criteria: ['gd', 'gf', 'h2hGd', 'h2hAwayGf', 'awayGf'], open: 'a shared place; at the end of the season a play-off' },
  22: { criteria: ['gd', 'h2hPoints', 'h2hGd', 'gf', 'won', 'awayWon'], open: 'yellow and red cards, then a draw' },
};

/**
 * Points taken away (negative) or given back (positive) by a league, by WhoScored ids. WhoScored's own tables include them but its match data
 * does not, so they are entered here by hand. Checked against the WhoScored tables of all five leagues on 2026-12-24: none this season.
 */
export interface PointsAdjustment { seasonId: number; teamId: number; points: number; /** ISO moment from which it counts */ from: string; reason: string }
export const POINTS_ADJUSTMENTS: PointsAdjustment[] = [];

/** Kick-off to a result that is certainly known: two halves, the break and long stoppages. */
export const RESULT_KNOWN_MS = 135 * 60_000;

export interface TableFixture { id: number; kickoff: string; home: number; away: number; score: [number, number] | null }

export interface TableRow {
  teamId: number; position: number; /** level with a neighbour on everything the table can see */ shared: boolean;
  played: number; won: number; drawn: number; lost: number; gf: number; ga: number; gd: number; points: number; adjustment: number;
  /** last five results, oldest first */ form: ('W' | 'D' | 'L')[];
  /** head-to-head decided this club's place among the clubs level with it */ headToHead: boolean;
}

export const resultKnown = (kickoff: string, at: Date) => Date.parse(kickoff) + RESULT_KNOWN_MS <= at.getTime();

/** `at` is the cut-off: a result counts only if its match was over by then. Clubs without a match are listed with zeros. */
export function leagueTable(tournamentId: number, fixtures: TableFixture[], at: Date, adjustments: Pick<PointsAdjustment, 'teamId' | 'points' | 'from'>[] = []): TableRow[] {
  const rules = TABLE_RULES[tournamentId];
  if (!rules) throw new Error(`no table rules for tournament ${tournamentId}`);
  type Acc = TableRow & { awayGf: number; awayWon: number };
  const rows = new Map<number, Acc>();
  const row = (id: number) => rows.get(id) ?? rows.set(id, { teamId: id, position: 0, shared: false, played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, gd: 0, points: 0, adjustment: 0, form: [], headToHead: false, awayGf: 0, awayWon: 0 }).get(id)!;
  for (const f of fixtures) { row(f.home); row(f.away); }

  const counted = fixtures.filter((f) => f.score && resultKnown(f.kickoff, at)).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff) || a.id - b.id);
  for (const f of counted) {
    const [hg, ag] = f.score!;
    for (const [id, gf, ga, away] of [[f.home, hg, ag, false], [f.away, ag, hg, true]] as const) {
      const r = row(id), res = gf > ga ? 'W' : gf < ga ? 'L' : 'D';
      r.played++; r.gf += gf; r.ga += ga; r.gd += gf - ga; r.form.push(res);
      if (res === 'W') { r.won++; r.points += 3; } else if (res === 'D') { r.drawn++; r.points++; } else r.lost++;
      if (away) { r.awayGf += gf; if (res === 'W') r.awayWon++; }
    }
  }
  for (const a of adjustments) if (Date.parse(a.from) <= at.getTime() && rows.has(a.teamId)) { const r = row(a.teamId); r.adjustment += a.points; r.points += a.points; }
  for (const r of rows.values()) r.form = r.form.slice(-5);

  /** The table among these clubs only, or null while any match between them is still to come. */
  const miniTable = (ids: number[]) => {
    const set = new Set(ids), between = counted.filter((f) => set.has(f.home) && set.has(f.away));
    if (between.length !== ids.length * (ids.length - 1)) return null;
    const m = new Map(ids.map((id) => [id, { h2hPoints: 0, h2hGd: 0, h2hAwayGf: 0 }]));
    for (const f of between) {
      const [hg, ag] = f.score!, h = m.get(f.home)!, a = m.get(f.away)!;
      h.h2hGd += hg - ag; a.h2hGd += ag - hg; a.h2hAwayGf += ag;
      if (hg > ag) h.h2hPoints += 3; else if (hg < ag) a.h2hPoints += 3; else { h.h2hPoints++; a.h2hPoints++; }
    }
    return m;
  };
  type Mini = ReturnType<typeof miniTable>;

  // Clubs level so far are split by one criterion after another. The head-to-head table is made once, for all clubs level when it is first
  // needed, and is kept when only some of them stay level.
  const order = (level: Acc[], step: number, mini: Mini | undefined): Acc[][] => {
    if (level.length === 1 || step === rules.criteria.length) return [level];
    const c = rules.criteria[step], h2h = c === 'h2hPoints' || c === 'h2hGd' || c === 'h2hAwayGf';
    // The Bundesliga looks at all away goals only when head-to-head could be looked at too; no other league uses them.
    const needsBoth = h2h || c === 'awayGf';
    if (needsBoth && mini === undefined) mini = miniTable(level.map((r) => r.teamId));
    if (needsBoth && !mini) return order(level, step + 1, mini);
    const value = (r: Acc) => (h2h ? mini!.get(r.teamId)![c] : r[c]);
    const values = [...new Set(level.map(value))].sort((a, b) => b - a);
    if (h2h && values.length > 1) for (const r of level) r.headToHead = true;
    return values.flatMap((v) => order(level.filter((r) => value(r) === v), step + 1, mini));
  };
  const out: TableRow[] = [];
  for (const p of [...new Set([...rows.values()].map((r) => r.points))].sort((a, b) => b - a)) {
    for (const level of order([...rows.values()].filter((r) => r.points === p), 0, undefined)) {
      const position = out.length + 1;
      for (const { awayGf: _g, awayWon: _w, ...r } of level) out.push({ ...r, position, shared: level.length > 1 });
    }
  }
  return out;
}
