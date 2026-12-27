import type { RunMessage, ThresholdMessage } from './protocol.ts';
import { isWorkerOut } from './protocol.ts';
import {
  mergeShardResults,
  searchExhaustive,
  type OptimizeRequest,
  type SearchData,
  type SearchResult,
} from './search.ts';

/**
 * Optimizer layer: Web Worker host.
 * Runs the search off the main thread, split into deterministic shards
 * across several workers (`searchExhaustive`'s `shard`), and merges their
 * top-N lists into the single-run result. Sequential runs reuse a warm
 * worker pool (terminated on cancel, error, or idle timeout). Tiny pools
 * (e.g. 5-Echo allocation baselines) run inline in a microtask without
 * spawning a Worker. The worker factory / pool are injectable so dispatch
 * logic is unit-testable without a real Worker (jsdom has none).
 */

export interface WorkerLike {
  postMessage: (message: unknown) => void;
  terminate: () => void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message: string }) => void) | null;
}

export interface WorkerPool {
  acquire: (count: number) => WorkerLike[];
  release: (workers: WorkerLike[]) => void;
  dispose: () => void;
}

export interface OptimizationHandle {
  promise: Promise<SearchResult>;
  cancel: () => void;
  onProgress: (callback: (evaluated: number, total: number) => void) => void;
}

export interface RunOptimizationDeps {
  createWorker?: () => WorkerLike;
  /** Optional warm worker pool; defaults to the shared pool when `createWorker` is omitted. */
  pool?: WorkerPool;
  /** Worker count; defaults to `defaultConcurrency` for this pool and device. */
  concurrency?: number;
}

/**
 * Pools at or below this size have at most C(8, 5) = 56 combinations and
 * finish in <1 ms, so spawning a Web Worker costs orders of magnitude more
 * than running inline (covers 5-Echo allocation baselines).
 */
export const INLINE_POOL_MAX = 8;
/** Pools this small finish in well under a second on one worker. */
const SMALL_POOL = 40;
const MAX_WORKERS = 8;
/** Idle warm workers are terminated after this delay so idle tabs free RAM. */
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
/**
 * Phones: their CPUs pair a few fast cores with slow ones, run hot and are
 * short on memory. Measured 2026-10-30 (240-Echo, 37-set seed inventory,
 * `npm run bench`): pinned to 4 cores, 4 workers took 13.9 s and 7 took
 * 14.9 s (oversubscribed); on 12 threads 4 took 14.6 s and 7 took 12.5 s.
 * Each worker added ~17-20 MB in Chromium.
 */
const PHONE_MAX_WORKERS = 4;
/** Under 4 GB (`navigator.deviceMemory`, Chromium only: 0.25 … 8). */
const LOW_MEMORY_MAX_WORKERS = 2;

/**
 * Warm worker pool reused across sequential optimization runs. Workers are
 * returned on clean completion and terminated after `idleTimeoutMs` of
 * inactivity. Partial spawns on error are cleaned up atomically.
 */
