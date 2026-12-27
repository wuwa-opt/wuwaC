import { describe, expect, it } from 'vitest';
import { loadBundledSnapshot } from '../data/index.ts';
import type { OwnedEcho } from '../data/schema.ts';
import { standardMob } from '../domain/damage.ts';
import { constraintProblem, orderedEchoIds, type EchoConstraints } from './echoConstraints.ts';
import {
  mergeShardResults, searchExhaustive, searchExhaustiveAsync, searchReference,
  type OptimizeRequest, type SearchData, type SonataLock,
} from './search.ts';

const snapshot = loadBundledSnapshot();
const data: SearchData = {
  character: snapshot.characters.find((c) => c.id === 'jiyan')!,
  weapon: snapshot.weapons.find((w) => w.id === 'verdant-summit')!,
  roster: { characterId: 'jiyan', weaponId: 'verdant-summit', level: 90, ascension: 6, resonanceChain: 0,
    forteLevels: {}, weaponLevel: 90, weaponRank: 1 },
  enemy: standardMob(90),
  sonataSets: [],
  echoes: Array.from({ length: 16 }, (_, i): OwnedEcho => ({
    id: String(i), echoDefId: i < 2 ? 'lorelei' : `def${i}`, sonataId: i < 11 ? 'a' : 'b',
    cost: i < 2 ? 4 : i < 4 ? 3 : 1, rarity: 5, level: 25, origin: 'manual', equippedTo: null,
    mainStat: { stat: 'atk', value: Math.floor(i / 2) }, substats: [],
  })),
};
const base: OptimizeRequest = {
  objective: { kind: 'max-stat', stat: 'atk' }, costBudget: 12, topN: 3, sonataLock: { mode: 'none' },
};
const currentIds = ['1', '4', '6', '11', '12'];

// Independent enumeration, filters and hand-summed synthetic flat ATK.
// Stable descending sort keeps inventory order on ties.
function bruteForce(input: EchoConstraints, lock: SonataLock, budget: number) {
  const rows: { echoIds: string[]; score: number }[] = [];
  const visit = (combo: OwnedEcho[], start: number): void => {
    if (combo.length < 5) {
      for (let i = start; i < data.echoes.length; i++) visit([...combo, data.echoes[i]], i + 1);
      return;
    }
    const echoIds = combo.map((e) => e.id);
    if (combo.reduce((sum, e) => sum + e.cost, 0) > budget) return;
    if (input.requiredIds?.some((id) => !echoIds.includes(id))) return;
    if (input.pinnedSlots?.some((id) => id !== null && !echoIds.includes(id))) return;
    if (input.excludedIds?.some((id) => echoIds.includes(id))) return;
    const cap = input.changeLimit;
    if (cap && echoIds.filter((id) => !cap.currentIds.includes(id)).length > cap.maxChanges) return;
    const distinct = (set: string) => new Set(combo.filter((e) => e.sonataId === set).map((e) => e.echoDefId)).size;
    if (lock.mode === 'five' && distinct(lock.setId) < 5) return;
    if (lock.mode === 'twoPlusTwo' && (distinct(lock.setIdA) < 2 || distinct(lock.setIdB) < 2)) return;
    rows.push({ echoIds: echoIds.sort(), score: combo.reduce((n, e) => n + e.mainStat.value, 0) });
  };
  visit([], 0);
  return rows.sort((a, b) => b.score - a.score).slice(0, base.topN);
}

