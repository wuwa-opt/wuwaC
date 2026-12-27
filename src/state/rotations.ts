import { liveQuery } from 'dexie';
import { savedRotationSchema, type CharacterData, type SavedRotation } from '../data/schema.ts';
import { characterResonanceModes } from '../domain/characterMods.ts';
import { isBlockStale } from '../domain/rotation.ts';
import { useCalculatorStore } from './calculator.ts';
import { db } from './db.ts';

export function watchRotations(characterId: string) {
  return liveQuery(() => db.rotations.where('characterId').equals(characterId).sortBy('name'));
}

export async function saveRotation(name: string): Promise<SavedRotation> {
  const { characterId, blocks, buffs, globalBuffIds, rotationTime, crit, resonanceMode } = useCalculatorStore.getState();
  // Parsing clones the timeline and strips temporary block ids.
  const parsed = savedRotationSchema.safeParse({
    id: crypto.randomUUID(), characterId, name, blocks, buffs, globalBuffIds, rotationTime, crit,
    resonanceMode: resonanceMode ?? undefined,
  });
  if (!parsed.success) throw new Error(`Cannot save rotation. ${parsed.error.issues[0].message}`);
  const rotation = parsed.data;
  await db.transaction('rw', db.rotations, async () => {
    const existing = await db.rotations.where('characterId').equals(characterId)
      .and((r) => r.name.toLowerCase() === rotation.name.toLowerCase()).first();
    if (existing) throw new Error('You already have a rotation with that name. Choose another name.');
    await db.rotations.add(rotation);
  });
  return rotation;
}

export function loadRotation(character: CharacterData, rotation: SavedRotation): void {
  if (character.id !== rotation.characterId || useCalculatorStore.getState().characterId !== character.id) {
    throw new Error('Select the character this rotation was saved for.');
  }
  const { blocks, buffs, globalBuffIds, rotationTime, crit, resonanceMode } = savedRotationSchema.parse(rotation);
  const actions = blocks.map((b) => ({ ...b, id: crypto.randomUUID() }));
  const stale = actions.find((b) => isBlockStale(character, b));
  if (stale) throw new Error(`This rotation uses an unavailable action (${stale.motionName || stale.skillId}). Your timeline was kept.`);
  const mode = characterResonanceModes(character.id).find((m) => m === resonanceMode);
  if (resonanceMode && !mode) throw new Error('This rotation uses an unavailable Resonance Mode.');
  useCalculatorStore.setState({ blocks: actions, buffs, globalBuffIds, rotationTime, crit, resonanceMode: mode ?? null });
}

export async function deleteRotation(rotation: SavedRotation): Promise<void> {
  await db.transaction('rw', db.rotations, async () => {
    const row = await db.rotations.get(rotation.id);
    if (JSON.stringify(row) !== JSON.stringify(rotation)) throw new Error('This rotation changed. Check it before deleting.');
    await db.rotations.delete(rotation.id);
  });
}
