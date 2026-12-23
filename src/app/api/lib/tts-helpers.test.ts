import assert from "node:assert/strict";
import test from "node:test";
import { resolveSpeechEmotion } from "./tts-sanitize";
import {
  buildInteractionsTtsBody,
  buildTtsContentItems,
  buildTtsUsageMetadata,
  calculateTtsCostUsd,
  canCascadeTtsFallback,
  createVoiceNegativeCache,
  CUSTOM_VOICE_NEGATIVE_CACHE_TTL_MS,
  DEFAULT_FALLBACK_TTS_MODEL,
  DEFAULT_PRIMARY_TTS_MODEL,
  estimateTtsCostUsd,
  extractGenerateContentTokenUsage,
  extractInteractionsTokenUsage,
  extractRetryAfterFromErrorBody,
  getTtsModels,
  LEGACY_FALLBACK_TTS_MODEL,
  parseRetryAfterSeconds,
  resolveRetryAfterSeconds,
  shouldNegativelyCacheCustomVoice,
} from "./tts-helpers";

test("getTtsModels defaults to flash-lite primary for both initial and continuation chunks", () => {
  const initial = getTtsModels({ envModel: "", isContinuation: false });
  const continuation = getTtsModels({ envModel: "", isContinuation: true });

  assert.deepEqual(initial, [
    DEFAULT_PRIMARY_TTS_MODEL,
    DEFAULT_FALLBACK_TTS_MODEL,
    LEGACY_FALLBACK_TTS_MODEL,
  ]);
  assert.deepEqual(continuation, initial);
  assert.equal(initial[0], "gemini-3.8-flash-lite-tts");
  assert.equal(initial[1], "gemini-3.8-flash-tts");
  assert.equal(initial[2], "gemini-2.5-flash-preview-tts");
});

test("getTtsModels respects GEMINI_TTS_MODEL opt-in without duplicating fallbacks", () => {
  const prev = process.env.GEMINI_TTS_MODEL;
  try {
    process.env.GEMINI_TTS_MODEL = "  gemini-3.8-flash-tts  ";
    assert.deepEqual(getTtsModels(), [
      "gemini-3.8-flash-tts",
      "gemini-3.8-flash-lite-tts",
      "gemini-2.5-flash-preview-tts",
    ]);

    process.env.GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts, gemini-3.8-flash-tts";
    assert.deepEqual(getTtsModels({ isContinuation: true }), [
      "gemini-3.8-flash-lite-tts",
      "gemini-3.8-flash-tts",
      "gemini-2.5-flash-preview-tts",
    ]);
  } finally {
    if (prev === undefined) {
      delete process.env.GEMINI_TTS_MODEL;
    } else {
      process.env.GEMINI_TTS_MODEL = prev;
    }
  }
});

