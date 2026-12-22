import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { InArgs, ResultSet } from "@tursodatabase/serverless/compat";
import { BASELINE_TABLES } from "./001_baseline";
import {
  ALL_MIGRATIONS,
  MIGRATION_MANIFEST,
  STALE_LOCK_SECONDS,
  getMigrationStatus,
  getPendingMigrationSummary,
  releaseMigrationLock,
  runMigrations,
} from "./index";
import type { MigrationDbClient } from "./types";

const BASELINE_SCHEMA_COLUMNS: Record<string, string[]> = Object.fromEntries(
  BASELINE_TABLES.map((t) => [t, ["id"]])
);
BASELINE_SCHEMA_COLUMNS.users = ["id", "is_pro", "email_verified", "token_version"];
BASELINE_SCHEMA_COLUMNS.conversations = ["id", "is_starred", "project_id"];
BASELINE_SCHEMA_COLUMNS.message_attachments = ["id", "detail"];
BASELINE_SCHEMA_COLUMNS.user_memories = [
  "id",
  "category",
  "scope",
  "status",
  "project_id",
  "source_type",
  "confidence",
  "importance",
  "sensitivity",
  "embedding",
  "embedding_model",
];
BASELINE_SCHEMA_COLUMNS.memory_settings = ["user_id"];
BASELINE_SCHEMA_COLUMNS.rate_limits = ["user_id"];

