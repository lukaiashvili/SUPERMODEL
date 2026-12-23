// Unit tests for the pure normalization helpers (synthetic inputs, no database, no source data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateStat, classifyShot, fixRatios, londonToUtc, parseScore, possessionPct, competitionFromMeta, normalize } from '../src/whoscored/normalize.ts';

test('parseScore', () => {
  assert.deepEqual(parseScore('3 : 0'), [3, 0]);
  assert.deepEqual(parseScore(''), [null, null]);
  assert.deepEqual(parseScore(undefined), [null, null]);
});

test('aggregateStat sums increments, keeps last rating, never invents zero', () => {
  assert.equal(aggregateStat('shotsTotal', { '3': 1, '10': 2 }).value, 3);
  assert.equal(aggregateStat('ratings', { '0': 6, '45': 6.8, '90': 7.4 }).value, 7.4);
  assert.equal(aggregateStat('shotsTotal', {}).value, null);
});

test('percentage stats are recomputed from counts', () => {
  const s = fixRatios([aggregateStat('passesAccurate', { '1': 40 }), aggregateStat('passesTotal', { '1': 50 }), aggregateStat('passSuccess', { '1': 80, '2': 100 })]);
  assert.equal(s.find((x) => x.key === 'passSuccess')!.value, 80);
  const missing = fixRatios([aggregateStat('passSuccess', { '1': 80 })]);
  assert.equal(missing[0].value, null);
});

test('possession share from source counts', () => {
  const p = possessionPct([aggregateStat('possession', { '1': 60 })], [aggregateStat('possession', { '1': 40 })]);
  assert.equal(p!.value, 60);
});

test('shot classification', () => {
  const q = (...n: string[]) => n.map((displayName, value) => ({ type: { value, displayName } }));
  const base = { id: 1, eventId: 5, teamId: 13, playerId: 9, minute: 10, isShot: true, x: 90, y: 50 };
  const saved = classifyShot({ ...base, type: { value: 15, displayName: 'SavedShot' }, blockedX: 98, qualifiers: q('BoxCentre', 'RightFoot') }, new Map())!;
  assert.equal(saved.outcome, 'saved'); assert.equal(saved.isOnTarget, true); assert.equal(saved.inBox, true); assert.equal(saved.bodyPart, 'RightFoot');
  const blocked = classifyShot({ ...base, type: { value: 15, displayName: 'SavedShot' }, qualifiers: q('Blocked', 'OutOfBoxCentre') }, new Map())!;
  assert.equal(blocked.outcome, 'blocked'); assert.equal(blocked.isOnTarget, false); assert.equal(blocked.inBox, false);
  const offLine = classifyShot({ ...base, type: { value: 15, displayName: 'SavedShot' }, qualifiers: q('Blocked', 'SavedOffline') }, new Map())!;
  assert.equal(offLine.isOnTarget, true);
  assert.equal(saved.xg, null, 'xG is never estimated');
});

test('UK local kickoff to UTC (BST and GMT)', () => {
  assert.equal(londonToUtc('2026-08-21T20:00:00'), '2026-08-21T19:00:00.000Z');
  assert.equal(londonToUtc('2026-12-26T15:00:00'), '2026-12-26T15:00:00.000Z');
});

test('competition ids from breadcrumb', () => {
  const c = competitionFromMeta({ url: 'https://www.whoscored.com/matches/1/live/england-premier-league-2026-2027-a-b', breadcrumb: [{ text: 'Premier League - 2026/2027', href: '/Regions/252/Tournaments/2/Seasons/11141/england-premier-league' }] });
  assert.equal(c.tournamentId, 2); assert.equal(c.seasonId, 11141); assert.equal(c.seasonName, '2026/2027'); assert.equal(c.country, 'England');
});

