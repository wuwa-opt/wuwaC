import { describe, expect, it } from 'vitest';
import { loadBundledSnapshot } from '../data/index.ts';
import type { OwnedEcho } from '../data/schema.ts';
import { standardMob } from '../domain/damage.ts';
import { calculateRotation, type RotationInput } from '../domain/rotation.ts';
import { planUpgrades, type PlanInput } from './upgrade.ts';

const snapshot = loadBundledSnapshot();
const character = snapshot.characters.find((c) => c.id === 'jiyan')!;
const weapon = snapshot.weapons.find((w) => w.id === 'verdant-summit')!;
const piece = (id: string): OwnedEcho => ({
  id, echoDefId: id, cost: 1, sonataId: 'sierra-gale', level: 25, rarity: 5,
  mainStat: { stat: 'hpPct', value: 0.228 }, secondMainStat: { stat: 'hp', value: 2280 },
  substats: [], equippedTo: null, origin: 'manual',
});
const picks = ['hooscamp', 'chirpuff', 'traffic-illuminator', 'dwarf-cassowary', 'fusion-warrior'].map(piece);
const rotation: RotationInput = {
  character, weapon, echoes: picks, sonataSets: snapshot.sonataSets, enemy: standardMob(90),
  roster: { characterId: character.id, level: 90, ascension: 6, resonanceChain: 0, forteLevels: {},
    weaponId: weapon.id, weaponLevel: 90, weaponRank: 1 },
  blocks: [{ id: 'b', skillId: '1001101', motionName: 'Stage 1 DMG', forteLevel: 10, activeBuffIds: [] }],
  buffs: [], globalBuffIds: [], crit: 'expected', rotationTime: 10,
};
const definition: PlanInput['definitions'][number] = {
  id: 'whiff-whaff', cost: 1, sonataIds: ['sierra-gale'], allowedMainStats: ['hpPct', 'atkPct'],
};
const dpr = (r: RotationInput) => calculateRotation({ ...r, mainEchoId: r.echoes[0].id }).dpr;

