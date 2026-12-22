import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ResultSet } from "@tursodatabase/serverless/compat";
import { executeReadWithRetry, isTransientDbReadError } from "./client";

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
