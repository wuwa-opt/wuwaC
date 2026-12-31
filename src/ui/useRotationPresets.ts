import { useEffect, useState } from 'react';
import type { CharacterData } from '../data/schema.ts';
import { isBlockStale } from '../domain/rotation.ts';
import { useCalculatorStore } from '../state/calculator.ts';
import {
  getCachedPresetsForCharacter,
  loadPresetsForCharacter,
  presetToBlocks,
  type RotationPreset,
} from '../data/rotationPresets.ts';

export function useRotationPresets(character: CharacterData | undefined) {
  const addBlocks = useCalculatorStore((s) => s.addBlocks);
  const [presetId, setPresetId] = useState('');
  const [presetMessages, setPresetMessages] = useState<string[]>([]);
  const [loadedPresets, setLoadedPresets] = useState<{ characterId: string; presets: RotationPreset[] } | null>(null);
  const cachedPresets = character ? getCachedPresetsForCharacter(character.id) : undefined;
  useEffect(() => {
    const id = character?.id;
    if (!id || cachedPresets !== undefined) return;
    let active = true;
    void loadPresetsForCharacter(id).then((presets) => {
      if (active) setLoadedPresets({ characterId: id, presets });
    });
    return () => {
      active = false;
    };
  }, [character?.id, cachedPresets]);
  const charPresets =
    character === undefined
      ? []
      : (cachedPresets ?? (loadedPresets?.characterId === character.id ? loadedPresets.presets : []));
  const pickedPreset = charPresets.find((p) => p.id === presetId) ?? null;

  const handleLoadPreset = (): void => {
    if (!character || !pickedPreset) return;
    const messages: string[] = [];
    const validSpecs = [];
    for (const spec of presetToBlocks(pickedPreset)) {
      // Snapshot drift must skip loudly: a stale block would throw in scoring.
      if (isBlockStale(character, { ...spec, id: 'preset-load-check' })) {
        messages.push(`skipped stale step ${JSON.stringify(spec.motionName || spec.skillId)}`);
        continue;
      }
      validSpecs.push(spec);
    }
    if (validSpecs.length > 0) addBlocks(validSpecs);
    messages.unshift(`Loaded ${validSpecs.length} blocks from ${pickedPreset.label} (${pickedPreset.sourceName}).`);
    setPresetMessages(messages);
  };

  function selectPreset(id: string) {
    setPresetId(id);
    setPresetMessages([]);
  }

  return { charPresets, pickedPreset, presetMessages, selectPreset, handleLoadPreset };
}
