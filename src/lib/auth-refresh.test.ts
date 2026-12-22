import assert from "node:assert/strict";
import test from "node:test";
import { createSingleFlightRefresh } from "./auth-refresh";

test("createSingleFlightRefresh coalesces concurrent calls into one HTTP request", async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const mockFetch: typeof fetch = async () => {
    calls += 1;
    await gate;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const refresh = createSingleFlightRefresh(mockFetch);
  const p1 = refresh();
  const p2 = refresh();
  const p3 = refresh();

  assert.equal(calls, 1);
  release();
  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(calls, 1);

  // Subsequent call after completion starts a fresh refresh request.
  const p4 = await refresh();
  assert.equal(p4, true);
  assert.equal(calls, 2);
});

test("createSingleFlightRefresh recovers cleanly after failure so future refreshes retry", async () => {
  let calls = 0;
  const mockFetch: typeof fetch = async (url) => {
    calls += 1;
    if (calls === 1) {
      throw new TypeError("Network error");
    }
    if (url === "/api/auth/refresh" && calls === 2) {
      return new Response(JSON.stringify({ error: "Conflict", code: "REFRESH_CONFLICT" }), {
        status: 401,
      });
    }
    if (url === "/api/auth/me") {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const refresh = createSingleFlightRefresh(mockFetch, { conflictRetryMs: 5 });
  assert.equal(await refresh(), false);
  assert.equal(await refresh(), false);
  assert.equal(await refresh(), true);
  assert.equal(calls, 4);
});

test("createSingleFlightRefresh treats REFRESH_CONFLICT as success when /api/auth/me confirms sibling rotated cookies", async () => {
  const seen: string[] = [];
  const mockFetch: typeof fetch = async (url) => {
    seen.push(String(url));
    if (url === "/api/auth/refresh") {
      return new Response(JSON.stringify({ error: "Rotated", code: "REFRESH_CONFLICT" }), {
        status: 401,
      });
    }
    if (url === "/api/auth/me") {
      return new Response(JSON.stringify({ id: "u1" }), { status: 200 });
    }
    return new Response(null, { status: 500 });
  };

  const refresh = createSingleFlightRefresh(mockFetch, { conflictRetryMs: 5 });
  assert.equal(await refresh(), true);
  assert.deepEqual(seen, ["/api/auth/refresh", "/api/auth/me"]);
});

test("createSingleFlightRefresh falls back cleanly when navigator.locks throws", async () => {
  const origLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
  Object.defineProperty(globalThis.navigator, "locks", {
    configurable: true,
    value: {
      request: async () => {
        throw new Error("SecurityError: locks unavailable on insecure origin");
      },
    },
  });

  try {
    let calls = 0;
    const refresh = createSingleFlightRefresh(async () => {
      calls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    assert.equal(await refresh(), true);
    assert.equal(calls, 1);
  } finally {
    if (origLocks) {
      Object.defineProperty(globalThis.navigator, "locks", origLocks);
    } else {
      delete (globalThis.navigator as { locks?: unknown }).locks;
    }
  }
});
