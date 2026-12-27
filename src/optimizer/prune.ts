import type { Attribute, CharacterData, CharacterSkill, OwnedEcho, SkillKind, StatKey } from '../data/schema.ts';
import { camellyaOutroTwiningSpec } from '../domain/camellya.ts';
import { isCoordinatedMotion } from '../domain/characterMods.ts';
import { hsinOutroSpec } from '../domain/hsin.ts';
import { jiyanOutroLanceSpec } from '../domain/jiyan.ts';
import type { ObjectiveSpec } from '../domain/objectives.ts';
import { resolveObjectiveSkill } from '../domain/objectives.ts';
import { requiredEchoDef } from '../domain/rotation.ts';
import { hasMainEchoBonus } from '../domain/stats.ts';
import { xiangliyaoOutroChainRuleSpec } from '../domain/xiangliyao.ts';

/**
 * Optimizer layer: dominance pruning (reference doc §7, step 2).
 *
 * An echo D dominates I when both share cost and Sonata set and D
 * meets-or-beats I on every objective-relevant stat, strictly beating it on
 * at least one. Objective-relative by design: stats outside the relevant
 * set are ignored, so ties (and off-objective strengths) always survive.
 *
 * One dominator is NOT enough to drop I: a combo can hold several echoes of
 * the same cost (4-3-3-1-1 holds two 3-costs), so the dominator may already
 * sit in the very combo I belongs to. See `pruneDominated` for the counting
 * rule that keeps the top-N result identical to an unpruned search.
 * Pure functions.
 */

const ALL_ACTION_BUCKETS = ['basic', 'heavy', 'skill', 'liberation', 'intro', 'outro', 'echo'] as const;
const FORTE_FALLBACK_BUCKETS = ['basic', 'heavy', 'skill', 'liberation', 'intro'] as const;

/**
 * Stats that can move the needle for an objective. `kind` is the motion's
 * own bonus bucket (DamageList.Type), not the parent skill kind; `scaling`
 * selects which ability-stat family matters. Unknown/`forte` buckets
 * conservatively include every action bucket — weaker pruning, never wrong.
 *
 * When `character` is supplied for `rotation-dpr` (as `pruneInputs` does),
 * each block resolves against `character.skills` so only the scaling stats,
 * elements, action buckets and special terms actually read by the rotation's
 * blocks become relevant, falling back to the conservative union only when a
 * block uses `forte`/`tunebreak` or fails to resolve.
 */
