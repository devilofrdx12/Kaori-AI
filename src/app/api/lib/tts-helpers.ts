export const DEFAULT_PRIMARY_TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const DEFAULT_FALLBACK_TTS_MODEL = "gemini-3.8-flash-tts";
export const LEGACY_FALLBACK_TTS_MODEL = "gemini-2.5-flash-preview-tts";

const DEFAULT_TTS_MODELS = [
  DEFAULT_PRIMARY_TTS_MODEL,
  DEFAULT_FALLBACK_TTS_MODEL,
  LEGACY_FALLBACK_TTS_MODEL,
] as const;

const TTS_INPUT_COST_PER_1M_USD = 0.5;
const TTS_LITE_OUTPUT_COST_PER_1M_USD = 6.0;
const TTS_STANDARD_OUTPUT_COST_PER_1M_USD = 9.0;
const DEFAULT_TTS_COST_PER_1K_CHARS = 0.002;

type TtsModalityTokenBreakdown = Record<string, number>;

export type TtsTokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  inputTokensByModality?: TtsModalityTokenBreakdown;
  outputTokensByModality?: TtsModalityTokenBreakdown;
};

type TtsSpeechAnnotation = {
  type: "speech_metadata";
  style: string;
};

export type TtsContentItem = {
  type: "text";
  text: string;
  annotations: TtsSpeechAnnotation[];
};

export function isGemini38TtsModel(model: string): boolean {
  return model.startsWith("gemini-3.8-");
}

function isFlashLiteTtsModel(model: string): boolean {
  return model.toLowerCase().includes("flash-lite");
}

/**
 * Returns the ordered TTS model list for both initial and continuation chunks.
 * Defaults to `gemini-3.8-flash-lite-tts` primary for consistent voice and
 * better free-tier throughput/cost, optionally prioritizing `GEMINI_TTS_MODEL`.
 */
export function getTtsModels(options?: {
  envModel?: string;
  isContinuation?: boolean;
}): string[] {
  const rawEnv =
    options?.envModel !== undefined ? options.envModel : process.env.GEMINI_TTS_MODEL;
  const configuredModels = (rawEnv || "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  const ordered: string[] = [];
  for (const model of [...configuredModels, ...DEFAULT_TTS_MODELS]) {
    if (!ordered.includes(model)) {
      ordered.push(model);
    }
  }
  return ordered;
}

/**
 * Determines whether a failed TTS attempt should try the next fallback model.
 * Allows `429` fallback within the `gemini-3.8-*` family, never cascades a `429`
 * across into legacy `gemini-2.5-*` models, and allows non-429 model-unavailable
 * errors (`404`, `503`, `502`) to fall back unless a rate limit was already seen.
 */
export function canCascadeTtsFallback(args: {
  currentModel: string;
  nextModel?: string;
  status: number;
  sawRateLimit?: boolean;
  stopModelLoop?: boolean;
}): boolean {
  if (!args.nextModel || args.stopModelLoop) return false;

  const isFallbackEligibleStatus =
    args.status === 429 ||
    args.status === 404 ||
    args.status === 503 ||
    args.status === 502;
  if (!isFallbackEligibleStatus) return false;

  const rateLimited = args.status === 429 || Boolean(args.sawRateLimit);
  if (rateLimited && isGemini38TtsModel(args.currentModel) !== isGemini38TtsModel(args.nextModel)) {
    return false;
  }

  return true;
}

/**
 * Parses an HTTP `Retry-After` header value (integer/decimal seconds or HTTP-date)
 * into non-negative integer seconds.
 */
export function parseRetryAfterSeconds(
  headerValue: string | null | undefined,
  nowMs = Date.now()
): number | undefined {
  if (!headerValue || typeof headerValue !== "string") return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
  }

  // Reject purely negative numbers without attempting Date.parse
  if (/^-\d/.test(trimmed)) return undefined;

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - nowMs) / 1000));
  }

  return undefined;
}

