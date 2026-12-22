import assert from "node:assert/strict";
import test from "node:test";
import { handleRefreshRequest, type RefreshHandlerDeps } from "./refresh-handler";
import type { DBRefreshToken, DBRefreshTokenRotation } from "./db";

function createTestHarness(initialNow = 1_700_000_000) {
  let now = initialNow;
  const activeTokens = new Map<string, DBRefreshToken>();
  const rotations = new Map<string, DBRefreshTokenRotation>();
  const revokedUsers: string[] = [];
  let clearCookiesCount = 0;
  let setCookiesCount = 0;
  let seq = 0;

  const seedToken = (rawCookie: string, userId = "u1", expiresAt = initialNow + 3600) => {
    const hash = `hash:${rawCookie}`;
    activeTokens.set("sid-initial", {
      id: "sid-initial",
      user_id: userId,
      token_hash: hash,
      expires_at: expiresAt,
    });
    return hash;
  };

  const makeReq = () =>
    new Request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { "X-Requested-With": "XMLHttpRequest" },
    });

  const makeDeps = (
    cookieValue: string | undefined,
    overrides?: Partial<RefreshHandlerDeps>
  ): RefreshHandlerDeps => ({
    getRefreshTokenCookie: async () => cookieValue,
    hashRefreshToken: (raw) => `hash:${raw}`,
    issueAccessToken: (userId, _email, sid) => `access:${userId}:${sid}`,
    issueRefreshToken: () => {
      seq += 1;
      return { raw: `raw-${seq}`, hash: `hash:raw-${seq}` };
    },
    setAuthCookies: async () => {
      setCookiesCount += 1;
    },
    clearAuthCookies: async () => {
      clearCookiesCount += 1;
    },
    getClientIp: () => "127.0.0.1",
    findRefreshTokenByHash: async (hash) => {
      for (const t of activeTokens.values()) {
        if (t.token_hash === hash) return t;
      }
      return undefined;
    },
    findRefreshTokenRotationByHash: async (hash) => rotations.get(hash),
    deleteRefreshToken: async (id) => {
      activeTokens.delete(id);
    },
    deleteUserRefreshTokens: async (userId) => {
      revokedUsers.push(userId);
      for (const [id, t] of activeTokens) {
        if (t.user_id === userId) activeTokens.delete(id);
      }
      for (const [h, r] of rotations) {
        if (r.user_id === userId) rotations.delete(h);
      }
    },
    consumeRefreshToken: async (id) => activeTokens.delete(id),
    insertRefreshToken: async (tok) => {
      activeTokens.set(tok.id, tok);
    },
    rotateRefreshTokenAtomic: async (params) => {
      // Simulate serialized SQLite write transaction (db.batch(..., "write")).
      const existing = activeTokens.get(params.oldTokenId);
      if (!existing || existing.token_hash !== params.oldTokenHash) return false;
      if (rotations.has(params.oldTokenHash)) return false;

      rotations.set(params.oldTokenHash, {
        old_token_hash: params.oldTokenHash,
        user_id: existing.user_id,
        new_session_id: params.newToken.id,
        rotated_at: params.nowSec ?? now,
        grace_expires_at: (params.nowSec ?? now) + (params.graceWindowSec ?? 30),
      });
      activeTokens.set(params.newToken.id, params.newToken);
      activeTokens.delete(params.oldTokenId);
      const cutoff = (params.nowSec ?? now) - (params.refreshTtlSec ?? 7 * 24 * 60 * 60);
      for (const [h, r] of rotations) {
        if (r.grace_expires_at < cutoff) rotations.delete(h);
      }
      return true;
    },
    findUserById: async (id) => ({
      id,
      name: "Test User",
      email: "test@example.com",
      password_hash: "x",
      email_verified: 1,
      token_version: 0,
      relationship_xp: 0,
      daily_spend_usd: 0,
      spend_reset_date: 0,
      briefing_cache: null,
      briefing_generated_at: null,
      is_pro: 0,
      created_at: 0,
    }),
    nowSec: () => now,
    ...overrides,
  });

  return {
    activeTokens,
    rotations,
    revokedUsers,
    get clearCookiesCount() {
      return clearCookiesCount;
    },
    get setCookiesCount() {
      return setCookiesCount;
    },
    advanceSec(sec: number) {
      now += sec;
    },
    seedToken,
    makeReq,
    makeDeps,
  };
}

test("two concurrent refreshes with the same cookie yield exactly one 200 and one REFRESH_CONFLICT (never plain 401)", async () => {
  const h = createTestHarness();
  h.seedToken("cookie-A");

  // Force both requests to observe the active row before either executes the atomic batch.
  let arrived = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  const baseDeps = h.makeDeps("cookie-A");
  const synchronizedDeps: RefreshHandlerDeps = {
    ...baseDeps,
    findRefreshTokenByHash: async (hash) => {
      const found = await baseDeps.findRefreshTokenByHash(hash);
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await barrier;
      return found;
    },
  };

  const [r1, r2] = await Promise.all([
    handleRefreshRequest(h.makeReq(), synchronizedDeps),
    handleRefreshRequest(h.makeReq(), synchronizedDeps),
  ]);

  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 401]);

  const loser = r1.status === 401 ? r1 : r2;
  const loserBody = (await loser.json()) as { code?: string };
  assert.equal(
    loserBody.code,
    "REFRESH_CONFLICT",
    "Losing concurrent refresh must return REFRESH_CONFLICT, never a plain 401"
  );
  assert.equal(h.clearCookiesCount, 0, "Neither request may clear cookies");
  assert.equal(h.setCookiesCount, 1, "Only winning request sets rotated cookies");
  assert.equal(h.activeTokens.size, 1, "Exactly one replacement refresh token should exist");
});

