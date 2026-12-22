import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  ACCESS_COOKIE,
  ACCESS_TTL,
  COOKIE_BASE,
  REFRESH_COOKIE,
  REFRESH_TTL,
  requireAjax,
} from "./auth-utils";

const REPO_ROOT = path.resolve(process.cwd());
const ALLOWED_ROUTE_EXPORTS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "maxDuration",
  "dynamic",
  "runtime",
  "revalidate",
]);

function collectRouteFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectRouteFiles(full));
    } else if (entry.name === "route.ts") {
      results.push(full);
    }
  }
  return results.sort();
}

test("all API route handlers export only valid Next.js Route Handler symbols", () => {
  const apiDir = path.join(REPO_ROOT, "src/app/api");
  const routeFiles = collectRouteFiles(apiDir);
  assert.ok(routeFiles.length >= 33, `Expected at least 33 route files, found ${routeFiles.length}`);

  for (const file of routeFiles) {
    const src = fs.readFileSync(file, "utf8");
    const exports = [
      ...src.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w+)/gm),
    ].map((match) => match[1]);
    const rel = path.relative(REPO_ROOT, file);
    assert.ok(exports.length > 0, `${rel} must export at least one HTTP handler`);
    for (const sym of exports) {
      assert.ok(
        ALLOWED_ROUTE_EXPORTS.has(sym),
        `${rel} has unexpected route export "${sym}"`
      );
    }
  }
});

test("auth cookie contract stays stable (names, TTLs, HttpOnly, SameSite, path)", () => {
  assert.equal(ACCESS_COOKIE, "kaori_access");
  assert.equal(REFRESH_COOKIE, "kaori_refresh");
  assert.equal(ACCESS_TTL, 15 * 60);
  assert.equal(REFRESH_TTL, 7 * 24 * 60 * 60);
  assert.equal(COOKIE_BASE.httpOnly, true);
  assert.equal(COOKIE_BASE.sameSite, "lax");
  assert.equal(COOKIE_BASE.path, "/");
});

test("requireAjax enforces X-Requested-With header with HTTP 403 JSON response", async () => {
  const okReq = new Request("http://localhost/api/chats", {
    headers: { "X-Requested-With": "XMLHttpRequest" },
  });
  assert.doesNotThrow(() => requireAjax(okReq));

  const badReq = new Request("http://localhost/api/chats");
  let thrown: unknown;
  try {
    requireAjax(badReq);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Response, "Expected Response throw on missing CSRF header");
  assert.equal(thrown.status, 403);
  const body = (await thrown.json()) as { error?: string };
  assert.equal(body.error, "CSRF check failed");
});

test("chat route SSE contract emits expected event types and JSON error fallback", () => {
  const chatRouteSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/chat/route.ts"),
    "utf8"
  );
  // Ensure existing SSE event types consumed by the frontend remain emitted
  for (const eventType of ['type: "text"', 'type: "error"', 'type: "memory_context"']) {
    assert.ok(
      chatRouteSrc.includes(eventType),
      `Expected /api/chat to continue emitting ${eventType}`
    );
  }
  assert.ok(chatRouteSrc.includes('"Content-Type": "text/event-stream"'));
  assert.ok(chatRouteSrc.includes("export const maxDuration = 300;"));
});

test("no server-side route embeds GOOGLE_GENERATIVE_AI_KEY in a URL query string", () => {
  const chatRouteSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/chat/route.ts"),
    "utf8"
  );
  const memorySvcSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/lib/memory/service.ts"),
    "utf8"
  );
  assert.equal(/\?key=\$\{/.test(chatRouteSrc), false, "chat/route.ts must not put API keys in URL query strings");
  assert.equal(/\?key=\$\{/.test(memorySvcSrc), false, "memory/service.ts must not put API keys in URL query strings");
  assert.ok(chatRouteSrc.includes('"x-goog-api-key": apiKey'));
  assert.ok(memorySvcSrc.includes('"x-goog-api-key": geminiKey'));
});

test("refresh route does not clear cookies on !stored or lost consumeRefreshToken race", () => {
  const refreshSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/auth/refresh/route.ts"),
    "utf8"
  );
  const notStoredMatch = refreshSrc.match(/if\s*\(!stored\)\s*\{([\s\S]*?)\}/);
  assert.ok(notStoredMatch, "Expected separate !stored guard in refresh route");
  assert.equal(
    notStoredMatch[1].includes("clearAuthCookies"),
    false,
    "Missing row (!stored) must not clear cookies until Phase 2 grace-window ledger lands"
  );
  assert.ok(notStoredMatch[1].includes("REFRESH_CONFLICT"));

  const raceBlockMatch = refreshSrc.match(
    /if\s*\(!\(await consumeRefreshToken\(stored\.id\)\)\)\s*\{([\s\S]*?)\}/
  );
  assert.ok(raceBlockMatch, "Expected consumeRefreshToken race guard in refresh route");
  assert.equal(
    raceBlockMatch[1].includes("clearAuthCookies"),
    false,
    "Losing concurrent refresh must not clear valid cookies"
  );
  assert.ok(refreshSrc.includes("REFRESH_CONFLICT"));
});

test("resolveSessionUser propagates database failures instead of swallowing them as null (401)", async () => {
  const origSecret = process.env.JWT_SECRET;
  const origRefresh = process.env.JWT_REFRESH_SECRET;
  process.env.JWT_SECRET = "a".repeat(40);
  process.env.JWT_REFRESH_SECRET = "b".repeat(40);
  try {
    const { issueAccessToken, resolveSessionUser } = await import("./auth-utils");
    const token = issueAccessToken("u1", "u1@example.com", "sid-1", 0);
    await assert.rejects(
      () =>
        resolveSessionUser(token, {
          findUserById: async () => {
            throw new Error("TURSO_DOWN");
          },
          findRefreshTokenById: async () => undefined,
        }),
      /TURSO_DOWN/
    );
  } finally {
    if (origSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = origSecret;
    if (origRefresh === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = origRefresh;
  }
});

test("all three client API layers share the unified single-flight auth-refresh helper", () => {
  for (const rel of [
    "src/lib/chat-api.ts",
    "src/lib/workspace-api.ts",
    "src/components/auth.ts",
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(
      src.includes('from "@/lib/auth-refresh"'),
      `${rel} must import silentRefresh from @/lib/auth-refresh`
    );
    assert.equal(
      /fetch\(["']\/api\/auth\/refresh["']/.test(src),
      false,
      `${rel} must not contain duplicate /api/auth/refresh fetch logic`
    );
  }
});
