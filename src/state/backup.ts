import { z } from 'zod';
import {
  buildSchema,
  ownedEchoSchema,
  rosterEntrySchema,
  teamSchema,
  savedRotationSchema,
} from '../data/schema.ts';
import { db } from './db.ts';
import { useInventoryStore } from './inventory.ts';
import { useLibraryStore } from './library.ts';
import { useRosterStore } from './roster.ts';
import { useTeamStore } from './teamStore.ts';

/**
 * Whole-database backup of the user's own data (Echoes, roster, builds,
 * teams, rotation presets). The synced game-data cache is excluded — it is re-derivable.
 * On a public host the browser may evict site data, so this file is the
 * user's only durable copy.
 */
export const BACKUP_FORMAT = 'wuwa-optimizer-backup';
export const BACKUP_VERSION = 2;

const header = { format: z.literal(BACKUP_FORMAT), exportedAt: z.string() };
const legacyTables = z.object({
  ownedEchoes: z.array(ownedEchoSchema),
  roster: z.array(rosterEntrySchema),
  builds: z.array(buildSchema),
  teams: z.array(teamSchema),
});

export const backupSchema = z.discriminatedUnion('version', [
  z.object({ ...header, version: z.literal(1), tables: legacyTables }),
  z.object({
    ...header, version: z.literal(BACKUP_VERSION),
    tables: legacyTables.extend({ rotations: z.array(savedRotationSchema) }),
  }),
]).transform((file) => ({
  ...file, version: BACKUP_VERSION as typeof BACKUP_VERSION,
  tables: file.version === 1 ? { ...file.tables, rotations: [] } : file.tables,
})).superRefine(({ tables }, ctx) => {
  for (const [table, rows] of Object.entries(tables)) {
    const seen = new Set<string>();
    for (const row of rows) {
      const key = 'id' in row ? row.id : row.characterId;
      if (seen.has(key)) {
        ctx.addIssue({ code: 'custom', path: ['tables', table], message: `Duplicate primary key: ${key}` });
        break;
      }
      seen.add(key);
    }
  }
});
export type Backup = z.infer<typeof backupSchema>;

export type RestoreMode = 'replace' | 'merge' | 'keep-current';

export interface BackupCounts {
  ownedEchoes: number;
  roster: number;
  builds: number;
  teams: number;
  rotations: number;
}

const userTables = [db.ownedEchoes, db.roster, db.builds, db.teams, db.rotations];

export async function createBackup(now: Date = new Date()): Promise<Backup> {
  const [ownedEchoes, roster, builds, teams, rotations] = await db.transaction('r', userTables, () => Promise.all([
    db.ownedEchoes.toArray(),
    db.roster.toArray(),
    db.builds.toArray(),
    db.teams.toArray(),
    db.rotations.toArray(),
  ]));
  return backupSchema.parse({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: now.toISOString(),
    tables: { ownedEchoes, roster, builds, teams, rotations },
  });
}

/** Validate untrusted JSON as a backup; throws a readable error otherwise. */
export function parseBackup(json: unknown): Backup {
  const result = backupSchema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue.path.length > 0 ? ` at ${issue.path.join('.')}` : '';
    throw new Error(`not a valid WuWa Optimizer backup${where}: ${issue.message}`);
  }
  return result.data;
}

export function countBackup(backup: Backup): BackupCounts {
  const { ownedEchoes, roster, builds, teams, rotations } = backup.tables;
  return {
    ownedEchoes: ownedEchoes.length,
    roster: roster.length,
    builds: builds.length,
    teams: teams.length,
    rotations: rotations.length,
  };
}

async function newRows(tables: Backup['tables']): Promise<Backup['tables']> {
  const echoes = new Set(await db.ownedEchoes.toCollection().primaryKeys());
  const roster = new Set(await db.roster.toCollection().primaryKeys());
  const builds = new Set(await db.builds.toCollection().primaryKeys());
  const rotations = new Set(await db.rotations.toCollection().primaryKeys());
  const teams = new Set(await db.teams.toCollection().primaryKeys());
  return {
    ownedEchoes: tables.ownedEchoes.filter((e) => !echoes.has(e.id)),
    roster: tables.roster.filter((r) => !roster.has(r.characterId)),
    builds: tables.builds.filter((b) => !builds.has(b.id)),
    rotations: tables.rotations.filter((r) => !rotations.has(r.id)),
    teams: tables.teams.filter((t) => !teams.has(t.id)),
  };
}

export async function backupConflicts(backup: Backup): Promise<BackupCounts> {
  const fresh = await db.transaction('r', userTables,
    () => newRows(backup.tables));
  const counts = countBackup(backup);
  for (const key of Object.keys(counts) as (keyof BackupCounts)[]) counts[key] -= fresh[key].length;
  return counts;
}

/**
 * Write a validated backup in one transaction. `replace` wipes the five
 * user tables first; `merge` upserts by id (backup wins on conflicts).
 * Reloads the in-memory stores afterwards.
 */
export async function restoreBackup(backup: Backup, mode: RestoreMode): Promise<BackupCounts> {
  const validated = parseBackup(backup);
  const counts = await db.transaction('rw', userTables, async () => {
    const tables = mode === 'keep-current' ? await newRows(validated.tables) : validated.tables;
    const { ownedEchoes, roster, builds, teams, rotations } = tables;
    if (mode === 'replace') {
      await Promise.all([db.ownedEchoes.clear(), db.roster.clear(), db.builds.clear(), db.teams.clear(), db.rotations.clear()]);
    }
    await db.ownedEchoes.bulkPut(ownedEchoes);
    await db.roster.bulkPut(roster);
    await db.builds.bulkPut(builds);
    await db.teams.bulkPut(teams);
    await db.rotations.bulkPut(rotations);
    return countBackup({ ...validated, tables });
  });
  await Promise.all([
    useInventoryStore.getState().load(),
    useRosterStore.getState().load(),
    useLibraryStore.getState().load(),
    useTeamStore.getState().load(),
  ]);
  return counts;
}