test("refresh inside grace window returns REFRESH_CONFLICT; replay after grace window revokes sessions", async () => {
  const h = createTestHarness(1_700_000_000);
  h.seedToken("cookie-B", "u-replay");

  const ok = await handleRefreshRequest(h.makeReq(), h.makeDeps("cookie-B"));
  assert.equal(ok.status, 200);

  // Within 30s grace window: safe REFRESH_CONFLICT, no cookie wipe, no revocation.
  h.advanceSec(15);
  const conflict = await handleRefreshRequest(h.makeReq(), h.makeDeps("cookie-B"));
  assert.equal(conflict.status, 401);
  assert.equal(((await conflict.json()) as { code?: string }).code, "REFRESH_CONFLICT");
  assert.equal(h.clearCookiesCount, 0);
  assert.deepEqual(h.revokedUsers, []);

  // Past 30s grace window: replay attack revokes all sessions and clears cookies.
  h.advanceSec(20);
  const replay = await handleRefreshRequest(h.makeReq(), h.makeDeps("cookie-B"));
  assert.equal(replay.status, 401);
  assert.equal(((await replay.json()) as { code?: string }).code, undefined);
  assert.equal(h.clearCookiesCount, 1);
  assert.deepEqual(h.revokedUsers, ["u-replay"]);
  assert.equal(h.activeTokens.size, 0);
});

test("missing refresh_token_rotations table falls back cleanly without breaking auth refresh", async () => {
  const h = createTestHarness();
  h.seedToken("cookie-legacy");

  const res = await handleRefreshRequest(
    h.makeReq(),
    h.makeDeps("cookie-legacy", {
      rotateRefreshTokenAtomic: async () => {
        throw new Error("SQLITE_ERROR: no such table: refresh_token_rotations");
      },
    })
  );
  assert.equal(res.status, 200);
  assert.equal(h.setCookiesCount, 1);
  assert.equal(h.activeTokens.size, 1);
});

test("rotateRefreshTokenAtomic purges ledger rows using indexed grace_expires_at instead of rotated_at", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const repoSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/lib/db/repositories/auth-tokens.repository.ts"),
    "utf8"
  );
  assert.equal(
    repoSrc.includes("WHERE rotated_at < ?"),
    false,
    "Ledger purge must not filter on unindexed rotated_at"
  );
  const matches = repoSrc.match(/DELETE FROM refresh_token_rotations WHERE grace_expires_at < \?/g) || [];
  assert.equal(matches.length, 2, "Expected both rotateRefreshTokenAtomic and recordRefreshTokenRotation to purge by grace_expires_at");

  // Behavioral check: old entry past REFRESH_TTL is purged, recent expired-grace entry is retained.
  const now = 1_701_000_000;
  const ttl = 7 * 24 * 60 * 60;
  const h = createTestHarness(now);
  h.rotations.set("hash:ancient", {
    old_token_hash: "hash:ancient",
    user_id: "u1",
    new_session_id: "s-old",
    rotated_at: now - ttl - 100,
    grace_expires_at: now - ttl - 70,
  });
  h.rotations.set("hash:recent-replay", {
    old_token_hash: "hash:recent-replay",
    user_id: "u1",
    new_session_id: "s-recent",
    rotated_at: now - 120,
    grace_expires_at: now - 90,
  });
  h.seedToken("cookie-purge", "u1", now + 3600);

  const res = await handleRefreshRequest(h.makeReq(), h.makeDeps("cookie-purge"));
  assert.equal(res.status, 200);
  assert.equal(h.rotations.has("hash:ancient"), false, "Ancient ledger row should be purged");
  assert.equal(h.rotations.has("hash:recent-replay"), true, "Recent row inside REFRESH_TTL must be retained for replay detection");
});

test("health route returns only { upToDate }, caches ~60s, and reports 503 when migrations are pending", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const healthSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/health/route.ts"),
    "utf8"
  );
  assert.ok(healthSrc.includes("MIGRATION_CHECK_CACHE_MS = 60_000"));
  assert.ok(healthSrc.includes("migrations: { upToDate: false }"));
  assert.ok(healthSrc.includes("migrations: { upToDate: true }"));
  assert.equal(healthSrc.includes("appliedCount"), false, "Must not expose appliedCount");
  assert.equal(healthSrc.includes("pendingCount"), false, "Must not expose pendingCount");
  assert.ok(healthSrc.includes("{ status: 503 }"));
});

test("missing-table fallback paths log logger.error", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const handlerSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/lib/refresh-handler.ts"),
    "utf8"
  );
  const fallbackIdx = handlerSrc.indexOf("isMissingTableError(ledgerErr");
  assert.ok(fallbackIdx > 0);
  const fallbackSlice = handlerSrc.slice(fallbackIdx, fallbackIdx + 400);
  assert.ok(fallbackSlice.includes("logger.error("));
  assert.equal(fallbackSlice.includes("logger.warn("), false);

  const repoSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/api/lib/db/repositories/auth-tokens.repository.ts"),
    "utf8"
  );
  assert.equal(repoSrc.includes("logger.warn("), false, "All ledger fallback logs in auth-tokens.repository.ts must use logger.error");
});
