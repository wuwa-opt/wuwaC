import { buffOnlyProblem } from '../domain/rotation.ts';
import type {
  CharacterData,
  OwnedEcho,
  RosterEntry,
  SonataSetData,
  StatKey,
  WeaponData,
} from '../data/schema.ts';
import type { ResonanceMode } from '../domain/characterMods.ts';
import type { EnemyProfile } from '../domain/damage.ts';
import type { ObjectiveSpec } from '../domain/objectives.ts';
import type { ComputeStatsResult, StatSheet } from '../domain/stats.ts';
import { computeStats, hasMainEchoBonus } from '../domain/stats.ts';
import { prepareObjective } from '../domain/objectives.ts';
import { compileConstraints, constraintProblem, type CompiledConstraints, type EchoConstraints } from './echoConstraints.ts';
import { pruneDominated, pruneInputs } from './prune.ts';

/**
 * Optimizer layer: Echo-combination search (reference doc §7).
 * Pure functions over domain math; hosted off the main thread by worker.ts.
 */

export type SonataLock =
  | { mode: 'none' }
  | { mode: 'five'; setId: string }
  | { mode: 'twoPlusTwo'; setIdA: string; setIdB: string };

/** Optional kit state for expected-damage objectives (same fields as ScoreContext). */
export interface KitStateRequest {
  targetStatusStacks?: number;
  conviction?: number;
  targetHavocBaneStacks?: number;
  blazesConsumed?: number;
  nightfallBlazes?: number;
  ringsConsumed?: number;
  voiceFlux?: boolean;
  wovenMyriad?: boolean;
  sealMaster?: boolean;
  tuneStrainStacks?: number;
}

export interface OptimizeRequest {
  echoConstraints?: EchoConstraints;
  costBudget: 10 | 12;
  sonataLock: SonataLock;
  objective: ObjectiveSpec;
  /**
   * Sheet-level minimums (e.g. critRate >= 0.7). Empty/absent = no filter.
   * Checked per slot-1 choice: a combo qualifies with its best-scoring
   * main Echo among those whose sheet meets every minimum.
   */
  minStats?: Partial<Record<StatKey, number>>;
  topN: number;
  /** Exhaustive baseline can skip pruning (tests, debugging). Default true. */
  prune?: boolean;
  /** Kit state for expected-damage scoring. Absent = zeros = context-free. */
  kitState?: KitStateRequest;
}

export interface SearchData {
  character: CharacterData;
  weapon: WeaponData;
  roster: RosterEntry;
  /** Candidate pool (ownership pre-filtered by the caller). */
  echoes: OwnedEcho[];
  sonataSets: SonataSetData[];
  enemy: EnemyProfile;
  /** Required when the character has Resonance Modes (dual-mode kits). */
  resonanceMode?: ResonanceMode;
}

export interface RankedBuild {
  /** Exactly 5 echo ids, sorted for determinism. */
  echoIds: string[];
  score: number;
  sheet: StatSheet;
  warnings: string[];
  /** Transcribed assumptions applied to the sheet (from computeStats). */
  appliedAssumptions: string[];
  /** Winning slot-1 Echo id for a required skill or a score-improving main bonus. */
  mainEchoId?: string;
}

export interface SearchResult {
  /** Requested thresholds proven out of reach by every legal cost pattern. */
  unreachableMinimums?: Partial<Record<StatKey, number>>;
  builds: RankedBuild[];
  /**
   * Combos covered: every cost-legal combo of the searched pool (pruned,
   * and narrowed to the locked set for a 5-piece lock), each either scored
   * or proven unable to reach the top N. Equals `total` once the search
   * completes. With no Sonata lock this is the number of legal combos.
   */
  evaluated: number;
  /** Combos whose stats were actually assembled and scored. */
  scored: number;
  /** Cost-legal combos in the searched pool (the progress denominator). */
  total: number;
  /** Candidate ids dropped by dominance pruning. */
  prunedEchoes: string[];
}

export interface ProgressUpdate {
  /** Combos covered so far (reaches `total`). */
  evaluated: number;
  total: number;
}

/** One slice of the search space, for splitting a run across workers. */
export interface SearchShard {
  index: number;
  count: number;
}

/** Optional hooks for sharing improving leaderboard thresholds across shards. */
export interface SearchHooks {
  /**
   * Read an external lower bound on the N-th best score (e.g. broadcast from
   * sibling shards). Only ever tightens cuts (`bound + slack < threshold`);
   * ties are never cut, so exact tie-breaking and `searchReference`
   * equivalence are preserved.
   */
  getExternalThreshold?: () => number;
  /** Fired whenever this shard's own N-th score strictly rises. */
  onThreshold?: (threshold: number) => void;
}

/** Which owned echoes enter the search. Defaults keep every echo. */
export interface CandidateFilter {
  /** Drop echoes equipped on a different character (`equippedTo`). */
  excludeEquippedElsewhere?: boolean;
  /** Drop echoes below this level (0–25). */
  minLevel?: number;
}

/** The candidate pool for `characterId` under `filter` (input order kept). */
export function selectCandidates(
  echoes: readonly OwnedEcho[],
  characterId: string,
  filter: CandidateFilter = {},
): OwnedEcho[] {
  const minLevel = filter.minLevel ?? 0;
  return echoes.filter(
    (e) =>
      e.level >= minLevel &&
      !(filter.excludeEquippedElsewhere === true && e.equippedTo !== null && e.equippedTo !== characterId),
  );
}

/**
 * Everything the exact scorer and both search strategies share: request
 * validation, the pruned candidate list, and per-combo exact scoring.
 */
interface Prepared {
  constraints?: CompiledConstraints;
  requiredDef?: string;
  kept: OwnedEcho[];
  pruned: string[];
  minEntries: [StatKey, number][];
  /** Stats that can affect the objective or minimums (active search vector keys). */
  activeKeys: StatKey[];
  /** Per-active-stat polarity (`+1` higher is better, `-1` lower is better, `0` bidirectional). */
  activePolarities: Int8Array;
  /** Fixed base sheet (`stats([]).sheet`), reused as the template for bound evaluation. */
  fixedSheet: StatSheet;
  /** Score a sheet with the request's objective and fixed context. */
  score: (sheet: StatSheet) => number;
  /**
   * Exact per-combo scoring through `computeStats` (the definition every
   * strategy must reproduce). `combo` must be in kept order.
   */
  scoreCombo: (combo: OwnedEcho[]) => { build: RankedBuild | null; baseline: StatSheet };
  /** computeStats with explicit echoes/main (used to derive the decomposition). */
  stats: (echoes: OwnedEcho[], mainEcho?: OwnedEcho) => ComputeStatsResult;
}

