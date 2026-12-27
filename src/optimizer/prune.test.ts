import { describe, expect, it } from 'vitest';
import { loadBundledSnapshot } from '../data/index.ts';
import { JIYAN_ROTATION_PRESETS } from '../data/rotationPreset-jiyan.ts';
import { presetToBlocks } from '../data/rotationPresets.ts';
import type { ObjectiveSpec, OwnedEcho, StatKey } from '../data/schema.ts';
import { maxSameCostInCombo, pruneDominated, pruneInputs, relevantStatsForObjective, statPolarity } from './prune.ts';

function mkEcho(
  id: string,
  cost: 1 | 3 | 4,
  stats: Partial<Record<StatKey, number>>,
  sonataId = 'sierra-gale',
): OwnedEcho {
  const entries = Object.entries(stats);
  return {
    id,
    label: id,
    echoDefId: `${id}-def`,
    sonataId,
    cost,
    level: 25,
    rarity: 5,
    mainStat: { stat: 'atk', value: 0 },
    substats: entries.map(([stat, value]) => ({ stat: stat as StatKey, value: value as number })),
    equippedTo: null,
    origin: 'manual',
  };
}

/** Zero-stat 1-costs: tie with each other (never pruned) and make the pool's cheapest cost 1. */
const fillers = (n: number): OwnedEcho[] =>
  Array.from({ length: n }, (_, i) => mkEcho(`filler${i}`, 1, {}));

const budget12 = { costBudget: 12, topN: 1 } as const;
const budget10 = { costBudget: 10, topN: 1 } as const;

function withDef(echo: OwnedEcho, echoDefId: string): OwnedEcho {
  return { ...echo, echoDefId };
}

describe('maxSameCostInCombo', () => {
  it('derives the per-cost cap from the budget (costs 1/3/4)', () => {
    // m·cost + (5 − m)·1 ≤ budget, largest m ≤ 5.
    // Budget 12: 4-cost 2 (8+3=11; 3 would be 12+2=14), 3-cost 3 (9+2=11), 1-cost 5.
    // Budget 10: 4-cost 1 (4+4=8; 2 would be 8+3=11), 3-cost 2 (6+3=9; 3 would be 11), 1-cost 5.
    const costs = [1, 3, 4];
    expect([4, 3, 1].map((c) => maxSameCostInCombo(c, 12, costs))).toEqual([2, 3, 5]);
    expect([4, 3, 1].map((c) => maxSameCostInCombo(c, 10, costs))).toEqual([1, 2, 5]);
  });

  it('is 0 when no legal combo can hold that cost', () => {
    // Without 1-costs, five 3-costs need 15 > 12.
    expect(maxSameCostInCombo(3, 12, [3, 4])).toBe(0);
    expect(maxSameCostInCombo(3, 12, [])).toBe(0);
  });
});

