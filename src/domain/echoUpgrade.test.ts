import { expect, it } from 'vitest';
import type { OwnedEcho } from '../data/schema.ts';
import { atMaxLevel, bestTierRolls } from './echoUpgrade.ts';

const piece: OwnedEcho = {
  id: 'a', echoDefId: 'hooscamp', sonataId: 'sierra-gale', cost: 1, level: 10, rarity: 5,
  mainStat: { stat: 'atkPct', value: 0.1 }, equippedTo: null, origin: 'manual',
  substats: [{ stat: 'hp', value: 320 }, { stat: 'critRate', value: 0.063 }],
};

it('projects both main stats at +25 and leaves the recorded copy and rolled values alone', () => {
  const projected = atMaxLevel(piece)!;
  expect(projected).toEqual({ ...piece, level: 25, mainStat: { stat: 'atkPct', value: 0.18 }, secondMainStat: { stat: 'hp', value: 2280 } });
  expect(projected.substats).not.toBe(piece.substats);
  expect(piece.level).toBe(10);
  expect(atMaxLevel({ ...piece, cost: 3 })?.secondMainStat).toEqual({ stat: 'atk', value: 100 });
  expect(atMaxLevel({ ...piece, cost: 4 })?.mainStat.value).toBe(0.33);
  expect(atMaxLevel({ ...piece, rarity: 4 })).toBeNull();
  expect(atMaxLevel({ ...piece, mainStat: { stat: 'atkPct', value: 0.35 } })).toBeNull();
  expect(atMaxLevel({ ...piece, mainStat: { stat: 'atk', value: 60 } })).toBeNull();
});

it('enumerates 11 choose 3 legal completions, including a substat matching the primary', () => {
  const sets = [...bestTierRolls(piece)];
  expect(sets).toHaveLength(165);
  expect(new Set(sets.map((r) => r.map((s) => s.stat).sort().join('/'))).size).toBe(165);
  for (const added of sets) expect(new Set([...piece.substats, ...added].map((r) => r.stat)).size).toBe(5);
  expect(sets.flat()).toContainEqual({ stat: 'atkPct', value: 0.116 });
  expect(sets.flat()).toContainEqual({ stat: 'atk', value: 60 });
  expect([...bestTierRolls({ ...piece, rarity: 3 })]).toEqual([]);
  expect([...bestTierRolls({ ...piece, substats: [...piece.substats, ...sets[0]] })]).toEqual([[]]);
});
