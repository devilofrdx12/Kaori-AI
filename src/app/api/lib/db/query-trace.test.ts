import assert from "node:assert/strict";
import test from "node:test";
import type { Client, ResultSet } from "@tursodatabase/serverless/compat";
import {
  countSequentialWaves,
  isQueryTraceEnabled,
  runWithQueryTrace,
  wrapClientForQueryTrace,
} from "./query-trace";

const fakeBaseClient = {
  async execute() {
    await new Promise((r) => setTimeout(r, 15));
    return { rows: [], columns: [], rowsAffected: 0 } as unknown as ResultSet;
  },
  async batch() {
    await new Promise((r) => setTimeout(r, 15));
    return [] as ResultSet[];
  },
} as unknown as Client;

test("query trace is zero-cost no-op when KAORI_QUERY_TRACE is not '1'", () => {
  const prev = process.env.KAORI_QUERY_TRACE;
  delete process.env.KAORI_QUERY_TRACE;
  try {
    assert.equal(isQueryTraceEnabled(), false);
    assert.equal(wrapClientForQueryTrace(fakeBaseClient), fakeBaseClient);
  } finally {
    if (prev === undefined) delete process.env.KAORI_QUERY_TRACE;
    else process.env.KAORI_QUERY_TRACE = prev;
  }
});

test("query trace records verbs, tables, waves, and never stores SQL args or secrets", async () => {
  const prev = process.env.KAORI_QUERY_TRACE;
  process.env.KAORI_QUERY_TRACE = "1";
  try {
    const { trace } = await runWithQueryTrace("GET /api/test", async () => {
      const db = wrapClientForQueryTrace(fakeBaseClient);
      // Sequential read
      await db.execute({
        sql: "SELECT id FROM users WHERE password_hash = ?",
        args: ["TOP_SECRET_HASH_12345"],
      });
      // Parallel reads
      await Promise.all([
        db.execute({ sql: "SELECT id FROM conversations WHERE user_id = ?", args: ["u1"] }),
        db.execute({ sql: "SELECT id FROM projects WHERE user_id = ?", args: ["u1"] }),
      ]);
      // Batch
      await db.batch([
        { sql: "DELETE FROM refresh_token_rotations WHERE user_id = ?", args: ["u1"] },
        { sql: "DELETE FROM refresh_tokens WHERE user_id = ?", args: ["u1"] },
      ]);
    });

    assert.equal(trace.entries.length, 4);
    assert.equal(trace.entries[0].verb, "SELECT");
    assert.deepEqual(trace.entries[0].tables, ["users"]);
    assert.equal(trace.entries[3].mode, "batch");
    assert.equal(trace.entries[3].batchSize, 2);
    assert.deepEqual(trace.entries[3].tables.sort(), [
      "refresh_token_rotations",
      "refresh_tokens",
    ]);
    assert.equal(
      JSON.stringify(trace).includes("TOP_SECRET_HASH_12345"),
      false,
      "Query trace must never record SQL args or secrets"
    );
    // Wave 1: users, Wave 2: conversations+projects (overlapping), Wave 3: batch
    assert.equal(countSequentialWaves(trace.entries), 3);
  } finally {
    if (prev === undefined) delete process.env.KAORI_QUERY_TRACE;
    else process.env.KAORI_QUERY_TRACE = prev;
  }
});