test("canCascadeTtsFallback blocks 429 cascade into 2.5 legacy while allowing non-429 model-unavailable fallback", () => {
  // 429 on primary 3.8-lite can try 3.8-flash fallback (same 3.8 voice family)
  assert.equal(
    canCascadeTtsFallback({
      currentModel: "gemini-3.8-flash-lite-tts",
      nextModel: "gemini-3.8-flash-tts",
      status: 429,
      sawRateLimit: true,
    }),
    true
  );

  // 429 on 3.8-* must NEVER cascade into gemini-2.5-flash-preview-tts
  assert.equal(
    canCascadeTtsFallback({
      currentModel: "gemini-3.8-flash-tts",
      nextModel: "gemini-2.5-flash-preview-tts",
      status: 429,
      sawRateLimit: true,
    }),
    false
  );
  assert.equal(
    canCascadeTtsFallback({
      currentModel: "gemini-3.8-flash-lite-tts",
      nextModel: "gemini-2.5-flash-preview-tts",
      status: 429,
      sawRateLimit: true,
    }),
    false
  );

  // If 429 already occurred earlier in the 3.8 chain, a subsequent 404/503 must not fall back to 2.5
  assert.equal(
    canCascadeTtsFallback({
      currentModel: "gemini-3.8-flash-tts",
      nextModel: "gemini-2.5-flash-preview-tts",
      status: 404,
      sawRateLimit: true,
    }),
    false
  );

  // Non-429 model-unavailable errors (404/503/502) may cascade to 2.5
  assert.equal(
    canCascadeTtsFallback({
      currentModel: "gemini-3.8-flash-tts",
      nextModel: "gemini-2.5-flash-preview-tts",
      status: 404,
      sawRateLimit: false,
    }),
    true
  );
  assert.equal(
    canCascadeTtsFallback({
      currentModel: "gemini-3.8-flash-tts",
      nextModel: "gemini-2.5-flash-preview-tts",
      status: 503,
      sawRateLimit: false,
    }),
    true
  );

  // Hard client/auth/server errors stop immediately
  for (const status of [400, 401, 403, 500]) {
    assert.equal(
      canCascadeTtsFallback({
        currentModel: "gemini-3.8-flash-lite-tts",
        nextModel: "gemini-3.8-flash-tts",
        status,
      }),
      false
    );
  }

  assert.equal(
    canCascadeTtsFallback({
      currentModel: "gemini-3.8-flash-lite-tts",
      nextModel: undefined,
      status: 404,
    }),
    false
  );
});

test("parseRetryAfterSeconds handles integer, decimal, HTTP-date, and invalid values", () => {
  assert.equal(parseRetryAfterSeconds("30"), 30);
  assert.equal(parseRetryAfterSeconds("  45  "), 45);
  assert.equal(parseRetryAfterSeconds("0"), 0);
  assert.equal(parseRetryAfterSeconds("12.1"), 13);

  const nowMs = Date.parse("2026-12-14T12:00:00Z");
  assert.equal(parseRetryAfterSeconds("Mon, 14 Dec 2026 12:00:42 GMT", nowMs), 42);
  assert.equal(parseRetryAfterSeconds("Mon, 14 Dec 2026 11:59:50 GMT", nowMs), 0);

  assert.equal(parseRetryAfterSeconds(null), undefined);
  assert.equal(parseRetryAfterSeconds(undefined), undefined);
  assert.equal(parseRetryAfterSeconds(""), undefined);
  assert.equal(parseRetryAfterSeconds("-5"), undefined);
  assert.equal(parseRetryAfterSeconds("not-a-date"), undefined);
});

test("extractRetryAfterFromErrorBody and resolveRetryAfterSeconds extract delays cleanly", async () => {
  assert.equal(
    extractRetryAfterFromErrorBody(
      JSON.stringify({
        error: {
          code: 429,
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "28.2s" }],
        },
      })
    ),
    29
  );
  assert.equal(
    extractRetryAfterFromErrorBody("Quota exceeded. Please retry in 14.4s."),
    15
  );
  assert.equal(extractRetryAfterFromErrorBody("Rate limit reached"), undefined);

  const headerResp = new Response("Please retry in 99s", {
    status: 429,
    headers: { "Retry-After": "17" },
  });
  assert.equal(await resolveRetryAfterSeconds(headerResp), 17);

  const bodyOnlyResp = new Response('{"retryDelay":"22s"}', { status: 429 });
  assert.equal(await resolveRetryAfterSeconds(bodyOnlyResp), 22);
});

