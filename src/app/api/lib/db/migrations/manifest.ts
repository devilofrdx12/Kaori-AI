export type MigrationManifestEntry = {
  version: string;
  name: string;
};

/**
 * Lightweight, fs-free manifest used by /api/health to report pending migrations
 * without bundling SQL files or node:fs into serverless runtime handlers.
 */
export const MIGRATION_MANIFEST: readonly MigrationManifestEntry[] = [
  { version: "001", name: "baseline" },
  { version: "002", name: "refresh_grace_window" },
];
