import { dismissToast, holdToast, useToastStore } from '../toasts.ts';
import { ToastStack } from './feedback.tsx';

/**
 * The single toast outlet, mounted once at the app shell (never per page), so
 * toasts and their Undo buttons survive a section switch.
 *
 * Scoped Undo offers (`INVENTORY_UNDO_SCOPE`, `LIBRARY_UNDO_SCOPE`) are
 * dismissed directly by `useInventoryStore.load()` and `useLibraryStore.load()`
 * so the shell chunk stays decoupled from those stores and the game-data
 * snapshot.
 */
export function ToastHost() {
  const toasts = useToastStore((s) => s.toasts);
  return <ToastStack toasts={toasts} onDismiss={dismissToast} onHold={holdToast} />;
}
