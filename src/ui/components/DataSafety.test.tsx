import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { db } from '../../state/db.ts';
import { MAX_BACKUP_BYTES } from '../readFile.ts';
import { fakeSizedFile } from '../testFile.ts';
import { DataSafety } from './DataSafety.tsx';

const backupJson = JSON.stringify({
  format: 'wuwa-optimizer-backup',
  version: 1,
  exportedAt: '2026-10-21T00:00:00.000Z',
  tables: { ownedEchoes: [], roster: [], builds: [], teams: [] },
});

describe('DataSafety restore file', () => {
  it('keeps current data when replacement is cancelled and still allows a safe merge', async () => {
    const user = userEvent.setup();
    const onToast = vi.fn();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const team = { id: 'existing', name: 'Current team', characterIds: ['a', 'b', 'c'] as [string, string, string] };
    try {
      await db.teams.add(team);
      const backup = JSON.parse(backupJson);
      backup.tables.teams = [{ ...team, name: 'Older team' }, { ...team, id: 'extra', name: 'Added team' }];
      render(<DataSafety onToast={onToast} />);
      await user.upload(screen.getByLabelText(/backup file to restore/i),
        new File([JSON.stringify(backup)], 'teams.json', { type: 'application/json' }));
      expect(await screen.findByText(/Matching IDs/i)).toHaveTextContent('1 team');
      await user.click(screen.getByRole('button', { name: /replace all current data/i }));
      expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/cannot be undone/));
      expect(onToast).not.toHaveBeenCalled();
      expect(await db.teams.toArray()).toEqual([team]);
      await user.click(screen.getByRole('button', { name: /merge and keep current/i }));
      await waitFor(() => expect(onToast).toHaveBeenCalledOnce());
      expect(await db.teams.get(team.id)).toEqual(team);
      expect((await db.teams.get('extra'))?.name).toBe('Added team');
    } finally {
      confirm.mockRestore();
      await db.teams.clear();
    }
  });

  it('refuses an oversized backup before reading it', async () => {
    const user = userEvent.setup();
    render(<DataSafety onToast={vi.fn()} />);
    const { file, text } = fakeSizedFile(MAX_BACKUP_BYTES + 1, 'backup.json');
    await user.upload(screen.getByLabelText(/backup file to restore/i), file);
    expect(await screen.findByRole('alert')).toHaveTextContent(/over the 16\.0 MB limit for a backup/);
    expect(text).not.toHaveBeenCalled();
    expect(screen.queryByRole('status', { name: /restore/i })).not.toBeInTheDocument();
  });

  it('still accepts a normal backup', async () => {
    const user = userEvent.setup();
    render(<DataSafety onToast={vi.fn()} />);
    const file = new File([backupJson], 'backup.json', { type: 'application/json' });
    await user.upload(screen.getByLabelText(/backup file to restore/i), file);
    expect(await screen.findByText(/backup\.json/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/Matching IDs/)).toHaveTextContent('0 echoes, 0 characters, 0 builds, 0 teams');
    expect(screen.getByRole('button', { name: /Merge and keep current/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Merge and use backup/ })).toBeEnabled();
  });
});
