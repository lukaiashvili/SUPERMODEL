// Formations and positions of the line-up builder. No imports, because the web app uses this file too.
// Positions are WhoScored's codes; a group is what the vortex-player models know about a position.
export type Group = 'GK' | 'CB' | 'FB' | 'DM' | 'CM' | 'WM' | 'AM' | 'FW';
export const POSITIONS = {
  GK: 'GK', DL: 'FB', DC: 'CB', DR: 'FB', DML: 'FB', DMC: 'DM', DMR: 'FB', ML: 'WM', MC: 'CM', MR: 'WM', AML: 'WM', AMC: 'AM', AMR: 'WM', FWL: 'WM', FW: 'FW', FWR: 'WM',
} as const satisfies Record<string, Group>;
export type Position = keyof typeof POSITIONS;
export const GROUP_NAME: Record<Group, string> = {
  GK: 'Goalkeeper', CB: 'Centre-back', FB: 'Full-back / wing-back', DM: 'Defensive midfield', CM: 'Central midfield', WM: 'Winger / wide midfield', AM: 'Attacking midfield', FW: 'Striker',
};

/** Eleven places each: position, and where it is drawn (x: left to right, y: own goal to attack, both 0-100). */
type Slot = readonly [Position, number, number];
const GK: Slot = ['GK', 50, 6];
const BACK4: Slot[] = [['DL', 14, 26], ['DC', 37, 22], ['DC', 63, 22], ['DR', 86, 26]];
const BACK3: Slot[] = [['DC', 25, 22], ['DC', 50, 20], ['DC', 75, 22]];
export const FORMATIONS: Record<string, readonly Slot[]> = {
  '4-3-3': [GK, ...BACK4, ['MC', 26, 50], ['DMC', 50, 43], ['MC', 74, 50], ['FWL', 17, 77], ['FW', 50, 85], ['FWR', 83, 77]],
  '4-2-3-1': [GK, ...BACK4, ['DMC', 35, 43], ['DMC', 65, 43], ['AML', 17, 67], ['AMC', 50, 67], ['AMR', 83, 67], ['FW', 50, 87]],
  '4-4-2': [GK, ...BACK4, ['ML', 14, 54], ['MC', 37, 50], ['MC', 63, 50], ['MR', 86, 54], ['FW', 36, 82], ['FW', 64, 82]],
  '3-5-2': [GK, ...BACK3, ['DML', 10, 50], ['MC', 30, 52], ['DMC', 50, 43], ['MC', 70, 52], ['DMR', 90, 50], ['FW', 36, 82], ['FW', 64, 82]],
  '3-4-3': [GK, ...BACK3, ['DML', 12, 49], ['MC', 37, 47], ['MC', 63, 47], ['DMR', 88, 49], ['FWL', 20, 76], ['FW', 50, 85], ['FWR', 80, 76]],
  '3-4-2-1': [GK, ...BACK3, ['DML', 12, 49], ['MC', 37, 45], ['MC', 63, 45], ['DMR', 88, 49], ['AMC', 33, 68], ['AMC', 67, 68], ['FW', 50, 87]],
  '4-1-4-1': [GK, ...BACK4, ['DMC', 50, 40], ['ML', 14, 61], ['MC', 37, 58], ['MC', 63, 58], ['MR', 86, 61], ['FW', 50, 86]],
  '5-3-2': [GK, ['DL', 9, 32], ...BACK3, ['DR', 91, 32], ['MC', 26, 53], ['MC', 50, 49], ['MC', 74, 53], ['FW', 36, 82], ['FW', 64, 82]],
};

/** Notes the user can give a player. They are stored and shown only: the data has no roles, so no model can use them. */
export const ROLES = ['Ball-playing defender', 'Overlapping full-back', 'Inverted full-back', 'Holding midfielder', 'Box-to-box', 'Playmaker', 'Inside forward', 'Touchline winger', 'Second striker', 'False nine', 'Target man', 'Poacher', 'Set-piece taker', 'Penalty taker'] as const;
