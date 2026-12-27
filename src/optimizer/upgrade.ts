import type { EchoDefData, OwnedEcho, StatKey } from '../data/schema.ts';
import { atMaxLevel, bestTierRolls, type Roll } from '../domain/echoUpgrade.ts';
import { prepareObjective } from '../domain/objectives.ts';
import { buffOnlyProblem, requiredEchoDef, type RotationInput } from '../domain/rotation.ts';
import { computeStats } from '../domain/stats.ts';
import type { MinStats } from './minStats.ts';

export interface PlanInput {
  rotation: RotationInput;
  /** Only drop metadata is needed by the worker. */
  definitions: Pick<EchoDefData, 'id' | 'cost' | 'allowedMainStats' | 'sonataIds'>[];
  candidate?: OwnedEcho;
  farmSet?: string;
  minimums?: MinStats;
}

export interface Upgrade {
  slot: number;
  asIs: number;
  leveled: number;
  best: number;
  rolls: Roll[];
}

export interface Target {
  slot: number;
  cost: OwnedEcho['cost'];
  sonataId: string;
  mainStat: Roll;
  /** All equally scoring definitions for this target. */
  definitions: string[];
  before: number;
  after: number;
}

export interface Plan {
  baseline: number;
  upgrade?: Upgrade;
  issue?: string;
  targets: Target[];
  skippedSlots: number[];
}

export type PlanResponse = { plan: Plan } | { error: string };

/** Single-slot counterfactuals only. Nothing here can enter an inventory or saved build. */
export function planUpgrades({ rotation, definitions, candidate, minimums, farmSet }: PlanInput): Plan {
  const { character, roster, echoes, blocks, buffs, globalBuffIds, crit, enemy, resonanceMode } = rotation;
  if (echoes.length !== 5 || new Set(echoes.map((e) => e.id)).size !== 5) throw new Error('Pick five different Echoes first.');
  const cost = echoes.reduce((sum, e) => sum + e.cost, 0);
  if (cost > 12) throw new Error('Keep the current loadout within 12 cost.');
  if (!blocks.length) throw new Error('Add an action to the rotation first.');
  if (!Number.isFinite(rotation.rotationTime) || rotation.rotationTime <= 0) throw new Error('Enter a positive rotation time.');
  const problem = buffOnlyProblem(character, blocks);
  if (problem) throw new Error(problem);
  const required = requiredEchoDef(blocks);
  if (required && required !== echoes[0].echoDefId) throw new Error(`Equip ${required} in slot 1 for this rotation.`);

  const stats = (pieces: OwnedEcho[]) => computeStats({
    character, roster, weapon: rotation.weapon, sonataSets: rotation.sonataSets, echoes: pieces, mainEcho: pieces[0],
  });
  const initial = stats(echoes);
  const score = prepareObjective({ kind: 'rotation-dpr', blocks, buffs, globalBuffIds, crit }, {
    skills: character.skills, characterId: character.id, attribute: character.attribute, resonanceChain: roster.resonanceChain,
    attackerLevel: roster.level, enemy, resonanceMode, baseAtk: initial.baseAtk, baseHp: initial.baseHp, baseDef: initial.baseDef,
  });
  const plan: Plan = { baseline: score(initial.sheet), targets: [], skippedSlots: [] };
  const limits = Object.entries(minimums ?? {}) as [StatKey, number][];
  const trial = (slot: number, piece: OwnedEcho, enforce = true): number | null => {
    const loadout = echoes.slice();
    loadout[slot] = piece;
    const { sheet } = stats(loadout);
    if (enforce && limits.some(([stat, min]) => sheet[stat] < min)) return null;
    return score(sheet);
  };
  const fits = (slot: number, nextCost: number, def: string) =>
    cost - echoes[slot].cost + nextCost <= 12 && (slot !== 0 || !required || required === def);

  if (candidate) {
    const max = atMaxLevel(candidate);
    const index = echoes.findIndex((e) => e.id === candidate.id);
    const slots = echoes.map((_, slot) => slot).filter((i) =>
      (index === -1 || i === index) && fits(i, candidate.cost, candidate.echoDefId));
    if (!max) plan.issue = 'Check the main stats. Only documented 5★ values can be projected.';
    else if (!slots.length) plan.issue = 'No slot fits this Echo within 12 cost while keeping the required main Echo.';
    else {
      for (const added of bestTierRolls(candidate)) {
        const projected = { ...max, substats: [...max.substats, ...added] };
        for (const slot of slots) {
          const best = trial(slot, projected);
          if (best === null || (plan.upgrade && best <= plan.upgrade.best)) continue;
          plan.upgrade = { slot, best, rolls: added, asIs: trial(slot, candidate, false)!, leveled: trial(slot, max, false)! };
        }
      }
      if (!plan.upgrade) plan.issue = 'No projected swap meets all minimum stats. Try relaxing a minimum.';
    }
  }

  // Isolate the value of the drop itself. Both pieces use the same recorded
  // substat lines, and the same +25 primary/secondary reference tables.
  for (const [slot, current] of echoes.entries()) {
    const base = atMaxLevel(current);
    if (!base) {
      plan.skippedSlots.push(slot);
      continue;
    }
    const before = trial(slot, base, false)!;
    let best: Target | undefined;
    for (const def of definitions) {
      if (!fits(slot, def.cost, def.id)) continue;
      for (const sonataId of def.sonataIds) {
        if (farmSet && sonataId !== farmSet) continue;
        for (const stat of def.allowedMainStats) {
          const drop = atMaxLevel({
            ...base, cost: def.cost, echoDefId: def.id, sonataId, mainStat: { stat, value: 0 }, secondMainStat: undefined,
          });
          if (!drop) continue;
          const after = trial(slot, drop);
          if (after === null || after <= before + Math.abs(before) * 1e-10) continue;
          if (!best || after > best.after) {
            best = { slot, cost: def.cost, sonataId, mainStat: drop.mainStat, definitions: [def.id], before, after };
          } else if (after === best.after && sonataId === best.sonataId && def.cost === best.cost && stat === best.mainStat.stat) {
            best.definitions.push(def.id);
          }
        }
      }
    }
    // A short, diverse list: the best single replacement per slot.
    if (best) plan.targets.push(best);
  }
  plan.targets.sort((a, b) => (b.after - b.before) - (a.after - a.before));
  return plan;
}