/**
 * Extracts a retry delay (in integer seconds) from an upstream 429 error body
 * when a `Retry-After` response header is omitted.
 */
export function extractRetryAfterFromErrorBody(
  bodyText: string | null | undefined
): number | undefined {
  if (!bodyText || typeof bodyText !== "string") return undefined;

  const retryDelayMatch =
    bodyText.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i) ||
    bodyText.match(/(?:try again|retry)\s+in\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?/i);

  if (!retryDelayMatch) return undefined;
  const seconds = Number(retryDelayMatch[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

/**
 * Resolves `retryAfterSec` from an upstream 429 `Response`, checking the
 * `retry-after` header first and falling back to the error payload body.
 */
export async function resolveRetryAfterSeconds(
  resp: {
    headers: { get(name: string): string | null };
    text?: () => Promise<string>;
  },
  nowMs = Date.now()
): Promise<number | undefined> {
  const fromHeader = parseRetryAfterSeconds(resp.headers.get("retry-after"), nowMs);
  if (fromHeader !== undefined) return fromHeader;

  if (typeof resp.text === "function") {
    const bodyText = await resp.text().catch(() => "");
    return extractRetryAfterFromErrorBody(bodyText);
  }
  return undefined;
}

/**
 * Builds the `contentItems` payload for Interactions TTS from the beats produced
 * by `resolveSpeechEmotion(speechText, { isContinuation })`, preserving Japanese
 * kana cues and bounded inline annotations for both initial and continuation chunks.
 */
export function buildTtsContentItems(args: {
  expressive: boolean;
  style: string;
  plainScript: string;
  beats: Array<{ text: string; style: string }>;
}): TtsContentItem[] {
  if (!args.expressive) {
    return [
      {
        type: "text",
        text: args.plainScript,
        annotations: [{ type: "speech_metadata", style: "warm, natural conversational tone" }],
      },
    ];
  }

  if (args.beats.length === 0) {
    return [
      {
        type: "text",
        text: args.plainScript,
        annotations: [{ type: "speech_metadata", style: args.style }],
      },
    ];
  }

  return args.beats.map((beat) => ({
    type: "text",
    text: beat.text,
    annotations: [{ type: "speech_metadata", style: beat.style }],
  }));
}

/**
 * Builds the JSON request body for the Gemini Interactions TTS endpoint
 * with `"store": false` so audio turns are not persisted server-side.
 */
export function buildInteractionsTtsBody(args: {
  model: string;
  voice: string;
  contentItems: TtsContentItem[];
}) {
  return {
    model: args.model,
    input: [{ type: "user_input" as const, content: args.contentItems }],
    response_format: { type: "audio" as const },
    generation_config: {
      speech_config: [{ voice: args.voice }],
    },
    store: false as const,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function parseModalityBreakdown(raw: unknown): TtsModalityTokenBreakdown | undefined {
  const breakdown: TtsModalityTokenBreakdown = {};

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isPlainRecord(entry)) continue;
      const modality = typeof entry.modality === "string" ? entry.modality.trim().toLowerCase() : "";
      const count = readNonNegativeInt(entry.tokens ?? entry.tokenCount ?? entry.token_count);
      if (modality && count !== undefined) {
        breakdown[modality] = (breakdown[modality] || 0) + count;
      }
    }
  } else if (isPlainRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      const modality = key.trim().toLowerCase();
      const count = readNonNegativeInt(val);
      if (modality && count !== undefined) {
        breakdown[modality] = count;
      }
    }
  }

  return Object.keys(breakdown).length > 0 ? breakdown : undefined;
}

function sumModalityBreakdown(breakdown: TtsModalityTokenBreakdown | undefined): number | undefined {
  if (!breakdown) return undefined;
  let total = 0;
  for (const count of Object.values(breakdown)) {
    total += count;
  }
  return total;
}

