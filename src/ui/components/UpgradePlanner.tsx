import { useEffect, useRef, useState } from 'react';
import { findEchoDef } from '../../data/index.ts';
import type { OwnedEcho, Snapshot } from '../../data/schema.ts';
import { rollValueBlocks } from '../../domain/rollValue.ts';
import type { RotationInput } from '../../domain/rotation.ts';
import type { Plan, PlanInput, PlanResponse } from '../../optimizer/upgrade.ts';
import { useCalculatorStore } from '../../state/calculator.ts';
import { echoDisplayName, echoScore, sonataName } from '../echoDisplay.ts';
import { formatMinStats, formatStatValue, statLabel } from '../format.ts';
import { parseMinStatTexts } from '../minStatFields.ts';
import { btnGhost, btnPrimary, labelClass, selectClass } from './classes.ts';
import { Collapsible } from './Collapsible.tsx';
import { Alert, SegmentMeter } from './ui.tsx';

interface Props {
  context: Omit<RotationInput, 'echoes' | 'mainEchoId'>;
  picks: readonly (string | null)[];
  inventory: Map<string, OwnedEcho>;
  snapshot: Snapshot;
}

const dpr = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 1 });
function change(before: number, after: number): string {
  const delta = after - before;
  const sign = delta > 0 ? '+' : '';
  return `${sign}${dpr(delta)} DPR${before > 0 ? ` (${sign}${dpr(100 * delta / before)}%)` : ''}`;
}

export function UpgradePlanner(props: Props) {
  return (
    <div className="mt-4 px-card bg-panel p-4">
      <Collapsible title="Echo upgrades and farming">
        <Planner {...props} />
      </Collapsible>
    </div>
  );
}