test('competitionFromMeta: five target leagues from breadcrumb ids', () => {
  const cases: [string, string, string, string][] = [
    ['/Regions/252/Tournaments/2/Seasons/11141', 'england-premier-league-2026-2027-a-b', 'Premier League', 'England'],
    ['/Regions/206/Tournaments/4/Seasons/11150', 'spain-laliga-2026-2027-a-b', 'LaLiga', 'Spain'],
    ['/Regions/108/Tournaments/5/Seasons/11160', 'italy-serie-a-2026-2027-a-b', 'Serie A', 'Italy'],
    ['/Regions/81/Tournaments/3/Seasons/11170', 'germany-bundesliga-2026-2027-a-b', 'Bundesliga', 'Germany'],
    ['/Regions/74/Tournaments/22/Seasons/11180', 'france-ligue-1-2026-2027-a-b', 'Ligue 1', 'France'],
  ];
  for (const [href, slug, name, country] of cases) {
    const c = competitionFromMeta({ url: `https://www.whoscored.com/matches/1/live/${slug}`, breadcrumb: [{ text: 'x', href }] } as never);
    assert.equal(c.competitionName, name);
    assert.equal(c.country, country);
    assert.equal(c.seasonName, '2026/2027');
  }
});

test('competitionFromMeta: unknown league keeps slug-derived name, never invents a round', () => {
  const c = competitionFromMeta({ url: 'https://www.whoscored.com/matches/9/live/netherlands-eredivisie-2026-2027-a-b', breadcrumb: [{ text: 'x', href: '/Regions/155/Tournaments/13' }] } as never);
  assert.equal(c.competitionName, 'Eredivisie');
  assert.equal(c.country, 'Netherlands');
  assert.equal(c.round, null);
});

test('competitionFromMeta: season name from the match-page breadcrumb when the URL has no slug', () => {
  // Shape captured from a real Ligue 1 match page (/matches/<id>/live has no season slug).
  const c = competitionFromMeta({ url: 'https://www.whoscored.com/matches/1984113/live', breadcrumb: [{ text: 'Ligue 1 - 2026/2027', href: '/Regions/74/Tournaments/22/Seasons/11150/france-ligue-1' }] } as never);
  assert.equal(c.competitionName, 'Ligue 1');
  assert.equal(c.country, 'France');
  assert.equal(c.seasonId, 11150);
  assert.equal(c.seasonName, '2026/2027');
  assert.equal(c.round, null);
  // A breadcrumb without a season link never produces a season name.
  const d = competitionFromMeta({ url: 'https://www.whoscored.com/matches/1/live', breadcrumb: [{ text: 'Ligue 1 - 2026/2027', href: '/Regions/74/Tournaments/22/france-ligue-1' }] } as never);
  assert.equal(d.seasonName, null);
});

test('a starter who comes back when an abandoned match is finished later: the return is a substitution and both spells count', () => {
  const ev = (id: number, name: string, playerId: number, expandedMinute: number) => ({ id, eventId: id, teamId: 1, playerId, minute: expandedMinute, expandedMinute, period: { value: 2, displayName: 'SecondHalf' }, type: { value: 0, displayName: name }, qualifiers: [] });
  const player = (playerId: number, extra = {}) => ({ playerId, name: `P${playerId}`, stats: {}, ...extra });
  const run = (extraEvents: object[] = []) => normalize({ matchId: 7, matchCentreData: {
    home: { teamId: 1, name: 'A', stats: {}, players: [
      player(1, { isFirstEleven: true, subbedOutExpandedMinute: 24, subbedInPlayerId: 3, subbedInExpandedMinute: 93, subbedOutPlayerId: 2 }),
      player(2, { isFirstEleven: true, subbedOutExpandedMinute: 93, subbedInPlayerId: 1 }),
      player(3, { subbedInExpandedMinute: 24, subbedOutPlayerId: 1 }), player(4)] },
    away: { teamId: 2, name: 'B', stats: {}, players: [] },
    events: [ev(1, 'SubstitutionOff', 1, 24), ev(2, 'SubstitutionOn', 3, 24), ev(3, 'SubstitutionOff', 2, 93), ev(4, 'SubstitutionOn', 1, 93), ...extraEvents], expandedMaxMinute: 105, periodEndMinutes: {}, score: '0 : 0',
  } } as never, null);
  const n = run(), min = (x: typeof n, id: number) => x.lineups.find((l) => l.playerSourceId === id)!.minutesPlayed;
  assert.deepEqual([1, 2, 3, 4].map((id) => min(n, id)), [24 + 12, 93, 105 - 24, 0]);
  assert.deepEqual(n.substitutions.map((s) => [s.playerOnSourceId, s.playerOffSourceId, s.expandedMinute]), [[1, 2, 93], [3, 1, 24]]);
  assert.equal(min(run([ev(5, 'SubstitutionOff', 1, 100)]), 1), 24 + 7, 'taken off again after the return');
});
