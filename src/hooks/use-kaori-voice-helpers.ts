export const VOICE_SPEECH_CHUNK_CHARS = 1600;
export const VOICE_SPEECH_MAX_CHUNKS = 6;
export const TRANSIENT_RETRY_DELAY_MS = 600;
export const DEFAULT_PREFETCH_DELAY_MS = 4000;
export const MIN_PREFETCH_LEAD_MS = 2500;
export const MAX_PREFETCH_LEAD_MS = 12000;
export const PREFETCH_PLAYBACK_FRACTION = 0.55;

export class TtsRequestError extends Error {
  readonly status: number;
  readonly retryAfterSec?: number;

  constructor(message: string, status: number, retryAfterSec?: number) {
    super(message);
    Object.setPrototypeOf(this, TtsRequestError.prototype);
    this.name = "TtsRequestError";
    this.status = status;
    this.retryAfterSec =
      typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.ceil(retryAfterSec)
        : undefined;
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "AbortError"
  );
}

export function parseRetryAfterSec(
  errPayload: unknown,
  retryAfterHeader: string | null,
  nowMs = Date.now()
): number | undefined {
  if (errPayload && typeof errPayload === "object" && "retryAfterSec" in errPayload) {
    const raw = (errPayload as { retryAfterSec?: unknown }).retryAfterSec;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.ceil(raw);
    }
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Number(raw.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.ceil(parsed);
      }
    }
  }

  if (typeof retryAfterHeader === "string" && retryAfterHeader.trim()) {
    const trimmed = retryAfterHeader.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const seconds = Number(trimmed);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.ceil(seconds);
      }
      return undefined;
    }

    const parsedDateMs = Date.parse(trimmed);
    if (Number.isFinite(parsedDateMs)) {
      const diffSec = Math.ceil((parsedDateMs - nowMs) / 1000);
      if (diffSec > 0) {
        return diffSec;
      }
    }
  }

  return undefined;
}

export function shouldRetryTtsError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof Error && err.name === "NotAllowedError") return false;
  if (err instanceof TtsRequestError) {
    return err.status === 502 || err.status === 503 || err.status === 504;
  }
  return true;
}

export function shouldAbortTtsQueue(
  err: unknown,
  context?: { chunkIndex?: number; consecutiveFailures?: number }
): boolean {
  if (isAbortError(err)) return true;
  if (
    err instanceof TtsRequestError &&
    (err.status === 429 || err.status === 401 || err.status === 403)
  ) {
    return true;
  }
  if (context?.chunkIndex === 0) return true;
  if ((context?.consecutiveFailures ?? 0) >= 2) return true;
  return false;
}

function isGenericTtsStatusMessage(message: string): boolean {
  return /^TTS (?:request failed|provider returned)\b/i.test(message.trim());
}

export function formatTtsErrorMessage(err: unknown): string {
  if (err instanceof TtsRequestError) {
    if (err.status === 429) {
      if (err.retryAfterSec !== undefined) {
        return `Kaori voice rate limit reached — please wait ${err.retryAfterSec}s and try again.`;
      }
      if (err.message && !isGenericTtsStatusMessage(err.message)) {
        return err.message;
      }
      return "Kaori voice rate limit reached — please wait a moment and try again.";
    }
    if (err.status === 401) {
      if (
        err.message &&
        err.message !== "Unauthorized" &&
        !isGenericTtsStatusMessage(err.message)
      ) {
        return err.message;
      }
      return "Session expired — please sign in again to play Kaori's voice.";
    }
    if (err.status === 403) {
      if (err.message && !isGenericTtsStatusMessage(err.message)) {
        return err.message;
      }
      return "Voice playback is not authorized for this session.";
    }
    return err.message || `TTS request failed (${err.status})`;
  }

  if (err instanceof Error) {
    if (err.name === "NotAllowedError") {
      return "Browser blocked autoplay — click Listen on the message to start Kaori's voice.";
    }
    return err.message || "Unable to play Kaori's voice";
  }

  return "Unable to play Kaori's voice";
}

export function computePrefetchDelayMs(durationSec: number | null | undefined): number {
  if (typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec <= 0) {
    return DEFAULT_PREFETCH_DELAY_MS;
  }

  const durationMs = durationSec * 1000;
  const idealLeadBeforeEndMs = durationMs * (1 - PREFETCH_PLAYBACK_FRACTION);
  const clampedLeadBeforeEndMs = Math.min(
    MAX_PREFETCH_LEAD_MS,
    Math.max(MIN_PREFETCH_LEAD_MS, idealLeadBeforeEndMs)
  );
  return Math.max(0, Math.round(durationMs - clampedLeadBeforeEndMs));
}

export function buildTtsRequestBody(
  text: string,
  options: { voice?: string; expressive?: boolean },
  isContinuation: boolean
): {
  text: string;
  voice?: string;
  expressive: boolean;
  isContinuation: boolean;
} {
  const trimmedVoice = typeof options.voice === "string" ? options.voice.trim() : "";
  const body: {
    text: string;
    voice?: string;
    expressive: boolean;
    isContinuation: boolean;
  } = {
    text,
    expressive: Boolean(options.expressive),
    isContinuation,
  };
  if (trimmedVoice) {
    body.voice = trimmedVoice;
  }
  return body;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
