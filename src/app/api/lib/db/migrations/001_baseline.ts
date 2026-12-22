import fs from "node:fs/promises";
import path from "node:path";
import { mapRows } from "../client";
import type { Migration, MigrationDbClient } from "./types";

const BASELINE_TABLES = [
  "users",
  "refresh_tokens",
  "password_reset_tokens",
  "projects",
  "conversations",
  "messages",
  "message_attachments",
  "user_memories",
  "memory_settings",
  "memory_events",
  "oauth_tokens",
  "rate_limits",
  "usage_events",
  "quartzwall_events",
  "documents",
] as const;

const LEGACY_COLUMN_ALTERS: ReadonlyArray<{ table: string; column: string; sql: string }> = [
  { table: "conversations", column: "is_starred", sql: "ALTER TABLE conversations ADD COLUMN is_starred INTEGER NOT NULL DEFAULT 0" },
  { table: "users", column: "is_pro", sql: "ALTER TABLE users ADD COLUMN is_pro INTEGER NOT NULL DEFAULT 0" },
  { table: "users", column: "email_verified", sql: "ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0" },
  { table: "users", column: "token_version", sql: "ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0" },
  { table: "conversations", column: "project_id", sql: "ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL" },
  { table: "user_memories", column: "category", sql: "ALTER TABLE user_memories ADD COLUMN category TEXT NOT NULL DEFAULT 'fact'" },
  { table: "user_memories", column: "scope", sql: "ALTER TABLE user_memories ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'" },
  { table: "user_memories", column: "status", sql: "ALTER TABLE user_memories ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'" },
  { table: "user_memories", column: "project_id", sql: "ALTER TABLE user_memories ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE CASCADE" },
  { table: "user_memories", column: "source_type", sql: "ALTER TABLE user_memories ADD COLUMN source_type TEXT NOT NULL DEFAULT 'manual'" },
  { table: "user_memories", column: "confidence", sql: "ALTER TABLE user_memories ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0" },
  { table: "user_memories", column: "importance", sql: "ALTER TABLE user_memories ADD COLUMN importance REAL NOT NULL DEFAULT 0.5" },
  { table: "user_memories", column: "sensitivity", sql: "ALTER TABLE user_memories ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal'" },
  { table: "user_memories", column: "embedding", sql: "ALTER TABLE user_memories ADD COLUMN embedding TEXT" },
  { table: "user_memories", column: "embedding_model", sql: "ALTER TABLE user_memories ADD COLUMN embedding_model TEXT" },
  { table: "message_attachments", column: "detail", sql: "ALTER TABLE message_attachments ADD COLUMN detail TEXT NOT NULL DEFAULT 'balanced'" },
];

const BASELINE_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_convs_project ON conversations(project_id, updated_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_memories_retrieval ON user_memories(user_id, status, scope, project_id, updated_at DESC)",
];

async function listExistingTables(db: MigrationDbClient): Promise<Set<string>> {
  const res = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'");
  const rows = mapRows<{ name: string }>(res);
  return new Set(rows.map((r) => r.name));
}

async function listTableColumns(db: MigrationDbClient, table: string): Promise<Set<string>> {
  const res = await db.execute(`PRAGMA table_info(${table})`);
  const rows = mapRows<{ name: string }>(res);
  return new Set(rows.map((r) => r.name));
}

function isDuplicateColumnError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("duplicate column");
}

export const baselineMigration: Migration = {
  version: "001",
  name: "baseline",
  definition: [
    "db/schema.sql",
    ...LEGACY_COLUMN_ALTERS.map((entry) => entry.sql),
    ...BASELINE_INDEXES,
  ].join("\n"),
  async up(db: MigrationDbClient): Promise<"applied" | "baselined"> {
    const existingTables = await listExistingTables(db);
    const hasAllBaselineTables = BASELINE_TABLES.every((t) => existingTables.has(t));

    if (hasAllBaselineTables) {
      // Production-shaped DB already exists: verify additive columns without
      // touching existing data or executing destructive DDL.
      const columnCache = new Map<string, Set<string>>();
      let ranAlter = false;

      for (const alter of LEGACY_COLUMN_ALTERS) {
        let cols = columnCache.get(alter.table);
        if (!cols) {
          cols = await listTableColumns(db, alter.table);
          columnCache.set(alter.table, cols);
        }
        if (!cols.has(alter.column)) {
          try {
            await db.execute(alter.sql);
            ranAlter = true;
          } catch (error) {
            if (!isDuplicateColumnError(error)) throw error;
          }
          cols.add(alter.column);
        }
      }

      if (!ranAlter) {
        // Every baseline table and column already exists — record as baselined.
        return "baselined";
      }

      for (const idxSql of BASELINE_INDEXES) {
        await db.execute(idxSql);
      }
      return "applied";
    }

    // Fresh or incomplete DB: apply canonical schema.sql plus idempotent alters & indexes.
    const schemaPath = path.join(process.cwd(), "db", "schema.sql");
    const schema = await fs.readFile(schemaPath, "utf-8");

    await db.execute("PRAGMA foreign_keys = ON");
    await db.executeMultiple(schema);

    const columnCache = new Map<string, Set<string>>();
    for (const alter of LEGACY_COLUMN_ALTERS) {
      let cols = columnCache.get(alter.table);
      if (!cols) {
        cols = await listTableColumns(db, alter.table);
        columnCache.set(alter.table, cols);
      }
      if (!cols.has(alter.column)) {
        try {
          await db.execute(alter.sql);
        } catch (error) {
          if (!isDuplicateColumnError(error)) throw error;
        }
        cols.add(alter.column);
      }
    }

    for (const idxSql of BASELINE_INDEXES) {
      await db.execute(idxSql);
    }
    return "applied";
  },
};