test("buildTtsContentItems preserves bounded kana-rich beats for continuations and multi-beat for initial", () => {
  const sampleScript =
    "Ehh?! That worked on the first try! Honestly it makes total sense because cleanups prevent stale closures. Hehe~ daijoubu da yo~";

  const initialResolved = resolveSpeechEmotion(sampleScript, { isContinuation: false });
  const initialItems = buildTtsContentItems({
    expressive: true,
    style: initialResolved.style,
    plainScript: initialResolved.plainScript,
    beats: initialResolved.beats,
  });
  assert.ok(initialItems.length >= 3);
  assert.deepEqual(initialItems[0], {
    type: "text",
    text: initialResolved.beats[0].text,
    annotations: [{ type: "speech_metadata", style: initialResolved.beats[0].style }],
  });

  const continuationResolved = resolveSpeechEmotion(sampleScript, { isContinuation: true });
  const continuationItems = buildTtsContentItems({
    expressive: true,
    style: continuationResolved.style,
    plainScript: continuationResolved.plainScript,
    beats: continuationResolved.beats,
  });
  assert.ok(continuationItems.length >= 1 && continuationItems.length <= 2);
  const combinedContinuationText = continuationItems.map((item) => item.text).join(" ");
  assert.ok(combinedContinuationText.includes("えっ?!"));
  assert.ok(combinedContinuationText.includes("大丈夫だよ〜"));
  assert.ok(!combinedContinuationText.endsWith("<laugh>"));

  const emptyBeatsFallback = buildTtsContentItems({
    expressive: true,
    style: "warm, upbeat smile",
    plainScript: "Fallback plain script.",
    beats: [],
  });
  assert.deepEqual(emptyBeatsFallback, [
    {
      type: "text",
      text: "Fallback plain script.",
      annotations: [{ type: "speech_metadata", style: "warm, upbeat smile" }],
    },
  ]);

  const nonExpressiveItems = buildTtsContentItems({
    expressive: false,
    style: "bright, excited",
    plainScript: "Plain neutral text.",
    beats: initialResolved.beats,
  });
  assert.deepEqual(nonExpressiveItems, [
    {
      type: "text",
      text: "Plain neutral text.",
      annotations: [{ type: "speech_metadata", style: "warm, natural conversational tone" }],
    },
  ]);

  const body = buildInteractionsTtsBody({
    model: "gemini-3.8-flash-lite-tts",
    voice: "Leda",
    contentItems: continuationItems,
  });
  assert.equal(body.store, false);
  assert.equal(body.model, "gemini-3.8-flash-lite-tts");
  assert.deepEqual(body.response_format, { type: "audio" });
  assert.deepEqual(body.generation_config, { speech_config: [{ voice: "Leda" }] });
  assert.deepEqual(body.input, [{ type: "user_input", content: continuationItems }]);
});

test("extractInteractionsTokenUsage parses Interactions payload.usage and modality breakdown", () => {
  const usage = extractInteractionsTokenUsage({
    steps: [],
    usage: {
      total_input_tokens: 48,
      total_output_tokens: 612,
      total_tokens: 660,
      input_tokens_by_modality: [{ modality: "TEXT", tokens: 48 }],
      output_tokens_by_modality: [{ modality: "AUDIO", tokens: 612 }],
    },
  });

  assert.deepEqual(usage, {
    inputTokens: 48,
    outputTokens: 612,
    totalTokens: 660,
    inputTokensByModality: { text: 48 },
    outputTokensByModality: { audio: 612 },
  });

  // Derives input/output/total when only modality breakdown is provided
  const derived = extractInteractionsTokenUsage({
    usage: {
      input_tokens_by_modality: { text: 30 },
      output_tokens_by_modality: [{ modality: "audio", tokenCount: 250 }],
    },
  });
  assert.deepEqual(derived, {
    inputTokens: 30,
    outputTokens: 250,
    totalTokens: 280,
    inputTokensByModality: { text: 30 },
    outputTokensByModality: { audio: 250 },
  });

  assert.equal(extractInteractionsTokenUsage(null), null);
  assert.equal(extractInteractionsTokenUsage({}), null);
  assert.equal(extractInteractionsTokenUsage({ usage: {} }), null);
  assert.equal(
    extractInteractionsTokenUsage({
      usage: { total_input_tokens: 0, total_output_tokens: 0, total_tokens: 0 },
    }),
    null
  );
});