export function relevantStatsForObjective(
  spec: ObjectiveSpec,
  attribute: Attribute,
  kind: SkillKind,
  extraKeys: StatKey[],
  scaling: 'ATK' | 'HP' | 'DEF' = 'ATK',
  character?: Pick<CharacterData, 'id' | 'skills'>,
): StatKey[] {
  const keys = new Set<StatKey>(extraKeys);
  if (spec.kind === 'max-stat') {
    keys.add(spec.stat);
    return [...keys];
  }
  const addScalingStats = (s: 'ATK' | 'HP' | 'DEF'): void => {
    if (s === 'HP') {
      keys.add('hp');
      keys.add('hpPct');
    } else if (s === 'DEF') {
      keys.add('def');
      keys.add('defPct');
    } else {
      keys.add('atk');
      keys.add('atkPct');
    }
  };
  const addCommonDamageStats = (attr: Attribute, hasTuneStrain = false): void => {
    keys.add('critRate');
    keys.add('critDmg');
    keys.add(`dmgBonus:${attr}`);
    keys.add('defIgnore');
    keys.add('defReduction');
    keys.add('resistancePenetration');
    keys.add('amplify');
    if (hasTuneStrain) keys.add('tuneBreakBoost');
    keys.add('specialBase');
    keys.add('specialBonus');
  };
  const addConservativeRotation = (): void => {
    keys.add('atk');
    keys.add('atkPct');
    keys.add('hp');
    keys.add('hpPct');
    keys.add('def');
    keys.add('defPct');
    keys.add('critRate');
    keys.add('critDmg');
    keys.add(`dmgBonus:${attribute}`);
    for (const bucket of ALL_ACTION_BUCKETS) keys.add(`dmgBonus:${bucket}`);
    keys.add('dmgBonus:coordinated');
    keys.add('defIgnore');
    keys.add('defReduction');
    keys.add('resistancePenetration');
    keys.add('amplify');
    keys.add('negativeStatusAmplify');
    keys.add('tuneBreakBoost');
    keys.add('specialBase');
    keys.add('specialBonus');
  };

  if (spec.kind === 'rotation-dpr') {
    if (character === undefined) {
      addConservativeRotation();
    } else {
      const skillsById = new Map(character.skills.map((s) => [s.id, s] as const));
      for (const block of spec.blocks) {
        if (block.damageKind === 'negativeStatus') {
          keys.add('defIgnore');
          keys.add('defReduction');
          keys.add('resistancePenetration');
          keys.add('negativeStatusAmplify');
          continue;
        }
        if (block.damageKind === 'tuneBreak') {
          keys.add('tuneBreakBoost');
          keys.add('resistancePenetration');
          continue;
        }
        if (block.damageKind === 'echoSkill') {
          if (block.echoAttribute === undefined) {
            addConservativeRotation();
            continue;
          }
          addScalingStats(block.echoScaling ?? 'ATK');
          addCommonDamageStats(block.echoAttribute, (block.tuneStrainStacks ?? 0) > 0);
          keys.add('dmgBonus:echo');
          continue;
        }
        const skill = skillsById.get(block.skillId);
        if (!skill) {
          addConservativeRotation();
          continue;
        }
        if (block.damageKind === 'tuneRupture') {
          const motion = skill.motionValues.find((m) => m.name === block.motionName);
          if (!motion) {
            addConservativeRotation();
            continue;
          }
          if (motion.isHealing || /healing/i.test(motion.name)) continue;
          addScalingStats(motion.scaling ?? skill.scaling);
          keys.add(`dmgBonus:${skill.attribute}`);
          keys.add('defIgnore');
          keys.add('defReduction');
          keys.add('resistancePenetration');
          continue;
        }
        // Prose-outro skills score via dedicated damage functions (checked before motion lookup).
        if (jiyanOutroLanceSpec(character.id, skill, block.motionName) !== null) {
          addScalingStats('ATK');
          addCommonDamageStats('Aero');
          keys.add('dmgBonus:coordinated');
          continue;
        }
        if (camellyaOutroTwiningSpec(character.id, skill, block.motionName) !== null) {
          addScalingStats('ATK');
          addCommonDamageStats('Havoc');
          continue;
        }
        if (xiangliyaoOutroChainRuleSpec(character.id, skill, block.motionName) !== null) {
          addScalingStats('ATK');
          addCommonDamageStats('Electro');
          continue;
        }
        if (hsinOutroSpec(character.id, skill, block.motionName) !== null) {
          addScalingStats('ATK');
          addCommonDamageStats('Electro');
          continue;
        }
        // Buff-carrier skill (empty motionValues, not a prose outro) always scores 0.
        if (skill.motionValues.length === 0) continue;
        const motion = skill.motionValues.find((m) => m.name === block.motionName);
        if (!motion) {
          addConservativeRotation();
          continue;
        }
        if (motion.isHealing || /healing/i.test(motion.name)) continue;
        const blockKind = motion.dmgType ?? skill.kind;
        if (blockKind === 'forte' || skill.kind === 'tunebreak') {
          addConservativeRotation();
          keys.add(`dmgBonus:${skill.attribute}`);
          continue;
        }
        addScalingStats(motion.scaling ?? skill.scaling);
        addCommonDamageStats(skill.attribute, (block.tuneStrainStacks ?? 0) > 0);
        keys.add(`dmgBonus:${blockKind}`);
        if (isCoordinatedMotion(character.id, motion.name)) {
          keys.add('dmgBonus:coordinated');
        }
      }
    }
    for (const buff of spec.buffs) {
      for (const mod of buff.mods) keys.add(mod.stat);
    }
    return [...keys];
  }

  let coordinated = false;
  let attr = attribute;
  if (character !== undefined) {
    const skill = character.skills.find((s) => s.id === spec.skillId);
    if (skill !== undefined) {
      if (jiyanOutroLanceSpec(character.id, skill, spec.motionName) !== null) {
        addScalingStats('ATK');
        addCommonDamageStats('Aero');
        keys.add('dmgBonus:coordinated');
        return [...keys];
      }
      if (camellyaOutroTwiningSpec(character.id, skill, spec.motionName) !== null) {
        addScalingStats('ATK');
        addCommonDamageStats('Havoc');
        return [...keys];
      }
      if (xiangliyaoOutroChainRuleSpec(character.id, skill, spec.motionName) !== null) {
        addScalingStats('ATK');
        addCommonDamageStats('Electro');
        return [...keys];
      }
      if (hsinOutroSpec(character.id, skill, spec.motionName) !== null) {
        addScalingStats('ATK');
        addCommonDamageStats('Electro');
        return [...keys];
      }
      attr = skill.attribute;
      const motion = skill.motionValues.find((m) => m.name === spec.motionName);
      if (motion !== undefined && isCoordinatedMotion(character.id, motion.name)) {
        coordinated = true;
      }
    }
  }

  addScalingStats(scaling);
  keys.add('critRate');
  keys.add('critDmg');
  keys.add(`dmgBonus:${attr}`);
  if (kind === 'forte' || kind === 'tunebreak') {
    // Tune Break skills carry no bonus bucket — fall back to the same
    // conservative attribute-only set as unknown (`forte`) buckets.
    for (const bucket of FORTE_FALLBACK_BUCKETS) {
      keys.add(`dmgBonus:${bucket}`);
    }
  } else {
    keys.add(`dmgBonus:${kind}`);
  }
  if (coordinated) keys.add('dmgBonus:coordinated');
  keys.add('defIgnore');
  keys.add('defReduction');
  keys.add('resistancePenetration');
  keys.add('amplify');
  keys.add('specialBase');
  keys.add('specialBonus');
  return [...keys];
}

