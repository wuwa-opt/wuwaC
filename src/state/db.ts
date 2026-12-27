import Dexie, { type EntityTable } from 'dexie';
import type {
  Build,
  GameDataCacheRow,
  OwnedEcho,
  RosterEntry,
  SavedRotation,
  Team,
} from '../data/schema.ts';

/** Local-first user + cache database. All tables keyed by string `id`. */
export class WuwaDb extends Dexie {
  ownedEchoes!: EntityTable<OwnedEcho, 'id'>;
  /** One entry per character, keyed by character id. */
  roster!: EntityTable<RosterEntry, 'characterId'>;
  builds!: EntityTable<Build, 'id'>;
  rotations!: EntityTable<SavedRotation, 'id'>;
  teams!: EntityTable<Team, 'id'>;
  /**
   * Synced encore.moe snapshot (§8.2 runtime cache). Single row with
   * `id: 'active'` holding the last validated payload + metadata. Payload
   * and checksum are unindexed, so no Dexie version bump was needed.
   */
  gamedataCache!: EntityTable<GameDataCacheRow, 'id'>;

  constructor(name = 'wuwa-optimizer') {
    super(name);
    this.version(1).stores({
      ownedEchoes: 'id, echoDefId, equippedTo',
      roster: 'characterId',
      builds: 'id, characterId',
      teams: 'id',
      gamedataCache: 'id',
    });
    this.version(2).stores({ rotations: 'id, characterId' }).upgrade(() => {
      // A new, empty table only. All v1 rows keep their keys and values.
    });
  }
}

export const db = new WuwaDb();

/** True once the user has entered anything worth protecting (cache excluded). */
export async function hasUserData(): Promise<boolean> {
  const counts = await Promise.all([db.ownedEchoes.count(), db.roster.count(), db.builds.count(), db.teams.count(), db.rotations.count()]);
  return counts.some((n) => n > 0);
}
