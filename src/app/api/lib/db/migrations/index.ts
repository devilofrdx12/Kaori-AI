import { baselineMigration } from "./001_baseline";
import { refreshGraceWindowMigration } from "./002_refresh_grace_window";
import type { Migration } from "./types";

export const ALL_MIGRATIONS: readonly Migration[] = [
  baselineMigration,
  refreshGraceWindowMigration,
];

export {
  STALE_LOCK_SECONDS,
  computeMigrationChecksum,
  getMigrationStatus,
  getPendingMigrationSummary,
  releaseMigrationLock,
  runMigrations,
} from "./runner";
export { MIGRATION_MANIFEST, type MigrationManifestEntry } from "./manifest";
export type { AppliedMigrationRow, Migration, MigrationDbClient, MigrationStatus } from "./types";