function makeFakeDb(initialTables: Record<string, string[]> = {}) {
  const tables = new Map<string, string[]>(
    Object.entries(initialTables).map(([k, v]) => [k, [...v]])
  );
  const applied = new Map<
    string,
    { version: string; name: string; checksum: string; applied_at: number }
  >();
  let lock: { owner: string; locked_at: number } | null = null;
  const executedSql: string[] = [];

  const emptyResult = (rowsAffected = 0): ResultSet =>
    ({ rows: [], columns: [], rowsAffected, lastInsertRowid: undefined }) as unknown as ResultSet;

  const client: MigrationDbClient = {
    async executeMultiple(sql: string) {
      executedSql.push(sql);
      for (const match of sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)/gi)) {
        const tbl = match[1];
        if (!tables.has(tbl)) tables.set(tbl, ["id"]);
      }
    },
    async execute(stmt: string | { sql: string; args?: InArgs }): Promise<ResultSet> {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      const args = typeof stmt === "string" ? [] : Array.isArray(stmt.args) ? stmt.args : [];
      executedSql.push(sql);

      if (/CREATE TABLE IF NOT EXISTS schema_migrations/i.test(sql)) {
        tables.set("schema_migrations", ["version", "name", "checksum", "applied_at"]);
        return emptyResult();
      }
      if (/CREATE TABLE IF NOT EXISTS schema_migration_lock/i.test(sql)) {
        tables.set("schema_migration_lock", ["id", "locked_at", "owner"]);
        return emptyResult();
      }
      if (/SELECT name FROM sqlite_master WHERE type = 'table' AND name = \?/i.test(sql)) {
        const target = String(args[0]);
        return {
          columns: ["name"],
          rows: tables.has(target) ? [[target]] : [],
          rowsAffected: 0,
          lastInsertRowid: undefined,
        } as unknown as ResultSet;
      }
      if (/SELECT name FROM sqlite_master WHERE type = 'table'$/i.test(sql)) {
        return {
          columns: ["name"],
          rows: [...tables.keys()].map((name) => [name]),
          rowsAffected: 0,
          lastInsertRowid: undefined,
        } as unknown as ResultSet;
      }
      const pragmaMatch = sql.match(/PRAGMA table_info\((\w+)\)/i);
      if (pragmaMatch) {
        const cols = tables.get(pragmaMatch[1]) || [];
        return {
          columns: ["name"],
          rows: cols.map((name) => [name]),
          rowsAffected: 0,
          lastInsertRowid: undefined,
        } as unknown as ResultSet;
      }
      if (/CREATE TABLE IF NOT EXISTS refresh_token_rotations/i.test(sql)) {
        if (!tables.has("refresh_token_rotations")) tables.set("refresh_token_rotations", ["old_token_hash"]);
        return emptyResult();
      }
      if (/ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)/i.test(sql)) {
        const m = sql.match(/ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)/i)!;
        const cols = tables.get(m[1]) || [];
        if (!cols.includes(m[2])) cols.push(m[2]);
        tables.set(m[1], cols);
        return emptyResult();
      }
      if (/SELECT version, name, checksum, applied_at FROM schema_migrations/i.test(sql)) {
        const rows = [...applied.values()]
          .sort((a, b) => a.version.localeCompare(b.version))
          .map((r) => [r.version, r.name, r.checksum, r.applied_at]);
        return {
          columns: ["version", "name", "checksum", "applied_at"],
          rows,
          rowsAffected: 0,
          lastInsertRowid: undefined,
        } as unknown as ResultSet;
      }
      if (/SELECT version FROM schema_migrations/i.test(sql)) {
        return {
          columns: ["version"],
          rows: [...applied.keys()].map((v) => [v]),
          rowsAffected: 0,
          lastInsertRowid: undefined,
        } as unknown as ResultSet;
      }
      if (/INSERT OR IGNORE INTO schema_migration_lock/i.test(sql)) {
        if (lock !== null) return emptyResult(0);
        lock = { locked_at: Number(args[0]), owner: String(args[1]) };
        return emptyResult(1);
      }
      if (/SELECT locked_at, owner FROM schema_migration_lock/i.test(sql)) {
        return {
          columns: ["locked_at", "owner"],
          rows: lock ? [[lock.locked_at, lock.owner]] : [],
          rowsAffected: 0,
          lastInsertRowid: undefined,
        } as unknown as ResultSet;
      }
      if (/UPDATE schema_migration_lock/i.test(sql)) {
        const [newLockedAt, newOwner, oldLockedAt, oldOwner] = args as [number, string, number, string];
        if (lock && lock.locked_at === oldLockedAt && lock.owner === oldOwner) {
          lock = { locked_at: newLockedAt, owner: newOwner };
          return emptyResult(1);
        }
        return emptyResult(0);
      }
      if (/DELETE FROM schema_migration_lock WHERE id = 1 AND owner = \?/i.test(sql)) {
        if (lock && lock.owner === String(args[0])) {
          lock = null;
          return emptyResult(1);
        }
        return emptyResult(0);
      }
      if (/DELETE FROM schema_migration_lock WHERE id = 1$/i.test(sql)) {
        const had = lock !== null;
        lock = null;
        return emptyResult(had ? 1 : 0);
      }
      if (/INSERT INTO schema_migrations/i.test(sql)) {
        const [version, name, checksum, applied_at] = args as [string, string, string, number];
        applied.set(version, { version, name, checksum, applied_at });
        return emptyResult(1);
      }
      return emptyResult();
    },
  };

  return {
    client,
    executedSql,
    applied,
    tables,
    setLock(value: { owner: string; locked_at: number } | null) {
      tables.set("schema_migration_lock", ["id", "locked_at", "owner"]);
      lock = value;
    },
  };
}

test("001_baseline covers all 21 tables and uses its own 001_baseline.sql snapshot", () => {
  assert.equal(BASELINE_TABLES.length, 21);
  const src = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/lib/db/migrations/001_baseline.ts"),
    "utf8"
  );
  assert.ok(src.includes("001_baseline.sql"));
  assert.equal(src.includes("db/schema.sql"), false);
  assert.equal(src.includes('"db", "schema.sql"'), false);
});

test("status, dry-run, and health summary are strictly read-only (zero CREATE/INSERT/UPDATE/DELETE)", async () => {
  const db = makeFakeDb();
  const status = await getMigrationStatus(db.client, ALL_MIGRATIONS);
  assert.equal(status.applied.length, 0);
  assert.equal(status.pending.length, 2);

  const dry = await runMigrations(db.client, ALL_MIGRATIONS, { dryRun: true });
  assert.equal(dry.results.length, 2);

  const health = await getPendingMigrationSummary(db.client, MIGRATION_MANIFEST);
  assert.deepEqual(health, { appliedCount: 0, pendingCount: 2, upToDate: false });

  const writes = db.executedSql.filter((s) => /\b(CREATE|INSERT|UPDATE|DELETE|ALTER)\b/i.test(s));
  assert.equal(writes.length, 0, `Expected strictly read-only queries, saw: ${writes.join(" | ")}`);
});

