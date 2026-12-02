/// <reference types="vite/client" />
import type { RotationBlockSpec } from './schema.ts';

/**
 * Transcribed rotation presets (community-guide rotations as calculator
 * inputs). Each preset is one guide's rotation for one character, mapped
 * step-by-step onto snapshot skill/motion ids. Steps the calculator cannot
 * score (teammate actions, echo skills, swap cancels) are omitted and
 * listed in `notes` — never approximated as phantom blocks.
 *
 * Per-character files (`rotationPreset-<id>.ts`) are loaded lazily on demand
 * so CalculatorPage never bundles all characters upfront.
 */
export interface RotationPresetStep {
  /** Snapshot skill id. */
  skillId: string;
  /**
   * Exact snapshot motion name. Empty only for motion-less (buff-carrier)
   * skills, mirroring the calculator's own add-block path.
   */
  motionName: string;
  /** Pinned forte level (1-10). Presets pin 10; the user can lower per block. */
  forteLevel: number;
  /**
   * Source annotation (cancels, conditions, form picks). Displayed with the
   * preset for provenance; never affects scoring.
   */
  note?: string;
}

export interface RotationPreset {
  /** Stable id, e.g. 'aemeath-prydwen-easy'. */
  id: string;
  characterId: string;
  /** Guide's own rotation name, e.g. 'Easy Rotation'. */
  label: string;
  /** Guide source, e.g. 'Prydwen'. */
  sourceName: string;
  /** Exact page URL the rotation was transcribed from (opened, not snippet). */
  sourceUrl: string;
  /** Omissions (teammate/echo steps), assumptions, other rotations on the page. */
  notes?: string;
  steps: RotationPresetStep[];
}

type PresetModule = Record<string, unknown>;

const presetModules: Record<string, () => Promise<PresetModule>> | null = (() => {
  try {
    return import.meta.glob<PresetModule>('./rotationPreset-*.ts');
  } catch {
    // Plain Node / tsx (e.g. CLI scripts outside Vite) falls back to direct dynamic import.
    return null;
  }
})();

const presetCache = new Map<string, RotationPreset[]>();

function extractPresets(mod: PresetModule): RotationPreset[] {
  return Object.values(mod)
    .filter((v): v is unknown[] => Array.isArray(v))
    .flat()
    .filter((v): v is RotationPreset => typeof v === 'object' && v !== null && 'id' in v);
}

/** Synchronously return already-loaded presets for a character, or undefined if not yet loaded. */
export function getCachedPresetsForCharacter(characterId: string): RotationPreset[] | undefined {
  return presetCache.get(characterId);
}

/** Lazily load the rotation presets for one character (cached per characterId). */
export async function loadPresetsForCharacter(characterId: string): Promise<RotationPreset[]> {
  const cached = presetCache.get(characterId);
  if (cached !== undefined) return cached;
  if (!/^[a-z0-9-]+$/.test(characterId)) return [];
  const key = `./rotationPreset-${characterId}.ts`;
  let mod: PresetModule;
  if (presetModules !== null) {
    const loader = presetModules[key];
    if (!loader) {
      presetCache.set(characterId, []);
      return [];
    }
    mod = await loader();
  } else {
    try {
      mod = (await import(/* @vite-ignore */ key)) as PresetModule;
    } catch {
      presetCache.set(characterId, []);
      return [];
    }
  }
  const presets = extractPresets(mod).filter((p) => p.characterId === characterId);
  presetCache.set(characterId, presets);
  return presets;
}

/** Load every per-character preset file (used by the validation test suite). */
export async function loadAllRotationPresets(): Promise<RotationPreset[]> {
  if (presetModules === null) {
    throw new Error('loadAllRotationPresets requires Vite import.meta.glob');
  }
  const keys = Object.keys(presetModules).sort();
  const mods = await Promise.all(keys.map((k) => presetModules[k]()));
  return mods.flatMap(extractPresets);
}

/**
 * Preset steps as calculator block specs (no buffs attached; the user
 * toggles those). Callers must stale-check each spec against the current
 * snapshot before adding (see `isBlockStale`) — snapshot drift must skip
 * loudly, never score a phantom.
 */
export function presetToBlocks(preset: RotationPreset): RotationBlockSpec[] {
  return preset.steps.map((step) => ({
    skillId: step.skillId,
    motionName: step.motionName,
    forteLevel: step.forteLevel,
    activeBuffIds: [],
  }));
}
