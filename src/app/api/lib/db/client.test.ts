import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ResultSet } from "@tursodatabase/serverless/compat";
import {
  executeReadWithRetry,
  isReadOnlySelectSql,
  isTransientDbReadError,
} from "./client";

function okResult(rows: unknown[][] = [["u1"]]): ResultSet {
  return {
    columns: ["id"],
    rows,
    rowsAffected: 0,
    lastInsertRowid: undefined,
  } as unknown as ResultSet;
}

test("executeReadWithRetry resets client and retries once on Turso HTTP 404 stale stream error", async () => {
  let attempts = 0;
  let resets = 0;

  const res = await executeReadWithRetry("SELECT id FROM users WHERE id = ?", ["u1"], {
    retryDelayMs: 0,
    resetClient: () => {
      resets += 1;
    },
    getClient: async () => ({
      execute: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("HTTP error! status: 404");
        }
        return okResult([["u1"]]);
      },
    }),
  });

  assert.equal(attempts, 2);
  assert.equal(resets, 1);
  assert.deepEqual(res.rows, [["u1"]]);
});

test("executeReadWithRetry retries once on transient fetch failed (nested cause) without resetting client", async () => {
  let attempts = 0;
  let resets = 0;

  const res = await executeReadWithRetry("SELECT 1", undefined, {
    retryDelayMs: 0,
    resetClient: () => {
      resets += 1;
    },
    getClient: async () => ({
      execute: async () => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error("Request failed");
          (err as { cause?: unknown }).cause = new TypeError("fetch failed");
          throw err;
        }
        return okResult([[1]]);
      },
    }),
  });

  assert.equal(attempts, 2);
  assert.equal(resets, 0);
  assert.deepEqual(res.rows, [[1]]);
});

test("executeReadWithRetry resets client on Turso HTTP 502/503/504 to clear stale pinned baseUrl", async () => {
  for (const status of [502, 503, 504]) {
    let attempts = 0;
    let resets = 0;
    const res = await executeReadWithRetry("SELECT id FROM users WHERE id = ?", ["u1"], {
      retryDelayMs: 0,
      resetClient: () => {
        resets += 1;
      },
      getClient: async () => ({
        execute: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error(`HTTP error! status: ${status}`);
          }
          return okResult([["u1"]]);
        },
      }),
    });
    assert.equal(attempts, 2, `Expected 1 retry for HTTP ${status}`);
    assert.equal(resets, 1, `Expected singleton reset for HTTP ${status}`);
    assert.deepEqual(res.rows, [["u1"]]);
  }
});

test("executeReadWithRetry does not retry non-transient SQL errors and caps retries at 1", async () => {
  let sqlAttempts = 0;
  await assert.rejects(
    () =>
      executeReadWithRetry("SELECT bad FROM missing_table", undefined, {
        retryDelayMs: 0,
        getClient: async () => ({
          execute: async () => {
            sqlAttempts += 1;
            throw new Error("SQLITE_ERROR: no such table: missing_table");
          },
        }),
      }),
    /no such table/
  );
  assert.equal(sqlAttempts, 1);

  let persistentAttempts = 0;
  await assert.rejects(
    () =>
      executeReadWithRetry("SELECT 1", undefined, {
        retryDelayMs: 0,
        resetClient: () => {},
        getClient: async () => ({
          execute: async () => {
            persistentAttempts += 1;
            throw new Error("HTTP error! status: 404");
          },
        }),
      }),
    /404/
  );
  assert.equal(persistentAttempts, 2);
  assert.equal(isTransientDbReadError(new Error("SQLITE_CONSTRAINT_UNIQUE")), false);
  assert.equal(isTransientDbReadError(new Error("HTTP error! status: 503")), true);
});

test("run() stays single-attempt (writes are never retried)", () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/lib/db/client.ts"),
    "utf8"
  );
  const runMatch = src.match(/export async function run[\s\S]*?\n\}/);
  assert.ok(runMatch);
  assert.equal(runMatch[0].includes("executeReadWithRetry"), false);
  assert.ok(runMatch[0].includes("await db.execute({ sql, args })"));
});

test("isReadOnlySelectSql allows pure SELECT/WITH...SELECT and executeReadWithRetry NEVER retries RETURNING writes or CTE writes", async () => {
  assert.equal(isReadOnlySelectSql("SELECT * FROM users WHERE id = ?"), true);
  assert.equal(isReadOnlySelectSql("  -- comment\n  select id from users; "), true);
  assert.equal(isReadOnlySelectSql("WITH recent AS (SELECT id FROM users) SELECT * FROM recent"), true);
  assert.equal(
    isReadOnlySelectSql("SELECT id, created_at, updated_at FROM conversations WHERE user_id = ? ORDER BY updated_at DESC"),
    true
  );
  assert.equal(
    isReadOnlySelectSql("WITH recent AS (SELECT id, created_at, updated_at, deleted_at, inserted_by FROM conversations ORDER BY updated_at DESC) SELECT * FROM recent"),
    true
  );
  assert.equal(isReadOnlySelectSql("INSERT INTO users (id) VALUES (?) RETURNING id"), false);
  assert.equal(isReadOnlySelectSql("UPDATE users SET name = ? WHERE id = ? RETURNING *"), false);
  assert.equal(isReadOnlySelectSql("DELETE FROM users WHERE id = ? RETURNING id"), false);
  assert.equal(isReadOnlySelectSql("WITH x AS (SELECT 1) INSERT INTO t VALUES (1)"), false);
  assert.equal(isReadOnlySelectSql("SELECT 1; DROP TABLE users;"), false);

  for (const readSql of [
    "SELECT id, created_at, updated_at FROM conversations WHERE user_id = ? ORDER BY updated_at DESC",
    "WITH recent AS (SELECT id, created_at, updated_at FROM conversations ORDER BY updated_at DESC) SELECT * FROM recent",
  ]) {
    let attempts = 0;
    const res = await executeReadWithRetry(readSql, ["u1"], {
      retryDelayMs: 0,
      resetClient: () => {},
      getClient: async () => ({
        execute: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("HTTP error! status: 404");
          return okResult([["c1"]]);
        },
      }),
    });
    assert.equal(attempts, 2, `Realistic read SQL must retry once: ${readSql}`);
    assert.deepEqual(res.rows, [["c1"]]);
  }

  for (const writeSql of [
    "INSERT INTO users (id) VALUES ('a') RETURNING id",
    "UPDATE users SET name = 'b' WHERE id = 'a' RETURNING id",
    "DELETE FROM refresh_tokens WHERE id = 'a' RETURNING id",
    "WITH c AS (SELECT 1) INSERT INTO logs VALUES (1)",
  ]) {
    let attempts = 0;
    await assert.rejects(
      () =>
        executeReadWithRetry(writeSql, undefined, {
          retryDelayMs: 0,
          getClient: async () => ({
            execute: async () => {
              attempts += 1;
              throw new Error("HTTP error! status: 404");
            },
          }),
        }),
      /404/
    );
    assert.equal(attempts, 1, `Write SQL must NEVER be retried: ${writeSql}`);
  }
});