test("empty database applies 001_baseline and 002_refresh_grace_window and is idempotent on rerun", async () => {
  const db = makeFakeDb();
  const first = await runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => 1_700_000_000 });
  assert.deepEqual(first.results, [
    { version: "001", name: "baseline", action: "applied" },
    { version: "002", name: "refresh_grace_window", action: "applied" },
  ]);
  assert.equal(first.skipped, 0);
  assert.equal(db.tables.has("refresh_token_rotations"), true);

  const health = await getPendingMigrationSummary(db.client, MIGRATION_MANIFEST);
  assert.deepEqual(health, { appliedCount: 2, pendingCount: 0, upToDate: true });

  const second = await runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => 1_700_000_010 });
  assert.deepEqual(second.results, []);
  assert.equal(second.skipped, 2);
});

test("existing production-shaped database (all 21 tables) baselines 001 without ALTER TABLE and applies 002", async () => {
  const db = makeFakeDb(BASELINE_SCHEMA_COLUMNS);
  const res = await runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => 1_700_000_000 });
  assert.deepEqual(res.results, [
    { version: "001", name: "baseline", action: "baselined" },
    { version: "002", name: "refresh_grace_window", action: "applied" },
  ]);
  const alterCalls = db.executedSql.filter((s) => /ALTER TABLE/i.test(s));
  assert.equal(alterCalls.length, 0);
});

test("active lock blocks concurrent run; stale lock (>10 min) is taken over; db:unlock releases cleanly", async () => {
  const db = makeFakeDb();
  const now = 1_700_001_000;

  // Fresh lock (60s old) must block.
  db.setLock({ owner: "active-worker", locked_at: now - 60 });
  await assert.rejects(
    () => runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => now }),
    /schema_migration_lock/
  );

  // Manual unlock clears it.
  const unlocked = await releaseMigrationLock(db.client);
  assert.equal(unlocked.released, true);
  assert.equal(unlocked.previousOwner, "active-worker");
  assert.equal((await releaseMigrationLock(db.client)).released, false);

  // Stale lock (> 10 min) is atomically taken over.
  db.setLock({ owner: "crashed-worker", locked_at: now - STALE_LOCK_SECONDS - 1 });
  const takeover = await runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => now });
  assert.equal(takeover.results.length, 2);
});

test("runner re-reads schema_migrations AFTER acquiring lock and detects checksum mismatches", async () => {
  const db = makeFakeDb();
  await runMigrations(db.client, ALL_MIGRATIONS);

  db.applied.get("001")!.checksum = "tampered-checksum";
  await assert.rejects(
    () => runMigrations(db.client, ALL_MIGRATIONS),
    /checksum mismatch/i
  );

  const src = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/lib/db/migrations/runner.ts"),
    "utf8"
  );
  const lockIdx = src.indexOf("await acquireMigrationLock(");
  const rereadIdx = src.indexOf("await getMigrationStatus(db, migrations);", lockIdx);
  assert.ok(lockIdx > 0 && rereadIdx > lockIdx, "schema_migrations must be re-read after acquiring lock");
});

test("runtime DB client and compatibility barrel contain zero filesystem reads or DDL", () => {
  const repoRoot = path.resolve(process.cwd());
  for (const rel of ["src/app/api/lib/db.ts", "src/app/api/lib/db/client.ts"]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.equal(
      /readFile|schema\.sql|ALTER\s+TABLE|CREATE\s+INDEX|PRAGMA\s+\w+/i.test(src),
      false,
      `${rel} must not contain runtime DDL or schema reads`
    );
  }
});
