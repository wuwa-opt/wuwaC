import { useMemo, useState } from 'react';
import type { OwnedEcho } from '../../data/schema.ts';
import { orderedEchoIds } from '../../optimizer/echoConstraints.ts';
import { useLibraryStore } from '../../state/library.ts';
import type { CompletedSearch } from '../useRotationSearch.ts';
import { btnOutline, btnPrimary, selectClass } from './classes.ts';

interface RotationBuildListProps {
  lastRun: CompletedSearch;
  echoes: OwnedEcho[];
  currentEchoIds?: readonly (string | null)[];
  renderComparison?: (orderedIds: string[]) => React.ReactNode;
  currentDpr: number | null;
  rotationTime: number;
  onApply: (echoIds: string[]) => void;
}

export function RotationBuildList(props: RotationBuildListProps) {
  const { lastRun, echoes, currentDpr, rotationTime, onApply } = props;
  const { result } = lastRun;
  const saveBuild = useLibraryStore((s) => s.saveBuild);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [saveName, setSaveName] = useState('');
  const echoLabels = useMemo(() => new Map(echoes.map((e) => [e.id, e.label ?? e.echoDefId])), [echoes]);
  const slotOrder = (ids: string[], main: string | undefined) =>
    orderedEchoIds(ids, main, lastRun.request.echoConstraints?.pinnedSlots, props.currentEchoIds);

  const handleSave = async (echoIds: string[], mainEchoId: string | undefined): Promise<void> => {
    if (saveName.trim() === '') return;
    const key = echoIds.join('+');
    // The context this run actually used (Roster prefill, manual input or a
    // shared-build draft), so share links stay faithful to the saved build.
    const { forteUnlockedIds, weaponAscension, ...used } = lastRun.data.roster;
    await saveBuild({
      name: saveName.trim(),
      characterId: lastRun.data.character.id,
      weaponId: lastRun.data.weapon.id,
      echoIds: slotOrder(echoIds, mainEchoId),
      objectiveId: 'Rotation DPR',
      objective: lastRun.request.objective,
      score: result.builds.find((b) => b.echoIds.join('+') === key)?.score,
      context: {
        ...used,
        forteLevels: { ...used.forteLevels },
        ...(forteUnlockedIds === undefined ? {} : { forteUnlockedIds: [...forteUnlockedIds] }),
        ...(weaponAscension === undefined ? {} : { weaponAscension }),
      },
      // The run's enemy and mode, so team allocation re-runs it as scored here.
      enemy: { ...lastRun.enemy },
      ...(lastRun.request.minStats === undefined ? {} : { minStats: { ...lastRun.request.minStats } }),
      ...(lastRun.data.resonanceMode === undefined ? {} : { resonanceMode: lastRun.data.resonanceMode }),
    });
    setSavingKey(null);
    setSaveName('');
  };

  return (
    <ol className="space-y-2">
      {result.builds.map((build, i) => {
        const key = build.echoIds.join('+');
        const saving = savingKey === key;
        const uplift = currentDpr !== null && currentDpr > 0
          ? ((build.score - currentDpr) / currentDpr) * 100
          : null;
        const labels = slotOrder(build.echoIds, build.mainEchoId).map((id, slot) => {
          const label = echoLabels.get(id) ?? id;
          return slot === 0 ? `${label} (main)` : label;
        });
        return (
          <li key={key} className="border-2 border-line bg-canvas px-4 py-3">
            <p className="text-xs text-fog tnum">
              Rank #{i + 1}
              {uplift !== null && (
                <span className={`ml-2 ${uplift >= 0 ? 'text-tide' : 'text-ember'}`}>
                  ({uplift >= 0 ? '+' : ''}{uplift.toFixed(1)}% vs current)
                </span>
              )}
            </p>
            <p className="mt-0.5 font-display text-2xl leading-none font-semibold text-ink tnum">
              {Math.round(build.score).toLocaleString()} DPR{' '}
              <span className="text-base font-medium text-fog">
                · {Math.round(build.score / rotationTime).toLocaleString()} DPS
              </span>
            </p>
            <p className="mt-1 text-xs text-fog">
              {labels.join(' · ')}
            </p>
            {build.warnings.length > 0 && (
              <p className="mt-0.5 text-xs text-amber">
                {build.warnings.length} unmodeled effect{build.warnings.length === 1 ? '' : 's'}
              </p>
            )}
            {build.appliedAssumptions.length > 0 && (
              <p className="mt-0.5 text-xs text-fog" title={build.appliedAssumptions.join('\n')}>
                Assumes: {build.appliedAssumptions.join('; ')}
              </p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onApply(slotOrder(build.echoIds, build.mainEchoId))}
                className={`${btnOutline} px-2.5 py-1 text-xs`}
              >
                Apply to loadout
              </button>
              {saving ? (
                <>
                  <input
                    aria-label="Build name"
                    type="text"
                    value={saveName}
                    onChange={(e) => setSaveName(e.target.value)}
                    placeholder="Build name"
                    className={`${selectClass} !w-40 !py-1 text-xs`}
                  />
                  <button
                    type="button"
                    onClick={() => void handleSave(build.echoIds, build.mainEchoId)}
                    disabled={saveName.trim() === ''}
                    className={`${btnPrimary} px-2.5 py-1 text-xs`}
                  >
                    Confirm save
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setSavingKey(key);
                    setSaveName('');
                  }}
                  className={`${btnOutline} px-2.5 py-1 text-xs`}
                >
                  Save
                </button>
              )}
            </div>
            {props.renderComparison?.(slotOrder(build.echoIds, build.mainEchoId))}
          </li>
        );
      })}
    </ol>
  );
}
