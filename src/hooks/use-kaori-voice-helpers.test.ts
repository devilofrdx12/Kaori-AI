import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTtsRequestBody,
  computePrefetchDelayMs,
  formatTtsErrorMessage,
  parseRetryAfterSec,
  shouldAbortTtsQueue,
  shouldRetryTtsError,
  sleepWithAbort,
  TtsRequestError,
} from "./use-kaori-voice-helpers";

test("parseRetryAfterSec prefers JSON retryAfterSec and falls back to Retry-After header", () => {
  assert.equal(parseRetryAfterSec({ retryAfterSec: 12.2 }, "30"), 13);
  assert.equal(parseRetryAfterSec({ retryAfterSec: "9" }, null), 9);
  assert.equal(parseRetryAfterSec({}, "45"), 45);
  assert.equal(parseRetryAfterSec({}, "0"), undefined);
  assert.equal(parseRetryAfterSec({}, null), undefined);

  const nowMs = Date.parse("2026-12-14T12:00:00Z");
  assert.equal(
    parseRetryAfterSec({}, "Mon, 14 Dec 2026 12:00:25 GMT", nowMs),
    25
  );
  assert.equal(
    parseRetryAfterSec({}, "Mon, 14 Dec 2026 11:59:50 GMT", nowMs),
    undefined
  );
});

test("shouldRetryTtsError refuses 429/401/403/400 and allows 1 retry only for 502/503/504/network", () => {
  assert.equal(shouldRetryTtsError(new TtsRequestError("Rate limit", 429, 15)), false);
  assert.equal(shouldRetryTtsError(new TtsRequestError("Unauthorized", 401)), false);
  assert.equal(shouldRetryTtsError(new TtsRequestError("Forbidden", 403)), false);
  assert.equal(shouldRetryTtsError(new TtsRequestError("No speakable text", 400)), false);
  assert.equal(shouldRetryTtsError(new TtsRequestError("Not found", 404)), false);
  assert.equal(shouldRetryTtsError(new TtsRequestError("Internal error", 500)), false);

  const abortErr = new Error("Aborted");
  abortErr.name = "AbortError";
  assert.equal(shouldRetryTtsError(abortErr), false);

  assert.equal(shouldRetryTtsError(new TtsRequestError("Bad gateway", 502)), true);
  assert.equal(shouldRetryTtsError(new TtsRequestError("Service unavailable", 503)), true);
  assert.equal(shouldRetryTtsError(new TtsRequestError("Gateway timeout", 504)), true);
  assert.equal(shouldRetryTtsError(new TypeError("Failed to fetch")), true);
});

test("shouldAbortTtsQueue aborts immediately on 429/401/403, chunk 0 failure, or 2 consecutive failures", () => {
  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Rate limit", 429, 20), { chunkIndex: 2, consecutiveFailures: 1 }), true);
  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Unauthorized", 401), { chunkIndex: 1, consecutiveFailures: 1 }), true);
  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Forbidden", 403), { chunkIndex: 1, consecutiveFailures: 1 }), true);

  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Bad gateway", 502), { chunkIndex: 0, consecutiveFailures: 1 }), true);
  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Bad request", 400), { chunkIndex: 0, consecutiveFailures: 1 }), true);

  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Bad gateway", 502), { chunkIndex: 1, consecutiveFailures: 1 }), false);
  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Bad request", 400), { chunkIndex: 1, consecutiveFailures: 1 }), false);
  assert.equal(shouldAbortTtsQueue(new TtsRequestError("Bad gateway", 502), { chunkIndex: 2, consecutiveFailures: 2 }), true);
});

test("formatTtsErrorMessage surfaces clear retry countdowns and server messages", () => {
  assert.equal(
    formatTtsErrorMessage(new TtsRequestError("Too many requests", 429, 18)),
    "Kaori voice rate limit reached — please wait 18s and try again."
  );
  assert.equal(
    formatTtsErrorMessage(new TtsRequestError("Daily spend limit ($3.00) reached. Resets tomorrow.", 429)),
    "Daily spend limit ($3.00) reached. Resets tomorrow."
  );
  assert.equal(
    formatTtsErrorMessage(new TtsRequestError("TTS provider returned 429", 429)),
    "Kaori voice rate limit reached — please wait a moment and try again."
  );
  assert.equal(
    formatTtsErrorMessage(new TtsRequestError("TTS request failed (429)", 429)),
    "Kaori voice rate limit reached — please wait a moment and try again."
  );
  assert.equal(
    formatTtsErrorMessage(new TtsRequestError("Unauthorized", 401)),
    "Session expired — please sign in again to play Kaori's voice."
  );
  const autoplayErr = new Error("Not allowed");
  autoplayErr.name = "NotAllowedError";
  assert.match(formatTtsErrorMessage(autoplayErr), /autoplay/i);
});

test("computePrefetchDelayMs paces pre-fetch at ~55% clamped between 2500ms and 12000ms before end", () => {
  assert.equal(computePrefetchDelayMs(null), 4000);
  assert.equal(computePrefetchDelayMs(undefined), 4000);
  assert.equal(computePrefetchDelayMs(0), 4000);
  assert.equal(computePrefetchDelayMs(Number.NaN), 4000);
  assert.equal(computePrefetchDelayMs(Number.POSITIVE_INFINITY), 4000);

  // Medium clips use exact 55% mark
  assert.equal(computePrefetchDelayMs(10), 5500);
  assert.equal(computePrefetchDelayMs(20), 11000);

  // Short clips enforce >= 2500ms lead time before end (or 0ms when <= 2.5s)
  assert.equal(computePrefetchDelayMs(4), 1500);
  assert.equal(computePrefetchDelayMs(2), 0);

  // Long clips clamp lead time at 12000ms before end
  assert.equal(computePrefetchDelayMs(40), 28000);
});

test("buildTtsRequestBody omits default voice when undefined or blank", () => {
  const defaultBody = buildTtsRequestBody("Hello!", { expressive: true }, false);
  assert.deepEqual(defaultBody, {
    text: "Hello!",
    expressive: true,
    isContinuation: false,
  });
  assert.equal("voice" in defaultBody, false);

  const blankVoiceBody = buildTtsRequestBody("Hello!", { voice: "   ", expressive: false }, true);
  assert.equal("voice" in blankVoiceBody, false);

  const namedVoiceBody = buildTtsRequestBody("Hello!", { voice: "Leda", expressive: true }, true);
  assert.deepEqual(namedVoiceBody, {
    text: "Hello!",
    voice: "Leda",
    expressive: true,
    isContinuation: true,
  });
});

test("sleepWithAbort resolves immediately when aborted", async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 15);
  await sleepWithAbort(5000, controller.signal);
  assert.ok(Date.now() - started < 1000);
});
