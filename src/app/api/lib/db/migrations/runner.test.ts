import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { InArgs, ResultSet } from "@tursodatabase/serverless/compat";
import { ALL_MIGRATIONS, getMigrationStatus, runMigrations } from "./index";
import type { MigrationDbClient } from "./types";

const BASELINE_SCHEMA_COLUMNS: Record<string, string[]> = {
  users: ["id", "is_pro", "email_verified", "token_version"],
  refresh_tokens: ["id"],
  password_reset_tokens: ["id"],
  projects: ["id"],
  conversations: ["id", "is_starred", "project_id"],
  messages: ["id"],
  message_attachments: ["id", "detail"],
  user_memories: [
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
  ],
  memory_settings: ["user_id"],
  memory_events: ["id"],
  oauth_tokens: ["id"],
  rate_limits: ["user_id"],
  usage_events: ["id"],
  quartzwall_events: ["id"],
  documents: ["id"],
};

function makeFakeDb(initialTables: Record<string, string[]> = {}) {
  const tables = new Map<string, string[]>(
    Object.entries(initialTables).map(([k, v]) => [k, [...v]])
  );
  const applied = new Map<
    string,
    { version: string; name: string; checksum: string; applied_at: number }
  >();
  let lockOwner: string | null = null;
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

      if (/SELECT name FROM sqlite_master/i.test(sql)) {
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
      if (/INSERT OR IGNORE INTO schema_migration_lock/i.test(sql)) {
        if (lockOwner !== null) return emptyResult(0);
        lockOwner = String(args[1]);
        return emptyResult(1);
      }
      if (/DELETE FROM schema_migration_lock/i.test(sql)) {
        if (lockOwner === String(args[0])) lockOwner = null;
        return emptyResult(1);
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
    setLock(owner: string | null) {
      lockOwner = owner;
    },
  };
}

test("empty database applies 001_baseline and 002_refresh_grace_window and is idempotent on rerun", async () => {
  const db = makeFakeDb();
  const first = await runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => 1_700_000_000 });
  assert.deepEqual(first.results, [
    { version: "001", name: "baseline", action: "applied" },
    { version: "002", name: "refresh_grace_window", action: "applied" },
  ]);
  assert.equal(first.skipped, 0);
  assert.equal(db.tables.has("refresh_token_rotations"), true);

  const second = await runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => 1_700_000_010 });
  assert.deepEqual(second.results, []);
  assert.equal(second.skipped, 2);
});

test("existing production-shaped database records 001_baseline as baselined without ALTER TABLE and applies 002", async () => {
  const db = makeFakeDb(BASELINE_SCHEMA_COLUMNS);
  const res = await runMigrations(db.client, ALL_MIGRATIONS, { nowSec: () => 1_700_000_000 });
  assert.deepEqual(res.results, [
    { version: "001", name: "baseline", action: "baselined" },
    { version: "002", name: "refresh_grace_window", action: "applied" },
  ]);
  const alterCalls = db.executedSql.filter((s) => /ALTER TABLE/i.test(s));
  assert.equal(alterCalls.length, 0, "Expected zero ALTER TABLE statements on complete prod-shaped DB");
});

test("migration runner refuses concurrent runs when lock is held and catches checksum mismatches", async () => {
  const db = makeFakeDb();
  db.setLock("other-worker");
  await assert.rejects(
    () => runMigrations(db.client, ALL_MIGRATIONS),
    /schema_migration_lock/
  );
  db.setLock(null);

  await runMigrations(db.client, ALL_MIGRATIONS);
  db.applied.get("001")!.checksum = "tampered-checksum";
  const status = await getMigrationStatus(db.client, ALL_MIGRATIONS);
  assert.equal(status.checksumMismatches.length, 1);
  await assert.rejects(
    () => runMigrations(db.client, ALL_MIGRATIONS),
    /checksum mismatch/i
  );
});

test("dry-run reports pending migrations without mutating schema_migrations", async () => {
  const db = makeFakeDb(BASELINE_SCHEMA_COLUMNS);
  const dry = await runMigrations(db.client, ALL_MIGRATIONS, { dryRun: true });
  assert.equal(dry.results.length, 2);
  assert.equal(db.applied.size, 0);
});

test("runtime DB client and compatibility barrel contain zero filesystem reads or DDL", () => {
  const repoRoot = path.resolve(process.cwd());
  for (const rel of ["src/app/api/lib/db.ts", "src/app/api/lib/db/client.ts"]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.equal(/readFile|schema\.sql|ALTER TABLE|CREATE INDEX|PRAGMA/i.test(src), false, `${rel} must not contain runtime DDL or schema reads`);
  }
});
