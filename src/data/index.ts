import bundledSnapshotJson from './generated/snapshot.json?raw';
import type { CharacterData, EchoDefData, Snapshot, SonataSetData, WeaponData } from './schema.ts';

/**
 * Data layer entry point.
 *
 * Sync bundled access: serves the bundled snapshot shipped with the app.
 * Kept intact for tests, write-path validation, and sync contexts (the
 * UI's async entry point is `loadActiveSnapshot()` in `./activeSnapshot.ts`,
 * which implements the full fallback order — IndexedDB cache -> bundled
 * snapshot -> background provider refresh with non-blocking fallback,
 * reference doc §8.2).
 *
 * Startup cost: the bundled file is imported as a string and `JSON.parse`d
 * (several times faster than evaluating it as a JS object literal) and is
 * NOT zod-validated at runtime. That is sound because the file is already
 * the schema's parse output — the sync writes `assembleSnapshot()`'s parsed
 * result, and `index.test.ts` pins `snapshotSchema.parse(file)` to deep-equal
 * the file itself, so a re-sync that breaks this fails the test gate instead
 * of shipping. The production build minifies the string (vite.config.ts).
 */
let cached: Snapshot | null = null;

/**
 * The `?raw` import is a string under Vite/Vitest, but plain Node loaders
 * (tsx scripts) ignore the query and hand over the parsed JSON object.
 * Accept both.
 */
export function snapshotFromBundledSource(source: unknown): Snapshot {
  return (typeof source === 'string' ? JSON.parse(source) : source) as Snapshot;
}

/** The bundled snapshot (parsed once, trusted — see above). */
export function loadBundledSnapshot(): Snapshot {
  cached ??= snapshotFromBundledSource(bundledSnapshotJson);
  return cached;
}

interface SnapshotIndex {
  characters: Map<string, CharacterData>;
  weapons: Map<string, WeaponData>;
  sonataSets: Map<string, SonataSetData>;
  echoDefs: Map<string, EchoDefData>;
}

const snapshotIndices = new WeakMap<Snapshot, SnapshotIndex>();

function indexFor(snapshot: Snapshot): SnapshotIndex {
  let idx = snapshotIndices.get(snapshot);
  if (idx === undefined) {
    idx = {
      characters: new Map(snapshot.characters.map((c) => [c.id, c])),
      weapons: new Map(snapshot.weapons.map((w) => [w.id, w])),
      sonataSets: new Map(snapshot.sonataSets.map((s) => [s.id, s])),
      echoDefs: new Map(snapshot.echoDefs.map((e) => [e.id, e])),
    };
    snapshotIndices.set(snapshot, idx);
  }
  return idx;
}

/** O(1) non-throwing lookup helpers over a validated snapshot. */
export function findCharacter(snapshot: Snapshot, id: string): CharacterData | undefined {
  return indexFor(snapshot).characters.get(id);
}

export function findWeapon(snapshot: Snapshot, id: string): WeaponData | undefined {
  return indexFor(snapshot).weapons.get(id);
}

export function findSonataSet(snapshot: Snapshot, id: string): SonataSetData | undefined {
  return indexFor(snapshot).sonataSets.get(id);
}

/** Non-throwing companion for orphan detection (legacy/manual rows). */
export function findEchoDef(snapshot: Snapshot, id: string): EchoDefData | undefined {
  return indexFor(snapshot).echoDefs.get(id);
}

/** Look up helpers over the validated snapshot. */
export function getCharacter(snapshot: Snapshot, id: string): CharacterData {
  const found = findCharacter(snapshot, id);
  if (found === undefined) throw new Error(`unknown character: ${JSON.stringify(id)}`);
  return found;
}

export function getWeapon(snapshot: Snapshot, id: string): WeaponData {
  const found = findWeapon(snapshot, id);
  if (found === undefined) throw new Error(`unknown weapon: ${JSON.stringify(id)}`);
  return found;
}

export function getSonataSet(snapshot: Snapshot, id: string): SonataSetData {
  const found = findSonataSet(snapshot, id);
  if (found === undefined) throw new Error(`unknown sonata set: ${JSON.stringify(id)}`);
  return found;
}

export function getEchoDef(snapshot: Snapshot, id: string): EchoDefData {
  const found = findEchoDef(snapshot, id);
  if (found === undefined) throw new Error(`unknown echo: ${JSON.stringify(id)}`);
  return found;
}
