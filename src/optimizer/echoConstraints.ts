import type { OwnedEcho } from '../data/schema.ts';
import type { SonataLock } from './search.ts';

/** Owned IDs only. These constraints travel with a search, never a saved objective. */
export interface EchoConstraints {
  requiredIds?: readonly string[];
  excludedIds?: readonly string[];
  /** Zero-based slot order, with null for free positions. */
  pinnedSlots?: readonly (string | null)[];
  /** Reordering the same five Echoes consumes no changes. */
  changeLimit?: { currentIds: readonly string[]; maxChanges: number };
}

export function compileConstraints(input: EchoConstraints) {
  const slots = input.pinnedSlots ?? [];
  const pinned = slots.filter((id): id is string => id !== null);
  const required = new Set([...pinned, ...(input.requiredIds ?? [])]);
  const excluded = new Set(input.excludedIds);
  const main = slots[0] ?? undefined;
  const secondary = new Set(slots.slice(1));
  const limit = input.changeLimit;
  const minCurrent = 5 - (limit?.maxChanges ?? 5);
  const current = new Set(limit?.currentIds);
  const protectedIds = new Set([...required, ...current]);
  const canLead = (e: OwnedEcho) => main === undefined ? !secondary.has(e.id) : e.id === main;
  const accepts = (combo: OwnedEcho[]) =>
    combo.filter((e) => required.has(e.id)).length === required.size &&
    combo.filter((e) => current.has(e.id)).length >= minCurrent;
  return { required, excluded, main, current, minCurrent, protectedIds, canLead, accepts };
}

export type CompiledConstraints = ReturnType<typeof compileConstraints>;

/** Necessary conditions only. A successful preflight does not promise a feasible build. */
export function constraintProblem(
  echoes: readonly OwnedEcho[], input: EchoConstraints, lock: SonataLock, budget: number, source?: string,
  setName: (id: string) => string = (id) => id,
): string | undefined {
  const { required, excluded, main, current, minCurrent, canLead } = compileConstraints(input);
  const slots = input.pinnedSlots ?? [];
  const pins = slots.filter((id) => id !== null);
  if (slots.length > 5 || new Set(pins).size !== pins.length) return 'Pin each Echo to just one of the five slots.';
  if (required.size > 5) return 'Only five Echoes fit. Remove a requirement or unpin a slot.';
  if (input.changeLimit && (current.size !== 5 || input.changeLimit.currentIds.length !== 5 ||
      !Number.isInteger(minCurrent) || minCurrent < 0 || minCurrent > 5)) {
    return 'Pick five different Echoes in Calculator or clear the change limit.';
  }
  const pool = echoes.filter((e) => !excluded.has(e.id));
  const byId = new Map(pool.map((e) => [e.id, e]));
  for (const id of required) {
    if (excluded.has(id)) return 'A required Echo is excluded. Undo its exclusion or remove the pin.';
    if (!byId.has(id)) return 'A required Echo is unavailable. Check the level and equipment filters or remove the pin.';
  }
  if (pool.length < 5) return 'Fewer than five Echoes remain. Lower the minimum level, allow equipped Echoes or undo exclusions.';
  const fixed = pool.filter((e) => required.has(e.id));
  if (main && source && byId.get(main)?.echoDefId !== source) {
    return `The Echo skill needs ${source} in slot 1. Unpin the main Echo or change the skill.`;
  }
  const needs: [string, number][] = lock.mode === 'five' ? [[lock.setId, 5]]
    : lock.mode === 'twoPlusTwo' ? [[lock.setIdA, 2], [lock.setIdB, 2]] : [];
  let missing = 0;
  for (const [set, count] of needs) {
    const distinct = (items: OwnedEcho[]) => new Set(items.filter((e) => e.sonataId === set).map((e) => e.echoDefId)).size;
    const available = distinct(pool);
    if (available < count) {
      return `${setName(set)} needs ${count} distinct Echo definitions. ${available} ${available === 1 ? 'remains' : 'remain'} after filters. Loosen the filters or change the Sonata lock.`;
    }
    missing += Math.max(0, count - distinct(fixed));
  }
  if (missing > 5 - fixed.length) return 'The pins leave too few slots for distinct Sonata pieces. Unpin an Echo or loosen the Sonata lock.';
  const eligible = lock.mode === 'five' ? pool.filter((e) => e.sonataId === lock.setId) : pool;
  if (source && !eligible.some((e) => e.echoDefId === source && canLead(e) && (fixed.length < 5 || required.has(e.id)))) {
    return `This rotation needs ${source} in slot 1. Check pins, exclusions, filters and the Sonata lock.`;
  }
  if (eligible.filter((e) => current.has(e.id)).length < minCurrent ||
      fixed.filter((e) => !current.has(e.id)).length > 5 - minCurrent) {
    return 'Too few current Echoes can stay. Increase the change limit or check pins, filters and exclusions.';
  }
  // Lower bound on cost. Count the cheapest available copies without
  // sorting the inventory every time a filter changes.
  let cost = fixed.reduce((sum, e) => sum + e.cost, 0);
  let left = 5 - fixed.length;
  for (const price of [1, 3, 4]) {
    for (const echo of eligible) {
      if (!left) break;
      if (echo.cost !== price || required.has(echo.id)) continue;
      cost += price;
      left--;
    }
  }
  if (cost > budget) {
    return `Even the cheapest remaining layout exceeds ${budget} cost. Release a pin or allow lower-cost Echoes.`;
  }
  return undefined;
}

/** Reserve fixed positions before filling gaps, including a scorer-selected main. */
export function orderedEchoIds(
  ids: readonly string[], main: string | undefined, slots: readonly (string | null)[] = [],
  current: readonly (string | null)[] = [],
): [string, string, string, string, string] {
  const order = Array.from({ length: 5 }, (_, i) => slots[i] ?? null);
  if (main) order[0] = main;
  // Reuse all other positions that still fit, including a zero-change run.
  for (let i = 0; i < order.length; i++) {
    const id = current[i];
    if (!order[i] && id && ids.includes(id) && !order.includes(id)) order[i] = id;
  }
  const free = ids.filter((id) => !order.includes(id)).sort();
  return order.map((id) => id ?? free.shift()!) as [string, string, string, string, string];
}
