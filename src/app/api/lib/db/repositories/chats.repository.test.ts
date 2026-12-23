import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Client, InStatement, ResultSet, TransactionMode } from "@tursodatabase/serverless/compat";
import { getConversationDetailBatch } from "./chats.repository";

function makeResult(columns: string[], rows: unknown[][]): ResultSet {
  return {
    columns,
    rows,
    columnTypes: columns.map(() => "TEXT"),
    rowsAffected: 0,
    lastInsertRowid: undefined,
    toJSON: () => ({}),
  } as unknown as ResultSet;
}

test("getUserConversations uses a narrow SELECT projection without SELECT *", () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/lib/db/repositories/chats.repository.ts"),
    "utf8"
  );
  const fnMatch = src.match(/export async function getUserConversations[\s\S]*?return getAll<[\s\S]*?\);/);
  assert.ok(fnMatch, "getUserConversations definition should exist");
  assert.equal(fnMatch[0].includes("SELECT *"), false);
  for (const col of ["id", "project_id", "title", "is_starred", "created_at", "updated_at"]) {
    assert.ok(fnMatch[0].includes(col), `Expected ${col} in getUserConversations projection`);
  }
  for (const unused of ["provider", "model"]) {
    assert.equal(fnMatch[0].includes(unused), false, `Unused column ${unused} should not be selected`);
  }
});

test("getConversationDetailBatch executes one read batch with narrow user-scoped queries", async () => {
  let capturedStmts: InStatement[] = [];
  let capturedMode: TransactionMode | undefined;
  let decryptCalls = 0;

  const mockClient = {
    batch: async (stmts: InStatement[], mode?: TransactionMode) => {
      capturedStmts = stmts;
      capturedMode = mode;
      return [
        makeResult(
          ["id", "user_id", "title", "is_starred", "created_at", "updated_at"],
          [["conv-1", "user-1", "Hello", 1, 100, 200]]
        ),
        makeResult(
          ["id", "role", "content", "tool_use_id", "created_at"],
          [["msg-1", "user", "enc-msg", null, 101]]
        ),
        makeResult(
          ["message_id", "filename", "mime_type", "detail", "encrypted_data", "byte_size"],
          [["msg-1", "photo.png", "image/png", "balanced", "cipher-b64", 123]]
        ),
      ];
    },
  } as unknown as Client;

  const detail = await getConversationDetailBatch("conv-1", "user-1", {
    getDb: async () => mockClient,
    decrypt: (value) => {
      decryptCalls += 1;
      return `dec:${value}`;
    },
  });

  assert.equal(capturedMode, "read");
  assert.equal(capturedStmts.length, 3);
  for (const stmt of capturedStmts) {
    const sql = typeof stmt === "string" ? stmt : stmt.sql;
    assert.equal(sql.includes("*"), false, `Expected narrow projection instead of *: ${sql}`);
    assert.ok(sql.includes("user_id = ?"), `Expected user-scoped ownership predicate: ${sql}`);
  }
  assert.ok(detail);
  assert.equal(detail.conversation.id, "conv-1");
  assert.equal(detail.conversation.user_id, "user-1");
  assert.equal(detail.messages.length, 1);
  assert.equal(detail.attachments.length, 1);
  assert.equal(detail.attachments[0].encrypted_data, "dec:cipher-b64");
  assert.equal(decryptCalls, 1);
});

test("getConversationDetailBatch returns null without decrypting when conversation belongs to another user or is missing", async () => {
  let decryptCalls = 0;

  const missingClient = {
    batch: async () => [
      makeResult(["id", "user_id", "title", "is_starred", "created_at", "updated_at"], []),
      makeResult(["id", "role", "content", "tool_use_id", "created_at"], []),
      makeResult(["message_id", "filename", "mime_type", "detail", "encrypted_data", "byte_size"], []),
    ],
  } as unknown as Client;

  const missing = await getConversationDetailBatch("conv-other", "user-1", {
    getDb: async () => missingClient,
    decrypt: (value) => {
      decryptCalls += 1;
      return value;
    },
  });
  assert.equal(missing, null);
  assert.equal(decryptCalls, 0);

  const mismatchedOwnerClient = {
    batch: async () => [
      makeResult(
        ["id", "user_id", "title", "is_starred", "created_at", "updated_at"],
        [["conv-other", "user-2", "Secret", 0, 100, 200]]
      ),
      makeResult(["id", "role", "content", "tool_use_id", "created_at"], [["m1", "user", "secret", null, 101]]),
      makeResult(
        ["message_id", "filename", "mime_type", "detail", "encrypted_data", "byte_size"],
        [["m1", "secret.pdf", "application/pdf", "high", "cipher-secret", 456]]
      ),
    ],
  } as unknown as Client;

  const mismatched = await getConversationDetailBatch("conv-other", "user-1", {
    getDb: async () => mismatchedOwnerClient,
    decrypt: (value) => {
      decryptCalls += 1;
      return value;
    },
  });
  assert.equal(mismatched, null);
  assert.equal(decryptCalls, 0);
});
