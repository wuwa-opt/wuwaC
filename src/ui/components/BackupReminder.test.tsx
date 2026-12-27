import 'fake-indexeddb/auto';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DAY, reminderDueAt, updateReminder, REMINDER_KEY } from '../../state/backupReminder.ts';
import { db } from '../../state/db.ts';
import { downloadBackup } from '../download.ts';
import { BackupReminder } from './BackupReminder.tsx';
import { DataSafety } from './DataSafety.tsx';

beforeEach(async () => {
  const entries = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, item: string) => entries.set(key, item),
  });
  await db.teams.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('only reminds for saved data, supports snoozing, and responds to Database settings', async () => {
  const user = userEvent.setup();
  updateReminder({ started: Date.now() - 31 * DAY });
  render(<><BackupReminder /><DataSafety onToast={vi.fn()} /></>);
  expect(screen.queryByText('Export backup')).toBeNull();
  await db.teams.add({ id: '1', name: 'Team', characterIds: ['a', 'b', 'c'] });
  await user.click(await screen.findByText('Remind me in a week'));
  await waitFor(() => expect(screen.queryByText('Export backup')).toBeNull());
  await user.selectOptions(screen.getByLabelText('Backup reminders'), '7');
  expect(await screen.findByText('Export backup')).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText('Backup reminders'), '0');
  expect(screen.queryByText('Export backup')).toBeNull();
  expect(reminderDueAt({ days: 0, started: DAY })).toBeNull();
  expect(reminderDueAt({ days: 7, started: DAY, exported: 4 * DAY, snoozed: 6 * DAY })).toBe(13 * DAY);
});

it('tracks downloads only after the browser accepts the export action', async () => {
  await db.teams.add({ id: '2', name: 'Team', characterIds: ['a', 'b', 'c'] });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementationOnce(() => { throw new Error('blocked'); }).mockImplementation(() => {});
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:backup'; }
    static revokeObjectURL() {}
  });
  await expect(downloadBackup()).rejects.toThrow('blocked');
  expect(localStorage.getItem(REMINDER_KEY)).toBeNull();
  await act(async () => { await downloadBackup(); });
  expect(JSON.parse(localStorage.getItem(REMINDER_KEY)!).exported).toBeGreaterThan(0);
});
