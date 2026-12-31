import type { useRotationPresets } from '../useRotationPresets.ts';
import { btnOutline, labelClass, selectClass } from './classes.ts';

export function RotationPresetPicker({
  charPresets, pickedPreset, presetMessages, selectPreset, handleLoadPreset,
}: ReturnType<typeof useRotationPresets>) {
  if (!charPresets.length) return null;
  return (
    <div className="mt-3 px-card bg-panel p-4">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <label htmlFor="calc-preset" className={labelClass}>
            Load a rotation preset
          </label>
          <select
            id="calc-preset"
            value={pickedPreset?.id ?? ''}
            onChange={(e) => selectPreset(e.target.value)}
            className={`${selectClass} mt-0.5`}
          >
            <option value="">Pick a preset…</option>
            {charPresets.map((p) => (
              <option key={p.id} value={p.id}>{p.label} ({p.sourceName})</option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={handleLoadPreset}
          disabled={!pickedPreset}
          title="Appends the preset steps as blocks (existing blocks are kept)"
          className={btnOutline}
        >
          Load preset
        </button>
      </div>
      {pickedPreset && (
        <p className="mt-2 text-xs text-fog">
          Source:{' '}
          <a
            href={pickedPreset.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="text-glacio hover:underline"
          >
            {pickedPreset.sourceName} guide
          </a>
          {pickedPreset.notes ? ` — ${pickedPreset.notes}` : ''}
        </p>
      )}
      {presetMessages.length > 0 && (
        <p className="mt-1 text-xs text-amber">{presetMessages.join(' ')}</p>
      )}
    </div>
  );
}