function prepare(data: SearchData, request: OptimizeRequest): Prepared {
  if (!Number.isInteger(request.topN) || request.topN < 1) {
    throw new Error(`topN must be a positive integer, got ${request.topN}`);
  }
  if (request.costBudget !== 10 && request.costBudget !== 12) {
    throw new Error(`cost budget must be 10 or 12, got ${request.costBudget}`);
  }
  const { character, weapon, roster, enemy } = data;
  if (request.objective.kind === 'rotation-dpr') {
    const problem = buffOnlyProblem(character, request.objective.blocks);
    if (problem) throw new Error(problem);
  }
  const minEntries = Object.entries(request.minStats ?? {}) as [StatKey, number][];
  const extraKeys: StatKey[] = minEntries.map(([stat]) => stat);
  if ((request.kitState?.tuneStrainStacks ?? 0) > 0) extraKeys.push('tuneBreakBoost');
  const { requiredDef, skill, relevantStats, isMainCarrier, polarityOf } = pruneInputs(
    character,
    request.objective,
    extraKeys,
  );
  const activeSet = new Set<StatKey>(relevantStats);
  for (const [stat] of minEntries) activeSet.add(stat);
  const activeKeys = [...activeSet];
  const activePolarities = new Int8Array(activeKeys.length);
  for (let i = 0; i < activeKeys.length; i += 1) activePolarities[i] = polarityOf(activeKeys[i]);

  const lock = request.sonataLock;
  const constraints = request.echoConstraints && compileConstraints(request.echoConstraints);
  const pool = constraints?.excluded.size ? data.echoes.filter((e) => !constraints.excluded.has(e.id)) : data.echoes;
  const impossible = request.echoConstraints
    ? constraintProblem(data.echoes, request.echoConstraints, lock, request.costBudget, requiredDef) !== undefined
    : requiredDef !== undefined && !pool.some((e) =>
        e.echoDefId === requiredDef && (lock.mode !== 'five' || e.sonataId === lock.setId));
  const { kept, pruned } = impossible ? { kept: [], pruned: [] } : request.prune ?? true
    ? pruneDominated(pool, relevantStats, {
        protectedIds: constraints?.protectedIds,
        costBudget: request.costBudget,
        topN: request.topN,
        isMainCarrier,
        polarityOf,
      })
    : { kept: pool, pruned: [] as string[] };

  const stats = (echoes: OwnedEcho[], mainEcho?: OwnedEcho): ComputeStatsResult =>
    computeStats({ character, weapon, roster, echoes, sonataSets: data.sonataSets, mainEcho });
  // Base ATK/HP/DEF depend only on the roster, never on the echoes.
  const bases = stats([]);
  const scoreContext = {
    skill,
    skills: character.skills,
    characterId: character.id,
    attribute: character.attribute,
    resonanceChain: roster.resonanceChain,
    attackerLevel: roster.level,
    enemy,
    resonanceMode: data.resonanceMode,
    ...request.kitState,
    baseAtk: bases.baseAtk,
    baseHp: bases.baseHp,
    baseDef: bases.baseDef,
  };
  const score = prepareObjective(request.objective, scoreContext);
  const meetsMinimums = (sheet: StatSheet): boolean =>
    minEntries.every(([stat, minimum]) => sheet[stat] >= minimum);

  const scoreCombo = (combo: OwnedEcho[]): { build: RankedBuild | null; baseline: StatSheet } => {
    // Best-main selection: the baseline plus one rescore per distinct
    // carrier definition (transcribed main-slot bonus for this character).
    // Ties keep the earlier option (baseline first). Minimums are checked
    // per option, so a carrier that wins on score but misses a minimum
    // never hides one that meets it.
    const baselineResult = stats(combo);
    let best: { result: ComputeStatsResult; score: number } | null = null;
    let mainEchoId: string | undefined;
    if (!requiredDef && !constraints?.main && meetsMinimums(baselineResult.sheet)) {
      best = { result: baselineResult, score: score(baselineResult.sheet) };
    }
    const seenDefs = new Set<string>();
    for (const candidate of combo) {
      if (constraints && !constraints.canLead(candidate)) continue;
      if (seenDefs.has(candidate.echoDefId)) continue;
      seenDefs.add(candidate.echoDefId);
      if (requiredDef && candidate.echoDefId !== requiredDef) continue;
      if (!requiredDef && !constraints?.main && !hasMainEchoBonus(character.id, candidate.echoDefId)) continue;
      const result = stats(combo, candidate);
      if (!meetsMinimums(result.sheet)) continue;
      const rescored = score(result.sheet);
      if (best === null || rescored > best.score) {
        best = { result, score: rescored };
        mainEchoId = candidate.id;
      }
    }
    if (best === null) return { build: null, baseline: baselineResult.sheet };
    return {
      baseline: baselineResult.sheet,
      build: {
        echoIds: combo.map((e) => e.id).sort(),
        score: best.score,
        sheet: best.result.sheet,
        warnings: best.result.warnings,
        appliedAssumptions: best.result.appliedAssumptions,
        ...(mainEchoId === undefined ? {} : { mainEchoId }),
      },
    };
  };

  return { constraints, requiredDef, kept, pruned, minEntries, activeKeys, activePolarities, fixedSheet: bases.sheet, score, scoreCombo, stats };
}

/**
 * Reference search: the plain brute force over every unordered 5-combo of
 * the pruned pool, in lexicographic index order, with the incumbent kept
 * on score ties. Slow (it assembles every legal combo); kept as the oracle
 * that `searchExhaustive` must reproduce exactly (equivalence tests, bench).
 */
export function searchReference(
  data: SearchData,
  request: OptimizeRequest,
  onProgress?: (update: ProgressUpdate) => void,
): SearchResult {
  const prepared = prepare(data, request);
  const { kept } = prepared;
  const total = binomial(kept.length, 5);
  onProgress?.({ evaluated: 0, total });
  const top: RankedBuild[] = [];
  let evaluated = 0;
  let visited = 0;

  const consider = (combo: OwnedEcho[]): void => {
    visited += 1;
    onProgress?.({ evaluated: visited, total });
    if (combo.reduce((sum, e) => sum + e.cost, 0) > request.costBudget) return;
    if (!satisfiesLock(combo, request.sonataLock)) return;
    if (prepared.constraints && !prepared.constraints.accepts(combo)) return;
    evaluated += 1;
    const { build } = prepared.scoreCombo(combo);
    if (build !== null) insertBounded(top, build, request.topN);
  };

  const n = kept.length;
  for (let a = 0; a < n - 4; a += 1) {
    for (let b = a + 1; b < n - 3; b += 1) {
      for (let c = b + 1; c < n - 2; c += 1) {
        for (let d = c + 1; d < n - 1; d += 1) {
          for (let e = d + 1; e < n; e += 1) {
            consider([kept[a], kept[b], kept[c], kept[d], kept[e]]);
          }
        }
      }
    }
  }
  return { builds: top, evaluated, scored: evaluated, total, prunedEchoes: prepared.pruned };
}

/** Bounded descending leaderboard; ties keep the incumbent (lexicographic combo order wins). */
function insertBounded(top: RankedBuild[], build: RankedBuild, topN: number): void {
  if (top.length < topN) {
    top.push(build);
    top.sort((x, y) => y.score - x.score);
    return;
  }
  if (build.score > top[top.length - 1].score) {
    top[top.length - 1] = build;
    top.sort((x, y) => y.score - x.score);
  }
}

/**
 * Exact top-N search over unordered 5-echo combos (pruned pool).
 * Throws on malformed requests; returns empty builds when no combo qualifies.
 *
 * Returns exactly what `searchReference` (the plain brute force) returns:
 * same builds, scores, sheets and tie order. Ranking is score descending,
 * then the combo's position in lexicographic order over the pruned pool
 * (the brute force's visiting order), so the enumeration order is free.
 *
 * How it stays fast:
 * - Enumerates by cost pattern (multisets of 5 pool costs within the
 *   budget, derived in `costPatterns`), so cost-illegal combos are never
 *   generated, and a 5-piece lock narrows the pool to that set.
 * - Additive decomposition: `computeStats` is the fixed character/weapon
 *   sheet plus one vector per echo, one per (set, distinct pieces) and one
 *   per main-slot def. The vectors are derived by calling `computeStats`
 *   (no stat math here) and the decomposition is verified on sample
 *   combos up front and on every exactly-scored combo; any mismatch falls
 *   back to scoring every combo exactly.
 * - Branch-and-bound: a partial combo's bound sheet adds, per stat, the
 *   largest values its remaining slots could take, the largest Sonata and
 *   main-slot gains reachable, and is scored once; the subtree is skipped
 *   when that bound (plus a float margin) is below the current N-th score
 *   or a minimum is unreachable. Valid because Sonata/main gains are
 *   checked non-negative and non-decreasing in pieces (else bounds are
 *   off), and because objective scores never decrease when a sheet stat
 *   rises — the same monotonicity the dominance pruning's swap step uses.
 * - The Sonata part of a bound (`addSetBound`) shares the remaining slots
 *   out among sets per stat, each slot to one set, and lets a set gain only
 *   as many pieces as it has distinct defs left among the remaining slots'
 *   candidates. A lone 4-cost of a set with a 1-piece bonus can't lift
 *   bounds once the 4-cost slots are filled; with ~37 sets in a real
 *   inventory, crediting every set's best bonus everywhere left bounds too
 *   loose to cut.
 * - The N-th score starts at `seedFloor`: an exact search over each cost's
 *   8 best echoes, so bounds cut from the first combo in every shard.
 * - Leaves are screened with the decomposed sheet; only combos that could
 *   enter the top N are re-scored exactly through `computeStats`.
 * - `shard` splits the work into deterministic slices (pattern × first two
 *   echoes, dealt by position) so worker.ts can run them in parallel and
 *   merge the top-Ns.
 *
 * Scaling (measured 2026-10-22, `npm run bench`, top 5, budget 12, one
 * thread unless noted, medians of 3; identical top-N to the reference
 * wherever both ran). Dominance pruning (prune.ts) is sound but weak — it
 * drops 0–82 echoes here — so the speed comes from the bounds:
 *   synthetic (Jiyan, expected liberation damage)  n=100 5s, n=200 31s,
 *                        n=300 95s (28s on 4 workers)
 *   realistic Lv25 (same objective)  n=100 0.6s, n=200 0.7s, n=300 1.1s
 *   seed (dev seeder, 37 sets, one-block rotation)  n=100 3.6s,
 *                        n=200 46s (12s on 8 workers); n=240 22s on
 *                        8 workers (341s before the Sonata bound above)
 * The synthetic generator draws any main stat for any cost, which keeps
 * per-stat maxima loose; real cost-restricted main stats bound far tighter.
 * Time per bound grows with the objective: an 11-block rotation costs
 * ~3x an expected-damage score.
 */
