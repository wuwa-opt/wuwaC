import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  CharacterData,
  OwnedEcho,
  RosterEntry,
  RotationBlockSpec,
  RotationBuffSpec,
  SonataSetData,
  WeaponData,
} from '../../data/schema.ts';
import type { ResonanceMode } from '../../domain/characterMods.ts';
import type { CritMode, EnemyProfile } from '../../domain/damage.ts';
import type { EnemySettings } from '../../domain/enemy.ts';
import { buffOnlyProblem, requiredEchoDef } from '../../domain/rotation.ts';
import { constraintProblem, orderedEchoIds, type EchoConstraints } from '../../optimizer/echoConstraints.ts';
import { formatMinStats } from '../format.ts';
import { EchoPins, type PinSettings } from './EchoPins.tsx';
import { runOptimization, type OptimizationHandle } from '../../optimizer/worker.ts';
import { selectCandidates, type OptimizeRequest, type SearchData, type SearchResult, type SonataLock } from '../../optimizer/search.ts';
import { useCalculatorStore } from '../../state/calculator.ts';
import { useLibraryStore } from '../../state/library.ts';
import { MIN_STAT_FIELDS, parseMinStatTexts } from '../minStatFields.ts';
import { btnOutline, btnPrimary, labelClass, selectClass } from './classes.ts';
import { Collapsible } from './Collapsible.tsx';
import { RunClock } from './feedback.tsx';
import { useScreenWakeLock } from '../wakeLock.ts';
import { Alert, Window } from './ui.tsx';

type Status =
  | { kind: 'idle' }
  | { kind: 'running'; evaluated: number; total: number }
  | { kind: 'done' }
  | { kind: 'error'; message: string };

interface RotationOptimizerProps {
  currentEchoIds?: readonly (string | null)[];
  renderComparison?: (orderedIds: string[]) => React.ReactNode;
  dataStamp?: string;
  character: CharacterData;
  weapon: WeaponData;
  roster: RosterEntry;
  echoes: OwnedEcho[];
  sonataSets: SonataSetData[];
  enemy: EnemyProfile;
  /** The Calculator inputs `enemy` was built from; saved with the build. */
  enemySettings: EnemySettings;
  blocks: RotationBlockSpec[];
  buffs: RotationBuffSpec[];
  globalBuffIds: string[];
  crit: CritMode;
  resonanceMode?: ResonanceMode;
  /** DPR of the currently picked 5 echoes (null when ungated). */
  currentDpr: number | null;
  rotationTime: number;
  onApply: (echoIds: string[]) => void;
}

/** Candidate count from which the Sonata lock tip is shown. */
const LOCK_TIP_MIN_CANDIDATES = 100;

/**
 * What the user sees while a search runs. The search can sit for minutes
 * without the count moving, so the block shows proof of life that doesn't
 * depend on it (the activity blocks and the elapsed time), and says the count
 * can jump. No ETA: progress isn't linear. Mounted only while running, so the
 * elapsed timer stops with the run.
 *
 * Screen readers get one calm live region that changes only when the phase
 * changes or another quarter is checked; the ticking text is `aria-hidden`.
 */
function RunStatus({ evaluated, total }: { evaluated: number; total: number }) {
  const known = total > 0;
  const percent = known ? Math.min(100, Math.floor((evaluated / total) * 100)) : 0;
  const quarter = Math.min(75, Math.floor(percent / 25) * 25);
  return (
    <div className="mt-3 space-y-1 text-xs text-accent-text">
      <p role="status" className="sr-only">
        {known ? `Search running, ${quarter}% or more checked.` : 'Preparing the search.'}
      </p>
      <RunClock />
      <p aria-hidden="true" className="tnum">
        {known
          ? `Checked ${evaluated.toLocaleString()} of ${total.toLocaleString()} combos (${percent}%)…`
          : 'Preparing the search…'}
      </p>
      {known && (
        <p aria-hidden="true" className="text-fog">
          The count can jump: whole groups of combos are ruled out at once.
        </p>
      )}
    </div>
  );
}

/**
 * Minimal rotation optimizer: Top N + run, ranked by rotation DPR
 * (DPS ranks identically — time is constant). Results apply straight into
 * the Calculator loadout or save to the build library with the full spec.
 */