/**
 * Direction in which stat values help the objective: `+1` means higher is
 * better (the norm), `-1` means lower is better (`resistancePenetration` on
 * damage objectives, where RES shred is signed negative per doc §6), and `0`
 * means bidirectional (e.g. a stat helping damage downwards while constrained
 * upwards by `minStats`, requiring equality to dominate).
 */
export type StatPolarity = 1 | -1 | 0;

/** Default monotonicity polarity of `stat` under `objectiveKind` (default: damage). */
export function statPolarity(stat: StatKey, objectiveKind?: ObjectiveSpec['kind']): 1 | -1 {
  if (stat === 'resistancePenetration' && objectiveKind !== 'max-stat') return -1;
  return 1;
}

/** What one objective needs from the character to prune (see `pruneInputs`). */
export interface PruneInputs {
  requiredDef?: string;
  /** The resolved skill of an `expected-damage` objective; undefined for other kinds. */
  skill: CharacterSkill | undefined;
  relevantStats: StatKey[];
  /** Whether an echo definition carries a main-slot bonus for this character. */
  isMainCarrier: (echoDefId: string) => boolean;
  /** Per-stat direction (`+1` higher is better, `-1` lower is better, `0` requires equality). */
  polarityOf: (stat: StatKey) => StatPolarity;
}

/**
 * The one derivation of pruning inputs for (character, objective), shared
 * by the search (`prepare`) and the unused-Echo finder so they can never
 * disagree. Pruning follows the motion's own bonus bucket (DamageList.Type)
 * and scaling, not the parent skill's — with a skill-level fallback for
 * legacy specs whose motion no longer resolves. `minStatKeys` are always
 * relevant. Throws (via `resolveObjectiveSkill`) on an unknown skill id.
 */