test("extractGenerateContentTokenUsage parses usageMetadata from legacy generateContent", () => {
  const usage = extractGenerateContentTokenUsage({
    candidates: [],
    usageMetadata: {
      promptTokenCount: 25,
      candidatesTokenCount: 400,
      totalTokenCount: 425,
      promptTokensDetails: [{ modality: "TEXT", tokenCount: 25 }],
      candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 400 }],
    },
  });

  assert.deepEqual(usage, {
    inputTokens: 25,
    outputTokens: 400,
    totalTokens: 425,
    inputTokensByModality: { text: 25 },
    outputTokensByModality: { audio: 400 },
  });

  const withoutTotal = extractGenerateContentTokenUsage({
    usageMetadata: {
      promptTokenCount: 15,
      candidatesTokenCount: 200,
    },
  });
  assert.deepEqual(withoutTotal, {
    inputTokens: 15,
    outputTokens: 200,
    totalTokens: 215,
  });

  assert.equal(extractGenerateContentTokenUsage({}), null);
  assert.equal(extractGenerateContentTokenUsage({ usageMetadata: {} }), null);
});

test("calculateTtsCostUsd uses exact token rates per model family and falls back cleanly", () => {
  const liteCost = calculateTtsCostUsd({
    model: "gemini-3.8-flash-lite-tts",
    usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 },
    speechChars: 500,
  });
  assert.equal(liteCost.usageEstimated, false);
  assert.ok(Math.abs(liteCost.estimatedCostUsd - 6.5) < 1e-9);

  const flashCost = calculateTtsCostUsd({
    model: "gemini-3.8-flash-tts",
    usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 },
    speechChars: 500,
  });
  assert.equal(flashCost.usageEstimated, false);
  assert.ok(Math.abs(flashCost.estimatedCostUsd - 9.5) < 1e-9);

  const legacyCost = calculateTtsCostUsd({
    model: "gemini-2.5-flash-preview-tts",
    usage: { inputTokens: 100, outputTokens: 500, totalTokens: 600 },
    speechChars: 500,
  });
  // (100/1M * 0.50) + (500/1M * 9.00) = 0.00005 + 0.0045 = 0.00455
  assert.equal(legacyCost.usageEstimated, false);
  assert.ok(Math.abs(legacyCost.estimatedCostUsd - 0.00455) < 1e-9);

  const fallbackMissing = calculateTtsCostUsd({
    model: "gemini-3.8-flash-lite-tts",
    usage: null,
    speechChars: 1_000,
    costPer1kChars: 0.002,
  });
  assert.equal(fallbackMissing.usageEstimated, true);
  assert.ok(Math.abs(fallbackMissing.estimatedCostUsd - estimateTtsCostUsd(1_000, 0.002)) < 1e-9);
  assert.ok(Math.abs(fallbackMissing.estimatedCostUsd - 0.002) < 1e-9);

  // If only totalTokens was populated without input/output token counts, fall back safely
  const fallbackNoSplit = calculateTtsCostUsd({
    model: "gemini-3.8-flash-lite-tts",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 450 },
    speechChars: 500,
    costPer1kChars: 0.002,
  });
  assert.equal(fallbackNoSplit.usageEstimated, true);
  assert.ok(Math.abs(fallbackNoSplit.estimatedCostUsd - 0.001) < 1e-9);
});