export function searchExhaustive(
  data: SearchData,
  request: OptimizeRequest,
  onProgress?: (update: ProgressUpdate) => void,
  shard: SearchShard = { index: 0, count: 1 },
  hooks?: SearchHooks,
): SearchResult {
  if (!Number.isInteger(shard.count) || shard.count < 1 || shard.index < 0 || shard.index >= shard.count) {
    throw new Error(`invalid shard ${shard.index}/${shard.count}`);
  }
  const prepared = prepare(data, request);
  const lock = request.sonataLock;
  const pool = lock.mode === 'five' ? prepared.kept.filter((e) => e.sonataId === lock.setId) : prepared.kept;
  const decomp = buildDecomposition(data, prepared, pool);
  const floor = seedFloor(data, request, prepared, decomp);
  try {
    return runPatternSearch(data, request, prepared, onProgress, shard, true, floor, decomp, hooks);
  } catch (err) {
    if (!(err instanceof DecompositionMismatch)) throw err;
    return runPatternSearch(data, request, prepared, onProgress, shard, false, floor, decomp, hooks);
  }
}

/**
 * Macrotask-yielding variant of `searchExhaustive` for multi-shard workers:
 * runs the exact same search engine in ~`sliceMs` synchronous slices and
 * yields between slices via `MessageChannel` so incoming sibling-shard
 * `threshold` messages are processed mid-search.
 */
export async function searchExhaustiveAsync(
  data: SearchData,
  request: OptimizeRequest,
  onProgress?: (update: ProgressUpdate) => void,
  shard: SearchShard = { index: 0, count: 1 },
  hooks?: SearchHooks,
  sliceMs = 12,
): Promise<SearchResult> {
  if (!Number.isInteger(shard.count) || shard.count < 1 || shard.index < 0 || shard.index >= shard.count) {
    throw new Error(`invalid shard ${shard.index}/${shard.count}`);
  }
  const prepared = prepare(data, request);
  const lock = request.sonataLock;
  const pool = lock.mode === 'five' ? prepared.kept.filter((e) => e.sonataId === lock.setId) : prepared.kept;
  const decomp = buildDecomposition(data, prepared, pool);
  const floor = seedFloor(data, request, prepared, decomp);
  const yielder = createYielder();
  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const runSliced = async (decompose: boolean): Promise<SearchResult> => {
    const runner = createPatternSearch(data, request, prepared, onProgress, shard, decompose, floor, decomp, hooks);
    while (true) {
      const start = now();
      let more: boolean;
      do {
        more = runner.step();
      } while (more && now() - start < sliceMs);
      if (!more) return runner.finish();
      await yielder.yieldNow();
    }
  };

  try {
    try {
      return await runSliced(true);
    } catch (err) {
      if (!(err instanceof DecompositionMismatch)) throw err;
      return await runSliced(false);
    }
  } finally {
    yielder.close();
  }
}

function createYielder(): { yieldNow: () => Promise<void>; close: () => void } {
  if (typeof MessageChannel !== 'undefined') {
    const channel = new MessageChannel();
    return {
      yieldNow: () =>
        new Promise<void>((resolve) => {
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(null);
        }),
      close: () => {
        channel.port1.onmessage = null;
        channel.port1.close();
        channel.port2.close();
      },
    };
  }
  return {
    yieldNow: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    close: () => undefined,
  };
}

/** The decomposed sheet disagreed with `computeStats`; rerun without it. */
class DecompositionMismatch extends Error {}

/** Echoes per cost in the global seed search's pool (see `seedFloor`). */
const SEED_PER_COST = 8;
/** Echoes per cost in each populated Sonata set's 5-piece seed search. */
const SEED_SET_PER_COST = 4;

/**
 * Additive decomposition of `computeStats` over `prepared.activeKeys`, derived
 * once per search and shared by `seedFloor` and the main search.
 */
interface Decomposition {
  fixed: Float64Array;
  sonataGain: Map<string, Float64Array[]>;
  mainGain: Map<string, Float64Array>;
  contribution: Map<OwnedEcho, Float64Array>;
  monotone: boolean;
  /** Solo score of each echo without 1-piece set bonus (for cost-group ordering). */
  solo: Map<OwnedEcho, number>;
  /** Solo score of each echo including any 1-piece set bonus (for seed ranking). */
  soloWithSet: Map<OwnedEcho, number>;
}

function buildDecomposition(data: SearchData, prepared: Prepared, pool: readonly OwnedEcho[]): Decomposition {
  const { activeKeys, fixedSheet } = prepared;
  const S = activeKeys.length;
  const characterId = data.character.id;

  const toVector = (sheet: StatSheet): Float64Array => {
    const v = new Float64Array(S);
    for (let i = 0; i < S; i += 1) v[i] = sheet[activeKeys[i]];
    return v;
  };
  const minus = (a: Float64Array, b: Float64Array): Float64Array => {
    const out = new Float64Array(S);
    for (let i = 0; i < S; i += 1) out[i] = a[i] - b[i];
    return out;
  };

  const fixed = toVector(fixedSheet);
  const virtualEcho = (sonataId: string, echoDefId: string): OwnedEcho => ({
    id: `\u0000virtual:${sonataId}:${echoDefId}`,
    echoDefId,
    sonataId,
    cost: 1,
    level: 0,
    rarity: 5,
    mainStat: { stat: 'atk', value: 0 },
    substats: [],
    equippedTo: null,
    origin: 'virtual',
  });

  const sonataGain = new Map<string, Float64Array[]>();
  for (const sonataId of new Set(pool.map((e) => e.sonataId))) {
    const gains: Float64Array[] = [new Float64Array(S)];
    for (let k = 1; k <= 5; k += 1) {
      const pieces = Array.from({ length: k }, (_, j) => virtualEcho(sonataId, `\u0000piece-${j}`));
      gains.push(minus(toVector(prepared.stats(pieces).sheet), fixed));
    }
    sonataGain.set(sonataId, gains);
  }

  const mainGain = new Map<string, Float64Array>();
  for (const echo of pool) {
    if (mainGain.has(echo.echoDefId) || !hasMainEchoBonus(characterId, echo.echoDefId)) continue;
    mainGain.set(echo.echoDefId, minus(toVector(prepared.stats([], echo).sheet), fixed));
  }

  const boundSheet: StatSheet = { ...fixedSheet };
  const contribution = new Map<OwnedEcho, Float64Array>();
  const solo = new Map<OwnedEcho, number>();
  const soloWithSet = new Map<OwnedEcho, number>();
  for (const echo of pool) {
    const aloneSheet = prepared.stats([echo]).sheet;
    const alone = minus(toVector(aloneSheet), fixed);
    const setPiece = sonataGain.get(echo.sonataId)?.[1];
    const contrib = setPiece === undefined ? alone : minus(alone, setPiece);
    contribution.set(echo, contrib);
    for (let i = 0; i < S; i += 1) boundSheet[activeKeys[i]] = fixed[i] + alone[i];
    soloWithSet.set(echo, prepared.score(boundSheet));
    for (let i = 0; i < S; i += 1) boundSheet[activeKeys[i]] = fixed[i] + contrib[i];
    solo.set(echo, prepared.score(boundSheet));
  }

  const dir = prepared.activePolarities;
  let monotone = true;
  for (let i = 0; i < S; i += 1) {
    if (dir[i] === 0) {
      monotone = false;
      break;
    }
  }
  if (monotone) {
    for (const gains of sonataGain.values()) {
      for (let k = 1; k <= 5; k += 1) {
        for (let i = 0; i < S; i += 1) {
          if (dir[i] * (gains[k][i] - gains[k - 1][i]) < -slack(gains[k][i])) monotone = false;
        }
      }
    }
    for (const gain of mainGain.values()) {
      for (let i = 0; i < S; i += 1) if (dir[i] * gain[i] < -slack(gain[i])) monotone = false;
    }
  }

  return { fixed, sonataGain, mainGain, contribution, monotone, solo, soloWithSet };
}

/**
 * A score the N-th best combo is known to reach, found before the main
 * search so its bounds cut from the start (and every shard gets the same
 * one, instead of a threshold built only from its own slice). Reuses the
 * already-derived `Decomposition` (no extra per-Echo `computeStats` setup).
 * Runs a global top-`SEED_PER_COST`-per-cost exact search plus, when no
 * Sonata lock is active, a tiny 5-piece exact search per populated Sonata
 * set that moves at least one active stat so 5-piece synergies raise the
 * initial floor. Deduplicates combos by canonical echo ids so the N-th
 * score is guaranteed <= the full pool's N-th score.
 */
