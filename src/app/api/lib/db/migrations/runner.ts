import crypto from "node:crypto";
import { mapRows } from "../client";
import type {
  AppliedMigrationRow,
  Migration,
  MigrationDbClient,
  MigrationStatus,
} from "./types";

export const STALE_LOCK_SECONDS = 10 * 60;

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

async function tableExists(db: MigrationDbClient, name: string): Promise<boolean> {
  const res = await db.execute({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    args: [name],
  });
  return mapRows<{ name: string }>(res).length > 0;
}

async function ensureTrackingTables(db: MigrationDbClient): Promise<void> {
  await db.execute(CREATE_SCHEMA_MIGRATIONS);
  await db.execute(CREATE_MIGRATION_LOCK);
}

async function readAppliedMigrations(
  db: MigrationDbClient
): Promise<AppliedMigrationRow[]> {
  if (!(await tableExists(db, "schema_migrations"))) {
    return [];
  }
  const res = await db.execute(
    "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC"
  );
  return mapRows<AppliedMigrationRow>(res);
}

/**
 * Strictly read-only migration status check (executes zero CREATE/INSERT/UPDATE DDL).
 */
export async function getMigrationStatus(
  db: MigrationDbClient,
  migrations: readonly Migration[]
): Promise<MigrationStatus> {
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

/**
 * Read-only pending migration summary for /api/health without loading SQL files.
 */
export async function getPendingMigrationSummary(
  db: Pick<MigrationDbClient, "execute">,
  manifest: readonly { version: string; name: string }[]
): Promise<{ appliedCount: number; pendingCount: number; upToDate: boolean }> {
  const existsRes = await db.execute({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    args: ["schema_migrations"],
  });
  const hasTable = mapRows<{ name: string }>(existsRes).length > 0;
  if (!hasTable) {
    return {
      appliedCount: 0,
      pendingCount: manifest.length,
      upToDate: manifest.length === 0,
    };
  }

  const appliedRes = await db.execute("SELECT version FROM schema_migrations");
  const appliedVersions = new Set(
    mapRows<{ version: string }>(appliedRes).map((row) => row.version)
  );
  const pendingCount = manifest.filter((m) => !appliedVersions.has(m.version)).length;
  return {
    appliedCount: appliedVersions.size,
    pendingCount,
    upToDate: pendingCount === 0,
  };
}

async function acquireMigrationLock(
  db: MigrationDbClient,
  owner: string,
  now: number,
  staleLockSeconds: number
): Promise<void> {
  const insertRes = await db.execute({
    sql: "INSERT OR IGNORE INTO schema_migration_lock (id, locked_at, owner) VALUES (1, ?, ?)",
    args: [now, owner],
  });
  if (Number(insertRes.rowsAffected ?? 0) === 1) {
    return;
  }

  // Lock row exists; check if it is stale (> staleLockSeconds, default 10 min).
  const existingRes = await db.execute(
    "SELECT locked_at, owner FROM schema_migration_lock WHERE id = 1"
  );
  const existing = mapRows<{ locked_at: number; owner: string }>(existingRes)[0];
  if (!existing) {
    // Previous holder released between our insert and read; retry insert once.
    const retryRes = await db.execute({
      sql: "INSERT OR IGNORE INTO schema_migration_lock (id, locked_at, owner) VALUES (1, ?, ?)",
      args: [now, owner],
    });
    if (Number(retryRes.rowsAffected ?? 0) === 1) {
      return;
    }
    throw new Error(
      "Could not acquire schema_migration_lock; another migration is running."
    );
  }

  const ageSeconds = now - Number(existing.locked_at);
  if (ageSeconds > staleLockSeconds) {
    const takeoverRes = await db.execute({
      sql: `UPDATE schema_migration_lock
            SET locked_at = ?, owner = ?
            WHERE id = 1 AND locked_at = ? AND owner = ?`,
      args: [now, owner, existing.locked_at, existing.owner],
    });
    if (Number(takeoverRes.rowsAffected ?? 0) === 1) {
      return;
    }
  }

  throw new Error(
    `Could not acquire schema_migration_lock (held by "${existing.owner}", age=${ageSeconds}s). Use \`npm run db:unlock\` only if no migration is active.`
  );
}

export async function releaseMigrationLock(
  db: MigrationDbClient
): Promise<{ released: boolean; previousOwner?: string; lockedAt?: number }> {
  if (!(await tableExists(db, "schema_migration_lock"))) {
    return { released: false };
  }
  const existingRes = await db.execute(
    "SELECT locked_at, owner FROM schema_migration_lock WHERE id = 1"
  );
  const existing = mapRows<{ locked_at: number; owner: string }>(existingRes)[0];
  if (!existing) {
    return { released: false };
  }
  const delRes = await db.execute("DELETE FROM schema_migration_lock WHERE id = 1");
  return {
    released: Number(delRes.rowsAffected ?? 0) > 0,
    previousOwner: existing.owner,
    lockedAt: Number(existing.locked_at),
  };
}

export type RunMigrationsResult = {
  results: Array<{ version: string; name: string; action: "applied" | "baselined" }>;
  skipped: number;
};

export async function runMigrations(
  db: MigrationDbClient,
  migrations: readonly Migration[],
  options?: {
    owner?: string;
    nowSec?: () => number;
    dryRun?: boolean;
    staleLockSeconds?: number;
    onMigration?: (entry: { version: string; name: string; action: "applied" | "baselined" }) => void;
  }
): Promise<RunMigrationsResult> {
  const nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const owner = options?.owner ?? `migrate-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const staleLockSeconds = options?.staleLockSeconds ?? STALE_LOCK_SECONDS;

  // Strictly read-only dry-run: zero CREATE TABLE, zero lock inserts.
  if (options?.dryRun) {
    const status = await getMigrationStatus(db, migrations);
    if (status.checksumMismatches.length > 0) {
      const first = status.checksumMismatches[0];
      throw new Error(
        `Migration checksum mismatch for ${first.version}: applied=${first.actual} expected=${first.expected}`
      );
    }
    return {
      results: status.pending.map((m) => ({
        version: m.version,
        name: m.name,
        action: "applied" as const,
      })),
      skipped: status.applied.length,
    };
  }

  await ensureTrackingTables(db);
  await acquireMigrationLock(db, owner, nowSec(), staleLockSeconds);

  const results: RunMigrationsResult["results"] = [];
  let skipped = 0;

  try {
    // Re-read schema_migrations AFTER acquiring the lock so a waiter never
    // re-applies migrations completed by the previous lock holder.
    const status = await getMigrationStatus(db, migrations);
    if (status.checksumMismatches.length > 0) {
      const first = status.checksumMismatches[0];
      throw new Error(
        `Migration checksum mismatch for ${first.version}: applied=${first.actual} expected=${first.expected}`
      );
    }

    skipped = status.applied.length;
    if (status.pending.length === 0) {
      return { results: [], skipped };
    }

    const appliedVersions = new Set(status.applied.map((row) => row.version));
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

      const entry = { version: migration.version, name: migration.name, action };
      results.push(entry);
      options?.onMigration?.(entry);
    }
  } finally {
    await db.execute({
      sql: "DELETE FROM schema_migration_lock WHERE id = 1 AND owner = ?",
      args: [owner],
    });
  }

  return { results, skipped };
}
