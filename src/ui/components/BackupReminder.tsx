import { liveQuery } from 'dexie';
import { useEffect, useState } from 'react';
import { DAY, reminderDueAt, updateReminder, useBackupReminder } from '../../state/backupReminder.ts';
import { hasUserData } from '../../state/db.ts';
import { useAppStore } from '../../state/store.ts';
import { movedTarget } from '../movedMode.ts';
import { btnGhost, btnPrimary } from './classes.ts';
import { Alert } from './ui.tsx';

export function BackupReminder() {
  const settings = useBackupReminder();
  const due = reminderDueAt(settings);
  const [hasData, setHasData] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const open = useAppStore((s) => s.setActiveSection);
  const enabled = settings.days !== 0 && movedTarget() === null;

  useEffect(() => {
    if (!enabled) return;
    const sub = liveQuery(hasUserData).subscribe({ next: setHasData, error: () => setHasData(false) });
    return () => sub.unsubscribe();
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !hasData) return;
    if (due === null) {
      updateReminder({ started: Date.now() });
      return;
    }
    const refresh = () => setNow(Date.now());
    // A tab can stay open for weeks, longer than the maximum timeout.
    const timer = window.setInterval(refresh, DAY);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [enabled, hasData, due]);

  if (!enabled || !hasData || due === null || now < due) return null;
  return (
    <Alert tone="info" role="status" className="mb-4">
      <p className="font-bold">Keep a copy of your progress</p>
      <p>{settings.exported ? `Last export on this browser was ${new Date(settings.exported).toLocaleDateString()}.` : 'No backup export recorded yet.'} Clearing site data erases your local saves.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={btnPrimary} disabled={busy} onClick={async () => {
          setBusy(true);
          setError('');
          try {
            const { downloadBackup } = await import('../download.ts');
            await downloadBackup();
          } catch {
            setError('Could not export your data. Try again from Database.');
          } finally {
            setBusy(false);
          }
        }}>Export backup</button>
        <button type="button" className={btnGhost} onClick={() => {
          if (!updateReminder({ snoozed: Date.now() })) setError('This browser could not save your reminder settings.');
        }}>Remind me in a week</button>
        <button type="button" className={btnGhost} onClick={() => open('database')}>Backup settings</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </Alert>
  );
}