function seedFloor(
  data: SearchData,
  request: OptimizeRequest,
  prepared: Prepared,
  decomp: Decomposition,
): number {
  const lock = request.sonataLock;
  const pool = lock.mode === 'five' ? prepared.kept.filter((e) => e.sonataId === lock.setId) : prepared.kept;
  const index = new Map(prepared.kept.map((e, i) => [e, i] as const));
  const posById = new Map(prepared.kept.map((e, i) => [e.id, i] as const));
  const rankBySolo = (x: OwnedEcho, y: OwnedEcho): number =>
    (decomp.soloWithSet.get(y) ?? 0) - (decomp.soloWithSet.get(x) ?? 0) || index.get(x)! - index.get(y)!;

  const picked = new Set(pool.filter((e) => prepared.constraints?.protectedIds.has(e.id)));
  for (const cost of new Set(pool.map((e) => e.cost))) {
    const ranked = pool.filter((e) => e.cost === cost).sort(rankBySolo);
    for (const echo of ranked.slice(0, SEED_PER_COST)) picked.add(echo);
    if (prepared.requiredDef) {
      const source = ranked.find((e) => e.echoDefId === prepared.requiredDef);
      if (source) picked.add(source);
    }
  }
  if (picked.size === pool.length) return -Infinity;

  const whole: SearchShard = { index: 0, count: 1 };
  const seedBoard = new Leaderboard(request.topN);
  const seenKeys = new Set<string>();
  const absorb = (result: SearchResult): void => {
    for (const build of result.builds) {
      const idKey = build.echoIds.join('\u0000');
      if (seenKeys.has(idKey)) continue;
      seenKeys.add(idKey);
      seedBoard.insert({ build, key: build.echoIds.map((id) => posById.get(id)!).sort((x, y) => x - y) });
    }
  };

  try {
    const globalSeed = { ...prepared, kept: prepared.kept.filter((e) => picked.has(e)) };
    absorb(runPatternSearch(data, request, globalSeed, undefined, whole, true, -Infinity, decomp));

    if (lock.mode === 'none') {
      const bySet = new Map<string, OwnedEcho[]>();
      for (const echo of pool) {
        let list = bySet.get(echo.sonataId);
        if (!list) {
          list = [];
          bySet.set(echo.sonataId, list);
        }
        list.push(echo);
      }
      for (const [sonataId, setEchoes] of bySet) {
        if (setEchoes.length < 5) continue;
        const gains = decomp.sonataGain.get(sonataId);
        if (!gains) continue;
        let movesAny = false;
        const g5 = gains[5];
        for (let i = 0; i < g5.length; i += 1) {
          if (g5[i] !== 0) {
            movesAny = true;
            break;
          }
        }
        if (!movesAny) continue;
        // Pick up to SEED_SET_PER_COST echoes per cost, prioritising distinct defs first.
        const setPicked = new Set(setEchoes.filter((e) => prepared.constraints?.protectedIds.has(e.id)));
        const pickedDefs = new Set<string>();
        for (const cost of new Set(setEchoes.map((e) => e.cost))) {
          const atCost = setEchoes.filter((e) => e.cost === cost).sort(rankBySolo);
          let taken = 0;
          for (const echo of atCost) {
            if (taken >= SEED_SET_PER_COST) break;
            if (!pickedDefs.has(echo.echoDefId)) {
              pickedDefs.add(echo.echoDefId);
              setPicked.add(echo);
              taken += 1;
            }
          }
          for (const echo of atCost) {
            if (taken >= SEED_SET_PER_COST) break;
            if (!setPicked.has(echo)) {
              setPicked.add(echo);
              taken += 1;
            }
          }
        }
        if (pickedDefs.size < 5) continue;
        const setSeed = { ...prepared, kept: prepared.kept.filter((e) => setPicked.has(e)) };
        const setReq: OptimizeRequest = { ...request, sonataLock: { mode: 'five', setId: sonataId } };
        absorb(runPatternSearch(data, setReq, setSeed, undefined, whole, true, seedBoard.threshold, decomp));
      }
    }
  } catch (err) {
    if (!(err instanceof DecompositionMismatch)) throw err;
    return -Infinity;
  }

  return seedBoard.full ? seedBoard.threshold : -Infinity;
}

/** Most like-echo neighbours bounded together (see `chunkMax`). */
const CHUNK = 8;

/** Relative float slack for comparing decomposed sums with exact sheets/scores. */
function slack(x: number): number {
  return 1e-9 * Math.max(1, Math.abs(x));
}

interface Entry {
  build: RankedBuild;
  /** Sorted kept indices: the brute force's visiting order. */
  key: number[];
}

