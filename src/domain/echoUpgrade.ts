import { MAIN_STAT_RANGES, SECONDARY_MAIN_STAT_MAX, SUB_STAT_TIERS } from '../data/echoStats.ts';
import type { OwnedEcho, StatKey } from '../data/schema.ts';

export type Roll = { stat: StatKey; value: number };

/** Only the 5★ endpoint is sourced. Never interpolate an intermediate level. */
export function atMaxLevel(echo: OwnedEcho): OwnedEcho | null {
  const range = MAIN_STAT_RANGES[echo.cost][echo.mainStat.stat];
  const secondary = SECONDARY_MAIN_STAT_MAX[echo.cost];
  if (echo.rarity !== 5 || !range || echo.mainStat.value > range.max ||
      (echo.secondMainStat && (echo.secondMainStat.stat !== secondary.stat || echo.secondMainStat.value > secondary.value))) {
    return null;
  }
  return {
    ...echo, level: 25, mainStat: { stat: echo.mainStat.stat, value: range.max },
    secondMainStat: { ...secondary }, substats: echo.substats.map((s) => ({ ...s })),
  };
}

/**
 * All possible distinct remaining stat selections at their highest documented
 * tiers. A main stat doesn't exclude that same substat (docs/echostats.md §3).
 * No weights or roll probabilities are known. The input is never modified.
 */
export function* bestTierRolls(echo: OwnedEcho): Generator<Roll[]> {
  if (echo.rarity !== 5) return;
  const filled = new Set(echo.substats.map((s) => s.stat));
  const pool: Roll[] = [];
  for (const stat of Object.keys(SUB_STAT_TIERS) as StatKey[]) {
    const value = SUB_STAT_TIERS[stat]?.at(-1);
    if (value !== undefined && !filled.has(stat)) pool.push({ stat, value });
  }
  const added: Roll[] = [];
  function* choose(start: number, left: number): Generator<Roll[]> {
    if (left === 0) {
      yield [...added];
      return;
    }
    for (let i = start; i <= pool.length - left; i++) {
      added.push(pool[i]);
      yield* choose(i + 1, left - 1);
      added.pop();
    }
  }
  yield* choose(0, 5 - echo.substats.length);
}