test("buildTtsUsageMetadata formats telemetry metadata for both real and estimated usage", () => {
  const realMeta = buildTtsUsageMetadata({
    expressive: true,
    isContinuation: false,
    emotion: "excited",
    usage: {
      inputTokens: 40,
      outputTokens: 510,
      totalTokens: 550,
      inputTokensByModality: { text: 40 },
      outputTokensByModality: { audio: 510 },
    },
    usageEstimated: false,
  });
  assert.deepEqual(realMeta, {
    expressive: true,
    isContinuation: false,
    emotion: "excited",
    estimated: false,
    usageEstimated: false,
    inputTokens: 40,
    outputTokens: 510,
    totalTokens: 550,
    inputTokensByModality: { text: 40 },
    outputTokensByModality: { audio: 510 },
  });

  const estimatedMeta = buildTtsUsageMetadata({
    expressive: false,
    isContinuation: true,
    emotion: "idle",
    usage: null,
    usageEstimated: true,
  });
  assert.deepEqual(estimatedMeta, {
    expressive: false,
    isContinuation: true,
    emotion: "idle",
    estimated: true,
    usageEstimated: true,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
  });
});

test("createVoiceNegativeCache skips custom voice for 10m after 404, logs once per window, and retries after expiry", () => {
  const cache = createVoiceNegativeCache(CUSTOM_VOICE_NEGATIVE_CACHE_TTL_MS);
  const model = "gemini-3.8-flash-lite-tts";
  const customVoice = "voice_kaori_custom";
  const t0 = 1_700_000_000_000;

  // First call tries custom voice then fallback Leda.
  assert.deepEqual(cache.resolveCandidates(model, customVoice, t0), [customVoice, "Leda"]);
  assert.equal(cache.isSkipped(model, customVoice, t0), false);

  // 404 marks unavailable and tells caller to log once.
  assert.equal(cache.markUnavailable(model, customVoice, t0), true);

  // Within the 10-minute window: skips custom voice straight to Leda, does not log again.
  assert.equal(cache.isSkipped(model, customVoice, t0 + 60_000), true);
  assert.deepEqual(cache.resolveCandidates(model, customVoice, t0 + 60_000), ["Leda"]);
  assert.equal(cache.markUnavailable(model, customVoice, t0 + 60_000), false);

  // Preset voices and other models are unaffected.
  assert.deepEqual(cache.resolveCandidates(model, "Leda", t0 + 60_000), ["Leda"]);
  assert.deepEqual(
    cache.resolveCandidates("gemini-3.8-flash-tts", customVoice, t0 + 60_000),
    [customVoice, "Leda"]
  );

  // At/after the 10-minute window: tries custom voice again and logs once if it 404s again.
  const tAfter = t0 + CUSTOM_VOICE_NEGATIVE_CACHE_TTL_MS;
  assert.equal(cache.isSkipped(model, customVoice, tAfter), false);
  assert.deepEqual(cache.resolveCandidates(model, customVoice, tAfter), [customVoice, "Leda"]);
  assert.equal(cache.markUnavailable(model, customVoice, tAfter), true);
});

test("shouldNegativelyCacheCustomVoice triggers on 404 or explicit invalid voice/model 400, never generic 400", () => {
  assert.equal(shouldNegativelyCacheCustomVoice(404, "Not found"), true);
  assert.equal(shouldNegativelyCacheCustomVoice(404, undefined), true);
  assert.equal(shouldNegativelyCacheCustomVoice(400, "Voice 'voice_abc' not found"), true);
  assert.equal(shouldNegativelyCacheCustomVoice(400, "Invalid model specified for TTS"), true);
  assert.equal(shouldNegativelyCacheCustomVoice(400, "Unsupported voice name"), true);

  // Generic / unrelated 400s must NOT disable the custom voice.
  assert.equal(shouldNegativelyCacheCustomVoice(400, "Bad request"), false);
  assert.equal(shouldNegativelyCacheCustomVoice(400, "Text exceeds maximum length"), false);
  assert.equal(shouldNegativelyCacheCustomVoice(400, ""), false);
  assert.equal(shouldNegativelyCacheCustomVoice(400, undefined), false);
  assert.equal(shouldNegativelyCacheCustomVoice(500, "Voice not found"), false);
  assert.equal(shouldNegativelyCacheCustomVoice(429, "Quota exceeded"), false);
});
