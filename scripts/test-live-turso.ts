/**
 * Opt-in live Turso integration suite (`npm run test:live`).
 *
 * Intentionally lives outside `src/**\/*.test.ts` so `npm test` and CI never
 * run it by default. Refuses to connect unless TURSO_DATABASE_URL points to a
 * hostname containing "test" (never production).
 *
 * Contract-tests real `@tursodatabase/serverless/compat` batch semantics
 * (parameter binding, per-statement ResultSet[], transaction mode atomicity)
 * plus every production `db.batch(...)` call site and the #1/#4 read batches.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient, type Client } from "@tursodatabase/serverless/compat";
import {
  DEFAULT_REFRESH_TTL_SEC,
  deleteConversation,
  deleteProject,
  deleteUserAccount,
  deleteUserConversations,
  deleteUserRefreshTokens,
  findRefreshTokenByHash,
  findRefreshTokenRotationByHash,
  findUserById,
  getConversationDetailBatch,
  getDb,
  insertRefreshToken,
  invalidateUserCredentialsAndSessions,
  mapRows,
  rotateRefreshTokenAtomic,
  deleteRefreshToken,
  consumeRefreshToken,
} from "../src/app/api/lib/db";
import { resetDbClient } from "../src/app/api/lib/db/client";
import {
  REFRESH_TTL,
  getClientIp,
  hashRefreshToken,
  issueAccessToken,
  issueRefreshToken,
  resolveSessionUser,
} from "../src/app/api/lib/auth-utils";
import { encryptContent } from "../src/app/api/lib/crypto";
import { importStructuredMemories } from "../src/app/api/lib/memory/service";
import { handleRefreshRequest } from "../src/app/api/lib/refresh-handler";
import { GET as healthGET } from "../src/app/api/health/route";

function assertSafeTestDatabaseUrl(): { url: string; authToken: string; host: string } {
  const url = process.env.TURSO_DATABASE_URL?.trim() || "";
  const authToken = process.env.TURSO_AUTH_TOKEN?.trim() || "";
  if (!url) {
    throw new Error("TURSO_DATABASE_URL is required for npm run test:live.");
  }
  let host = "";
  try {
    host = new URL(url.replace(/^libsql:\/\//i, "https://")).hostname.toLowerCase();
  } catch {
    throw new Error("TURSO_DATABASE_URL is not a valid URL.");
  }
  if (!host.includes("test")) {
    throw new Error(`Refusing to run test:live against non-test hostname "${host}".`);
  }
  if (url.startsWith("libsql://") && !authToken) {
    throw new Error("TURSO_AUTH_TOKEN is required for remote libsql:// test databases.");
  }
  return { url, authToken, host };
}

type SqlArg = string | number | bigint | boolean | null | Uint8Array | ArrayBuffer | Date;

async function scalar(db: Client, sql: string, args: SqlArg[] = []): Promise<number> {
  const result = await db.execute({ sql, args });
  const row = mapRows<Record<string, unknown>>(result)[0];
  return Number(Object.values(row ?? { n: 0 })[0] ?? 0);
}

async function seedUser(db: Client, uid: string, tag: string, createdUserIds: string[]) {
  createdUserIds.push(uid);
  const email = `${uid}@example.test`;
  await db.execute({
    sql: "INSERT INTO users (id, name, email, password_hash, email_verified, token_version) VALUES (?, ?, ?, ?, 1, 1)",
    args: [uid, `Test ${tag}`, email, `hash-old-${tag}`],
  });
  return { uid, email };
}

async function cleanupUsers(db: Client, userIds: string[]) {
  for (const uid of userIds) {
    try {
      await db.batch(
        [
          { sql: "DELETE FROM message_attachments WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)", args: [uid] },
          { sql: "DELETE FROM conversations WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM memory_events WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM user_memories WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM memory_settings WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM projects WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM oauth_tokens WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM refresh_token_rotations WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM refresh_tokens WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM password_reset_tokens WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM scheduled_tasks WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM monitors WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM prompt_templates WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM study_sessions WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM rate_limits WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM quartzwall_events WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM usage_events WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM tasks WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM snippets WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM documents WHERE user_id = ?", args: [uid] },
          { sql: "DELETE FROM users WHERE id = ?", args: [uid] },
        ],
        "write"
      );
    } catch (err) {
      console.error(`cleanup failed for ${uid}:`, err);
    }
  }
}

function makeRefreshReq(): Request {
  return new Request("http://localhost:3000/api/auth/refresh", {
    method: "POST",
    headers: { "X-Requested-With": "XMLHttpRequest", "user-agent": "test-live" },
  });
}

async function main() {
  const { url, authToken, host } = assertSafeTestDatabaseUrl();
  console.log(`[test:live] Target test DB host: ${host}`);

  if (!process.env.ENCRYPTION_KEY) {
    process.env.ENCRYPTION_KEY = "kaori-test-live-ephemeral-encryption-key";
  }
  if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = "j".repeat(40);
  }
  if (!process.env.JWT_REFRESH_SECRET) {
    process.env.JWT_REFRESH_SECRET = "r".repeat(40);
  }
  const origGeminiKey = process.env.GOOGLE_GENERATIVE_AI_KEY;
  process.env.GOOGLE_GENERATIVE_AI_KEY = "test-live-stubbed-embedding-key";

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let isGoogleEmbeddingUrl = false;
    try {
      const parsed = new URL(reqUrl);
      isGoogleEmbeddingUrl =
        parsed.protocol === "https:" &&
        parsed.hostname === "generativelanguage.googleapis.com";
    } catch {
      isGoogleEmbeddingUrl = false;
    }
    if (isGoogleEmbeddingUrl) {
      return new Response(
        JSON.stringify({ embedding: { values: [0.25, 0.5, 0.75] } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return realFetch(input, init);
  };

  const db = await getDb();
  const runId = randomUUID().slice(0, 8);
  const prefix = `tl-${runId}`;
  const createdUserIds: string[] = [];
  const baseNow = Math.floor(Date.now() / 1000);
  const todayStart = Math.floor(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) / 1000
  );

  try {
    const uA = await seedUser(db, `${prefix}-user-a`, "a", createdUserIds);
    const uB = await seedUser(db, `${prefix}-user-b`, "b", createdUserIds);
    const uC = await seedUser(db, `${prefix}-user-c`, "c", createdUserIds);

    // 1. Contract test: batch("read") and batch("deferred") bind args and return per-statement ResultSet[]
    for (const mode of ["read", "deferred"] as const) {
      const results = await db.batch(
        [
          { sql: "SELECT id, email FROM users WHERE id = ?", args: [uA.uid] },
          { sql: "SELECT id, email FROM users WHERE id = ?", args: [uB.uid] },
          { sql: "SELECT COUNT(*) AS cnt FROM users WHERE id IN (?, ?)", args: [uA.uid, uB.uid] },
        ],
        mode
      );
      assert.equal(results.length, 3, `batch(${mode}) must return 3 ResultSets`);
      assert.equal(mapRows<{ id: string }>(results[0])[0]?.id, uA.uid);
      assert.equal(mapRows<{ id: string }>(results[1])[0]?.id, uB.uid);
      assert.equal(Number(mapRows<{ cnt: number }>(results[2])[0]?.cnt), 2);
    }
    console.log("[PASS] batch contract: args bound & per-statement ResultSet[] returned (read, deferred)");

    // 2. Contract test: batch("write") rolls back atomically on mid-batch failure
    const atomicProjId = `${prefix}-atomic-rollback`;
    await assert.rejects(() =>
      db.batch(
        [
          { sql: "INSERT INTO projects (id, user_id, name) VALUES (?, ?, ?)", args: [atomicProjId, uA.uid, "Rollback"] },
          { sql: "INSERT INTO projects (id, user_id, name) VALUES (?, ?, ?)", args: [atomicProjId, uA.uid, "DupPK"] },
        ],
        "write"
      )
    );
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM projects WHERE id = ?", [atomicProjId]), 0);
    console.log("[PASS] batch contract: write-mode rolls back atomically on mid-batch error");

    // 3. deleteProject (A deleted/unlinked, B untouched)
    const pA = `${prefix}-proj-a`, pB = `${prefix}-proj-b`;
    const cPA = `${prefix}-conv-pa`, cPB = `${prefix}-conv-pb`;
    const mPA = `${prefix}-mem-pa`, mPB = `${prefix}-mem-pb`;
    await db.batch(
      [
        { sql: "INSERT INTO projects (id, user_id, name) VALUES (?, ?, 'PA')", args: [pA, uA.uid] },
        { sql: "INSERT INTO projects (id, user_id, name) VALUES (?, ?, 'PB')", args: [pB, uB.uid] },
        { sql: "INSERT INTO conversations (id, user_id, project_id, title) VALUES (?, ?, ?, 'CPA')", args: [cPA, uA.uid, pA] },
        { sql: "INSERT INTO conversations (id, user_id, project_id, title) VALUES (?, ?, ?, 'CPB')", args: [cPB, uB.uid, pB] },
        { sql: "INSERT INTO user_memories (id, user_id, content, project_id, scope) VALUES (?, ?, ?, ?, 'project')", args: [mPA, uA.uid, encryptContent("mem-a"), pA] },
        { sql: "INSERT INTO user_memories (id, user_id, content, project_id, scope) VALUES (?, ?, ?, ?, 'project')", args: [mPB, uB.uid, encryptContent("mem-b"), pB] },
      ],
      "write"
    );
    await deleteProject(pA, uA.uid);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM projects WHERE id = ?", [pA]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM user_memories WHERE id = ?", [mPA]), 0);
    assert.equal(mapRows<{ project_id: string | null }>(await db.execute({ sql: "SELECT project_id FROM conversations WHERE id = ?", args: [cPA] }))[0]?.project_id, null);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM projects WHERE id = ?", [pB]), 1);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM user_memories WHERE id = ?", [mPB]), 1);
    assert.equal(mapRows<{ project_id: string | null }>(await db.execute({ sql: "SELECT project_id FROM conversations WHERE id = ?", args: [cPB] }))[0]?.project_id, pB);
    console.log("[PASS] deleteProject");

    // 4. deleteConversation & #4 getConversationDetailBatch read batch
    const cA1 = `${prefix}-c-a1`, cA2 = `${prefix}-c-a2`, cB1 = `${prefix}-c-b1`;
    const mA1 = `${prefix}-m-a1`, mA2 = `${prefix}-m-a2`, mB1 = `${prefix}-m-b1`;
    await db.batch(
      [
        { sql: "INSERT INTO conversations (id, user_id, title) VALUES (?, ?, 'A1')", args: [cA1, uA.uid] },
        { sql: "INSERT INTO conversations (id, user_id, title) VALUES (?, ?, 'A2')", args: [cA2, uA.uid] },
        { sql: "INSERT INTO conversations (id, user_id, title) VALUES (?, ?, 'B1')", args: [cB1, uB.uid] },
        { sql: "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)", args: [mA1, cA1, encryptContent("hi a1"), todayStart + 10] },
        { sql: "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)", args: [mA2, cA2, encryptContent("hi a2"), todayStart + 11] },
        { sql: "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)", args: [mB1, cB1, encryptContent("hi b1"), todayStart + 12] },
        { sql: "INSERT INTO message_attachments (id, user_id, conversation_id, message_id, filename, mime_type, detail, encrypted_data, byte_size) VALUES (?, ?, ?, ?, 'a.png', 'image/png', 'balanced', ?, 4)", args: [`${prefix}-att-a1`, uA.uid, cA1, mA1, encryptContent("QUJD")] },
        { sql: "INSERT INTO message_attachments (id, user_id, conversation_id, message_id, filename, mime_type, detail, encrypted_data, byte_size) VALUES (?, ?, ?, ?, 'b.png', 'image/png', 'balanced', ?, 4)", args: [`${prefix}-att-b1`, uB.uid, cB1, mB1, encryptContent("WFla")] },
      ],
      "write"
    );

    const detailB = await getConversationDetailBatch(cB1, uB.uid);
    assert.ok(detailB);
    assert.equal(detailB.conversation.id, cB1);
    assert.equal(detailB.messages.length, 1);
    assert.equal(detailB.attachments.length, 1);
    assert.equal(detailB.attachments[0].encrypted_data, "WFla");
    assert.equal(await getConversationDetailBatch(cB1, uA.uid), null);
    console.log("[PASS] #4 getConversationDetailBatch (owned decrypted, cross-user null)");

    await deleteConversation(cA1, uA.uid);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM conversations WHERE id = ?", [cA1]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM messages WHERE conversation_id = ?", [cA1]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM message_attachments WHERE conversation_id = ?", [cA1]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM conversations WHERE id = ?", [cA2]), 1);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM conversations WHERE id = ?", [cB1]), 1);
    console.log("[PASS] deleteConversation");

    // 5. #1 GET /api/user/usage 4-statement read batch
    await db.batch(
      [
        { sql: "INSERT INTO quartzwall_events (id, user_id, type, verdict, risk, reason, created_at) VALUES (?, ?, 'TOOL_CALL_POLICY', 'SAFE', 0, 'live-test', ?)", args: [`${prefix}-qw-b`, uB.uid, todayStart + 20] },
        { sql: "INSERT INTO usage_events (id, user_id, kind, provider, model, provider_calls, estimated_cost_usd, created_at) VALUES (?, ?, 'chat', 'google', 'gemini-3.5-flash', 2, 0.05, ?)", args: [`${prefix}-ue-b`, uB.uid, todayStart + 21] },
      ],
      "write"
    );
    const [uRes, mRes, tRes, bRes] = await db.batch(
      [
        { sql: "SELECT daily_spend_usd, spend_reset_date, is_pro FROM users WHERE id = ?", args: [uB.uid] },
        { sql: "SELECT COUNT(*) as count FROM messages m JOIN conversations c ON m.conversation_id = c.id WHERE c.user_id = ? AND m.role = 'user' AND m.tool_use_id IS NULL AND m.created_at >= ?", args: [uB.uid, todayStart] },
        { sql: "SELECT COUNT(*) as count FROM quartzwall_events WHERE user_id = ? AND type = 'TOOL_CALL_POLICY' AND verdict != 'BLOCKED' AND created_at >= ?", args: [uB.uid, todayStart] },
        { sql: "SELECT kind, COUNT(*) AS events, COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd, COALESCE(SUM(provider_calls), 0) AS provider_calls FROM usage_events WHERE user_id = ? AND created_at >= ? GROUP BY kind", args: [uB.uid, todayStart] },
      ],
      "read"
    );
    assert.ok(mapRows<{ is_pro: number }>(uRes)[0]);
    assert.equal(Number(mapRows<{ count: number }>(mRes)[0]?.count), 1);
    assert.equal(Number(mapRows<{ count: number }>(tRes)[0]?.count), 1);
    const breakdownB = mapRows<{ kind: string; events: number; provider_calls: number }>(bRes);
    assert.equal(breakdownB.length, 1);
    assert.equal(breakdownB[0].kind, "chat");
    assert.equal(Number(breakdownB[0].provider_calls), 2);
    console.log("[PASS] #1 GET /api/user/usage read batch");

    // 6. deleteUserConversations
    await deleteUserConversations(uA.uid);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM conversations WHERE user_id = ?", [uA.uid]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM conversations WHERE user_id = ?", [uB.uid]), 2);
    console.log("[PASS] deleteUserConversations");

    // 7. invalidateUserCredentialsAndSessions
    await db.batch(
      [
        { sql: "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", args: [`${prefix}-rt-a`, uA.uid, `${prefix}-rth-a`, baseNow + 9999] },
        { sql: "INSERT INTO refresh_token_rotations (old_token_hash, user_id, new_session_id, rotated_at, grace_expires_at) VALUES (?, ?, 'ns', ?, ?)", args: [`${prefix}-rot-a`, uA.uid, baseNow, baseNow + 30] },
        { sql: "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", args: [`${prefix}-pr-a`, uA.uid, `${prefix}-prh-a`, baseNow + 9999] },
        { sql: "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", args: [`${prefix}-rt-b`, uB.uid, `${prefix}-rth-b`, baseNow + 9999] },
        { sql: "INSERT INTO refresh_token_rotations (old_token_hash, user_id, new_session_id, rotated_at, grace_expires_at) VALUES (?, ?, 'ns', ?, ?)", args: [`${prefix}-rot-b`, uB.uid, baseNow, baseNow + 30] },
        { sql: "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", args: [`${prefix}-pr-b`, uB.uid, `${prefix}-prh-b`, baseNow + 9999] },
      ],
      "write"
    );
    await invalidateUserCredentialsAndSessions(uA.uid, "hash-new-a");
    const uAAfter = mapRows<{ password_hash: string; token_version: number }>(
      await db.execute({ sql: "SELECT password_hash, token_version FROM users WHERE id = ?", args: [uA.uid] })
    )[0];
    assert.equal(uAAfter.password_hash, "hash-new-a");
    assert.equal(Number(uAAfter.token_version), 2);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_tokens WHERE user_id = ?", [uA.uid]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_token_rotations WHERE user_id = ?", [uA.uid]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM password_reset_tokens WHERE user_id = ?", [uA.uid]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_tokens WHERE user_id = ?", [uB.uid]), 1);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_token_rotations WHERE user_id = ?", [uB.uid]), 1);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM password_reset_tokens WHERE user_id = ?", [uB.uid]), 1);
    console.log("[PASS] invalidateUserCredentialsAndSessions");

    // 8. importStructuredMemories (+ embedding batch)
    const impA = await importStructuredMemories(uA.uid, [
      { content: `Live memory A1 ${runId}`, tags: ["a"], category: "fact" },
      { content: `Live memory A2 ${runId}`, tags: ["a"], category: "preference" },
    ]);
    const impB = await importStructuredMemories(uB.uid, [
      { content: `Live memory B1 ${runId}`, tags: ["b"], category: "fact" },
    ]);
    assert.deepEqual(impA, { imported: 2, skipped: 0 });
    assert.deepEqual(impB, { imported: 1, skipped: 0 });
    const memsA = mapRows<{ embedding: string | null; embedding_model: string | null }>(
      await db.execute({ sql: "SELECT embedding, embedding_model FROM user_memories WHERE user_id = ?", args: [uA.uid] })
    );
    assert.equal(memsA.length, 2);
    assert.equal(memsA.every((m) => m.embedding === "[0.25,0.5,0.75]" && m.embedding_model === "text-embedding-004"), true);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM memory_events WHERE user_id = ?", [uA.uid]), 2);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM memory_events WHERE user_id = ?", [uB.uid]), 1);
    console.log("[PASS] importStructuredMemories (+ embedding batch)");

    // 9. Concurrent rotateRefreshTokenAtomic (2 independent Turso clients) + replay revocation + deleteUserRefreshTokens
    const oldTokC = issueRefreshToken();
    await insertRefreshToken({
      id: `${prefix}-sid-c`,
      user_id: uC.uid,
      token_hash: oldTokC.hash,
      expires_at: baseNow + REFRESH_TTL,
    });
    const staleHashC = `${prefix}-stale-c`;
    await db.execute({
      sql: "INSERT INTO refresh_token_rotations (old_token_hash, user_id, new_session_id, rotated_at, grace_expires_at) VALUES (?, ?, 'old', ?, ?)",
      args: [staleHashC, uC.uid, baseNow - DEFAULT_REFRESH_TTL_SEC - 500, baseNow - DEFAULT_REFRESH_TTL_SEC - 100],
    });
    const client1 = createClient({ url, authToken });
    const client2 = createClient({ url, authToken });
    try {
      const makeDeps = (client: Client, nowVal: number, state: { cleared: number; set: number }) => ({
        getRefreshTokenCookie: async () => oldTokC.raw,
        hashRefreshToken,
        issueAccessToken,
        issueRefreshToken,
        setAuthCookies: async () => { state.set += 1; },
        clearAuthCookies: async () => { state.cleared += 1; },
        getClientIp,
        findRefreshTokenByHash,
        findRefreshTokenRotationByHash,
        deleteRefreshToken,
        deleteUserRefreshTokens,
        consumeRefreshToken,
        insertRefreshToken,
        rotateRefreshTokenAtomic: (p: Parameters<typeof rotateRefreshTokenAtomic>[0]) =>
          rotateRefreshTokenAtomic({ ...p, client }),
        findUserById,
        nowSec: () => nowVal,
      });

      const s1 = { cleared: 0, set: 0 };
      const s2 = { cleared: 0, set: 0 };
      const [r1, r2] = await Promise.all([
        handleRefreshRequest(makeRefreshReq(), makeDeps(client1, baseNow, s1)),
        handleRefreshRequest(makeRefreshReq(), makeDeps(client2, baseNow, s2)),
      ]);
      const outcomes = [
        { status: r1.status, body: (await r1.json()) as { code?: string }, state: s1 },
        { status: r2.status, body: (await r2.json()) as { code?: string }, state: s2 },
      ];
      assert.equal(outcomes.filter((o) => o.status === 200).length, 1);
      const conflict = outcomes.filter((o) => o.status === 401 && o.body.code === "REFRESH_CONFLICT");
      assert.equal(conflict.length, 1);
      assert.equal(conflict[0].state.cleared, 0);
      assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_token_rotations WHERE old_token_hash = ?", [staleHashC]), 0);

      const activeC = mapRows<{ id: string; token_hash: string }>(
        await db.execute({ sql: "SELECT id, token_hash FROM refresh_tokens WHERE user_id = ?", args: [uC.uid] })
      );
      assert.equal(activeC.length, 1);
      assert.equal(
        await rotateRefreshTokenAtomic({
          oldTokenId: activeC[0].id,
          oldTokenHash: activeC[0].token_hash,
          newToken: { id: `${prefix}-sid-c2`, user_id: uC.uid, token_hash: issueRefreshToken().hash, expires_at: baseNow + REFRESH_TTL },
          nowSec: baseNow + 1,
        }),
        true
      );

      const replayState = { cleared: 0, set: 0 };
      const replayRes = await handleRefreshRequest(makeRefreshReq(), makeDeps(client1, baseNow + 60, replayState));
      assert.equal(replayRes.status, 401);
      assert.equal(replayState.cleared, 1);
      assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_tokens WHERE user_id = ?", [uC.uid]), 0);
      assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_token_rotations WHERE user_id = ?", [uC.uid]), 0);
      assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_tokens WHERE user_id = ?", [uB.uid]), 1);
    } finally {
      client1.close();
      client2.close();
    }

    // 9b. #2 resolveSessionUser live JOIN tests (all 7 required paths)
    const activeSidB = `${prefix}-sess-b-live`;
    const expiredSidB = `${prefix}-sess-b-exp`;
    const revokedSidB = `${prefix}-sess-b-revoked`;
    const activeSidA = `${prefix}-sess-a-live`;
    await db.batch(
      [
        { sql: "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", args: [activeSidB, uB.uid, `${prefix}-sh-b`, baseNow + 3600] },
        { sql: "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", args: [expiredSidB, uB.uid, `${prefix}-sh-b-exp`, baseNow - 10] },
        { sql: "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", args: [activeSidA, uA.uid, `${prefix}-sh-a`, baseNow + 3600] },
      ],
      "write"
    );

    const validJwtB = issueAccessToken(uB.uid, uB.email, activeSidB, 1);
    const resolvedB = await resolveSessionUser(validJwtB);
    assert.deepEqual(resolvedB, { id: uB.uid, name: "Test b", email: uB.email, is_pro: false });
    assert.equal("password_hash" in (resolvedB as Record<string, unknown>), false);

    assert.equal(await resolveSessionUser(issueAccessToken(uB.uid, uB.email, revokedSidB, 1)), null);
    assert.equal(await resolveSessionUser(issueAccessToken(uB.uid, uB.email, expiredSidB, 1)), null);
    assert.equal(await resolveSessionUser(issueAccessToken(uB.uid, uB.email, activeSidB, 999)), null);
    assert.equal(await resolveSessionUser(issueAccessToken(uB.uid, uB.email, activeSidA, 1)), null);

    // Deleted user
    const ghostUser = await seedUser(db, `${prefix}-user-ghost`, "ghost", createdUserIds);
    const ghostSid = `${prefix}-sess-ghost`;
    await insertRefreshToken({ id: ghostSid, user_id: ghostUser.uid, token_hash: `${prefix}-sh-ghost`, expires_at: baseNow + 3600 });
    const ghostJwt = issueAccessToken(ghostUser.uid, ghostUser.email, ghostSid, 1);
    await deleteUserAccount(ghostUser.uid);
    assert.equal(await resolveSessionUser(ghostJwt), null);

    // DB failure path: real client pointed at unreachable port must reject (never return null / 401)
    const savedTursoUrl = process.env.TURSO_DATABASE_URL;
    try {
      process.env.TURSO_DATABASE_URL = "http://127.0.0.1:1";
      resetDbClient();
      await assert.rejects(() => resolveSessionUser(validJwtB));
    } finally {
      process.env.TURSO_DATABASE_URL = savedTursoUrl;
      resetDbClient();
    }
    console.log("[PASS] #2 resolveSessionUser JOIN (valid, revoked, expired, wrong tv, another user's session, deleted user, DB failure)");

    await deleteUserRefreshTokens(uB.uid);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_tokens WHERE user_id = ?", [uB.uid]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM refresh_token_rotations WHERE user_id = ?", [uB.uid]), 0);
    console.log("[PASS] rotateRefreshTokenAtomic (2-client concurrency + replay) & deleteUserRefreshTokens");

    // 10. deleteUserAccount (A wiped, B untouched)
    await deleteUserAccount(uA.uid);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM users WHERE id = ?", [uA.uid]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM user_memories WHERE user_id = ?", [uA.uid]), 0);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM users WHERE id = ?", [uB.uid]), 1);
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM user_memories WHERE user_id = ?", [uB.uid]), 2);
    console.log("[PASS] deleteUserAccount");

    // 11. Driver smoke checks (executeMultiple, transaction rollback, health)
    await db.executeMultiple("SELECT 1; SELECT 2;");
    const tx = await db.transaction("write");
    const rbProj = `${prefix}-tx-rb`;
    await tx.execute({ sql: "INSERT INTO projects (id, user_id, name) VALUES (?, ?, 'RB')", args: [rbProj, uB.uid] });
    await tx.rollback();
    assert.equal(await scalar(db, "SELECT COUNT(*) FROM projects WHERE id = ?", [rbProj]), 0);

    const hRes = await healthGET();
    const hBody = (await hRes.json()) as { migrations?: { upToDate?: boolean } };
    assert.equal(hRes.status, 200);
    assert.equal(hBody.migrations?.upToDate, true);
    console.log("[PASS] executeMultiple, transaction rollback, /api/health");
  } finally {
    globalThis.fetch = realFetch;
    if (origGeminiKey === undefined) delete process.env.GOOGLE_GENERATIVE_AI_KEY;
    else process.env.GOOGLE_GENERATIVE_AI_KEY = origGeminiKey;
    await cleanupUsers(db, createdUserIds);
    console.log("[test:live] Cleanup completed.");
  }
}

main().catch((err) => {
  console.error("[test:live] FAILED:", err);
  process.exitCode = 1;
});