function lexLess(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

function ranksBefore(a: Entry, b: Entry): boolean {
  return a.build.score > b.build.score || (a.build.score === b.build.score && lexLess(a.key, b.key));
}

/** Top-N by (score desc, key asc): order-independent, equal to the brute force's. */
class Leaderboard {
  readonly entries: Entry[] = [];
  private readonly topN: number;

  constructor(topN: number) {
    this.topN = topN;
  }

  get full(): boolean {
    return this.entries.length >= this.topN;
  }

  /** Lowest kept score; -Infinity until full. */
  get threshold(): number {
    return this.full ? this.entries[this.entries.length - 1].build.score : -Infinity;
  }

  insert(entry: Entry): void {
    if (this.full && !ranksBefore(entry, this.entries[this.entries.length - 1])) return;
    let i = this.entries.length;
    while (i > 0 && ranksBefore(entry, this.entries[i - 1])) i -= 1;
    this.entries.splice(i, 0, entry);
    if (this.entries.length > this.topN) this.entries.pop();
  }
}

/**
 * Cost patterns: every multiset of 5 costs from `costs` whose sum fits the
 * budget, as per-cost counts aligned with `costs`.
 */
export function costPatterns(costs: readonly number[], budget: number): number[][] {
  const patterns: number[][] = [];
  const counts = costs.map(() => 0);
  const walk = (g: number, left: number, spent: number): void => {
    if (g === costs.length - 1) {
      if (spent + left * costs[g] <= budget) {
        counts[g] = left;
        patterns.push([...counts]);
        counts[g] = 0;
      }
      return;
    }
    for (let m = left; m >= 0; m -= 1) {
      if (spent + m * costs[g] > budget) continue;
      counts[g] = m;
      walk(g + 1, left - m, spent + m * costs[g]);
    }
    counts[g] = 0;
  };
  if (costs.length > 0) walk(0, 5, 0);
  return patterns;
}

/** Sonata piece counts use distinct Echo definitions (reference doc §3). */
function sonataCounts(combo: OwnedEcho[]): Map<string, number> {
  const defsBySonata = new Map<string, Set<string>>();
  for (const echo of combo) {
    let defs = defsBySonata.get(echo.sonataId);
    if (!defs) {
      defs = new Set();
      defsBySonata.set(echo.sonataId, defs);
    }
    defs.add(echo.echoDefId);
  }
  return new Map([...defsBySonata].map(([sonata, defs]) => [sonata, defs.size] as const));
}

function satisfiesLock(combo: OwnedEcho[], lock: SonataLock): boolean {
  if (lock.mode === 'none') return true;
  const counts = sonataCounts(combo);
  if (lock.mode === 'five') return (counts.get(lock.setId) ?? 0) >= 5;
  return (counts.get(lock.setIdA) ?? 0) >= 2 && (counts.get(lock.setIdB) ?? 0) >= 2;
}

function binomial(n: number, k: number): number {
  if (k < 0 || n < k) return 0;
  let result = 1;
  for (let i = 0; i < k; i += 1) result = (result * (n - i)) / (i + 1);
  return Math.round(result);
}

interface PatternSearchRunner {
  /** Execute the next depth-1 chunk (or cut); returns false once exhausted. */
  step: () => boolean;
  /** Emit final progress and return the search result. */
  finish: () => SearchResult;
}

function runPatternSearch(
  data: SearchData,
  request: OptimizeRequest,
  prepared: Prepared,
  onProgress: ((update: ProgressUpdate) => void) | undefined,
  shard: SearchShard,
  decompose: boolean,
  /** A score the N-th best combo reaches (`seedFloor`); -Infinity for none. */
  floor: number,
  decomp: Decomposition,
  hooks?: SearchHooks,
): SearchResult {
  const runner = createPatternSearch(data, request, prepared, onProgress, shard, decompose, floor, decomp, hooks);
  while (runner.step()) {
    // Run synchronously to completion.
  }
  return runner.finish();
}

function createPatternSearch(
  _data: SearchData,
  request: OptimizeRequest,
  prepared: Prepared,
  onProgress: ((update: ProgressUpdate) => void) | undefined,
  shard: SearchShard,
  decompose: boolean,
  /** A score the N-th best combo reaches (`seedFloor`); -Infinity for none. */
  floor: number,
  decomp: Decomposition,
  hooks?: SearchHooks,
): PatternSearchRunner {
  const { kept, minEntries, activeKeys, activePolarities: dir, fixedSheet } = prepared;
  const S = activeKeys.length;
  const lock = request.sonataLock;
  const indexOf = new Map(kept.map((e, i) => [e, i] as const));
  // A 5-piece lock needs five distinct defs of the set: only its echoes can appear.
  const pool = lock.mode === 'five' ? kept.filter((e) => e.sonataId === lock.setId) : kept;

  const toVector = (sheet: StatSheet): Float64Array => {
    const v = new Float64Array(S);
    for (let i = 0; i < S; i += 1) v[i] = sheet[activeKeys[i]];
    return v;
  };
  const addInto = (target: Float64Array, v: Float64Array): void => {
    for (let i = 0; i < S; i += 1) target[i] += v[i];
  };
  const sameVector = (a: Float64Array, b: Float64Array): boolean => {
    for (let i = 0; i < S; i += 1) {
      if (Math.abs(a[i] - b[i]) > slack(b[i])) return false;
    }
    return true;
  };

  // --- Reuse additive decomposition derived once in `buildDecomposition`. ---
  const { fixed, contribution, monotone, solo } = decomp;
  const sonataGain = new Map<string, Float64Array[]>();
  for (const sonataId of new Set(pool.map((e) => e.sonataId))) {
    const gains = decomp.sonataGain.get(sonataId);
    if (gains !== undefined) sonataGain.set(sonataId, gains);
  }
  const gainOf = (sonataId: string, pieces: number): Float64Array | undefined =>
    sonataGain.get(sonataId)?.[Math.min(5, pieces)];
  const mainGain = decomp.mainGain;
  const useBounds = decompose && monotone;

  /** Decomposed sheet (no main) for a full combo. */
  const decomposedSheet = (combo: OwnedEcho[]): Float64Array => {
    const v = Float64Array.from(fixed);
    for (const echo of combo) addInto(v, contribution.get(echo)!);
    for (const [sonataId, pieces] of sonataCounts(combo)) {
      const gain = gainOf(sonataId, pieces);
      if (gain) addInto(v, gain);
    }
    return v;
  };

  // Scratch sheet initialized from the fixed base sheet (reused for bounds).
  const boundSheet: StatSheet = { ...fixedSheet };

  // --- Cost groups and patterns. ---
  // Split each cost into disjoint groups. Pattern counts then enforce all
  // mandatory copies and the change limit before walking a single branch.
  // Free groups first keep the first-pair shards balanced even with pins.
  const constraints = prepared.constraints;
  const role = (e: OwnedEcho): number => constraints?.required.has(e.id) ? 2
    : constraints?.current.has(e.id) ? 1 : 0;
  const partitions = new Map<number, OwnedEcho[]>();
  for (const e of pool) {
    const key = role(e) * 10 - e.cost;
    const group = partitions.get(key);
    if (group) group.push(e);
    else partitions.set(key, [e]);
  }
  const buckets = [...partitions.entries()].sort(([a], [b]) => a - b).map(([, list]) => list);
  const costs = buckets.map((list) => list[0].cost);
  // Each cost group is ordered into clusters of like echoes (same main
  // stat), best cluster first and best echo first within it, so the N-th
  // score (the bound threshold) rises early and a run of neighbours has a
  // tight per-stat maximum (`chunkMax`) that can rule them out together.
  const bySolo = (x: OwnedEcho, y: OwnedEcho): number =>
    (decompose ? (solo.get(y) ?? 0) - (solo.get(x) ?? 0) : 0) || indexOf.get(x)! - indexOf.get(y)!;
  const groups = buckets.map((list) => {
    const clusters = new Map<string, OwnedEcho[]>();
    for (const echo of list.sort(bySolo)) {
      const key = echo.mainStat.stat;
      const cluster = clusters.get(key);
      if (cluster) cluster.push(echo);
      else clusters.set(key, [echo]);
    }
    return [...clusters.values()].flat();
  });

  // Integer set & (set, def) indices and parallel per-group arrays for the hot loop.
  const setIds = [...sonataGain.keys()];
  const setIndex = new Map(setIds.map((id, k) => [id, k] as const));
  const setCount = setIds.length;
  const setGains = setIds.map((id) => sonataGain.get(id)!);

  const setDefIndex = new Map<string, number>();
  for (const echo of pool) {
    const key = `${echo.sonataId}\u0000${echo.echoDefId}`;
    if (!setDefIndex.has(key)) setDefIndex.set(key, setDefIndex.size);
  }
  const setDefCount = setDefIndex.size;

  const groupContribs: Float64Array[][] = groups.map((list) => list.map((e) => contribution.get(e)!));
  const groupSetIdx: Int32Array[] = groups.map((list) => Int32Array.from(list, (e) => setIndex.get(e.sonataId)!));
  const groupSetDefIdx: Int32Array[] = groups.map((list) =>
    Int32Array.from(list, (e) => setDefIndex.get(`${e.sonataId}\u0000${e.echoDefId}`)!),
  );
  const groupMainGain: (Float64Array | null)[][] = groups.map((list) =>
    list.map((e) => mainGain.get(e.echoDefId) ?? null),
  );
  /** Suffix per-stat best main-slot gain over groups[g][p..] (polarity-aware); null when no carrier remains. */
  const groupMainSuffix: (Float64Array | null)[][] = groups.map((list, g) => {
    const suffix = new Array<Float64Array | null>(list.length + 1);
    suffix[list.length] = null;
    const mArr = groupMainGain[g];
    for (let q = list.length - 1; q >= 0; q -= 1) {
      const mg = mArr[q];
      const nextS = suffix[q + 1];
      if (mg === null) {
        suffix[q] = nextS;
      } else if (nextS === null) {
        const arr = new Float64Array(S);
        for (let i = 0; i < S; i += 1) arr[i] = dir[i] * mg[i] > 0 ? mg[i] : 0;
        suffix[q] = arr;
      } else {
        const arr = new Float64Array(S);
        for (let i = 0; i < S; i += 1) {
          const d = dir[i];
          const bestVal = d * mg[i] > d * nextS[i] ? mg[i] : nextS[i];
          arr[i] = d * bestVal > 0 ? bestVal : 0;
        }
        suffix[q] = arr;
      }
    }
    return suffix;
  });

  const lockMode = lock.mode === 'none' ? 0 : lock.mode === 'five' ? 1 : 2;
  const lockSetA =
    lock.mode === 'five'
      ? (setIndex.get(lock.setId) ?? -1)
      : lock.mode === 'twoPlusTwo'
        ? (setIndex.get(lock.setIdA) ?? -1)
        : -1;
  const lockSetB = lock.mode === 'twoPlusTwo' ? (setIndex.get(lock.setIdB) ?? -1) : -1;

  /** Chunks: runs of at most CHUNK same-cluster neighbours, with polarity-aware per-stat bests. */
  const chunkEnd: number[][] = [];
  const chunkMax: Float64Array[][] = [];
  for (let g = 0; g < groups.length; g += 1) {
    const list = groups[g];
    const cArr = groupContribs[g];
    const ends: number[] = new Array<number>(list.length);
    const maxima: Float64Array[] = new Array<Float64Array>(list.length);
    let begin = 0;
    while (begin < list.length) {
      let end = begin + 1;
      while (end < list.length && end - begin < CHUNK && list[end].mainStat.stat === list[begin].mainStat.stat) {
        end += 1;
      }
      const max = Float64Array.from(cArr[begin]);
      for (let q = begin + 1; q < end; q += 1) {
        const v = cArr[q];
        for (let i = 0; i < S; i += 1) if (dir[i] * v[i] > dir[i] * max[i]) max[i] = v[i];
      }
      for (let q = begin; q < end; q += 1) {
        ends[q] = end;
        maxima[q] = max;
      }
      begin = end;
    }
    chunkEnd.push(ends);
    chunkMax.push(maxima);
  }
  /** Clusters: clusterEnd[g][p] ends p's cluster; clusterRest[g][p] = polarity-aware per-stat best over [p, end). */
  const clusterEnd: number[][] = [];
  const clusterRest: Float64Array[][] = [];
  for (let g = 0; g < groups.length; g += 1) {
    const list = groups[g];
    const cArr = groupContribs[g];
    const ends: number[] = new Array<number>(list.length);
    const rest: Float64Array[] = new Array<Float64Array>(list.length);
    for (let q = list.length - 1; q >= 0; q -= 1) {
      const v = cArr[q];
      const sameAsNext = q + 1 < list.length && list[q + 1].mainStat.stat === list[q].mainStat.stat;
      ends[q] = sameAsNext ? ends[q + 1] : q + 1;
      const max = Float64Array.from(v);
      if (sameAsNext) {
        for (let i = 0; i < S; i += 1) if (dir[i] * rest[q + 1][i] > dir[i] * max[i]) max[i] = rest[q + 1][i];
      }
      rest[q] = max;
    }
    clusterEnd.push(ends);
    clusterRest.push(rest);
  }
  // The last possible source in each cost group also bounds each sorted suffix.
  const required = prepared.requiredDef;
  const isSource = (e: OwnedEcho) => e.echoDefId === required && (!constraints || constraints.canLead(e));
  const lastSource = required ? groups.map((list) => list.findLastIndex(isSource)) : [];
  const roles = groups.map((list) => role(list[0]));
  const fixedCurrent = constraints ? [...constraints.required].filter((id) => constraints.current.has(id)).length : 0;
  const allowedCounts = (counts: number[]): boolean => {
    if (!constraints) return true;
    let pinned = 0;
    let retained = fixedCurrent;
    for (let g = 0; g < counts.length; g++) {
      if (roles[g] === 2) pinned += counts[g];
      if (roles[g] === 1) retained += counts[g];
    }
    // A set-specific seed may be missing required IDs. It must never set
    // the global score floor with a combination the full search rejects.
    return pinned === constraints.required.size && retained >= constraints.minCurrent;
  };
  // Keep all cost-legal layouts in the progress total. sourceReachable covers
  // impossible branches without scoring them, including entire layouts.
  const patterns = costPatterns(costs, request.costBudget).filter((counts) =>
    counts.every((m, g) => m <= groups[g].length) && allowedCounts(counts),
  );
  const leavesOf = (counts: number[]): number =>
    counts.reduce((product, m, g) => product * binomial(groups[g].length, m), 1);
  const total = patterns.reduce((sum, counts) => sum + leavesOf(counts), 0);

  if (decompose) {
    // Verify the decomposition up front on one sample combo per pattern.
    for (const counts of patterns) {
      const sample = counts.flatMap((m, g) => groups[g].slice(0, m));
      sample.sort((x, y) => indexOf.get(x)! - indexOf.get(y)!);
      if (!sameVector(decomposedSheet(sample), toVector(prepared.stats(sample).sheet))) {
        throw new DecompositionMismatch();
      }
    }
  }

  // Suffix top-j sums per stat: topSum[g][p][j] = Σ of the j largest values
  // of each stat among groups[g][p..]. Bounds the slots still to fill.
  const maxPerGroup = costs.map((_, g) => Math.max(0, ...patterns.map((counts) => counts[g])));
  const topSum: Float64Array[][][] = [];
  if (useBounds) {
    for (let g = 0; g < groups.length; g += 1) {
      const list = groups[g];
      const cArr = groupContribs[g];
      const width = maxPerGroup[g];
      const bestTop = Array.from({ length: S }, () => [] as number[]);
      const table: Float64Array[][] = new Array<Float64Array[]>(list.length + 1);
      table[list.length] = Array.from({ length: width + 1 }, () => new Float64Array(S));
      for (let p = list.length - 1; p >= 0; p -= 1) {
        const v = cArr[p];
        const row = Array.from({ length: width + 1 }, () => new Float64Array(S));
        for (let i = 0; i < S; i += 1) {
          const top = bestTop[i];
          const d = dir[i];
          top.push(v[i]);
          top.sort((x, y) => d * (y - x));
          if (top.length > width) top.pop();
          let sum = 0;
          for (let j = 1; j <= width; j += 1) {
            if (j <= top.length) sum += top[j - 1];
            row[j][i] = sum;
          }
        }
        table[p] = row;
      }
      topSum.push(table);
    }
  }

  // Sonata part of the bounds: only active stats moved by at least one set.
  const movedBy: number[][] = Array.from({ length: S }, () => []);
  const movedSetFlag = new Uint8Array(setCount);
  for (let k = 0; k < setCount; k += 1) {
    for (let i = 0; i < S; i += 1) {
      let moves = false;
      for (let p = 1; p <= 5; p += 1) {
        if (setGains[k][p][i] !== 0) {
          moves = true;
          break;
        }
      }
      if (moves) {
        movedBy[i].push(k);
        movedSetFlag[k] = 1;
      }
    }
  }
  const setStats = movedBy.flatMap((sets, i) => (sets.length > 0 ? [i] : []));
  const movedSets: number[] = [];
  for (let k = 0; k < setCount; k += 1) if (movedSetFlag[k] === 1) movedSets.push(k);

  /** defsLeft[g][p * setCount + k]: distinct defs of set k among groups[g][p..]. */
  const seenDef = new Uint8Array(setDefCount);
  const defsLeft: Int32Array[] = groups.map((list, g) => {
    const table = new Int32Array((list.length + 1) * setCount);
    seenDef.fill(0);
    const sArr = groupSetIdx[g];
    const sdArr = groupSetDefIdx[g];
    for (let q = list.length - 1; q >= 0; q -= 1) {
      table.copyWithin(q * setCount, (q + 1) * setCount, (q + 2) * setCount);
      const sd = sdArr[q];
      if (seenDef[sd] === 0) {
        seenDef[sd] = 1;
        table[q * setCount + sArr[q]] += 1;
      }
    }
    return table;
  });

  // Incremental state maintained on push/pop in `descend` (zero allocation per node).
  const available = new Int32Array(setCount);
  const pieceCount = new Int32Array(setCount);
  const setDefCopies = new Int32Array(setDefCount);
  const activeSets = new Int32Array(5);
  let activeSetLen = 0;
  const best = new Float64Array(6);
  const chosenMainMax: Float64Array[] = Array.from({ length: 6 }, () => new Float64Array(S));
  const chosenHasCarrier = new Uint8Array(6);
  const mainScratch = new Float64Array(S);

  const lockNeedNow = (): number => {
    if (lockMode === 0) return 0;
    if (lockMode === 1) return lockSetA === -1 ? 6 : Math.max(0, 5 - pieceCount[lockSetA]);
    if (lockSetA === -1 || lockSetB === -1) return 6;
    if (lockSetA === lockSetB) return Math.max(0, 2 - pieceCount[lockSetA]);
    return Math.max(0, 2 - pieceCount[lockSetA]) + Math.max(0, 2 - pieceCount[lockSetB]);
  };

  /**
   * Adds the Sonata gains a combo can reach from incremental `pieceCount`
   * once `remaining` slots are filled from candidates offering `available`
   * distinct defs per set: the gains the pieces already have, plus, per
   * active stat, the best split of the remaining slots among sets. Gains
   * never shrink as pieces grow, so this is at least any reachable combo's
   * gains.
   */
  const addSetBound = (v: Float64Array, remaining: number): void => {
    if (setStats.length === 0) return;
    for (let a = 0; a < activeSetLen; a += 1) {
      const k = activeSets[a];
      if (movedSetFlag[k] === 1) addInto(v, setGains[k][pieceCount[k]]);
    }
    for (let si = 0; si < setStats.length; si += 1) {
      const i = setStats[si];
      const sets = movedBy[i];
      if (sets.length === 1) {
        // One set: gains never shrink, so it takes every slot it can fill.
        const k = sets[0];
        const have = pieceCount[k];
        const add = available[k] < remaining ? available[k] : remaining;
        if (add > 0 && have < 5) {
          const nextP = have + add > 5 ? 5 : have + add;
          v[i] += setGains[k][nextP][i] - setGains[k][have][i];
        }
        continue;
      }
      const d = dir[i];
      if (remaining === 1) {
        let most = 0;
        for (let s = 0; s < sets.length; s += 1) {
          const k = sets[s];
          if (available[k] === 0) continue;
          const have = pieceCount[k];
          if (have >= 5) continue;
          const delta = d * (setGains[k][have + 1][i] - setGains[k][have][i]);
          if (delta > most) most = delta;
        }
        v[i] += d * most;
        continue;
      }
      for (let u = 0; u <= remaining; u += 1) best[u] = 0;
      for (let s = 0; s < sets.length; s += 1) {
        const k = sets[s];
        const cap = available[k] < remaining ? available[k] : remaining;
        if (cap === 0) continue;
        const have = pieceCount[k];
        if (have >= 5) continue;
        const gains = setGains[k];
        const now = gains[have][i];
        const maxP = have + cap > 5 ? 5 : have + cap;
        if (now === 0 && gains[maxP][i] === 0) continue;
        for (let used = remaining; used >= 1; used -= 1) {
          const maxA = cap < used ? cap : used;
          let bestU = best[used];
          for (let a = 1; a <= maxA; a += 1) {
            const p = have + a > 5 ? 5 : have + a;
            const value = best[used - a] + d * (gains[p][i] - now);
            if (value > bestU) bestU = value;
          }
          best[used] = bestU;
        }
      }
      v[i] += d * best[remaining];
    }
  };

  // --- Search. ---
  const board = new Leaderboard(request.topN);
  let sharedThreshold = floor;
  const syncExternal = (): void => {
    if (hooks?.getExternalThreshold) {
      const ext = hooks.getExternalThreshold();
      if (ext > sharedThreshold) sharedThreshold = ext;
    }
  };
  let covered = 0;
  let scored = 0;
  const reportEvery = Math.max(1, Math.floor(total / 1000));
  let lastReport = 0;
  const cover = (count: number): void => {
    covered += count;
    if (onProgress && covered - lastReport >= reportEvery) {
      lastReport = covered;
      onProgress({ evaluated: covered, total });
    }
  };
  onProgress?.({ evaluated: 0, total });

  const minIndexed = minEntries.map(([stat, minimum]) => [activeKeys.indexOf(stat), minimum] as const);
  // Scratch buffers: the bound/screen paths run millions of times.
  const scratch = new Float64Array(S);
  const leafVector = new Float64Array(S);
  const unreachable = (v: Float64Array): boolean => {
    for (let m = 0; m < minIndexed.length; m += 1) {
      const [index, minimum] = minIndexed[m];
      const value = v[index];
      if (value + slack(value) < minimum) return true;
    }
    const threshold = board.threshold > sharedThreshold ? board.threshold : sharedThreshold;
    if (threshold === -Infinity) return false;
    for (let i = 0; i < S; i += 1) boundSheet[activeKeys[i]] = v[i];
    const bound = prepared.score(boundSheet);
    return bound + slack(bound) < threshold;
  };

  const chosen: OwnedEcho[] = new Array<OwnedEcho>(5);
  const acc: Float64Array[] = Array.from({ length: 6 }, () => new Float64Array(S));
  const groupCount = groups.length;
  let unit = -1;

  const leaf = (): void => {
    if (lockNeedNow() > 0) return;
    scored += 1;
    let decomposed: Float64Array | null = null;
    if (decompose) {
      // Decomposed sheet (no main), then the screen: plus, per stat, the
      // best main-slot gain any carrier in the combo could add.
      decomposed = leafVector;
      decomposed.set(acc[5]);
      for (let a = 0; a < activeSetLen; a += 1) {
        const k = activeSets[a];
        if (movedSetFlag[k] === 1) addInto(decomposed, setGains[k][pieceCount[k]]);
      }
      let screen = decomposed;
      if (chosenHasCarrier[5] === 1) {
        screen = scratch;
        screen.set(decomposed);
        addInto(screen, chosenMainMax[5]);
      }
      if ((monotone || chosenHasCarrier[5] === 0) && unreachable(screen)) return;
    }
    const combo = [chosen[0], chosen[1], chosen[2], chosen[3], chosen[4]].sort(
      (x, y) => indexOf.get(x)! - indexOf.get(y)!,
    );
    const { build, baseline } = prepared.scoreCombo(combo);
    if (decomposed !== null && !sameVector(decomposed, toVector(baseline))) {
      throw new DecompositionMismatch();
    }
    if (build !== null) {
      const prev = board.threshold;
      board.insert({ build, key: combo.map((e) => indexOf.get(e)!) });
      const next = board.threshold;
      if (next > prev && next > sharedThreshold) {
        sharedThreshold = next;
        hooks?.onThreshold?.(next);
      }
    }
  };

  // Per-pattern state for the depth-0/1 chunk stepper (descend runs depths 2..5 synchronously).
  let patIdx = 0;
  let slots: number[] = [];
  let needFrom: number[][] = [];
  let g0 = 0;
  let g1 = 0;
  let end0 = 0;
  let end1 = 0;
  let nextGroupStarts0 = false;
  let nextGroupStarts1 = false;
  let p0 = 0;
  let p1 = -1;
  let p0WasZero = false;

  const leavesBelow = (depth: number, nextPos: number): number => {
    let product = 1;
    for (let g = 0; g < groupCount; g += 1) {
      const avail = g === slots[depth] ? groups[g].length - nextPos : groups[g].length;
      product *= binomial(avail, needFrom[depth][g]);
    }
    return product;
  };
  const sourceReachable = (depth: number, nextPos: number): boolean => {
    for (let i = 0; i < depth; i += 1) if (isSource(chosen[i])) return true;
    for (let g = 0; g < groupCount; g += 1) {
      if (needFrom[depth][g] && lastSource[g] >= (g === slots[depth] ? nextPos : 0)) return true;
    }
    return false;
  };
  const countAvailable = (depth: number, from: number): void => {
    if (setStats.length === 0) return;
    for (let m = 0; m < movedSets.length; m += 1) available[movedSets[m]] = 0;
    for (let g = 0; g < groupCount; g += 1) {
      const need = needFrom[depth][g];
      if (need === 0) continue;
      const table = defsLeft[g];
      const at = (g === slots[depth] ? from : 0) * setCount;
      for (let m = 0; m < movedSets.length; m += 1) {
        const k = movedSets[m];
        const avail = table[at + k];
        available[k] += avail < need ? avail : need;
      }
    }
  };
  const addMainBound = (v: Float64Array, depth: number, from: number): void => {
    let first: Float64Array | null = chosenHasCarrier[depth] === 1 ? chosenMainMax[depth] : null;
    let combined = false;
    for (let h = 0; h < groupCount; h += 1) {
      if (needFrom[depth][h] === 0) continue;
      const suffix = groupMainSuffix[h][h === slots[depth] ? from : 0];
      if (suffix === null) continue;
      if (first === null) {
        first = suffix;
      } else {
        if (!combined) {
          mainScratch.set(first);
          combined = true;
        }
        for (let i = 0; i < S; i += 1) {
          if (dir[i] * suffix[i] > dir[i] * mainScratch[i]) mainScratch[i] = suffix[i];
        }
      }
    }
    if (combined) addInto(v, mainScratch);
    else if (first !== null) addInto(v, first);
  };
  const boundAt = (depth: number, nextPos: number): Float64Array => {
    const v = scratch;
    v.set(acc[depth]);
    for (let g = 0; g < groupCount; g += 1) {
      const need = needFrom[depth][g];
      if (need === 0) continue;
      const from = g === slots[depth] ? nextPos : 0;
      addInto(v, topSum[g][from][need]);
    }
    countAvailable(depth, nextPos);
    addSetBound(v, 5 - depth);
    addMainBound(v, depth, nextPos);
    return v;
  };
  const rangeBound = (depth: number, g: number, p: number, max: Float64Array): Float64Array => {
    const v = scratch;
    v.set(acc[depth]);
    addInto(v, max);
    for (let h = 0; h < groupCount; h += 1) {
      const need = h === g ? needFrom[depth][h] - 1 : needFrom[depth][h];
      if (need === 0) continue;
      addInto(v, topSum[h][h === g ? p + 1 : 0][need]);
    }
    countAvailable(depth, p);
    addSetBound(v, 5 - depth);
    addMainBound(v, depth, p);
    return v;
  };
  const coverOwned = (nextPos: number): void => {
    for (let q = slots[0] === g1 ? nextPos : 0; q < end1; q += 1) {
      if ((unit + q) % shard.count === shard.index) cover(leavesBelow(2, nextGroupStarts1 ? 0 : q + 1));
    }
  };
  const pushAt = (depth: number, g: number, p: number): boolean => {
    chosen[depth] = groups[g][p];
    acc[depth + 1].set(acc[depth]);
    addInto(acc[depth + 1], groupContribs[g][p]);
    const mg = groupMainGain[g][p];
    if (mg === null) {
      chosenHasCarrier[depth + 1] = chosenHasCarrier[depth];
      if (chosenHasCarrier[depth] === 1) chosenMainMax[depth + 1].set(chosenMainMax[depth]);
    } else {
      chosenHasCarrier[depth + 1] = 1;
      const prev = chosenMainMax[depth];
      const nextM = chosenMainMax[depth + 1];
      if (chosenHasCarrier[depth] === 0) {
        for (let i = 0; i < S; i += 1) nextM[i] = dir[i] * mg[i] > 0 ? mg[i] : 0;
      } else {
        for (let i = 0; i < S; i += 1) nextM[i] = dir[i] * prev[i] > dir[i] * mg[i] ? prev[i] : mg[i];
      }
    }
    const sIdx = groupSetIdx[g][p];
    const sdIdx = groupSetDefIdx[g][p];
    const wasZero = setDefCopies[sdIdx] === 0;
    setDefCopies[sdIdx] += 1;
    if (wasZero) {
      if (pieceCount[sIdx] === 0) {
        activeSets[activeSetLen] = sIdx;
        activeSetLen += 1;
      }
      pieceCount[sIdx] += 1;
    }
    return wasZero;
  };
  const popAt = (g: number, p: number, wasZero: boolean): void => {
    const sdIdx = groupSetDefIdx[g][p];
    setDefCopies[sdIdx] -= 1;
    if (wasZero) {
      const sIdx = groupSetIdx[g][p];
      pieceCount[sIdx] -= 1;
      if (pieceCount[sIdx] === 0) activeSetLen -= 1;
    }
  };

  /** Synchronous hot recursion for depths 2..5 (every node is owned by this shard). */
  const descend = (depth: number, nextPos: number): void => {
    if (required && !sourceReachable(depth, nextPos)) {
      cover(leavesBelow(depth, nextPos));
      return;
    }
    if (depth === 5) {
      cover(1);
      leaf();
      return;
    }
    if (lockNeedNow() > 5 - depth || (useBounds && unreachable(boundAt(depth, nextPos)))) {
      cover(leavesBelow(depth, nextPos));
      return;
    }
    const g = slots[depth];
    const list = groups[g];
    const cArr = groupContribs[g];
    const sArr = groupSetIdx[g];
    const sdArr = groupSetDefIdx[g];
    const mArr = groupMainGain[g];
    const laterInGroup = needFrom[depth + 1]?.[g] ?? 0;
    const end = list.length - laterInGroup;
    const start = slots[depth - 1] === g ? nextPos : 0;
    const nextGroupStarts = depth + 1 < 5 && slots[depth + 1] !== g;
    let p = start;
    while (p < end) {
      const stop = Math.min(chunkEnd[g][p], end);
      if (useBounds) {
        const clusterStop = Math.min(clusterEnd[g][p], end);
        if (clusterStop > stop && unreachable(rangeBound(depth, g, p, clusterRest[g][p]))) {
          for (; p < clusterStop; p += 1) cover(leavesBelow(depth + 1, nextGroupStarts ? 0 : p + 1));
          continue;
        }
        if (stop - p > 1 && unreachable(rangeBound(depth, g, p, chunkMax[g][p]))) {
          for (; p < stop; p += 1) cover(leavesBelow(depth + 1, nextGroupStarts ? 0 : p + 1));
          continue;
        }
      }
      for (; p < stop; p += 1) {
        chosen[depth] = list[p];
        acc[depth + 1].set(acc[depth]);
        addInto(acc[depth + 1], cArr[p]);
        const mg = mArr[p];
        if (mg === null) {
          chosenHasCarrier[depth + 1] = chosenHasCarrier[depth];
          if (chosenHasCarrier[depth] === 1) chosenMainMax[depth + 1].set(chosenMainMax[depth]);
        } else {
          chosenHasCarrier[depth + 1] = 1;
          const prev = chosenMainMax[depth];
          const nextM = chosenMainMax[depth + 1];
          if (chosenHasCarrier[depth] === 0) {
            for (let i = 0; i < S; i += 1) nextM[i] = dir[i] * mg[i] > 0 ? mg[i] : 0;
          } else {
            for (let i = 0; i < S; i += 1) nextM[i] = dir[i] * prev[i] > dir[i] * mg[i] ? prev[i] : mg[i];
          }
        }
        const sIdx = sArr[p];
        const sdIdx = sdArr[p];
        const wasZero = setDefCopies[sdIdx] === 0;
        setDefCopies[sdIdx] += 1;
        if (wasZero) {
          if (pieceCount[sIdx] === 0) {
            activeSets[activeSetLen] = sIdx;
            activeSetLen += 1;
          }
          pieceCount[sIdx] += 1;
        }
        descend(depth + 1, nextGroupStarts ? 0 : p + 1);
        setDefCopies[sdIdx] -= 1;
        if (wasZero) {
          pieceCount[sIdx] -= 1;
          if (pieceCount[sIdx] === 0) activeSetLen -= 1;
        }
      }
    }
  };

  // Every shard loads every pattern. Only report a threshold if even the
  // optimistic root bound falls short in each one. A bound isn't an attainable score.
  let impossibleMins = useBounds && patterns.length ? minIndexed.filter(([i]) => dir[i] === 1) : [];
  const loadPattern = (idx: number): void => {
    const counts = patterns[idx];
    slots = counts.flatMap((m, g) => Array.from({ length: m }, () => g));
    needFrom = Array.from({ length: 6 }, (_, depth) =>
      groups.map((_, g) => slots.slice(depth).filter((s) => s === g).length),
    );
    g0 = slots[0];
    g1 = slots[1];
    end0 = groups[g0].length - needFrom[1][g0];
    end1 = groups[g1].length - needFrom[2][g1];
    nextGroupStarts0 = slots[1] !== g0;
    nextGroupStarts1 = slots[2] !== g1;
    p0 = 0;
    p1 = -1;
    acc[0].set(fixed);
    chosenHasCarrier[0] = 0;
    if (impossibleMins.length) {
      const upper = boundAt(0, 0);
      impossibleMins = impossibleMins.filter(([i, minimum]) => upper[i] + slack(upper[i]) < minimum);
    }
  };
  if (patterns.length > 0) loadPattern(0);

  const step = (): boolean => {
    syncExternal();
    while (patIdx < patterns.length) {
      if (p0 >= end0) {
        patIdx += 1;
        if (patIdx >= patterns.length) return false;
        loadPattern(patIdx);
        continue;
      }
      if (p1 === -1) {
        unit += 1;
        p0WasZero = pushAt(0, g0, p0);
        const nextPos1 = nextGroupStarts0 ? 0 : p0 + 1;
        if ((required && !sourceReachable(1, nextPos1)) || lockNeedNow() > 4 || (useBounds && unreachable(boundAt(1, nextPos1)))) {
          coverOwned(nextPos1);
          popAt(g0, p0, p0WasZero);
          p0 += 1;
          return true;
        }
        p1 = slots[0] === g1 ? nextPos1 : 0;
        if (p1 >= end1) {
          popAt(g0, p0, p0WasZero);
          p0 += 1;
          p1 = -1;
          return true;
        }
      }
      const stop1 = Math.min(chunkEnd[g1][p1], end1);
      if (useBounds) {
        const clusterStop1 = Math.min(clusterEnd[g1][p1], end1);
        if (clusterStop1 > stop1 && unreachable(rangeBound(1, g1, p1, clusterRest[g1][p1]))) {
          for (; p1 < clusterStop1; p1 += 1) {
            if ((unit + p1) % shard.count === shard.index) cover(leavesBelow(2, nextGroupStarts1 ? 0 : p1 + 1));
          }
          if (p1 >= end1) {
            popAt(g0, p0, p0WasZero);
            p0 += 1;
            p1 = -1;
          }
          return true;
        }
        if (stop1 - p1 > 1 && unreachable(rangeBound(1, g1, p1, chunkMax[g1][p1]))) {
          for (; p1 < stop1; p1 += 1) {
            if ((unit + p1) % shard.count === shard.index) cover(leavesBelow(2, nextGroupStarts1 ? 0 : p1 + 1));
          }
          if (p1 >= end1) {
            popAt(g0, p0, p0WasZero);
            p0 += 1;
            p1 = -1;
          }
          return true;
        }
      }
      for (; p1 < stop1; p1 += 1) {
        if ((unit + p1) % shard.count !== shard.index) continue;
        const wasZero1 = pushAt(1, g1, p1);
        descend(2, nextGroupStarts1 ? 0 : p1 + 1);
        popAt(g1, p1, wasZero1);
      }
      if (p1 >= end1) {
        popAt(g0, p0, p0WasZero);
        p0 += 1;
        p1 = -1;
      }
      return true;
    }
    return false;
  };

  const finish = (): SearchResult => {
    // A shard covers only its own units; the host sums shards against `total`.
    onProgress?.({ evaluated: covered, total });
    return {
      builds: board.entries.map((e) => e.build),
      ...(impossibleMins.length && !board.entries.length ? {
        unreachableMinimums: Object.fromEntries(impossibleMins.map(([i, value]) => [activeKeys[i], value])),
      } : {}),
      evaluated: covered,
      scored,
      total,
      prunedEchoes: prepared.pruned,
    };
  };

  return { step, finish };
}

/**
 * Merge per-shard results into the single-run result: top-N by score, ties
 * by lexicographic position in `data.echoes` (pruning keeps input order,
 * so this is the same order every shard ranked by).
 */
export function mergeShardResults(data: SearchData, topN: number, results: SearchResult[]): SearchResult {
  const position = new Map(data.echoes.map((e, i) => [e.id, i] as const));
  const board = new Leaderboard(topN);
  for (const result of results) {
    for (const build of result.builds) {
      board.insert({ build, key: build.echoIds.map((id) => position.get(id)!).sort((x, y) => x - y) });
    }
  }
  return {
    builds: board.entries.map((e) => e.build),
    evaluated: results.reduce((sum, r) => sum + r.evaluated, 0),
    scored: results.reduce((sum, r) => sum + r.scored, 0),
    total: results[0]?.total ?? 0,
    ...(results[0]?.unreachableMinimums && !board.entries.length && results.every((r) => r.unreachableMinimums)
      ? { unreachableMinimums: results[0].unreachableMinimums } : {}),
    prunedEchoes: results[0]?.prunedEchoes ?? [],
  };
}