export function pruneInputs(
  character: CharacterData,
  objective: ObjectiveSpec,
  minStatKeys: readonly StatKey[] = [],
): PruneInputs {
  const skill =
    objective.kind === 'expected-damage' ? resolveObjectiveSkill(character.skills, objective) : undefined;
  let motion: CharacterSkill['motionValues'][number] | undefined;
  if (objective.kind === 'expected-damage' && skill !== undefined) {
    const wantedMotion = objective.motionName;
    motion = skill.motionValues.find((m) => m.name === wantedMotion);
  }
  const relevantStats = relevantStatsForObjective(
    objective,
    character.attribute,
    motion?.dmgType ?? skill?.kind ?? 'basic',
    [...minStatKeys],
    motion?.scaling ?? skill?.scaling ?? 'ATK',
    character,
  );
  const hasMinResPen = minStatKeys.includes('resistancePenetration');
  const polarityOf = (stat: StatKey): StatPolarity => {
    if (objective.kind === 'max-stat') return 1;
    if (stat === 'resistancePenetration') return hasMinResPen ? 0 : -1;
    return 1;
  };
  const requiredDef = objective.kind === 'rotation-dpr' ? requiredEchoDef(objective.blocks) : undefined;
  return {
    requiredDef,
    skill,
    relevantStats,
    isMainCarrier: (echoDefId) => echoDefId === requiredDef || hasMainEchoBonus(character.id, echoDefId),
    polarityOf,
  };
}

export interface PruneResult {
  kept: OwnedEcho[];
  /** Ids dropped as dominated. */
  pruned: string[];
}

export interface PruneOptions {
  /** These owned copies may be mandatory, or count toward a change limit. */
  protectedIds?: ReadonlySet<string>;
  /** The request's cost budget; bounds how many same-cost echoes share a combo. */
  costBudget: number;
  /** Ranked results requested; each extra rank needs one extra dominator. */
  topN: number;
  /** Whether this echo definition carries a main-slot bonus for the character. */
  isMainCarrier?: (echoDefId: string) => boolean;
  /**
   * Per-stat monotonicity direction (`+1` higher is better, `-1` lower is
   * better, `0` requires equality). Defaults to `statPolarity(stat)` (so
   * `resistancePenetration` defaults to `-1`).
   */
  polarityOf?: (stat: StatKey) => StatPolarity;
}

/**
 * Most echoes of `cost` that one legal 5-echo combo can hold: the largest m
 * with m·cost + (5 − m)·cheapest ≤ budget, where `cheapest` is the lowest
 * cost in the pool (every combo needs 5 echoes, so the others cost at least
 * that). With costs {1, 3, 4}: budget 12 -> 4-cost 2, 3-cost 3, 1-cost 5;
 * budget 10 -> 4-cost 1, 3-cost 2, 1-cost 5. 0 when no legal combo holds it.
 */
export function maxSameCostInCombo(cost: number, costBudget: number, poolCosts: readonly number[]): number {
  if (poolCosts.length === 0) return 0;
  const cheapest = Math.min(...poolCosts);
  for (let m = 5; m >= 1; m -= 1) {
    if (m * cost + (5 - m) * cheapest <= costBudget) return m;
  }
  return 0;
}

