import crypto from "node:crypto";
import { mapRows } from "../client";
import type {
  AppliedMigrationRow,
  Migration,
  MigrationDbClient,
  MigrationStatus,
} from "./types";

const CREATE_SCHEMA_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
)`;

const CREATE_MIGRATION_LOCK = `
CREATE TABLE IF NOT EXISTS schema_migration_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  locked_at INTEGER NOT NULL,
  owner TEXT NOT NULL
)`;

export function computeMigrationChecksum(definition: string): string {
  return crypto.createHash("sha256").update(definition).digest("hex");
}

async function ensureTrackingTables(db: MigrationDbClient): Promise<void> {
  await db.execute(CREATE_SCHEMA_MIGRATIONS);
  await db.execute(CREATE_MIGRATION_LOCK);
}

async function readAppliedMigrations(
  db: MigrationDbClient
): Promise<AppliedMigrationRow[]> {
  const res = await db.execute(
    "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC"
  );
  return mapRows<AppliedMigrationRow>(res);
}

export async function getMigrationStatus(
  db: MigrationDbClient,
  migrations: readonly Migration[]
): Promise<MigrationStatus> {
  await ensureTrackingTables(db);
  const applied = await readAppliedMigrations(db);
  const appliedByVersion = new Map(applied.map((row) => [row.version, row]));

  const pending: MigrationStatus["pending"] = [];
  const checksumMismatches: MigrationStatus["checksumMismatches"] = [];

  for (const migration of migrations) {
    const checksum = computeMigrationChecksum(migration.definition);
    const existing = appliedByVersion.get(migration.version);
    if (!existing) {
      pending.push({ version: migration.version, name: migration.name, checksum });
    } else if (existing.checksum !== checksum) {
      checksumMismatches.push({
        version: migration.version,
        expected: checksum,
        actual: existing.checksum,
      });
    }
  }

  return { applied, pending, checksumMismatches };
}

export type RunMigrationsResult = {
  results: Array<{ version: string; name: string; action: "applied" | "baselined" }>;
  skipped: number;
};

export async function runMigrations(
  db: MigrationDbClient,
  migrations: readonly Migration[],
  options?: { owner?: string; nowSec?: () => number; dryRun?: boolean }
): Promise<RunMigrationsResult> {
  const nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const owner = options?.owner ?? `migrate-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

  await ensureTrackingTables(db);
  const status = await getMigrationStatus(db, migrations);

  if (status.checksumMismatches.length > 0) {
    const first = status.checksumMismatches[0];
    throw new Error(
      `Migration checksum mismatch for ${first.version}: applied=${first.actual} expected=${first.expected}`
    );
  }

  if (status.pending.length === 0) {
    return { results: [], skipped: status.applied.length };
  }

  if (options?.dryRun) {
    return {
      results: status.pending.map((m) => ({
        version: m.version,
        name: m.name,
        action: "applied" as const,
      })),
      skipped: status.applied.length,
    };
  }

  const lockResult = await db.execute({
    sql: "INSERT OR IGNORE INTO schema_migration_lock (id, locked_at, owner) VALUES (1, ?, ?)",
    args: [nowSec(), owner],
  });
  if (Number(lockResult.rowsAffected ?? 0) !== 1) {
    throw new Error(
      "Could not acquire schema_migration_lock; another migration may be running."
    );
  }

  const appliedVersions = new Set(status.applied.map((row) => row.version));
  const results: RunMigrationsResult["results"] = [];

  try {
    const ordered = [...migrations].sort((a, b) => a.version.localeCompare(b.version));
    for (const migration of ordered) {
      if (appliedVersions.has(migration.version)) continue;

      const checksum = computeMigrationChecksum(migration.definition);
      const action = await migration.up(db);

      await db.execute({
        sql: `INSERT INTO schema_migrations (version, name, checksum, applied_at)
              VALUES (?, ?, ?, ?)`,
        args: [migration.version, migration.name, checksum, nowSec()],
      });

      results.push({ version: migration.version, name: migration.name, action });
    }
  } finally {
    await db.execute({
      sql: "DELETE FROM schema_migration_lock WHERE id = 1 AND owner = ?",
      args: [owner],
    });
  }

  return { results, skipped: status.applied.length };
}
