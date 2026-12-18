// Developer tool: summarise the latest raw payload of a match (structure only, no writes).
// Usage: npx tsx scripts/inspect-raw.ts 1983546
import { getPool, closePool } from '@fa/db';

const id = Number(process.argv[2]);
const r = (await getPool().query(`SELECT payload FROM raw_match_data WHERE source_match_id=$1 ORDER BY id DESC LIMIT 1`, [id])).rows[0];
if (!r) { console.log('no raw'); process.exit(1); }
const mc = r.payload.matchCentreData;
const pick = (o: any) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v !== 'object' || v === null));
console.log('scalars:', pick(mc));
console.log('referee:', mc.referee);
for (const side of ['home', 'away']) {
  const t = mc[side];
  console.log(`\n${side}:`, pick(t), 'scores', t.scores);
  console.log(' team stat keys:', Object.keys(t.stats).length, Object.keys(t.stats).join(','));
  const poss = t.stats.possession; if (poss) console.log(' possession sample:', Object.entries(poss).slice(0, 6), 'n=', Object.keys(poss).length);
  console.log(' players', t.players.length, 'starters', t.players.filter((p: any) => p.isFirstEleven).length);
  const p0 = t.players[0]; console.log(' player0 keys', Object.keys(p0).join(','), 'stat keys', Object.keys(p0.stats).length);
  console.log(' formations', t.formations.map((f: any) => `${f.formationName}@${f.startMinuteExpanded}-${f.endMinuteExpanded} cap=${f.captainPlayerId}`).join(' | '));
  console.log(' formation0 keys', Object.keys(t.formations[0]).join(','));
  const sub = t.players.find((p: any) => p.subbedInExpandedMinute !== undefined); if (sub) console.log(' sub example', pick(sub));
}
const ev = mc.events;
console.log('\nevents', ev.length, 'keys union', [...new Set(ev.flatMap((e: any) => Object.keys(e)))].join(','));
const types: Record<string, number> = {}; for (const e of ev) types[e.type.displayName] = (types[e.type.displayName] ?? 0) + 1;
console.log('types', types);
const shots = ev.filter((e: any) => e.isShot);
console.log('shots', shots.length, 'by type', shots.reduce((a: any, e: any) => ((a[e.type.displayName] = (a[e.type.displayName] ?? 0) + 1), a), {}));
console.log('shot0', JSON.stringify(shots[0]).slice(0, 1500));
const qn = new Set(shots.flatMap((e: any) => (e.qualifiers ?? []).map((q: any) => q.type.displayName))); console.log('shot qualifier names', [...qn].join(','));
console.log('cards', ev.filter((e: any) => e.cardType).map((e: any) => `${e.minute}' ${e.teamId} ${e.playerId} ${e.cardType.displayName}`));
console.log('goals', ev.filter((e: any) => e.isGoal).map((e: any) => `${e.minute}' team ${e.teamId} player ${e.playerId} og=${e.isOwnGoal} rel=${e.relatedEventId}/${e.relatedPlayerId}`));
console.log('sub events', ev.filter((e: any) => /Substitution/.test(e.type.displayName)).map((e: any) => `${e.minute}' ${e.type.displayName} ${e.playerId} rel=${e.relatedPlayerId}`).join(' | '));
console.log('other args keys', Object.keys(r.payload));
await closePool();
