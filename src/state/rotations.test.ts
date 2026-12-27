import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, expect, it } from 'vitest';
import { loadBundledSnapshot } from '../data/index.ts';
import { backupConflicts, createBackup, parseBackup, restoreBackup } from './backup.ts';
import { useCalculatorStore } from './calculator.ts';
import { db, hasUserData, WuwaDb } from './db.ts';
import { deleteRotation, loadRotation, saveRotation } from './rotations.ts';

const character = loadBundledSnapshot().characters.find((c) => c.id === 'jiyan')!;
const skill = character.skills.find((s) => s.kind === 'basic')!;
const block = {
  id: 'temporary', skillId: skill.id, motionName: skill.motionValues[0].name,
  forteLevel: 8, durationSeconds: 2, activeBuffIds: ['buff'],
};
const buffs = [{ id: 'buff', label: 'Bonus', source: 'custom', mods: [{ stat: 'atkPct' as const, value: 0.2 }], windowDurationSeconds: 3 }];

beforeEach(async () => {
  await db.rotations.clear();
  useCalculatorStore.setState({ characterId: character.id, blocks: [block], buffs, globalBuffIds: ['buff'], rotationTime: 17, crit: 'crit' });
});

it('upgrades existing v1 data in place with an empty rotations table', async () => {
  const name = 'wuwa-optimizer-migration-test';
  const old = new Dexie(name);
  old.version(1).stores({
    ownedEchoes: 'id, echoDefId, equippedTo', roster: 'characterId',
    builds: 'id, characterId', teams: 'id', gamedataCache: 'id',
  });
  const row = { id: 'team', name: 'Existing team', characterIds: ['a', 'b', 'c'] };
  await old.table('teams').add(row);
  old.close();
  const next = new WuwaDb(name);
  try {
    expect(await next.teams.get('team')).toEqual(row);
    expect(await next.rotations.count()).toBe(0);
    expect(next.verno).toBe(2);
  } finally {
    await next.delete();
  }
});

it('restores the timeline with fresh ids while leaving gear and enemy settings intact', async () => {
  const rotation = await saveRotation('  Burst  ');
  expect(rotation.name).toBe('Burst');
  expect(rotation.blocks[0]).not.toHaveProperty('id');
  expect(await hasUserData()).toBe(true);
  await expect(saveRotation('burst')).rejects.toThrow(/another name/);
  useCalculatorStore.setState({ blocks: [], buffs: [], globalBuffIds: [], crit: 'expected', rotationTime: 4,
    echoIds: ['a', null, null, null, null], enemyLevel: 35 });
  loadRotation(character, rotation);
  expect(useCalculatorStore.getState()).toMatchObject({
    blocks: [{ durationSeconds: 2, forteLevel: 8, activeBuffIds: ['buff'] }], crit: 'crit',
    rotationTime: 17, buffs, globalBuffIds: ['buff'], echoIds: ['a', null, null, null, null], enemyLevel: 35,
  });
  expect(useCalculatorStore.getState().blocks[0].id).not.toBe(block.id);
  await deleteRotation(rotation);
  expect(await db.rotations.count()).toBe(0);
});

it('rejects stale actions without replacing the draft', async () => {
  const r = await saveRotation('First');
  r.blocks[0].skillId = 'missing';
  expect(() => loadRotation(character, r)).toThrow(/unavailable action/);
  expect(useCalculatorStore.getState().blocks).toEqual([block]);
});

it('restores rotations through v2 backup conflicts and accepts v1 without them', async () => {
  const r = await saveRotation('First');
  const backup = parseBackup(JSON.parse(JSON.stringify(await createBackup())));
  expect(backup.tables.rotations).toEqual([r]);
  expect((await backupConflicts(backup)).rotations).toBe(1);
  await db.rotations.update(r.id, { name: 'Latest' });
  await expect(deleteRotation(r)).rejects.toThrow(/changed/);
  await restoreBackup(backup, 'keep-current');
  expect((await db.rotations.get(r.id))?.name).toBe('Latest');
  await restoreBackup(backup, 'merge');
  expect((await db.rotations.get(r.id))?.name).toBe('First');
  const tables = { ownedEchoes: [], roster: [], builds: [], teams: [] };
  expect(() => parseBackup({ ...backup, tables })).toThrow(/rotations/);
  expect(() => parseBackup({ ...backup, tables: { ...tables, rotations: [r, r] } })).toThrow(/Duplicate/);
  expect(() => parseBackup({ ...backup, tables: { ...tables, rotations: [{ ...r, buffs: [] }] } })).toThrow(/missing buff/);
  const old = parseBackup({ ...backup, version: 1, tables });
  await restoreBackup(old, 'merge');
  expect(await db.rotations.count()).toBe(1);
  await restoreBackup(old, 'replace');
  expect(await db.rotations.count()).toBe(0);
});