describe('upgrade and farming planner', () => {
  it('keeps existing rolls, tries every open line and matches the Calculator on an equipped piece', () => {
    const candidate: OwnedEcho = {
      ...picks[1], level: 20, mainStat: { stat: 'atkPct', value: 0.15 }, secondMainStat: { stat: 'hp', value: 2000 },
      substats: [{ stat: 'critRate', value: 0.063 }, { stat: 'critDmg', value: 0.126 },
        { stat: 'atk', value: 30 }, { stat: 'dmgBonus:basic', value: 0.071 }],
    };
    const context = { ...rotation, echoes: picks.map((e, i) => i === 1 ? candidate : e) };
    const saved = structuredClone(context);
    const plan = planUpgrades({ rotation: context, definitions: [], candidate });
    const max: OwnedEcho = { ...candidate, level: 25, mainStat: { stat: 'atkPct', value: 0.18 },
      secondMainStat: { stat: 'hp', value: 2280 } };
    const best = { ...max, substats: [...max.substats, { stat: 'atkPct' as const, value: 0.116 }] };
    expect(plan.baseline).toBe(dpr(context));
    expect(plan.upgrade).toEqual({
      slot: 1, asIs: plan.baseline,
      leveled: dpr({ ...context, echoes: picks.map((e, i) => i === 1 ? max : e) }),
      best: dpr({ ...context, echoes: picks.map((e, i) => i === 1 ? best : e) }),
      rolls: [{ stat: 'atkPct', value: 0.116 }],
    });
    expect(context).toEqual(saved);
  });

  it('finds a replacement, checks minimums on the final sheet and leaves the current five unchanged', () => {
    const candidate = { ...piece('whiff-whaff'), level: 0 };
    const request = { rotation, definitions: [definition], candidate, minimums: { energyRegen: 0.12 } };
    const plan = planUpgrades(request);
    expect(plan.upgrade!.rolls).toHaveLength(5);
    expect(plan.upgrade!.rolls).toContainEqual({ stat: 'energyRegen', value: 0.124 });
    expect(plan.upgrade!.best).toBeGreaterThan(plan.baseline);
    expect(plan.targets).toEqual([]);
    expect(candidate.substats).toEqual([]);
    expect(planUpgrades({ ...request, minimums: { energyRegen: 1 } }).issue).toMatch(/minimum/);
  });

  it('compares equal rolls at +25, groups equally scoring definitions, and respects the selected Sonata', () => {
    const current = { ...picks[0], level: 5, mainStat: { stat: 'hpPct' as const, value: 0.08 },
      substats: [{ stat: 'critRate' as const, value: 0.075 }] };
    const context = { ...rotation, echoes: [current, ...picks.slice(1)] };
    const definitions = [definition, { ...definition, id: 'aero-predator' }];
    const plan = planUpgrades({ rotation: context, definitions });
    const t = plan.targets.find((target) => target.slot === 0)!;
    expect(t.mainStat).toEqual({ stat: 'atkPct', value: 0.18 });
    expect(t.definitions).toEqual(['whiff-whaff', 'aero-predator']);
    const replacement = { ...piece('whiff-whaff'), substats: current.substats, mainStat: t.mainStat };
    expect(t.after).toBe(dpr({ ...context, echoes: [replacement, ...picks.slice(1)] }));
    expect(t.after).toBeGreaterThan(t.before);
    expect(planUpgrades({ rotation: context, definitions, farmSet: 'freezing-frost' }).targets).toEqual([]);
    expect(planUpgrades({ rotation, definitions: [{ ...definition, allowedMainStats: ['hpPct'] }] }).targets).toEqual([]);
  });

  it('never breaks slot 1 skill requirements or exceeds the cost cap', () => {
    const main = { ...piece('lorelei'), cost: 4 as const, mainStat: { stat: 'hpPct' as const, value: 0.33 },
      secondMainStat: { stat: 'atk' as const, value: 150 } };
    const context: RotationInput = {
      ...rotation, echoes: [main, { ...main, id: 'other' }, ...picks.slice(2)],
      blocks: [{ ...rotation.blocks[0], skillId: '', motionName: 'Lorelei', damageKind: 'echoSkill',
        echoDefId: 'lorelei', echoMotionValue: 1, echoAttribute: 'Havoc' }],
    };
    const candidate = { ...main, id: 'new', echoDefId: 'new-def' };
    const plan = planUpgrades({ rotation: context, candidate, definitions: [
      { ...definition, id: 'new-def', cost: 4, allowedMainStats: ['atkPct'] },
    ] });
    expect(plan.upgrade?.slot).toBe(1);
    expect(plan.targets.map((t) => t.slot)).toEqual([1]);
    expect(() => planUpgrades({ rotation: { ...context, echoes: picks }, definitions: [] })).toThrow(/slot 1/);
  });

  it('declines unknown projections and invalid baselines', () => {
    const candidate = { ...piece('low'), rarity: 4 };
    const r = { ...rotation, echoes: [candidate, ...picks.slice(1)] };
    const plan = planUpgrades({ rotation: r, candidate, definitions: [definition] });
    expect(plan.upgrade).toBeUndefined();
    expect(plan.skippedSlots).toEqual([0]);
    expect(() => planUpgrades({ rotation: { ...r, echoes: Array(5).fill(candidate) }, definitions: [] })).toThrow(/different/);
    expect(() => planUpgrades({ rotation: { ...r, blocks: [] }, definitions: [] })).toThrow(/action/);
    expect(() => planUpgrades({ rotation: { ...r, rotationTime: 0 }, definitions: [] })).toThrow(/rotation time/);
    expect(() => planUpgrades({ rotation: { ...r, echoes: picks.map((e) => ({ ...e, cost: 3 })) }, definitions: [] })).toThrow(/12 cost/);
  });
});
