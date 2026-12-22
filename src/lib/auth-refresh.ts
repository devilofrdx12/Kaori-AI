const AJAX_HEADERS: HeadersInit = {
  "X-Requested-With": "XMLHttpRequest",
};

const REFRESH_LOCK_NAME = "kaori-auth-refresh";
const REFRESH_TIMEOUT_MS = 10_000;
const REFRESH_CONFLICT_RETRY_MS = 150;
const REFRESH_CHANNEL_NAME = "kaori-auth-refresh-state";

type RefreshBroadcastMessage = {
  ok: boolean;
  ts: number;
};

function createRefreshSignal(): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
  return controller.signal;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createSingleFlightRefresh(
  fetchImpl: typeof fetch = fetch,
  options?: { conflictRetryMs?: number }
): () => Promise<boolean> {
  const conflictRetryMs = options?.conflictRetryMs ?? REFRESH_CONFLICT_RETRY_MS;
  let inFlight: Promise<boolean> | null = null;
  let lastSucceededAt = 0;

  // Listen for sibling tabs completing a refresh so a waiting tab doesn't
  // replay the just-rotated refresh cookie immediately after acquiring the lock.
  let channel: BroadcastChannel | null = null;
  if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(REFRESH_CHANNEL_NAME);
      channel.addEventListener("message", (event: MessageEvent<unknown>) => {
        const data = event.data as Partial<RefreshBroadcastMessage> | null;
        if (data && data.ok === true && typeof data.ts === "number" && data.ts > lastSucceededAt) {
          lastSucceededAt = data.ts;
        }
      });
    } catch {
      channel = null;
    }
  }

  const markSucceeded = () => {
    const now = Date.now();
    lastSucceededAt = now;
    try {
      channel?.postMessage({ ok: true, ts: now } satisfies RefreshBroadcastMessage);
    } catch {
      // Ignore closed/unavailable BroadcastChannel instances.
    }
  };

  const performRefresh = async (startedAt: number): Promise<boolean> => {
    // If another tab just succeeded while we waited for the lock, reuse the
    // newly set HttpOnly cookies instead of replaying the old refresh token.
    if (lastSucceededAt >= startedAt) {
      return true;
    }

    try {
      const res = await fetchImpl("/api/auth/refresh", {
        method: "POST",
        credentials: "include",
        headers: AJAX_HEADERS,
        signal: createRefreshSignal(),
      });
      if (res.ok) {
        markSucceeded();
        return true;
      }

      if (res.status === 401) {
        const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
        if (body?.code === "REFRESH_CONFLICT") {
          // Another tab or in-flight request may have just rotated the cookies.
          // Wait briefly and check /api/auth/me before treating the session as lost.
          await delay(conflictRetryMs);
          if (lastSucceededAt >= startedAt) {
            return true;
          }
          const verifyRes = await fetchImpl("/api/auth/me", {
            method: "GET",
            credentials: "include",
            headers: AJAX_HEADERS,
            signal: createRefreshSignal(),
          });
          if (verifyRes.ok) {
            markSucceeded();
            return true;
          }
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  return async function silentRefresh(): Promise<boolean> {
    if (inFlight) return inFlight;

    const startedAt = Date.now();
    const run = async (): Promise<boolean> => {
      const locks =
        typeof navigator !== "undefined" && "locks" in navigator
          ? navigator.locks
          : undefined;
      if (locks && typeof locks.request === "function") {
        try {
          return await locks.request(REFRESH_LOCK_NAME, () => performRefresh(startedAt));
        } catch {
          // Insecure origins / sandboxed iframes can throw when accessing Web Locks;
          // fall back cleanly to in-tab single-flight refresh.
          return performRefresh(startedAt);
        }
      }
      return performRefresh(startedAt);
    };

    const promise = run().finally(() => {
      if (inFlight === promise) {
        inFlight = null;
      }
    });
    inFlight = promise;
    return promise;
  };
}

export const silentRefresh = createSingleFlightRefresh();