export function createWorkerPool(
  createWorker: () => WorkerLike,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): WorkerPool {
  const idle: WorkerLike[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const dispose = (): void => {
    clearTimer();
    while (idle.length > 0) {
      const worker = idle.pop()!;
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
  };

  const scheduleIdle = (): void => {
    clearTimer();
    if (idle.length === 0 || idleTimeoutMs < 0) return;
    timer = setTimeout(dispose, idleTimeoutMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
  };

  const acquire = (count: number): WorkerLike[] => {
    const reused = idle.splice(0, count);
    // A cancelled or failed run never calls release. Keep the timer for leftovers.
    if (idle.length === 0) clearTimer();
    const spawned: WorkerLike[] = [];
    try {
      while (reused.length + spawned.length < count) {
        spawned.push(createWorker());
      }
    } catch (err) {
      for (const worker of spawned) worker.terminate();
      if (reused.length > 0) {
        idle.unshift(...reused);
        scheduleIdle();
      }
      throw err;
    }
    return [...reused, ...spawned];
  };

  const release = (workers: WorkerLike[]): void => {
    for (const worker of workers) {
      worker.onmessage = null;
      worker.onerror = null;
      if (idle.length < MAX_WORKERS) idle.push(worker);
      else worker.terminate();
    }
    scheduleIdle();
  };

  return { acquire, release, dispose };
}

const defaultPool = createWorkerPool(defaultCreateWorker);

/** Terminate any idle workers in the shared default pool (useful for tests/teardown). */
export function disposeDefaultWorkerPool(): void {
  defaultPool.dispose();
}

function runInline(data: SearchData, request: OptimizeRequest): OptimizationHandle {
  let cancelled = false;
  let progressCallback: ((evaluated: number, total: number) => void) | null = null;
  const promise = new Promise<SearchResult>((resolve, reject) => {
    queueMicrotask(() => {
      if (cancelled) return;
      try {
        const result = searchExhaustive(data, request, ({ evaluated, total }) => {
          if (!cancelled) progressCallback?.(evaluated, total);
        });
        if (!cancelled) resolve(result);
      } catch (err) {
        if (!cancelled) reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
  return {
    promise,
    cancel: () => {
      cancelled = true;
    },
    onProgress: (callback) => {
      progressCallback = callback;
    },
  };
}

/** What the device says about itself (`readDeviceHints`); all optional. */
export interface DeviceHints {
  /** A phone or tablet: Chromium's `userAgentData.mobile`, or touch with no fine pointer at all. */
  phone?: boolean;
  deviceMemoryGb?: number;
}

/**
 * Workers for a pool of `poolSize` echoes: one for small pools, else one per
 * logical core minus one for the page, capped at 8, at 4 on a phone and at
 * 2 under 4 GB of memory. The search is sharded deterministically, so the
 * count changes only the time, never the result.
 */
export function defaultConcurrency(
  poolSize: number,
  hardwareConcurrency: number | undefined,
  device: DeviceHints = {},
): number {
  if (poolSize < SMALL_POOL) return 1;
  let cap = MAX_WORKERS;
  if (device.phone === true) cap = Math.min(cap, PHONE_MAX_WORKERS);
  if (device.deviceMemoryGb !== undefined && device.deviceMemoryGb < 4) cap = Math.min(cap, LOW_MEMORY_MAX_WORKERS);
  return Math.min(cap, Math.max(1, (hardwareConcurrency ?? 2) - 1));
}

/**
 * Read `DeviceHints` from the browser. Touch-only means a coarse primary
 * pointer and no fine pointer anywhere, so a touch-screen laptop (it has a
 * trackpad) is not a phone.
 */
export function readDeviceHints(): DeviceHints {
  if (typeof navigator === 'undefined') return {};
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean }; deviceMemory?: number };
  const media = (query: string): boolean =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const touchOnly = media('(pointer: coarse)') && !media('(any-pointer: fine)');
  return {
    phone: nav.userAgentData?.mobile === true || touchOnly,
    ...(typeof nav.deviceMemory === 'number' ? { deviceMemoryGb: nav.deviceMemory } : {}),
  };
}

/** Post a search to worker shards (or run inline for tiny pools); resolves with the merged result, rejects on any error. */
export function runOptimization(
  data: SearchData,
  request: OptimizeRequest,
  deps: RunOptimizationDeps = {},
): OptimizationHandle {
  if (
    deps.createWorker === undefined &&
    deps.pool === undefined &&
    Array.isArray(data.echoes) &&
    data.echoes.length <= INLINE_POOL_MAX
  ) {
    return runInline(data, request);
  }
  const pool = deps.pool ?? (deps.createWorker === undefined ? defaultPool : null);
  const createWorker = deps.createWorker ?? defaultCreateWorker;
  const cores = typeof navigator === 'undefined' ? undefined : navigator.hardwareConcurrency;
  const poolSize = Array.isArray(data.echoes) ? data.echoes.length : 0;
  const count = Math.max(1, Math.floor(deps.concurrency ?? defaultConcurrency(poolSize, cores, readDeviceHints())));
  const id = nextId();
  const workers: WorkerLike[] = [];
  const covered = new Array<number>(count).fill(0);
  const results = new Array<SearchResult | null>(count).fill(null);
  let total = 0;
  let bestThreshold = -Infinity;
  let progressCallback: ((evaluated: number, total: number) => void) | null = null;
  let settled = false;
  let resolvePromise!: (result: SearchResult) => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<SearchResult>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const finish = (outcome: 'complete' | 'terminate', action: () => void): void => {
    if (settled) return;
    settled = true;
    if (outcome === 'complete' && pool !== null) {
      pool.release(workers);
    } else {
      for (const worker of workers) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      }
    }
    action();
  };

  try {
    if (pool !== null) {
      workers.push(...pool.acquire(count));
    } else {
      for (let index = 0; index < count; index += 1) {
        workers.push(createWorker());
      }
    }
    for (let index = 0; index < count; index += 1) {
      const worker = workers[index];
      worker.onmessage = (event) => {
        const message = event.data;
        if (settled || !isWorkerOut(message) || message.id !== id) return;
        if (message.type === 'progress') {
          covered[index] = message.evaluated;
          total = message.total;
          progressCallback?.(covered.reduce((sum, c) => sum + c, 0), total);
        } else if (message.type === 'threshold') {
          if (message.threshold > bestThreshold) {
            bestThreshold = message.threshold;
            const broadcast: ThresholdMessage = { type: 'threshold', id, threshold: bestThreshold };
            for (let other = 0; other < workers.length; other += 1) {
              if (other !== index && results[other] === null) {
                workers[other].postMessage(broadcast);
              }
            }
          }
        } else if (message.type === 'result') {
          results[index] = message.result;
          if (results.every((r) => r !== null)) {
            const done = results as SearchResult[];
            const merged = count === 1 ? done[0] : mergeShardResults(data, request.topN, done);
            finish('complete', () => resolvePromise(merged));
          }
        } else {
          finish('terminate', () => rejectPromise(new Error(message.message)));
        }
      };
      worker.onerror = (event) => {
        finish('terminate', () => rejectPromise(new Error(event.message)));
      };
    }
    for (let index = 0; index < count; index += 1) {
      const runMessage: RunMessage = { type: 'run', id, data, request, shard: { index, count } };
      workers[index].postMessage(runMessage);
    }
  } catch (err) {
    finish('terminate', () => rejectPromise(err instanceof Error ? err : new Error(String(err))));
  }

  return {
    promise,
    cancel: () => {
      finish('terminate', () => undefined);
    },
    onProgress: (callback) => {
      progressCallback = callback;
    },
  };
}

function defaultCreateWorker(): WorkerLike {
  const worker = new Worker(new URL('./optimizer.worker.ts', import.meta.url), { type: 'module' });
  return worker as unknown as WorkerLike;
}

let lastId = 0;
function nextId(): number {
  lastId += 1;
  return lastId;
}
