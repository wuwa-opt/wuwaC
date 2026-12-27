import { useEffect, useState } from 'react';
import type { CharacterData, SavedRotation } from '../../data/schema.ts';
import { useCalculatorStore } from '../../state/calculator.ts';
import { deleteRotation, loadRotation, saveRotation, watchRotations } from '../../state/rotations.ts';
import { btnDangerGhost, btnOutline, btnPrimary, inputClass, labelClass, selectClass } from './classes.ts';
import { Alert } from './ui.tsx';

export function MyRotations({ character }: { character: CharacterData }) {
  const [rows, setRows] = useState<SavedRotation[]>([]);
  const [selected, setSelected] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const count = useCalculatorStore((s) => s.blocks.length);
  const picked = rows.find((r) => r.id === selected);
  useEffect(() => {
    const sub = watchRotations(character.id).subscribe({
      next: setRows, error: () => setError('Could not open saved rotations in this browser.'),
    });
    return () => sub.unsubscribe();
  }, [character.id]);

  async function run(action: () => Promise<string> | string) {
    setError('');
    setMessage('');
    setBusy(true);
    try {
      setMessage(await action());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update rotations.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="mt-3 px-card bg-panel p-3">
      <summary className="cursor-pointer font-display text-lg font-semibold text-ink">My rotations ({rows.length})</summary>
      <p className="mt-2 text-xs text-fog">Save {character.name}’s actions, buffs, timing, Crit mode and Resonance Mode. Loading keeps your gear and enemy.</p>
      <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (!count || !name.trim() || busy) return;
        void run(async () => {
          const row = await saveRotation(name);
          setSelected(row.id);
          setName('');
          return `Saved ${row.name}.`;
        });
      }}>
        <label className={`${labelClass} min-w-0 basis-full sm:flex-1`}>Rotation name
          <input className={`${inputClass} mt-1`} maxLength={80} value={name} disabled={busy}
            placeholder={count ? 'Name this timeline' : 'Add an action first'} onChange={(e) => setName(e.target.value)} />
        </label>
        <button className={btnPrimary} disabled={!count || !name.trim() || busy}>Save rotation</button>
      </form>
      {rows.length > 0 && (
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className={`${labelClass} min-w-0 basis-full sm:flex-1`}>Saved rotation
            <select className={`${selectClass} mt-1`} value={picked?.id ?? ''} onChange={(e) => {
              setSelected(e.target.value);
              setMessage('');
              setError('');
            }}>
              <option value="">Choose a rotation…</option>
              {rows.map((r) => <option key={r.id} value={r.id}>{r.name} · {r.blocks.length} {r.blocks.length === 1 ? 'action' : 'actions'} · {r.rotationTime}s</option>)}
            </select>
          </label>
          <button type="button" className={btnOutline} disabled={!picked || busy} onClick={() => {
            if (!picked) return;
            if ((count || useCalculatorStore.getState().buffs.length) && !window.confirm('Replace the current actions, timing and buffs with this rotation?')) return;
            void run(() => {
              loadRotation(character, picked);
              return `Loaded ${picked.name}.`;
            });
          }}>Load rotation</button>
          <button type="button" className={btnDangerGhost} disabled={!picked || busy} onClick={() => {
            if (picked && window.confirm(`Delete the saved rotation “${picked.name}”?`)) {
              void run(async () => {
                await deleteRotation(picked);
                setSelected('');
                return `Deleted ${picked.name}.`;
              });
            }
          }}>Delete rotation</button>
        </div>
      )}
      {message && <p role="status" className="mt-2 text-sm text-fog">{message}</p>}
      {error && <Alert tone="danger" className="mt-2">{error}</Alert>}
    </details>
  );
}