describe('owned Echo constraints', () => {
  const cases: EchoConstraints[] = [
    { requiredIds: ['4'], excludedIds: ['15'] },
    { pinnedSlots: ['1', '6'], requiredIds: ['4'], excludedIds: ['13', '8'] },
    ...[0, 1, 2, 4].map((maxChanges) => ({ changeLimit: { currentIds, maxChanges } })),
    { pinnedSlots: [null, '2'], requiredIds: ['11'], changeLimit: { currentIds, maxChanges: 2 }, excludedIds: ['12'] },
  ];
  it.each<SonataLock>([
    { mode: 'none' }, { mode: 'five', setId: 'a' }, { mode: 'twoPlusTwo', setIdA: 'a', setIdB: 'b' },
  ])('matches independently filtered brute force, reference, and shards with $mode', (sonataLock) => {
    for (const echoConstraints of cases) {
      for (const costBudget of [10, 12] as const) {
        const request = { ...base, sonataLock, echoConstraints, costBudget };
        const expected = bruteForce(echoConstraints, sonataLock, costBudget);
        const exact = searchExhaustive(data, request);
        const reference = searchReference(data, { ...request, prune: false });
        expect(exact.builds.map(({ echoIds, score }) => ({ echoIds, score }))).toEqual(expected);
        expect(exact.builds).toEqual(reference.builds);
        const shards = [0, 1, 2].map((index) => searchExhaustive(data, request, undefined, { index, count: 3 }));
        const merged = mergeShardResults(data, base.topN, shards);
        expect(merged.builds).toEqual(exact.builds);
        expect(merged.evaluated).toBe(exact.total);
      }
    }
  });

  it('protects weak required copies from dominance and skips layouts that cannot retain enough current pieces', async () => {
    const pool = { ...data, echoes: data.echoes.map((e) => ({ ...e, cost: 1 as const, sonataId: 'a' })) };
    const request = { ...base, topN: 1, echoConstraints: { requiredIds: ['4'], changeLimit: { currentIds, maxChanges: 0 } } };
    const result = await searchExhaustiveAsync(pool, request);
    expect(result.prunedEchoes).not.toContain('4');
    expect(result.prunedEchoes.length).toBeGreaterThan(0);
    expect(result.total).toBe(1);
    expect(result.builds[0].echoIds).toEqual([...currentIds].sort());
  });

  it('reserves secondary slots before picking the right copy for an Echo skill', () => {
    const objective: OptimizeRequest['objective'] = {
      kind: 'rotation-dpr', crit: 'expected', buffs: [], globalBuffIds: [],
      blocks: [{ damageKind: 'echoSkill', echoDefId: 'lorelei', skillId: '', motionName: 'test', forteLevel: 1,
        activeBuffIds: [], echoMotionValue: 1, echoAttribute: 'Havoc' }],
    };
    const run = (pinnedSlots: (string | null)[]) => searchExhaustive(data, { ...base, objective, echoConstraints: { pinnedSlots } });
    expect(run(['4']).builds).toEqual([]);
    expect(run([null, '0', '1']).builds).toEqual([]);
    expect(run([null, '0']).builds[0].mainEchoId).toBe('1');
    expect(run(['1', '0']).builds[0].mainEchoId).toBe('1');
    expect(orderedEchoIds(['0', '1', '2', '3', '4'], '1', [null, null, '0', null, '3'])).toEqual(['1', '2', '0', '4', '3']);
  });

  it('reports only minimums proven impossible across all cost layouts and shards', () => {
    const req = { ...base, minStats: { energyRegen: 100, 'dmgBonus:Havoc': 0.1 } };
    const shards = [0, 1].map((index) => searchExhaustive(data, req, undefined, { index, count: 2 }));
    const merged = mergeShardResults(data, base.topN, shards);
    expect(merged.builds).toEqual([]);
    expect(merged.unreachableMinimums).toEqual({ energyRegen: 100 });
    expect(searchExhaustive(data, { ...base, minStats: { 'dmgBonus:Havoc': 0.1 } }).unreachableMinimums).toBeUndefined();
  });

  it('applies stat minimums only with a legal main', () => {
    const request = { ...base, minStats: { 'dmgBonus:Havoc': 0.1 } };
    expect(searchExhaustive(data, { ...request, echoConstraints: { pinnedSlots: ['4'] } }).builds).toEqual([]);
    expect(searchExhaustive(data, { ...request, echoConstraints: { pinnedSlots: ['1'] } }).builds[0].mainEchoId).toBe('1');
  });

  it('explains impossible pins, availability, distinct definitions and change limits', () => {
    const problem = (c: EchoConstraints) => constraintProblem(data.echoes, c, base.sonataLock, 12);
    expect(problem({ requiredIds: ['4'], excludedIds: ['4'] })).toMatch(/excluded/i);
    expect(problem({ requiredIds: ['missing'] })).toMatch(/unavailable/i);
    expect(problem({ pinnedSlots: ['4', '4'] })).toMatch(/just one/i);
    expect(problem({ requiredIds: ['0', '1', '2', '3'] })).toMatch(/12 cost/);
    expect(problem({ changeLimit: { currentIds, maxChanges: 1 }, excludedIds: ['1', '4'] })).toMatch(/change limit/i);
    expect(constraintProblem(data.echoes, { pinnedSlots: ['0', '1'] }, { mode: 'five', setId: 'a' }, 12)).toMatch(/distinct/i);
  });
});

it('bounds enumeration by the change limit even with pruning disabled on a large inventory', () => {
  const echoes = Array.from({ length: 240 }, (_, i) => ({
    ...data.echoes[5], id: String(i), echoDefId: String(i), mainStat: { stat: 'atk' as const, value: i },
  }));
  const result = searchExhaustive({ ...data, echoes }, {
    ...base, prune: false, echoConstraints: { changeLimit: { currentIds: ['0', '1', '2', '3', '4'], maxChanges: 1 } },
  });
  // The original set plus 5 choices of removed Echo times 235 replacements.
  expect(result.total).toBe(1 + 5 * 235);
  expect(result.evaluated).toBe(result.total);
  expect(result.builds[0].echoIds).toEqual(['1', '2', '239', '3', '4']);
});

it('keeps unchanged slots where possible when a winning main displaces one Echo', () => {
  const membership = ['a', 'b', 'c', 'd', 'e'];
  const current = ['d', 'e', 'b', 'c', 'a'];
  expect(orderedEchoIds(membership, undefined, [], current)).toEqual(current);
  expect(orderedEchoIds(membership, 'c', [null, 'e'], current)).toEqual(['c', 'e', 'b', 'd', 'a']);
});