function finalizeTokenUsage(args: {
  rawInput: number | undefined;
  rawOutput: number | undefined;
  rawTotal: number | undefined;
  inputTokensByModality?: TtsModalityTokenBreakdown;
  outputTokensByModality?: TtsModalityTokenBreakdown;
}): TtsTokenUsage | null {
  const resolvedInput = args.rawInput ?? sumModalityBreakdown(args.inputTokensByModality);
  const resolvedOutput = args.rawOutput ?? sumModalityBreakdown(args.outputTokensByModality);

  if (
    resolvedInput === undefined &&
    resolvedOutput === undefined &&
    args.rawTotal === undefined
  ) {
    return null;
  }

  const inputTokens = resolvedInput ?? 0;
  const outputTokens = resolvedOutput ?? 0;
  const totalTokens = args.rawTotal ?? inputTokens + outputTokens;

  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(args.inputTokensByModality ? { inputTokensByModality: args.inputTokensByModality } : {}),
    ...(args.outputTokensByModality ? { outputTokensByModality: args.outputTokensByModality } : {}),
  };
}

/**
 * Extracts normalized token usage from a Gemini Interactions API response
 * (`payload.usage`). Returns `null` when usage telemetry is absent or empty.
 */
export function extractInteractionsTokenUsage(payload: unknown): TtsTokenUsage | null {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.usage)) {
    return null;
  }
  const usage = payload.usage;

  return finalizeTokenUsage({
    rawInput: readNonNegativeInt(usage.total_input_tokens ?? usage.input_tokens),
    rawOutput: readNonNegativeInt(usage.total_output_tokens ?? usage.output_tokens),
    rawTotal: readNonNegativeInt(usage.total_tokens),
    inputTokensByModality: parseModalityBreakdown(usage.input_tokens_by_modality),
    outputTokensByModality: parseModalityBreakdown(usage.output_tokens_by_modality),
  });
}

/**
 * Extracts normalized token usage from a Gemini `generateContent` response
 * (`payload.usageMetadata`). Returns `null` when metadata is absent or empty.
 */
export function extractGenerateContentTokenUsage(payload: unknown): TtsTokenUsage | null {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.usageMetadata)) {
    return null;
  }
  const meta = payload.usageMetadata;

  return finalizeTokenUsage({
    rawInput: readNonNegativeInt(meta.promptTokenCount),
    rawOutput: readNonNegativeInt(meta.candidatesTokenCount),
    rawTotal: readNonNegativeInt(meta.totalTokenCount),
    inputTokensByModality: parseModalityBreakdown(meta.promptTokensDetails),
    outputTokensByModality: parseModalityBreakdown(meta.candidatesTokensDetails),
  });
}

/**
 * Estimates TTS cost by sanitized character count when real token telemetry is unavailable.
 */
export function estimateTtsCostUsd(characters: number, costPer1kChars?: number): number {
  const envRate = Number(process.env.TTS_COST_PER_1K_CHARS);
  const rate =
    costPer1kChars !== undefined && Number.isFinite(costPer1kChars) && costPer1kChars > 0
      ? costPer1kChars
      : Number.isFinite(envRate) && envRate > 0
        ? envRate
        : DEFAULT_TTS_COST_PER_1K_CHARS;
  return (Math.max(1, characters) / 1_000) * rate;
}

/**
 * Computes TTS request cost from real token counts when available
 * (`$0.50/1M` input + `$6.00/1M` output for `flash-lite-tts` or `$9.00/1M`
 * for `flash-tts` / `2.5`), falling back to character-based estimation otherwise.
 */
export function calculateTtsCostUsd(args: {
  model: string;
  usage: TtsTokenUsage | null | undefined;
  speechChars: number;
  costPer1kChars?: number;
}): { estimatedCostUsd: number; usageEstimated: boolean } {
  const usage = args.usage;
  if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
    const inputCost = (usage.inputTokens / 1_000_000) * TTS_INPUT_COST_PER_1M_USD;
    const outputRate = isFlashLiteTtsModel(args.model)
      ? TTS_LITE_OUTPUT_COST_PER_1M_USD
      : TTS_STANDARD_OUTPUT_COST_PER_1M_USD;
    const outputCost = (usage.outputTokens / 1_000_000) * outputRate;
    return {
      estimatedCostUsd: inputCost + outputCost,
      usageEstimated: false,
    };
  }

  return {
    estimatedCostUsd: estimateTtsCostUsd(args.speechChars, args.costPer1kChars),
    usageEstimated: true,
  };
}