describe('pruneDominated', () => {
  it('drops a strictly-dominated echo when one dominator suffices (4-cost, budget 10, top-1)', () => {
    const strong = mkEcho('strong', 4, { atk: 100, critRate: 0.05 });
    const weak = mkEcho('weak', 4, { atk: 50 });
    const result = pruneDominated([strong, weak, ...fillers(4)], ['atk', 'critRate'], budget10);
    expect(result.pruned).toEqual(['weak']);
    expect(result.kept.map((e) => e.id)).not.toContain('weak');
  });

  it('keeps an echo whose single dominator can share its combo (two 4-costs fit budget 12)', () => {
    const strong = mkEcho('strong', 4, { atk: 100 });
    const weak = mkEcho('weak', 4, { atk: 50 });
    expect(pruneDominated([strong, weak, ...fillers(3)], ['atk'], budget12).pruned).toEqual([]);
  });

  it('needs k dominators: three for a 3-cost at budget 12', () => {
    const weak = mkEcho('weak', 3, { atk: 10 });
    const doms = [mkEcho('d1', 3, { atk: 40 }), mkEcho('d2', 3, { atk: 30 }), mkEcho('d3', 3, { atk: 20 })];
    // Two dominators: weak survives (d1, d2 can both sit beside it in 3-3-3-1-1).
    expect(pruneDominated([weak, doms[0], doms[1], ...fillers(2)], ['atk'], budget12).pruned).toEqual([]);
    // Three: d2 has 1 dominator, d3 has 2, so only weak (3) goes.
    expect(pruneDominated([weak, ...doms, ...fillers(2)], ['atk'], budget12).pruned).toEqual(['weak']);
  });

  it('needs topN − 1 extra dominators for a top-N search', () => {
    const weak = mkEcho('weak', 4, { atk: 10 });
    const d1 = mkEcho('d1', 4, { atk: 30 });
    const d2 = mkEcho('d2', 4, { atk: 20 });
    const pool = [weak, d1, d2, ...fillers(4)];
    // Budget 10, top-2: k = 1, required 2. d2 has one dominator (kept), weak has two.
    expect(pruneDominated(pool, ['atk'], { costBudget: 10, topN: 2 }).pruned).toEqual(['weak']);
    // Top-3: required 3 — nothing goes.
    expect(pruneDominated(pool, ['atk'], { costBudget: 10, topN: 3 }).pruned).toEqual([]);
  });

  it('ignores stats outside the relevant set', () => {
    const strong = mkEcho('strong', 4, { atk: 100 });
    const bulky = mkEcho('bulky', 4, { atk: 50, hp: 9999 });
    const result = pruneDominated([strong, bulky, ...fillers(4)], ['atk'], budget10);
    expect(result.pruned).toEqual(['bulky']);
  });

  it('never compares across cost tiers', () => {
    const big = mkEcho('big', 4, { atk: 500 });
    const small = mkEcho('small', 1, { atk: 50 });
    const result = pruneDominated([big, small], ['atk'], budget10);
    expect(result.kept.map((e) => e.id).sort()).toEqual(['big', 'small']);
    expect(result.pruned).toEqual([]);
  });

  it('never compares across sonata sets (set bonuses are composition-dependent)', () => {
    const strong = mkEcho('strong', 4, { atk: 100 }, 'void-thunder');
    const weak = mkEcho('weak', 4, { atk: 50 }, 'sierra-gale');
    const result = pruneDominated([strong, weak, ...fillers(4)], ['atk'], budget10);
    expect(result.pruned).toEqual([]);
  });

  it('keeps ties (no strict improvement anywhere)', () => {
    const a = mkEcho('a', 4, { atk: 100 });
    const b = mkEcho('b', 4, { atk: 100 });
    const result = pruneDominated([a, b, ...fillers(4)], ['atk'], budget10);
    expect(result.pruned).toEqual([]);
  });

  it('counts dominators sharing a foreign def once (one echo of that def blocks them all)', () => {
    // Budget 12, 3-cost: required 3. x1/x2 share def X, y has def Y.
    const weak = withDef(mkEcho('weak', 3, { atk: 10 }), 'Z');
    const x1 = withDef(mkEcho('x1', 3, { atk: 40 }), 'X');
    const x2 = withDef(mkEcho('x2', 3, { atk: 30 }), 'X');
    const y = withDef(mkEcho('y', 3, { atk: 20 }), 'Y');
    // Counted for weak: X once + Y = 2 < 3. (x2 and y have fewer dominators still.)
    expect(pruneDominated([weak, x1, x2, y, ...fillers(2)], ['atk'], budget12).pruned).toEqual([]);
    // Same pool but weak has def X: x1, x2 count individually (same def) + Y = 3.
    const weakX = withDef(weak, 'X');
    expect(pruneDominated([weakX, x1, x2, y, ...fillers(2)], ['atk'], budget12).pruned).toEqual(['weak']);
  });

  it("ignores a foreign-def dominator whose def also appears at another cost in the set", () => {
    // Budget 10, 4-cost: required 1. strong's def S also exists as a 1-cost
    // in the same set, which could sit beside weak and block the swap's set count.
    const weak = withDef(mkEcho('weak', 4, { atk: 10 }), 'W');
    const strong = withDef(mkEcho('strong', 4, { atk: 50 }), 'S');
    const sOne = withDef(mkEcho('s-one', 1, {}), 'S');
    expect(pruneDominated([weak, strong, sOne, ...fillers(3)], ['atk'], budget10).pruned).toEqual([]);
    // In another set the 1-cost S doesn't affect this set's count: prune is fine.
    const sOneElsewhere = { ...sOne, sonataId: 'void-thunder' };
    expect(
      pruneDominated([weak, strong, sOneElsewhere, ...fillers(3)], ['atk'], budget10).pruned,
    ).toEqual(['weak']);
  });

  it('never drops a main-slot carrier for a dominator of another def', () => {
    const carrier = withDef(mkEcho('carrier', 4, { atk: 10 }), 'kerasaur');
    const strong = withDef(mkEcho('strong', 4, { atk: 50 }), 'plain');
    const isMainCarrier = (def: string): boolean => def === 'kerasaur';
    const pool = [carrier, strong, ...fillers(4)];
    expect(pruneDominated(pool, ['atk'], { ...budget10, isMainCarrier }).pruned).toEqual([]);
    // A same-def dominator keeps the carrier bonus available, so it counts.
    const strongCarrier = withDef(strong, 'kerasaur');
    expect(
      pruneDominated([carrier, strongCarrier, ...fillers(4)], ['atk'], { ...budget10, isMainCarrier }).pruned,
    ).toEqual(['carrier']);
  });

  it('decides chains in dominance order, whatever the input order', () => {
    // Budget 10, 4-cost, top-1: required 1. a > b > c on ATK, defs X/Y/Y.
    const a = withDef(mkEcho('a', 4, { atk: 300 }), 'X');
    const b = withDef(mkEcho('b', 4, { atk: 200 }), 'Y');
    const c = withDef(mkEcho('c', 4, { atk: 100 }), 'Y');
    // Plain: a is decided first and counts for both b and c.
    const plain = pruneDominated([c, b, a, ...fillers(4)], ['atk'], budget10);
    expect(plain.pruned).toEqual(['c', 'b']);
    // Y carries a main-slot bonus: b keeps it (a's def differs), and c is
    // covered by b, a kept same-def dominator.
    const isMainCarrier = (def: string): boolean => def === 'Y';
    const carrier = pruneDominated([c, b, a, ...fillers(4)], ['atk'], { ...budget10, isMainCarrier });
    expect(carrier.pruned).toEqual(['c']);
    expect(carrier.kept.map((e) => e.id)).toEqual(expect.arrayContaining(['a', 'b']));
  });

  it('treats resistancePenetration as lower-is-better (signed RES shred) by default', () => {
    expect(statPolarity('resistancePenetration')).toBe(-1);
    expect(statPolarity('resistancePenetration', 'expected-damage')).toBe(-1);
    expect(statPolarity('resistancePenetration', 'rotation-dpr')).toBe(-1);
    expect(statPolarity('resistancePenetration', 'max-stat')).toBe(1);
    expect(statPolarity('atk')).toBe(1);

    // Budget 10, 4-cost, top-1: required 1 dominator.
    // shred10 (-10% RES shred) strictly beats shred5 (-5%) and plain (0).
    const shred10 = mkEcho('shred10', 4, { atk: 100, resistancePenetration: -0.1 });
    const shred5 = mkEcho('shred5', 4, { atk: 100, resistancePenetration: -0.05 });
    const plain = mkEcho('plain', 4, { atk: 100 });
    const res = pruneDominated([plain, shred5, shred10, ...fillers(4)], ['atk', 'resistancePenetration'], budget10);
    expect(res.pruned.sort()).toEqual(['plain', 'shred5']);
    expect(res.kept.map((e) => e.id)).toContain('shred10');

    // A high-ATK echo without shred must NOT drop a lower-ATK echo that carries shred.
    const highAtk = mkEcho('highAtk', 4, { atk: 500 });
    const lowAtkShred = mkEcho('lowAtkShred', 4, { atk: 50, resistancePenetration: -0.1 });
    expect(
      pruneDominated([highAtk, lowAtkShred, ...fillers(4)], ['atk', 'resistancePenetration'], budget10).pruned,
    ).toEqual([]);

    // Under max-stat polarity (+1), higher resistancePenetration wins instead.
    expect(
      pruneDominated([plain, shred10, ...fillers(4)], ['resistancePenetration'], { ...budget10, polarityOf: () => 1 }).pruned,
    ).toEqual(['shred10']);

    // Bidirectional polarity (0) requires equality to dominate on that stat.
    expect(
      pruneDominated([plain, shred10, ...fillers(4)], ['atk', 'resistancePenetration'], {
        ...budget10,
        polarityOf: (s) => (s === 'resistancePenetration' ? 0 : 1),
      }).pruned,
    ).toEqual([]);
  });
});

