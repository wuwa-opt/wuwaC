import { useMemo, useState } from 'react';
import type { OwnedEcho } from '../../data/schema.ts';
import { useSnapshotStore } from '../../state/snapshotStore.ts';
import { echoDisplayName, sonataName } from '../echoDisplay.ts';
import { formatStatValue, statLabel } from '../format.ts';
import { btnGhost, btnOutline, labelClass, selectClass } from './classes.ts';

export interface PinSettings {
  slots: number[];
  required: string[];
  excluded: string[];
  maxChanges: number | null;
}

export function EchoPins({ echoes, current, value, onChange }: {
  echoes: OwnedEcho[];
  current: readonly (string | null)[];
  value: PinSettings;
  onChange: (value: PinSettings) => void;
}) {
  const snapshot = useSnapshotStore((s) => s.snapshot);
  const [pick, setPick] = useState('');
  const [query, setQuery] = useState('');
  const rows = useMemo(() => new Map(echoes.map((echo, i) => {
    const name = echoDisplayName(snapshot, echo);
    const set = sonataName(snapshot, echo.sonataId);
    const stat = statLabel(echo.mainStat.stat);
    return [echo.id, {
      echo,
      label: `#${i + 1} ${name} · +${echo.level} · ${set} · ${stat} ${formatStatValue(echo.mainStat.stat, echo.mainStat.value)}`,
      searchText: `${name} ${set} ${stat}`.toLowerCase(),
    }] as const;
  })), [echoes, snapshot]);
  const chosen = rows.get(pick)?.echo;
  const matches = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/);
    return [...rows].filter(([, row]) => words.every((word) => row.searchText.includes(word)));
  }, [rows, query]);
  const full = current.length === 5 && new Set(current).size === 5 && current.every((id) => id && rows.has(id));
  const patch = (changes: Partial<PinSettings>) => onChange({ ...value, ...changes });
  const add = (field: 'required' | 'excluded') => {
    patch({ [field]: [...value[field], pick] });
    setPick('');
  };
  return (
    <div className="space-y-3 text-sm text-ink">
      <p className="text-xs text-fog">Pins follow your Calculator slots. These choices only affect this search and aren’t saved with builds.</p>
      {Array.from({ length: 5 }, (_, slot) => {
        const id = current[slot];
        const checked = value.slots.includes(slot);
        if (!id && !checked && slot !== 0) return null;
        const label = slot === 0 ? 'Keep current main Echo' : `Pin slot ${slot + 1}`;
        return (
          <label key={slot} className="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11">
            <input type="checkbox" aria-label={label} checked={checked} disabled={!checked && !id}
              onChange={() => patch({ slots: checked ? value.slots.filter((i) => i !== slot) : [...value.slots, slot] })} />
            <span>{label} · <span className="text-xs text-fog">{id ? rows.get(id)?.label ?? 'Missing Echo' : 'Pick an Echo first'}</span></span>
          </label>
        );
      })}
      <div>
        <label className={labelClass} htmlFor="ropt-changes">Maximum Echo changes</label>
        <select id="ropt-changes" className={selectClass} value={value.maxChanges ?? ''}
          disabled={!full && value.maxChanges === null}
          onChange={(e) => patch({ maxChanges: e.target.value === '' ? null : Number(e.target.value) })}>
          <option value="">No limit</option>
          {[0, 1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} · keep at least {5 - n} current Echoes</option>)}
        </select>
        <p className="mt-1 text-xs text-fog">{full ? 'Moving an Echo between slots doesn’t count as a change.' : 'Pick five different Echoes in Calculator to limit replacements.'}</p>
      </div>
      <div>
        {rows.size > 20 && (
          <label className={labelClass}>
            Filter by name, Sonata or main stat
            <input type="search" className={`${selectClass} mb-2`} value={query}
              onChange={(e) => { setQuery(e.target.value); setPick(''); }} />
          </label>
        )}
        <label htmlFor="ropt-echo" className={labelClass}>Choose an owned Echo</label>
        <select id="ropt-echo" className={selectClass} value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">{matches.length ? 'Select a copy…' : 'No matching copies'}</option>
          {matches.map(([id, row]) => (
            <option key={id} value={id} disabled={value.required.includes(id) || value.excluded.includes(id)}>
              {row.label}
            </option>
          ))}
        </select>
        {chosen && <p className="mt-1 text-xs text-fog">{chosen.substats.map((s) => `${statLabel(s.stat)} ${formatStatValue(s.stat, s.value)}`).join(' · ')}</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={btnOutline} disabled={!chosen} onClick={() => add('required')}>Require in any slot</button>
          <button type="button" className={btnOutline} disabled={!chosen} onClick={() => add('excluded')}>Exclude Echo</button>
        </div>
      </div>
      {(['required', 'excluded'] as const).map((field) => value[field].map((id) => (
        <div key={id} className="flex items-center justify-between gap-2 text-xs">
          <span>{field === 'required' ? 'Required' : 'Excluded'} · {rows.get(id)?.label ?? 'Missing Echo'}</span>
          <button type="button" className={btnGhost} onClick={() => patch({ [field]: value[field].filter((x) => x !== id) })}>Remove</button>
        </div>
      )))}
      <button type="button" className={btnGhost} onClick={() => onChange({ slots: [], required: [], excluded: [], maxChanges: null })}>
        Reset pins, exclusions and change limit
      </button>
    </div>
  );
}
