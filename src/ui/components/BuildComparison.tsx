import { useEffect, useState } from 'react';
import type { OwnedEcho, Snapshot } from '../../data/schema.ts';
import { calculateRotation, type RotationInput } from '../../domain/rotation.ts';
import { computeAtk, computeDef, computeHp, computeStats } from '../../domain/stats.ts';
import { useCalculatorStore } from '../../state/calculator.ts';
import { useLibraryStore } from '../../state/library.ts';
import { sharedEchoToOwned } from '../../state/share.ts';
import { echoDisplayName, sonataName } from '../echoDisplay.ts';
import { formatStatValue, statLabel } from '../format.ts';
import { labelClass, selectClass } from './classes.ts';

type Context = Omit<RotationInput, 'echoes' | 'mainEchoId'>;
interface Props {
  context: Context;
  snapshot: Snapshot;
  inventory: Map<string, OwnedEcho>;
  picks: readonly (string | null)[];
  optimized?: string[];
}

interface Option {
  key: string;
  label: string;
  echoes: OwnedEcho[];
  reference?: boolean;
}

/** Derive both columns from one live context, never a stored score. */
function measure(context: Context, echoes: OwnedEcho[]) {
  if (echoes.length !== 5 || new Set(echoes.map((e) => e.id)).size !== 5) {
    return { error: 'Choose five distinct Echoes. Empty or missing slots cannot be scored.' };
  }
  if (echoes.reduce((sum, e) => sum + e.cost, 0) > 12) return { error: 'This loadout exceeds 12 cost.' };
  try {
    const { sheet, baseAtk, baseHp, baseDef } = computeStats({ ...context, echoes, mainEcho: echoes[0] });
    const stats = {
      ATK: computeAtk(baseAtk.character, baseAtk.weapon, sheet),
      HP: computeHp(baseHp.character, sheet),
      DEF: computeDef(baseDef.character, sheet),
      'Crit Rate': sheet.critRate,
      'Crit DMG': sheet.critDmg,
      'ER bonus': sheet.energyRegen,
      [context.character.attribute + ' DMG']: sheet[`dmgBonus:${context.character.attribute}`],
    };
    if (!context.blocks.length) return { stats };
    try {
      const { dpr } = calculateRotation({ ...context, echoes, mainEchoId: echoes[0].id });
      return { stats, dpr };
    } catch (err) {
      return { stats, error: err instanceof Error ? err.message : 'Could not score the rotation.' };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Could not calculate stats.' };
  }
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

function StatRow({ name, a, b, ratio = false }: { name: string; a: number; b: number; ratio?: boolean }) {
  const formatter = ratio ? percent : number;
  const delta = b - a;
  const rounded = Math.round(delta * (ratio ? 1000 : 10));
  return (
    <tr className="border-t border-line">
      <th scope="row" className="py-1.5 text-left font-medium">{name}</th>
      <td>{formatter.format(a)}</td>
      <td>{formatter.format(b)}</td>
      <td className={rounded === 0 ? 'text-fog' : 'font-bold text-accent-text'}>
        {rounded > 0 ? '+' : ''}{rounded === 0 ? '0' : number.format(ratio ? delta * 100 : delta)}{ratio ? ' pp' : ''}
      </td>
    </tr>
  );
}

function ComparisonBody({ context, inventory, snapshot, picks, optimized }: Props) {
  const builds = useLibraryStore((s) => s.builds);
  const shared = useCalculatorStore((s) => s.comparisonEchoes);
  const draft = useCalculatorStore((s) => s.draftSource);
  const [loadError, setLoadError] = useState(false);
  const [left, setLeft] = useState(() => {
    const complete = picks.length === 5 && new Set(picks).size === 5 && picks.every((id) => id && inventory.has(id));
    if (!optimized || complete) return 'picks';
    if (draft && shared) return 'shared';
    const worn = [...inventory.values()].filter((e) => e.equippedTo === context.character.id);
    return worn.length === 5 ? 'equipped' : 'picks';
  });
  const [right, setRight] = useState(optimized ? 'optimized' : '');
  const [main, setMain] = useState('');
  useEffect(() => {
    const library = useLibraryStore.getState();
    if (!library.loaded) void library.load().catch(() => setLoadError(true));
  }, []);

  const resolve = (ids: readonly (string | null)[]) =>
    ids.map((id) => id === null ? undefined : inventory.get(id)).filter((e) => e !== undefined);
  const equipped = [...inventory.values()].filter((e) => e.equippedTo === context.character.id);
  const lead = equipped.find((e) => e.id === main) ?? equipped.find((e) => e.id === picks[0]) ?? equipped[0];
  const options: Option[] = [{ key: 'picks', label: 'Calculator picks', echoes: resolve(picks) }];
  if (optimized) options.push({ key: 'optimized', label: 'Optimized result', echoes: resolve(optimized) });
  if (draft && shared) options.push({ key: 'shared', label: `Shared · ${draft}`, echoes: shared, reference: true });
  if (equipped.length === 5) options.push({
    key: 'equipped', label: 'Equipped now', echoes: [lead, ...equipped.filter((e) => e !== lead)],
  });
  for (const build of builds) {
    if (build.characterId !== context.character.id) continue;
    options.push({
      key: `build:${build.id}`, label: `${build.reference ? 'Reference' : 'Saved'} · ${build.name}`,
      echoes: build.reference?.echoes.map(sharedEchoToOwned) ?? resolve(build.echoIds), reference: !!build.reference,
    });
  }

  const a = options.find((o) => o.key === left);
  const b = right ? options.find((o) => o.key === right) : options[1];
  const first = a && measure(context, a.echoes);
  const second = b && measure(context, b.echoes);
  const picker = (label: string, option: Option | undefined, set: (key: string) => void) => (
    <label className={`${labelClass} min-w-0`}>{label}
      <select className={`${selectClass} mt-1`} value={option?.key ?? ''} onChange={(e) => set(e.target.value)}>
        <option value="" disabled>Choose a build…</option>
        {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
      </select>
    </label>
  );
  function items(side: Option, other: Option) {
    const different = (e: OwnedEcho) => side.key !== other.key &&
      (side.reference || other.reference || !other.echoes.some((item) => item.id === e.id));
    return (
      <ol className="min-w-0 space-y-1">
        {side.echoes.map((echo, i) => (
          <li key={echo.id} className="break-words border-t border-line py-1">
            <span className="font-bold">{i + 1}. {echoDisplayName(snapshot, echo)}</span>
            {different(echo) && <span className="ml-1 font-bold text-accent-text">{side.reference ? 'Reference' : side === a ? 'Out' : 'In'}</span>}
            {!different(echo) && i === 0 && echo.id !== other.echoes[0].id && <span className="ml-1 font-bold text-accent-text">Main changes</span>}
            <p className="text-fog">{sonataName(snapshot, echo.sonataId)} · +{echo.level} · {statLabel(echo.mainStat.stat)} {formatStatValue(echo.mainStat.stat, echo.mainStat.value)}</p>
          </li>
        ))}
      </ol>
    );
  }
  return (
    <div className="mt-2 text-xs text-ink">
      <p className="text-fog">Compare Echoes using {context.character.name}, {context.weapon.name} and the current Calculator settings. Stats exclude rotation buffs.</p>
      {loadError && <p role="alert">Could not load saved builds.</p>}
      <div className="my-3 grid gap-2 sm:grid-cols-2">
        {picker('Build A', a, setLeft)}
        {picker('Build B', b, setRight)}
      </div>
      {(a?.key === 'equipped' || b?.key === 'equipped') && (
        <label className={labelClass}>Equipped main Echo (choose slot 1)
          <select className={`${selectClass} mb-2 mt-1`} value={lead.id} onChange={(e) => setMain(e.target.value)}>
            {equipped.map((e) => <option key={e.id} value={e.id}>{echoDisplayName(snapshot, e)} · +{e.level}</option>)}
          </select>
        </label>
      )}
      {options.length === 1 && <p>Save a build, equip five Echoes, or open a shared build with “Optimize with my Echoes” to compare.</p>}
      {first?.error && <p className="text-ember-ink">Build A — {first.error}</p>}
      {second?.error && <p className="text-ember-ink">Build B — {second.error}</p>}
      {a && b && first?.stats && second?.stats && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-right tnum" aria-label="Build comparison">
              <thead className="bg-panel-2"><tr><th className="py-1 text-left">Stat</th><th>A</th><th>B</th><th>B − A</th></tr></thead>
              <tbody>
                {first.dpr !== undefined && second.dpr !== undefined && <StatRow name="Rotation DPR" a={first.dpr} b={second.dpr} />}
                {Object.entries(first.stats).map(([name, value]) => (
                  <StatRow key={name} name={name} a={value} b={second.stats[name]} ratio={!['ATK', 'HP', 'DEF'].includes(name)} />
                ))}
              </tbody>
            </table>
          </div>
          <p className="my-2 text-fog">pp = percentage points. {context.blocks.length === 0 && 'Add actions to compare rotation damage.'}</p>
          {(a.reference || b.reference) && <p className="mb-2 text-fog">Shared Echoes are separate copies. Check their values before planning swaps.</p>}
          <div className="grid grid-cols-2 gap-3">{items(a, b)}{items(b, a)}</div>
        </>
      )}
    </div>
  );
}

export function BuildComparison(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <details className={props.optimized ? 'mt-2' : 'mt-3 px-card bg-panel p-3'} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer font-display text-lg font-semibold text-ink">{props.optimized ? 'Compare this result' : 'Compare builds'}</summary>
      {open && <ComparisonBody {...props} />}
    </details>
  );
}