describe('relevantStatsForObjective', () => {
  it('returns the single stat for max-stat plus extras', () => {
    expect(relevantStatsForObjective({ kind: 'max-stat', stat: 'atk' }, 'Aero', 'skill', ['hp'])).toEqual(
      expect.arrayContaining(['atk', 'hp']),
    );
  });

  it('covers the damage inputs for expected-damage', () => {
    const keys = relevantStatsForObjective(
      { kind: 'expected-damage', skillId: 's', motionName: 'm', forteLevel: 1, crit: 'expected' },
      'Aero',
      'skill',
      [],
    );
    expect(keys).toEqual(
      expect.arrayContaining(['atk', 'atkPct', 'critRate', 'critDmg', 'dmgBonus:Aero', 'dmgBonus:skill']),
    );
    expect(keys).not.toContain('dmgBonus:Electro');
  });

  it('includes every action bucket for unverified forte mapping', () => {
    const keys = relevantStatsForObjective(
      { kind: 'expected-damage', skillId: 's', motionName: 'm', forteLevel: 1, crit: 'expected' },
      'Aero',
      'forte',
      [],
    );
    for (const bucket of ['dmgBonus:basic', 'dmgBonus:heavy', 'dmgBonus:skill', 'dmgBonus:liberation', 'dmgBonus:intro']) {
      expect(keys).toContain(bucket);
    }
  });

  it('covers every bucket plus buff-modded stats for rotation-dpr', () => {
    const keys = relevantStatsForObjective(
      {
        kind: 'rotation-dpr',
        blocks: [{ skillId: 's', motionName: 'm', forteLevel: 1, activeBuffIds: [] }],
        buffs: [{ id: 'b', label: 'B', source: 't', mods: [{ stat: 'energyRegen', value: 0.1 }] }],
        globalBuffIds: [],
        crit: 'expected',
      },
      'Aero',
      'basic',
      [],
    );
    for (const bucket of ['dmgBonus:Aero', 'dmgBonus:basic', 'dmgBonus:heavy', 'dmgBonus:skill', 'dmgBonus:liberation', 'dmgBonus:intro', 'dmgBonus:outro', 'dmgBonus:echo']) {
      expect(keys).toContain(bucket);
    }
    expect(keys).toEqual(expect.arrayContaining(['atk', 'critRate', 'amplify', 'energyRegen']));
    expect(keys).not.toContain('dmgBonus:Electro');
  });

  it('uses HP/DEF stat families for HP/DEF-scaling skills (Cartethyia/Taoqi)', () => {
    const spec = { kind: 'expected-damage', skillId: 's', motionName: 'm', forteLevel: 1, crit: 'expected' } as const;
    const hpKeys = relevantStatsForObjective(spec, 'Aero', 'basic', [], 'HP');
    expect(hpKeys).toEqual(expect.arrayContaining(['hp', 'hpPct']));
    expect(hpKeys).not.toContain('atk');
    expect(hpKeys).not.toContain('atkPct');
    const defKeys = relevantStatsForObjective(spec, 'Havoc', 'skill', [], 'DEF');
    expect(defKeys).toEqual(expect.arrayContaining(['def', 'defPct']));
    expect(defKeys).not.toContain('atk');
  });

  it('follows the motion bucket, not the parent skill kind (Luuk liberation -> basic)', () => {
    const spec = { kind: 'expected-damage', skillId: 's', motionName: 'm', forteLevel: 1, crit: 'expected' } as const;
    const keys = relevantStatsForObjective(spec, 'Spectro', 'basic', [], 'ATK');
    expect(keys).toContain('dmgBonus:basic');
    expect(keys).not.toContain('dmgBonus:liberation');
  });

  describe('block-aware rotation-dpr resolution via pruneInputs', () => {
    const snapshot = loadBundledSnapshot();
    const charById = (id: string) => snapshot.characters.find((c) => c.id === id)!;

    it('resolves Jiyan rotation preset to ATK + Aero + intro/heavy/skill/coordinated only', () => {
      const jiyan = charById('jiyan');
      const spec: ObjectiveSpec = {
        kind: 'rotation-dpr',
        blocks: presetToBlocks(JIYAN_ROTATION_PRESETS[0]),
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      };
      const keys = pruneInputs(jiyan, spec).relevantStats;
      expect(keys).toEqual(
        expect.arrayContaining([
          'atk',
          'atkPct',
          'critRate',
          'critDmg',
          'dmgBonus:Aero',
          'dmgBonus:intro',
          'dmgBonus:heavy',
          'dmgBonus:skill',
          'dmgBonus:coordinated',
          'defIgnore',
          'defReduction',
          'resistancePenetration',
          'amplify',
        ]),
      );
      for (const excluded of [
        'hp',
        'hpPct',
        'def',
        'defPct',
        'dmgBonus:basic',
        'dmgBonus:liberation',
        'dmgBonus:outro',
        'dmgBonus:echo',
        'negativeStatusAmplify',
        'tuneBreakBoost',
      ]) {
        expect(keys).not.toContain(excluded);
      }
    });

    it('narrows negativeStatus, tuneBreak, echoSkill, and tuneRupture blocks to their actual stats', () => {
      const jiyan = charById('jiyan');
      const aemeath = charById('aemeath');

      const nsKeys = pruneInputs(jiyan, {
        kind: 'rotation-dpr',
        blocks: [{ skillId: '', motionName: '', forteLevel: 1, activeBuffIds: [], damageKind: 'negativeStatus', statusType: 'aeroErosion', statusStacks: 3 }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect([...nsKeys].sort()).toEqual(['defIgnore', 'defReduction', 'negativeStatusAmplify', 'resistancePenetration']);

      const tbKeys = pruneInputs(jiyan, {
        kind: 'rotation-dpr',
        blocks: [{ skillId: '', motionName: '', forteLevel: 1, activeBuffIds: [], damageKind: 'tuneBreak', tuneBreakMultiplier: 1.5 }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect([...tbKeys].sort()).toEqual(['resistancePenetration', 'tuneBreakBoost']);

      const echoKeys = pruneInputs(jiyan, {
        kind: 'rotation-dpr',
        blocks: [{
          skillId: '',
          motionName: 'Lorelei',
          forteLevel: 1,
          activeBuffIds: [],
          damageKind: 'echoSkill',
          echoDefId: 'lorelei',
          echoMotionValue: 4.05,
          echoAttribute: 'Havoc',
          echoScaling: 'HP',
          tuneStrainStacks: 2,
        }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect(echoKeys).toEqual(expect.arrayContaining(['hp', 'hpPct', 'dmgBonus:Havoc', 'dmgBonus:echo', 'tuneBreakBoost', 'critRate']));
      expect(echoKeys).not.toContain('atk');
      expect(echoKeys).not.toContain('dmgBonus:Aero');

      const trSkill = aemeath.skills.find((s) => s.motionValues.some((m) => m.name === 'Tune Rupture Response - Starburst DMG'))!;
      const trKeys = pruneInputs(aemeath, {
        kind: 'rotation-dpr',
        blocks: [{ skillId: trSkill.id, motionName: 'Tune Rupture Response - Starburst DMG', forteLevel: 10, activeBuffIds: [], damageKind: 'tuneRupture', tuneResponseStacks: 3 }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect(trKeys).toEqual(expect.arrayContaining(['atk', 'atkPct', `dmgBonus:${trSkill.attribute}`, 'defIgnore', 'defReduction', 'resistancePenetration']));
      expect(trKeys).not.toContain('critRate');
      expect(trKeys).not.toContain('dmgBonus:basic');
    });

    it('handles prose-outro skills, buff-carrier outros, and coordinated motions', () => {
      const camellya = charById('camellya');
      const camOutro = camellya.skills.find((s) => s.kind === 'outro')!;
      const camKeys = pruneInputs(camellya, {
        kind: 'rotation-dpr',
        blocks: [{ skillId: camOutro.id, motionName: '', forteLevel: 10, activeBuffIds: [] }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect(camKeys).toEqual(expect.arrayContaining(['atk', 'atkPct', 'dmgBonus:Havoc', 'critRate']));
      expect(camKeys).not.toContain('dmgBonus:coordinated');
      expect(camKeys).not.toContain('hp');

      // Yangyang's outro is a pure buff carrier (0 damage) -> adds no stats.
      const yangyang = charById('yangyang');
      const yyOutro = yangyang.skills.find((s) => s.kind === 'outro')!;
      const yyKeys = pruneInputs(yangyang, {
        kind: 'rotation-dpr',
        blocks: [{ skillId: yyOutro.id, motionName: '', forteLevel: 10, activeBuffIds: [] }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect(yyKeys).toEqual([]);

      // Zhezhi's Inklit Spirit DMG is a coordinated motion (both expected-damage and rotation-dpr).
      const zhezhi = charById('zhezhi');
      const zzLib = zhezhi.skills.find((s) => s.motionValues.some((m) => m.name === 'Inklit Spirit DMG'))!;
      const zzRotKeys = pruneInputs(zhezhi, {
        kind: 'rotation-dpr',
        blocks: [{ skillId: zzLib.id, motionName: 'Inklit Spirit DMG', forteLevel: 10, activeBuffIds: [] }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect(zzRotKeys).toContain('dmgBonus:coordinated');
      const zzExpKeys = pruneInputs(zhezhi, {
        kind: 'expected-damage',
        skillId: zzLib.id,
        motionName: 'Inklit Spirit DMG',
        forteLevel: 10,
        crit: 'expected',
      }).relevantStats;
      expect(zzExpKeys).toContain('dmgBonus:coordinated');
    });

    it('falls back to conservative union when a block uses forte/tunebreak or fails to resolve', () => {
      const lynae = charById('lynae');
      const tbSkill = lynae.skills.find((s) => s.kind === 'tunebreak')!;
      const tbMotion = tbSkill.motionValues[0];
      const forteKeys = pruneInputs(lynae, {
        kind: 'rotation-dpr',
        blocks: [{ skillId: tbSkill.id, motionName: tbMotion.name, forteLevel: 10, activeBuffIds: [] }],
        buffs: [],
        globalBuffIds: [],
        crit: 'expected',
      }).relevantStats;
      expect(forteKeys).toEqual(expect.arrayContaining(['hp', 'def', 'dmgBonus:basic', 'dmgBonus:echo', 'dmgBonus:coordinated']));
    });
  });
});