function Planner({ context, picks, inventory, snapshot }: Props) {
  const [selected, setSelected] = useState<string | null>(null);
  const [farmSet, setFarmSet] = useState('');
  const minTexts = useCalculatorStore((s) => s.minStatTexts);
  const mins = parseMinStatTexts(minTexts);
  const echoes = picks.map((id) => id && inventory.get(id)).filter((e): e is OwnedEcho => !!e);
  const unfinished = [...inventory.values()].filter((e) => e.rarity === 5 && (e.level < 25 || e.substats.length < 5));
  const chosen = selected === null
    ? unfinished.find((e) => picks.includes(e.id)) ?? unfinished[0]
    : unfinished.find((e) => e.id === selected);
  const quality = chosen && echoScore(chosen);
  const set = snapshot.sonataSets.find((s) => s.id === farmSet)?.id;
  if (echoes.length !== 5 || new Set(picks).size !== 5 || !context.blocks.length) {
    return <p className="text-sm text-fog">Pick five different Echoes and add a damaging action to compare upgrades.</p>;
  }
  // Changing scoring inputs replaces the entire run, including its worker.
  const key = JSON.stringify([snapshot.snapshotVersion, snapshot.fetchedAt, context.roster, context.enemy,
    context.blocks, context.buffs, context.globalBuffIds, context.crit, context.resonanceMode,
    context.rotationTime, echoes, chosen, set, minTexts]);
  return (
    <div className="space-y-3 text-sm text-ink">
      <p className="text-xs text-fog">Test one slot at a time against your current rotation. This preview leaves your inventory and loadout unchanged.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={`${labelClass} min-w-0`}>Unfinished 5★ Echo
          <select className={`${selectClass} mt-1`} value={chosen?.id ?? ''} onChange={(e) => setSelected(e.target.value)}>
            <option value="">Farming only</option>
            {unfinished.map((e, i) => (
              <option key={e.id} value={e.id}>
                {picks.includes(e.id) ? `Slot ${picks.indexOf(e.id) + 1}` : `#${i + 1}`} · {echoDisplayName(snapshot, e)} +{e.level} · {sonataName(snapshot, e.sonataId)} · {statLabel(e.mainStat.stat)}
              </option>
            ))}
          </select>
        </label>
        <label className={`${labelClass} min-w-0`}>Sonata to farm
          <select className={`${selectClass} mt-1`} value={set ?? ''} onChange={(e) => setFarmSet(e.target.value)}>
            <option value="">All Sonatas</option>
            {snapshot.sonataSets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
      </div>
      {chosen ? (
        <div className="space-y-1">
          <p className="flex flex-wrap items-center gap-2">
            <strong>{echoDisplayName(snapshot, chosen)} +{chosen.level}</strong>
            {quality != null && <><SegmentMeter total={10} filled={rollValueBlocks(quality)} label="Current roll quality" /> {Math.round(quality)}/100 roll quality</>}
          </p>
          <p className="text-xs text-fog">{chosen.substats.map((s) => `${statLabel(s.stat)} ${formatStatValue(s.stat, s.value)}`).join(' · ') || 'No recorded rolls'} · {5 - chosen.substats.length} open</p>
        </div>
      ) : unfinished.length === 0 && <p className="text-xs text-fog">No unfinished 5★ Echoes in inventory. You can still check farming targets.</p>}
      {!mins.ok ? <Alert tone="danger">{mins.message}</Alert> : (
        <>
          <p className="text-xs text-fog">Uses the 12-cost cap and any required slot 1 skill. Optimizer pins and filters are separate.{mins.minStats && ` Required minimums for final results: ${formatMinStats(mins.minStats)}.`}</p>
          <Run key={key} input={{
            rotation: { ...context, echoes }, candidate: chosen, minimums: mins.minStats, farmSet: set,
            definitions: snapshot.echoDefs.map(({ id, cost, allowedMainStats, sonataIds }) => ({ id, cost, allowedMainStats, sonataIds })),
          }} inventory={inventory} snapshot={snapshot} />
        </>
      )}
    </div>
  );
}

function Run({ input, inventory, snapshot }: { input: PlanInput; inventory: Map<string, OwnedEcho>; snapshot: Snapshot }) {
  const worker = useRef<Worker | null>(null);
  const [running, setRunning] = useState(false);
  const [response, setResponse] = useState<PlanResponse | null>(null);
  useEffect(() => () => {
    worker.current?.terminate();
    worker.current = null;
  }, []);

  function stop() {
    worker.current?.terminate();
    worker.current = null;
    setRunning(false);
  }
  function start() {
    setResponse(null);
    try {
      const job = new Worker(new URL('../../optimizer/upgrade.worker.ts', import.meta.url), { type: 'module' });
      worker.current = job;
      setRunning(true);
      const finish = (result: PlanResponse) => {
        if (worker.current !== job) return;
        stop();
        setResponse(result);
      };
      job.onmessage = (event: MessageEvent<PlanResponse>) => finish(event.data);
      job.onerror = job.onmessageerror = () => finish({ error: 'Could not run the planner. Reload and try again.' });
      job.postMessage(input);
    } catch {
      stop();
      setResponse({ error: 'Could not start the planner. Reload and try again.' });
    }
  }

  return (
    <>
      {running ? <p role="status">Checking legal swaps… <button className={btnGhost} type="button" onClick={stop}>Cancel analysis</button></p>
        : <button type="button" className={btnPrimary} onClick={start}>Analyze upgrades</button>}
      {response && ('error' in response ? <Alert tone="danger">{response.error}</Alert>
        : <Results plan={response.plan} input={input} inventory={inventory} snapshot={snapshot} />)}
    </>
  );
}

function Results({ plan, input, inventory, snapshot }: {
  plan: Plan; input: PlanInput; inventory: Map<string, OwnedEcho>; snapshot: Snapshot;
}) {
  const { upgrade, baseline, targets } = plan;
  const slotLabel = (slot: number) => `Slot ${slot + 1} · ${echoDisplayName(snapshot, input.rotation.echoes[slot])}`;
  return (
    <div className="space-y-3">
      {plan.issue && <Alert tone="info">{plan.issue}</Alert>}
      {upgrade && (
        <div className="border-2 border-line bg-canvas p-3">
          <h4 className="font-display text-lg font-semibold">Upgrade potential</h4>
          <p className="mt-1 text-xs">{slotLabel(upgrade.slot)} · {input.candidate?.id === input.rotation.echoes[upgrade.slot].id
            ? 'Upgrade in place' : upgrade.best > baseline ? 'Potential replacement' : 'Keep your current piece'}</p>
          <p className="my-1 font-display text-xl font-semibold text-accent-text tnum">{change(baseline, upgrade.best)}</p>
          <dl className="grid grid-cols-[1fr_auto] gap-x-2 text-xs tnum">
            <dt>Current rotation</dt><dd>{dpr(baseline)} DPR</dd>
            <dt>Selected Echo as recorded</dt><dd>{dpr(upgrade.asIs)} DPR</dd>
            <dt>+25 with existing rolls</dt><dd>{dpr(upgrade.leveled)} DPR</dd>
            <dt className="font-bold">+25 with best remaining rolls</dt><dd className="font-bold">{dpr(upgrade.best)} DPR</dd>
          </dl>
          <p className="mt-2 text-xs">{upgrade.rolls.map((s) => `${statLabel(s.stat)} +${formatStatValue(s.stat, s.value)}`).join(' · ') || 'All five lines are fixed.'}</p>
          <p className="mt-1 text-xs text-fog">Both +25 scores use reference values for both main stats. Best case keeps existing rolls and adds top tiers to open lines. Roll odds are unknown.</p>
        </div>
      )}
      <div>
        <h4 className="font-display text-lg font-semibold">Farming targets</h4>
        <p className="text-xs text-fog">Best gain per slot with both pieces at 5★ +25 and matching recorded substats. Each swap stands alone. Actual drops will roll differently.</p>
        {plan.skippedSlots.length > 0 && <p className="mt-2 text-xs text-fog">Skipped slots {plan.skippedSlots.map((i) => i + 1).join(', ')}. Check rarity and main stats against the 5★ tables.</p>}
        {targets.length === 0 && <p className="mt-2">No qualifying single swap improved damage under these assumptions.</p>}
        <ol className="mt-2 space-y-2">
          {targets.map((t) => {
            const matching = [...inventory.values()].filter((e) => e.rarity === 5 && e.cost === t.cost && t.definitions.includes(e.echoDefId)
              && e.sonataId === t.sonataId && e.mainStat.stat === t.mainStat.stat && !input.rotation.echoes.some((x) => x.id === e.id));
            const names = t.definitions.map((id) => findEchoDef(snapshot, id)?.name ?? id);
            return (
              <li key={t.slot} className="border-t border-line pt-2">
                <div className="flex flex-wrap justify-between gap-1">
                  <strong>{slotLabel(t.slot)}</strong>
                  <strong className="text-accent-text tnum">{change(t.before, t.after)}</strong>
                </div>
                <p>{sonataName(snapshot, t.sonataId)} · {t.cost} cost · {statLabel(t.mainStat.stat)} {formatStatValue(t.mainStat.stat, t.mainStat.value)}</p>
                {names.length > 2 ? <details className="text-xs text-fog">
                  <summary className="cursor-pointer">{names[0]} or {names.length - 1} other Echoes</summary>
                  <p>{names.slice(1).join(' · ')}</p>
                </details> : <p className="text-xs text-fog">{names.join(' or ')}</p>}
                {matching.length > 0 && <p className="mt-1 text-xs font-bold">Check inventory first. {matching.length} matching {matching.length === 1 ? 'copy' : 'copies'} outside this loadout, including {echoDisplayName(snapshot, matching[0])} +{matching[0].level}.</p>}
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}
