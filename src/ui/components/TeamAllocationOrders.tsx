import { useId } from 'react';
import type { AllocationResult } from '../../optimizer/allocate.ts';
import type { ResolvedMember } from '../../optimizer/allocateMembers.ts';
import { formatStatValue, statLabel } from '../format.ts';

/** Each column stays with the same character, even when the pick order changes. */
export function TeamAllocationOrders({ results, resolved, selected, onSelect, characterName, disabled }: {
  results: AllocationResult[];
  resolved: ResolvedMember[];
  selected: number;
  onSelect: (index: number) => void;
  characterName: (id: string) => string;
  disabled: boolean;
}) {
  const group = useId();
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className="font-display text-lg font-semibold text-ink">Compare priority orders</legend>
      <p className="text-xs text-fog">
        Compare each character down their column. Scores can measure different objectives.
        Choose an order to inspect, save or equip it below. Your saved priority stays the same.
      </p>
      {results.map((result, index) => {
        const order = result.members.map((m) => characterName(m.characterId)).join(' → ');
        const filled = result.members.filter((m) => m.best !== null).length;
        return (
          <label key={index} className={`block cursor-pointer border-2 p-2 pointer-coarse:min-h-11 ${
            selected === index ? 'border-accent-text bg-panel-2' : 'border-line bg-canvas'
          }`}>
            <span className="flex flex-wrap items-center gap-2">
              <input type="radio" name={group} checked={selected === index} aria-label={order} onChange={() => onSelect(index)} />
              <span className="font-semibold text-ink">{order}</span>
              {filled < result.members.length && <span className="text-xs text-amber">Incomplete · {filled} of {result.members.length}</span>}
            </span>
            <span className="mt-1 grid grid-cols-3 gap-2">
              {resolved.map((r) => {
                const score = result.members.find((m) => m.characterId === r.characterId)?.best?.score;
                const objective = r.ok ? r.member.objective : undefined;
                const stat = objective?.kind === 'max-stat' ? objective.stat : undefined;
                const metric = stat ? statLabel(stat) : objective?.kind === 'rotation-dpr' ? 'DPR' : 'Damage';
                return (
                  <span key={r.characterId} className="min-w-0 wrap-anywhere text-xs text-fog">
                    {characterName(r.characterId)} · {metric}
                    <span className={`block font-semibold tnum ${score === undefined ? 'text-amber' : 'text-ink'}`}>
                      {score === undefined ? 'No build' : stat ? formatStatValue(stat, score) : score.toLocaleString()}
                    </span>
                  </span>
                );
              })}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