export function RotationOptimizer(props: RotationOptimizerProps) {
  const {
    character, weapon, roster, echoes, sonataSets, enemy, enemySettings,
    blocks, buffs, globalBuffIds, crit, resonanceMode, currentDpr, rotationTime, onApply,
  } = props;
  const saveBuild = useLibraryStore((s) => s.saveBuild);

  const [topN, setTopN] = useState('5');
  const [lockMode, setLockMode] = useState<'none' | 'five' | 'twoPlusTwo'>('none');
  const [lockSetA, setLockSetA] = useState('');
  const [lockSetB, setLockSetB] = useState('');
  const [pins, setPins] = useState<PinSettings>({ slots: [], required: [], excluded: [], maxChanges: null });
  const [pinCharacter, setPinCharacter] = useState(character.id);
  if (character.id !== pinCharacter) {
    setPinCharacter(character.id);
    setPins({ slots: [], required: [], excluded: [], maxChanges: null });
  }
  const count = pins.required.length + pins.excluded.length + pins.slots.length + Number(pins.maxChanges !== null);
  const constraints = useMemo((): EchoConstraints | undefined => {
    if (!count) return undefined;
    const current = props.currentEchoIds ?? [];
    return {
      requiredIds: pins.required,
      excludedIds: pins.excluded,
      pinnedSlots: Array.from({ length: 5 }, (_, i) => pins.slots.includes(i) ? current[i] ?? null : null),
      ...(pins.maxChanges === null ? {} : {
        changeLimit: { currentIds: current.filter((id): id is string => id !== null).sort(), maxChanges: pins.maxChanges },
      }),
    };
  }, [count, props.currentEchoIds, pins]);
  const sonataLock = useMemo((): SonataLock => lockMode === 'five'
    ? { mode: 'five', setId: lockSetA }
    : lockMode === 'twoPlusTwo'
      ? { mode: 'twoPlusTwo', setIdA: lockSetA, setIdB: lockSetB }
      : { mode: 'none' }, [lockMode, lockSetA, lockSetB]);
  // Candidate filters; the defaults search the whole inventory (as before).
  const [excludeEquipped, setExcludeEquipped] = useState(false);
  const [minLevel, setMinLevel] = useState('0');
  // Empty = no minimum for that stat.
  // Kept in the Calculator store so "Optimize with my Echoes" can prefill them.
  const minTexts = useCalculatorStore((s) => s.minStatTexts);
  const setMinTexts = useCalculatorStore((s) => s.setMinStatTexts);
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  // A search can run for minutes on a phone; a sleeping screen hides the
  // page and the browser may throttle or stop its workers.
  useScreenWakeLock(status.kind === 'running');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [lastRun, setLastRun] = useState<{ data: SearchData; request: OptimizeRequest; enemy: EnemySettings } | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [saveName, setSaveName] = useState('');

  const runRef = useRef<OptimizationHandle | null>(null);
  const runCounter = useRef(0);
  const [runKey, setRunKey] = useState<string | null>(null);

  const echoLabels = useMemo(() => new Map(echoes.map((e) => [e.id, e.label ?? e.echoDefId])), [echoes]);
  const parsedMinLevel = Number(minLevel.trim());
  const minLevelValid = Number.isInteger(parsedMinLevel) && parsedMinLevel >= 0 && parsedMinLevel <= 25;
  const effectiveMinLevel = minLevelValid ? parsedMinLevel : 0;
  const filtered = useMemo(
    () =>
      selectCandidates(echoes, character.id, {
        excludeEquippedElsewhere: excludeEquipped,
        minLevel: effectiveMinLevel,
      }),
    [echoes, character.id, excludeEquipped, effectiveMinLevel],
  );
  const candidates = useMemo(() => {
    if (!pins.excluded.length) return filtered;
    const excluded = new Set(pins.excluded);
    return filtered.filter((e) => !excluded.has(e.id));
  }, [filtered, pins.excluded]);
  // Compare values, since Calculator can recreate props on a loadout change.
  // Only pinned positions and the change limit depend on current picks.
  // Keep large inventory and game data out of the per-keystroke work.
  const poolKey = useMemo(
    () => JSON.stringify([character, weapon, sonataSets, candidates]),
    [character, weapon, sonataSets, candidates],
  );
  const inputKey = useMemo(() => JSON.stringify([
    props.dataStamp, roster, enemy, enemySettings, resonanceMode,
    blocks, buffs, globalBuffIds, crit, rotationTime,
    topN, lockMode, lockSetA, lockSetB, minLevel, excludeEquipped, minTexts, constraints,
  ]) + poolKey, [
    poolKey, props.dataStamp, roster, enemy, enemySettings, resonanceMode,
    blocks, buffs, globalBuffIds, crit, rotationTime,
    topN, lockMode, lockSetA, lockSetB, minLevel, excludeEquipped, minTexts, constraints,
  ]);
  useLayoutEffect(() => () => {
    runCounter.current += 1;
    runRef.current?.cancel();
    runRef.current = null;
  }, [inputKey]);
  // Discard before rendering any comparisons or actions, even if the edit is later undone.
  if (runKey !== null && runKey !== inputKey) {
    setRunKey(null);
    setLastRun(null);
    setResult(null);
    setSavingKey(null);
    setStatus({ kind: 'error', message: 'Search inputs changed. Run Find best builds again.' });
  }

  const activeMins = MIN_STAT_FIELDS.filter(({ stat }) => (minTexts[stat]?.trim() ?? '') !== '').length;
  const tooFew = echoes.length < 5;
  const tooFewCandidates = candidates.length < 5;
  // Measured on realistic inventories (scripts/bench-optimizer.ts generators):
  // the 5-piece lock is 10-25x faster, 2+2 only ~1.4-1.7x. Smaller pools finish
  // in about a second unlocked, so the tip only appears where it can matter.
  const showLockTip = lockMode !== 'five' && candidates.length >= LOCK_TIP_MIN_CANDIDATES;
  const searchProblem = useMemo(() => {
    const problem = buffOnlyProblem(character, blocks);
    if (problem) return problem;
    if (pins.slots.some((slot) => !props.currentEchoIds?.[slot])) return 'A pinned slot is empty. Pick an Echo or unpin the slot.';
    if (sonataLock.mode === 'five' && !sonataLock.setId) return undefined;
    if (sonataLock.mode === 'twoPlusTwo' && (!sonataLock.setIdA || !sonataLock.setIdB || sonataLock.setIdA === sonataLock.setIdB)) return undefined;
    try {
      return constraintProblem(filtered, constraints ?? {}, sonataLock, 12, requiredEchoDef(blocks),
        (id) => sonataSets.find((set) => set.id === id)?.name ?? id);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }, [blocks, character, filtered, constraints, pins.slots, props.currentEchoIds, sonataLock, sonataSets]);
  const canRun = !searchProblem && blocks.length > 0 && !tooFew && !tooFewCandidates;

  const handleRun = (): void => {
    const parsedTopN = Number(topN.trim());
    if (!Number.isInteger(parsedTopN) || parsedTopN < 1 || parsedTopN > 50) {
      setStatus({ kind: 'error', message: 'Top N must be a whole number from 1 to 50.' });
      return;
    }
    if (!minLevelValid) {
      setStatus({ kind: 'error', message: 'Minimum level must be a whole number from 0 to 25.' });
      return;
    }
    if (lockMode === 'five' && lockSetA === '') {
      setStatus({ kind: 'error', message: 'Pick a Sonata set for the 5-piece lock.' });
      return;
    }
    if (lockMode === 'twoPlusTwo' && (lockSetA === '' || lockSetB === '' || lockSetA === lockSetB)) {
      setStatus({ kind: 'error', message: 'Pick two different Sonata sets for the 2+2 lock.' });
      return;
    }
    const parsedMins = parseMinStatTexts(minTexts);
    if (!parsedMins.ok) {
      setStatus({ kind: 'error', message: parsedMins.message });
      return;
    }
    const { minStats } = parsedMins;
    const data: SearchData = { character, weapon, roster, echoes: candidates, sonataSets, enemy, resonanceMode };
    const request: OptimizeRequest = {
      costBudget: 12,
      sonataLock,
      ...(constraints && { echoConstraints: constraints }),
      objective: { kind: 'rotation-dpr', blocks, buffs, globalBuffIds, crit },
      ...(minStats === undefined ? {} : { minStats }),
      topN: parsedTopN,
    };
    const usedEnemy = { ...enemySettings };
    runRef.current?.cancel();
    const runId = (runCounter.current += 1);
    const handle = runOptimization(data, request);
    runRef.current = handle;
    setRunKey(inputKey);
    setSavingKey(null);
    setResult(null);
    setStatus({ kind: 'running', evaluated: 0, total: 0 });
    handle.onProgress((evaluated, total) => {
      if (runCounter.current === runId) setStatus({ kind: 'running', evaluated, total });
    });
    void handle.promise.then(
      (searchResult) => {
        if (runCounter.current !== runId) return;
        runRef.current = null;
        setResult(searchResult);
        setLastRun({ data, request, enemy: usedEnemy });
        setStatus({ kind: 'done' });
      },
      (err: unknown) => {
        if (runCounter.current !== runId) return;
        runRef.current = null;
        setRunKey(null);
        setStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      },
    );
  };

  /**
   * `handle.cancel()` never settles its promise, so bumping `runCounter` is
   * what makes the run's late progress/result/error callbacks no-ops.
   */
  const handleCancel = (): void => {
    runRef.current?.cancel();
    runRef.current = null;
    runCounter.current += 1;
    setRunKey(null);
    setStatus({ kind: 'idle' });
  };

  const slotOrder = (ids: string[], main: string | undefined) =>
    orderedEchoIds(ids, main, lastRun?.request.echoConstraints?.pinnedSlots, props.currentEchoIds);

  const handleSave = async (echoIds: string[], mainEchoId: string | undefined): Promise<void> => {
    if (!lastRun || saveName.trim() === '') return;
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
      score: result?.builds.find((b) => b.echoIds.join('+') === key)?.score,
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
    <Window title="Optimize for This Rotation" label="Optimize for this rotation" bodyClassName="">
      <div className="p-4">
      {currentDpr !== null && (
        <p className="text-xs text-fog tnum">
          Current picks: {Math.round(currentDpr).toLocaleString()} DPR ·{' '}
          {Math.round(currentDpr / rotationTime).toLocaleString()} DPS
        </p>
      )}
      {tooFew ? (
        <p className="mt-2 text-xs text-fog">
          You need at least 5 echoes in your inventory to run the optimizer.
        </p>
      ) : (
        <>
        <div className="mt-3 grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="ropt-topn" className={labelClass}>Top N</label>
            <input id="ropt-topn" value={topN} onChange={(e) => setTopN(e.target.value)} inputMode="numeric" className={`${selectClass} mt-0.5`} />
          </div>
          <div>
            <label htmlFor="ropt-lock" className={labelClass}>Sonata lock</label>
            <select id="ropt-lock" value={lockMode} onChange={(e) => setLockMode(e.target.value as 'none' | 'five' | 'twoPlusTwo')} className={`${selectClass} mt-0.5`}>
              <option value="none">None</option>
              <option value="five">5-piece</option>
              <option value="twoPlusTwo">2+2</option>
            </select>
          </div>
        </div>
        {lockMode !== 'none' && (
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label htmlFor="ropt-lock-a" className={labelClass}>
                {lockMode === 'five' ? 'Locked set' : 'Set A (2pc)'}
              </label>
              <select id="ropt-lock-a" value={lockSetA} onChange={(e) => setLockSetA(e.target.value)} className={`${selectClass} mt-0.5`}>
                <option value="">Pick a set…</option>
                {sonataSets.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
            {lockMode === 'twoPlusTwo' && (
              <div>
                <label htmlFor="ropt-lock-b" className={labelClass}>Set B (2pc)</label>
                <select id="ropt-lock-b" value={lockSetB} onChange={(e) => setLockSetB(e.target.value)} className={`${selectClass} mt-0.5`}>
                  <option value="">Pick a set…</option>
                  {sonataSets.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
        <div className="mt-3 grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="ropt-min-level" className={labelClass}>Minimum echo level</label>
            <input id="ropt-min-level" value={minLevel} onChange={(e) => setMinLevel(e.target.value)} inputMode="numeric" className={`${selectClass} mt-0.5`} />
          </div>
          <label className="flex min-h-10 items-center gap-2 text-xs text-fog sm:col-span-2">
            <input type="checkbox" checked={excludeEquipped} onChange={() => setExcludeEquipped((v) => !v)} />
            <span>Skip echoes equipped on other characters</span>
          </label>
        </div>
        <div className="mt-3">
          <Collapsible title={<span className="text-base">Echo pins and exclusions{count > 0 && ` (${count} active)`}</span>}>
            <EchoPins echoes={echoes} current={props.currentEchoIds ?? []} value={pins} onChange={setPins} />
          </Collapsible>
        </div>
        <div className="mt-3">
          <Collapsible title={<span className="text-base">{`Minimum stats${activeMins > 0 ? ` (${activeMins} set)` : ''}`}</span>}>
            <p className="mt-1 text-xs text-fog">
              Only builds whose stats meet every minimum count. Leave a box empty for no minimum.
            </p>
            <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {MIN_STAT_FIELDS.map(({ stat, label, hint }) => (
                <div key={stat}>
                  <label htmlFor={`ropt-min-${stat}`} className={labelClass}>{`Minimum ${label}`}</label>
                  <input
                    id={`ropt-min-${stat}`}
                    value={minTexts[stat] ?? ''}
                    onChange={(e) => setMinTexts({ ...minTexts, [stat]: e.target.value })}
                    inputMode="decimal"
                    className={`${selectClass} mt-0.5`}
                  />
                  {hint && <p className="mt-0.5 text-xs text-fog">{hint}</p>}
                </div>
              ))}
            </div>
          </Collapsible>
        </div>
        <p className="mt-2 text-xs text-fog tnum">
          Searching {candidates.length.toLocaleString()} of {echoes.length.toLocaleString()} echoes, in every layout
          up to 12 cost (e.g. 4-4-1-1-1 and 4-3-3-1-1).
        </p>
        {searchProblem && <Alert tone="danger">{searchProblem}</Alert>}
        {showLockTip && (
          <p className="mt-1 text-xs text-fog">
            Tip: a 5-piece Sonata lock makes the search many times faster (a 2+2 lock helps much less). If you already
            know the set you want, pick it above.
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleRun}
            disabled={!canRun}
            title={blocks.length === 0 ? 'Add rotation actions first' : undefined}
            className={`${btnPrimary} w-full px-5 py-2 sm:w-auto`}
          >
            Find best builds
          </button>
          {status.kind === 'running' && (
            <button type="button" onClick={handleCancel} className={`${btnOutline} px-5 py-2`}>
              Cancel
            </button>
          )}
        </div>
        </>
      )}

      {status.kind === 'running' && <RunStatus evaluated={status.evaluated} total={status.total} />}
      {status.kind === 'error' && (
        <Alert tone="danger" className="mt-3">
          {status.message}
        </Alert>
      )}
      {status.kind === 'done' && result && (
        <div className="mt-3">
          {result.builds.length === 0 ? (
            <div className="space-y-1 text-xs text-fog">
              <p>No valid builds met all search conditions.</p>
              {result.unreachableMinimums ? (
                <p>No layout in this pool can reach {formatMinStats(result.unreachableMinimums)}. Lower these minimums or allow more Echoes.</p>
              ) : lastRun?.request.minStats && <p>Try lowering or clearing the minimums for {formatMinStats(lastRun.request.minStats)}.</p>}
              {count > 0 && <p>Release a pinned slot, undo exclusions or allow more Echo changes.</p>}
              {lockMode !== 'none' && <p>Try removing the Sonata lock. Duplicate Echo definitions count only once per set.</p>}
              {(excludeEquipped || effectiveMinLevel > 0) && <p>Try relaxing the level or equipment filters.</p>}
              <p>Check that five eligible Echoes fit within 12 cost.</p>
            </div>
          ) : (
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
          )}
          <p className="mt-3 text-xs text-fog tnum">
            Checked {result.evaluated.toLocaleString()} combos ({result.scored.toLocaleString()} scored in full)
            {result.prunedEchoes.length > 0 && `, pruned ${result.prunedEchoes.length} dominated echoes`}.
          </p>
        </div>
      )}
      </div>
    </Window>
  );
}