/**
 * Drop dominated echoes without changing the top-N result.
 *
 * Soundness argument. Let k = `maxSameCostInCombo(cost)`. Echo I (def dI,
 * set s) is dropped only when it has at least k + topN − 1 *counted*
 * dominators among echoes already kept. Counted dominators are:
 *   (a) every kept dominator with def dI, and
 *   (b) one per distinct def d ≠ dI among kept dominators, but only when
 *       every pool echo of set s with def d has I's cost,
 * and, when dI carries a main-slot bonus, only (a).
 *
 * Swap step: take any combo C containing I and a counted dominator D not
 * in C, and let C' = C − I + D. Same cost, so the budget holds. Relevant
 * stats only go up. Set s's distinct-def count can't drop: either dD = dI,
 * or dD is new to C − I (set s) and replaces at most the lost dI; other
 * sets are untouched, so every piece threshold and lock still holds.
 * Main-slot carriers in C' include those of C: a carrier I is only ever
 * replaced by its own def, and bonuses are non-negative. So
 * score(C') ≥ score(C).
 *
 * Availability: an echo E in C − I blocks at most one counted dominator.
 * (a) members are blocked only by membership. A (b) slot for def d is
 * blocked by membership or by any set-s echo of def d in C − I. So E blocks
 * itself if counted, plus the (b) slot of its own def; when E is counted
 * those are the same slot (E has def dI and blocks no (b) slot, or E is
 * the (b) slot of its def). Only echoes of I's cost block anything: a
 * different-cost echo is never a dominator and never matches a (b) def,
 * because each such def appears in set s at I's cost only. C holds at most
 * k echoes of I's cost, I included. So at most k − 1 counted dominators
 * are blocked, and at least topN stay available.
 *
 * Top-N: counted dominators are already kept, so a combo with m dropped
 * echoes reaches a combo of kept echoes in m swaps, and the last swap
 * alone has ≥ topN available choices. Those choices are distinct kept
 * combos, each scoring ≥ the original. So every combo that pruning
 * removes is matched by topN kept combos that score at least as well,
 * and the i-th best score (i ≤ topN) is unchanged.
 *
 * Chains: echoes are decided in descending relevant-stat sum, so a
 * dominator is usually decided before what it dominates. Only kept
 * dominators count, so a pruned dominator is never relied on. Its own
 * dominators also dominate I (dominance is transitive) and count
 * directly. Float ties in the sum only make the rule more conservative.
 */