/**
 * Builds the `metadata` object recorded in `usage_events` for a TTS synthesis call.
 */
export function buildTtsUsageMetadata(args: {
  expressive: boolean;
  isContinuation: boolean;
  emotion: string;
  usage: TtsTokenUsage | null | undefined;
  usageEstimated: boolean;
}): Record<string, unknown> {
  return {
    expressive: args.expressive,
    isContinuation: args.isContinuation,
    emotion: args.emotion,
    estimated: args.usageEstimated,
    usageEstimated: args.usageEstimated,
    inputTokens: args.usage?.inputTokens ?? null,
    outputTokens: args.usage?.outputTokens ?? null,
    totalTokens: args.usage?.totalTokens ?? null,
    ...(args.usage?.inputTokensByModality
      ? { inputTokensByModality: args.usage.inputTokensByModality }
      : {}),
    ...(args.usage?.outputTokensByModality
      ? { outputTokensByModality: args.usage.outputTokensByModality }
      : {}),
  };
}

export const CUSTOM_VOICE_NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000;

const INVALID_VOICE_OR_MODEL_400_RE =
  /\b(?:voice|model)\b.{0,40}\b(?:not found|invalid|unsupported|unknown|unavailable|does not exist)\b|\b(?:not found|invalid|unsupported|unknown|unavailable)\b.{0,40}\b(?:voice|model)\b/i;

/**
 * Returns true only when a custom voice failure indicates the voice/model
 * itself is missing or invalid (HTTP 404, or HTTP 400 explicitly naming an
 * invalid/unknown/unsupported voice or model). Generic 400s must NOT disable it.
 */
export function shouldNegativelyCacheCustomVoice(
  status: number,
  errorMessage?: string | null
): boolean {
  if (status === 404) return true;
  if (status === 400 && typeof errorMessage === "string") {
    return INVALID_VOICE_OR_MODEL_400_RE.test(errorMessage);
  }
  return false;
}

export type VoiceNegativeCache = {
  isSkipped(model: string, voice: string, nowMs?: number): boolean;
  /**
   * Marks `(model, voice)` unavailable for `ttlMs`.
   * Returns `true` only once per cache window so callers log once per window.
   */
  markUnavailable(model: string, voice: string, nowMs?: number): boolean;
  resolveCandidates(model: string, voice: string, nowMs?: number): string[];
};

export function createVoiceNegativeCache(
  ttlMs = CUSTOM_VOICE_NEGATIVE_CACHE_TTL_MS
): VoiceNegativeCache {
  const entries = new Map<string, number>();
  const keyFor = (model: string, voice: string) => `${model}::${voice}`;

  const isSkipped = (model: string, voice: string, nowMs = Date.now()): boolean => {
    const key = keyFor(model, voice);
    const expiresAt = entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      entries.delete(key);
      return false;
    }
    return true;
  };

  const markUnavailable = (model: string, voice: string, nowMs = Date.now()): boolean => {
    const key = keyFor(model, voice);
    const existing = entries.get(key);
    if (existing !== undefined && existing > nowMs) {
      return false;
    }
    entries.set(key, nowMs + ttlMs);
    return true;
  };

  const resolveCandidates = (model: string, voice: string, nowMs = Date.now()): string[] => {
    if (!voice.startsWith("voice_")) return [voice];
    if (isSkipped(model, voice, nowMs)) return ["Leda"];
    return [voice, "Leda"];
  };

  return { isSkipped, markUnavailable, resolveCandidates };
}
