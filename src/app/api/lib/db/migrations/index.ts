import { baselineMigration } from "./001_baseline";
import { refreshGraceWindowMigration } from "./002_refresh_grace_window";
import type { Migration } from "./types";

export const ALL_MIGRATIONS: readonly Migration[] = [
  baselineMigration,
  refreshGraceWindowMigration,
];

export { getMigrationStatus, runMigrations, computeMigrationChecksum } from "./runner";
export type { AppliedMigrationRow, Migration, MigrationDbClient, MigrationStatus } from "./types";