export function pruneDominated(
  echoes: OwnedEcho[],
  relevantStats: StatKey[],
  options: PruneOptions,
): PruneResult {
  const n = echoes.length;
  if (n === 0) return { kept: [], pruned: [] };

  const statIndex = new Map<StatKey, number>();
  const uniqueStats: StatKey[] = [];
  for (const stat of relevantStats) {
    if (!statIndex.has(stat)) {
      statIndex.set(stat, uniqueStats.length);
      uniqueStats.push(stat);
    }
  }
  const width = uniqueStats.length;
  if (width === 0) return { kept: [...echoes], pruned: [] };

  const polarityOf = options.polarityOf ?? statPolarity;
  const polarities = new Int8Array(width);
  for (let k = 0; k < width; k += 1) polarities[k] = polarityOf(uniqueStats[k]);

  const uniqueCosts = [...new Set(echoes.map((e) => e.cost))];
  const requiredByCost = new Map<number, number>();
  for (const cost of uniqueCosts) {
    requiredByCost.set(
      cost,
      Math.max(1, maxSameCostInCombo(cost, options.costBudget, uniqueCosts)) + options.topN - 1,
    );
  }

  // Bucket echo indices by (cost, sonataId) and track costs per (sonataId, echoDefId):
  // a (b) dominator's def must never appear at another cost in the same set.
  const costBySetDef = new Map<string, number>();
  const buckets = new Map<string, number[]>();
  const defIdMap = new Map<string, number>();
  const defIndex = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    const echo = echoes[i];
    const sdKey = setDefKey(echo.sonataId, echo.echoDefId);
    const seenCost = costBySetDef.get(sdKey);
    if (seenCost === undefined) costBySetDef.set(sdKey, echo.cost);
    else if (seenCost !== echo.cost) costBySetDef.set(sdKey, -1);

    let dIdx = defIdMap.get(echo.echoDefId);
    if (dIdx === undefined) {
      dIdx = defIdMap.size;
      defIdMap.set(echo.echoDefId, dIdx);
    }
    defIndex[i] = dIdx;

    const bKey = `${echo.cost}\u0000${echo.sonataId}`;
    let bucket = buckets.get(bKey);
    if (!bucket) {
      bucket = [];
      buckets.set(bKey, bucket);
    }
    bucket.push(i);
  }

  const pruned = new Uint8Array(n);
  let vecs: Float64Array | null = null;
  let sums: Float64Array | null = null;
  let onlyAtCost: Uint8Array | null = null;
  let defSeen: Int32Array | null = null;
  let stamp = 0;

  for (const bucket of buckets.values()) {
    const cost = echoes[bucket[0]].cost;
    const required = requiredByCost.get(cost)!;
    // An echo needs `required` other kept dominators in its own (cost, sonataId) bucket.
    if (bucket.length <= required) continue;

    if (vecs === null) {
      vecs = new Float64Array(n * width);
      sums = new Float64Array(n);
      onlyAtCost = new Uint8Array(n);
      defSeen = new Int32Array(defIdMap.size);
    }

    for (const idx of bucket) {
      const echo = echoes[idx];
      const base = idx * width;
      const mCol = statIndex.get(echo.mainStat.stat);
      if (mCol !== undefined) vecs[base + mCol] += echo.mainStat.value;
      if (echo.secondMainStat) {
        const sCol = statIndex.get(echo.secondMainStat.stat);
        if (sCol !== undefined) vecs[base + sCol] += echo.secondMainStat.value;
      }
      for (const sub of echo.substats) {
        const col = statIndex.get(sub.stat);
        if (col !== undefined) vecs[base + col] += sub.value;
      }
      let sum = 0;
      for (let k = 0; k < width; k += 1) {
        const p = polarities[k];
        if (p !== 0) sum += p * vecs[base + k];
      }
      sums![idx] = sum;
      onlyAtCost![idx] = costBySetDef.get(setDefKey(echo.sonataId, echo.echoDefId)) === cost ? 1 : 0;
    }

    bucket.sort((x, y) => sums![y] - sums![x] || x - y);

    const keptIndices: number[] = [];
    for (const idx of bucket) {
      if (keptIndices.length < required || options.protectedIds?.has(echoes[idx].id)) {
        keptIndices.push(idx);
        continue;
      }
      const incumbentDef = defIndex[idx];
      const carrier = options.isMainCarrier?.(echoes[idx].echoDefId) ?? false;
      const iBase = idx * width;
      let sameDef = 0;
      let otherDefs = 0;
      stamp += 1;
      for (let j = 0; j < keptIndices.length; j += 1) {
        const cIdx = keptIndices[j];
        const cDef = defIndex[cIdx];
        const isSame = cDef === incumbentDef;
        if (!isSame && (carrier || onlyAtCost![cIdx] === 0 || defSeen![cDef] === stamp)) continue;
        if (!dominatesSlice(vecs, cIdx * width, iBase, width, polarities)) continue;
        if (isSame) {
          sameDef += 1;
        } else {
          defSeen![cDef] = stamp;
          otherDefs += 1;
        }
        if (sameDef + otherDefs >= required) {
          pruned[idx] = 1;
          break;
        }
      }
      if (pruned[idx] === 0) keptIndices.push(idx);
    }
  }

  const kept: OwnedEcho[] = [];
  const prunedIds: string[] = [];
  for (let i = 0; i < n; i += 1) {
    if (pruned[i] === 1) prunedIds.push(echoes[i].id);
    else kept.push(echoes[i]);
  }
  return { kept, pruned: prunedIds };
}

function setDefKey(sonataId: string, echoDefId: string): string {
  return `${sonataId}\u0000${echoDefId}`;
}

/** True when `a` meets-or-beats `b` on every relevant stat (respecting polarity) and strictly beats it on one. */
function dominatesSlice(
  vecs: Float64Array,
  aBase: number,
  bBase: number,
  width: number,
  polarities: Int8Array,
): boolean {
  let strict = false;
  for (let k = 0; k < width; k += 1) {
    const p = polarities[k];
    const av = vecs[aBase + k];
    const bv = vecs[bBase + k];
    if (p === 0) {
      if (av !== bv) return false;
      continue;
    }
    const pa = p * av;
    const pb = p * bv;
    if (pa < pb) return false;
    if (pa > pb) strict = true;
  }
  return strict;
}
