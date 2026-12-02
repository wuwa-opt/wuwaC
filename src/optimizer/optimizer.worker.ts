import {
  createProgressTracker,
  progressStep,
  type ProgressTracker,
  type WorkerIn,
  type WorkerOut,
} from './protocol.ts';
import { searchExhaustive, searchExhaustiveAsync } from './search.ts';

/**
 * Optimizer layer: Web Worker entry (Vite bundles this as a separate chunk).
 * Thin by design — message in, search out. All logic lives in search.ts and
 * is unit-tested there; this file is verified via the production build.
 */
const workerSelf = self as unknown as {
  onmessage: ((event: { data: WorkerIn }) => void) | null;
  postMessage: (message: WorkerOut) => void;
};

let activeRunId: number | null = null;
let externalThreshold = -Infinity;

workerSelf.onmessage = (event) => {
  const message = event.data;
  if (message.type === 'threshold') {
    if (message.id === activeRunId && message.threshold > externalThreshold) {
      externalThreshold = message.threshold;
    }
    return;
  }
  if (message.type !== 'run') return;
  const { id, data, request, shard } = message;
  activeRunId = id;
  externalThreshold = -Infinity;
  const box: { tracker: ProgressTracker | null } = { tracker: null };
  const onProgress = ({ evaluated, total }: { evaluated: number; total: number }): void => {
    box.tracker ??= createProgressTracker(
      total,
      (e, t) => workerSelf.postMessage({ type: 'progress', id, evaluated: e, total: t }),
      progressStep(total),
    );
    box.tracker.report(evaluated);
  };

  if (shard === undefined || shard.count <= 1) {
    try {
      const result = searchExhaustive(data, request, onProgress, shard);
      box.tracker?.flush();
      workerSelf.postMessage({ type: 'result', id, result });
    } catch (err) {
      workerSelf.postMessage({
        type: 'error',
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (activeRunId === id) activeRunId = null;
    }
    return;
  }

  void searchExhaustiveAsync(data, request, onProgress, shard, {
    getExternalThreshold: () => externalThreshold,
    onThreshold: (threshold) => {
      if (Number.isFinite(threshold)) {
        workerSelf.postMessage({ type: 'threshold', id, threshold });
      }
    },
  }).then(
    (result) => {
      if (activeRunId === id) activeRunId = null;
      box.tracker?.flush();
      workerSelf.postMessage({ type: 'result', id, result });
    },
    (err: unknown) => {
      if (activeRunId === id) activeRunId = null;
      workerSelf.postMessage({
        type: 'error',
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    },
  );
};
