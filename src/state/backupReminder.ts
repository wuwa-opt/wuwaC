import { useSyncExternalStore } from 'react';

export const REMINDER_KEY = 'wuwa-backup-reminder';
export const DAY = 86_400_000;
const changed = 'wuwa-backup-reminder-change';
type Reminder = { days: 0 | 7 | 30; started?: number; exported?: number; snoozed?: number };

function read(): string | null {
  try {
    return localStorage.getItem(REMINDER_KEY);
  } catch {
    return null;
  }
}

function decode(raw: string | null): Reminder {
  const date = (v: unknown) => typeof v === 'number' && v > 0 && Number.isFinite(new Date(v).getTime()) ? v : undefined;
  try {
    const s = JSON.parse(raw ?? '{}');
    return {
      days: s.days === 0 || s.days === 7 ? s.days : 30,
      started: date(s.started), exported: date(s.exported), snoozed: date(s.snoozed),
    };
  } catch {
    return { days: 30 };
  }
}

function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener('storage', notify);
  return () => {
    window.removeEventListener(changed, notify);
    window.removeEventListener('storage', notify);
  };
}

export function useBackupReminder(): Reminder {
  return decode(useSyncExternalStore(subscribe, read));
}

export function updateReminder(patch: Partial<Reminder>): boolean {
  try {
    localStorage.setItem(REMINDER_KEY, JSON.stringify({ ...decode(read()), ...patch }));
    window.dispatchEvent(new Event(changed));
    return true;
  } catch {
    // Restricted storage must never make a download fail.
    return false;
  }
}

export function reminderDueAt({ days, started, exported, snoozed }: Reminder): number | null {
  const base = exported ?? started;
  if (!days || !base) return null;
  return Math.max(base + days * DAY, (snoozed ?? 0) + 7 * DAY);
}
