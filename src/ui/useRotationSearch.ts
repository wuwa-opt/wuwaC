import { useLayoutEffect, useRef, useState } from 'react';
import type { EnemySettings } from '../domain/enemy.ts';
import type { OptimizeRequest, SearchData, SearchResult } from '../optimizer/search.ts';
import { runOptimization, type OptimizationHandle } from '../optimizer/worker.ts';
import { useScreenWakeLock } from './wakeLock.ts';

export interface CompletedSearch {
  data: SearchData;
  request: OptimizeRequest;
  enemy: EnemySettings;
  result: SearchResult;
}

type Status =
  | { kind: 'idle' }
  | { kind: 'running'; evaluated: number; total: number }
  | { kind: 'done'; run: CompletedSearch }
  | { kind: 'error'; message: string };

export function useRotationSearch(inputKey: string) {
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  // A search can run for minutes on a phone; a sleeping screen hides the
  // page and the browser may throttle or stop its workers.
  useScreenWakeLock(status.kind === 'running');
  const runRef = useRef<OptimizationHandle | null>(null);
  const runCounter = useRef(0);
  const [runKey, setRunKey] = useState<string | null>(null);

  useLayoutEffect(() => () => {
    runCounter.current += 1;
    runRef.current?.cancel();
    runRef.current = null;
  }, [inputKey]);
  // Discard before rendering any comparisons or actions, even if the edit is later undone.
  if (runKey !== null && runKey !== inputKey) {
    setRunKey(null);
    setStatus({ kind: 'error', message: 'Search inputs changed. Run Find best builds again.' });
  }

  const start = (data: SearchData, request: OptimizeRequest, enemySettings: EnemySettings) => {
    const usedEnemy = { ...enemySettings };
    runRef.current?.cancel();
    const runId = (runCounter.current += 1);
    const handle = runOptimization(data, request);
    runRef.current = handle;
    setRunKey(inputKey);
    setStatus({ kind: 'running', evaluated: 0, total: 0 });
    handle.onProgress((evaluated, total) => {
      if (runCounter.current === runId) setStatus({ kind: 'running', evaluated, total });
    });
    void handle.promise.then(
      (searchResult) => {
        if (runCounter.current !== runId) return;
        runRef.current = null;
        setStatus({ kind: 'done', run: { data, request, enemy: usedEnemy, result: searchResult } });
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

  function reportError(message: string) {
    setStatus({ kind: 'error', message });
  }

  return { status, start, handleCancel, reportError };
}
