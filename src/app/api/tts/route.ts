import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../lib/auth-utils";
import { checkToolRateLimit } from "../lib/rate-limit";
import { readJsonBodyWithLimit, RequestBodyError } from "../lib/request-body";
import { reserveChatSpend, refundChatSpend, recordSpend } from "../lib/spend-guard";
import { resolveSpeechEmotion, sanitizeTextForSpeech } from "../lib/tts-sanitize";
import { logger } from "../lib/logger";
import { combineAbortSignals, handleApiError, isTimeoutError } from "../lib/http";
import { recordUsageEvent } from "../lib/db";
import {
  buildInteractionsTtsBody,
  buildTtsContentItems,
  buildTtsUsageMetadata,
  calculateTtsCostUsd,
  canCascadeTtsFallback,
  createVoiceNegativeCache,
  extractGenerateContentTokenUsage,
  extractInteractionsTokenUsage,
  getTtsModels,
  isGemini38TtsModel,
  resolveRetryAfterSeconds,
  shouldNegativelyCacheCustomVoice,
  type TtsContentItem,
  type TtsTokenUsage,
} from "../lib/tts-helpers";

const ALLOWED_VOICES = new Set(["Leda", "Aoede", "Kore", "Zephyr", "Puck", "Charon", "ja-jp-assistant-7"]);
const TTS_RESERVE_USD = 0.01;
const customVoiceNegativeCache = createVoiceNegativeCache();

function getDefaultVoiceName(): string {
  const designedVoice = (process.env.KAORI_TTS_VOICE_ID || "").trim();
  return designedVoice || "Leda";
}

function getTtsApiKey(): string | null {
  const key = (process.env.GEMINI_TTS_KEY || process.env.GOOGLE_GENERATIVE_AI_KEY || "").trim();
  return key || null;
}

function wrapPcm16AsWav(pcm: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function normalizeAudioPayload(base64Data: string, rawMimeType: string): { buffer: Buffer; mimeType: string } {
  const rawBuffer = Buffer.from(base64Data, "base64");
  const lowerMime = rawMimeType.toLowerCase();

  if (lowerMime.includes("audio/l16") || lowerMime.includes("audio/pcm")) {
    const rateMatch = lowerMime.match(/rate=(\d+)/);
    const sampleRate = rateMatch ? Number(rateMatch[1]) || 24000 : 24000;
    return {
      buffer: wrapPcm16AsWav(rawBuffer, sampleRate, 1),
      mimeType: "audio/wav",
    };
  }

  return {
    buffer: rawBuffer,
    mimeType: rawMimeType || "audio/wav",
  };
}

type TtsSynthesizeResult =
  | { ok: true; data: string; mimeType: string; usage: TtsTokenUsage | null }
  | { ok: false; status: number; error: string; retryAfterSec?: number; stopModelLoop?: boolean };

async function buildTtsHttpErrorResult(resp: Response): Promise<Extract<TtsSynthesizeResult, { ok: false }>> {
  const retryAfterSec =
    resp.status === 429 ? await resolveRetryAfterSeconds(resp) : undefined;
  return {
    ok: false,
    status: resp.status,
    error: `TTS provider returned ${resp.status}`,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    stopModelLoop: resp.status !== 429 && resp.status !== 503 && resp.status !== 404,
  };
}

async function callInteractionsTts(args: {
  model: string;
  apiKey: string;
  voice: string;
  contentItems: TtsContentItem[];
  signal: AbortSignal;
}): Promise<TtsSynthesizeResult> {
  const resp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": args.apiKey,
    },
    body: JSON.stringify(
      buildInteractionsTtsBody({
        model: args.model,
        voice: args.voice,
        contentItems: args.contentItems,
      })
    ),
    signal: args.signal,
  });

  if (!resp.ok) {
    return buildTtsHttpErrorResult(resp);
  }

  const payload = await resp.json();
  const audioContent = Array.isArray(payload?.steps)
    ? payload.steps
        .flatMap((step: { content?: Array<{ type?: string; data?: string; mime_type?: string }> }) =>
          Array.isArray(step?.content) ? step.content : []
        )
        .filter((item: { type?: string; data?: string }) => item?.type === "audio" && Boolean(item?.data))
        .pop()
    : undefined;

  if (!audioContent?.data) {
    return { ok: false, status: 502, error: "TTS provider returned an empty audio payload." };
  }

  return {
    ok: true,
    data: audioContent.data,
    mimeType: audioContent.mime_type || "audio/wav",
    usage: extractInteractionsTokenUsage(payload),
  };
}

async function callLegacyGenerateTts(args: {
  model: string;
  apiKey: string;
  voice: string;
  text: string;
  signal: AbortSignal;
}): Promise<TtsSynthesizeResult> {
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${args.model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": args.apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: args.text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: args.voice },
            },
          },
        },
      }),
      signal: args.signal,
    }
  );

  if (!resp.ok) {
    return buildTtsHttpErrorResult(resp);
  }

  const payload = await resp.json();
  const parts = payload?.candidates?.[0]?.content?.parts;
  const inlineData = Array.isArray(parts)
    ? parts.find((part: { inlineData?: { data?: string; mimeType?: string } }) => part?.inlineData?.data)?.inlineData
    : undefined;

  if (!inlineData?.data) {
    return { ok: false, status: 502, error: "TTS provider returned an empty audio payload." };
  }

  return {
    ok: true,
    data: inlineData.data,
    mimeType: inlineData.mimeType || "audio/wav",
    usage: extractGenerateContentTokenUsage(payload),
  };
}

export async function POST(req: NextRequest) {
  let user;
  try {
    requireAjax(req);

    user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rateCheck = await checkToolRateLimit(user.id, Boolean(user.is_pro));
    if (!rateCheck.allowed) {
      const retryAfterSec = Math.max(0, Math.ceil(rateCheck.retryAfterSec));
      return NextResponse.json(
        { error: "Rate limit reached. Please wait a moment before playing more audio.", retryAfterSec },
        {
          status: 429,
          headers: { "Retry-After": String(retryAfterSec) },
        }
      );
    }
  } catch (err) {
    return handleApiError(err, {
      route: "POST /api/tts",
      fallbackError: "Unable to process speech request right now.",
    });
  }

  const apiKey = getTtsApiKey();
  if (!apiKey) {
    return NextResponse.json(
      { error: "Gemini TTS API key is not configured on the server." },
      { status: 503 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBodyWithLimit(req, 32 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const rawText = typeof body.text === "string" ? body.text : "";
  const speechText = sanitizeTextForSpeech(rawText);
  if (!speechText) {
    return NextResponse.json({ error: "No speakable text provided." }, { status: 400 });
  }

  const requestedVoice = typeof body.voice === "string" ? body.voice.trim() : "";
  const voiceName = ALLOWED_VOICES.has(requestedVoice) ? requestedVoice : getDefaultVoiceName();
  const expressive = body.expressive !== false;
  const isContinuation = body.isContinuation === true;
  const modelsToTry = getTtsModels({ isContinuation });

  const { emotion, style, plainScript, beats } = resolveSpeechEmotion(speechText, {
    isContinuation,
  });
  const contentItems = buildTtsContentItems({
    expressive,
    style,
    plainScript,
    beats,
  });

  let spendReserved = false;
  try {
    await reserveChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD);
    spendReserved = true;

    let lastStatus = 500;
    let lastError = "TTS generation failed";
    let sawRateLimit = false;
    let retryAfterSec: number | undefined;

    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i];
      const nextModel = modelsToTry[i + 1];
      let result: TtsSynthesizeResult;

      if (isGemini38TtsModel(model)) {
        const candidateVoices = customVoiceNegativeCache.resolveCandidates(model, voiceName);

        result = { ok: false, status: 500, error: "TTS generation failed" };
        for (const candidateVoice of candidateVoices) {
          result = await callInteractionsTts({
            model,
            apiKey,
            voice: candidateVoice,
            contentItems,
            signal: combineAbortSignals(req.signal, 30_000),
          });
          if (result.ok) break;
          if ((result.status === 400 || result.status === 404) && candidateVoice.startsWith("voice_")) {
            if (shouldNegativelyCacheCustomVoice(result.status, result.error)) {
              if (customVoiceNegativeCache.markUnavailable(model, candidateVoice)) {
                logger.warn(
                  { model, status: result.status, userId: user.id },
                  "Custom Kaori voice unavailable; caching skip for 10m and falling back to Leda"
                );
              }
            } else {
              logger.warn(
                { model, status: result.status, userId: user.id },
                "Custom Kaori voice returned generic 400; falling back without negative caching"
              );
            }
            continue;
          }
          break;
        }
      } else {
        const legacyVoice = voiceName.startsWith("voice_") ? "Leda" : voiceName;
        result = await callLegacyGenerateTts({
          model,
          apiKey,
          voice: legacyVoice,
          text: plainScript,
          signal: combineAbortSignals(req.signal, 30_000),
        });
      }

      if (!result.ok) {
        if (result.status === 429) {
          sawRateLimit = true;
        }
        if (result.retryAfterSec !== undefined) {
          retryAfterSec =
            retryAfterSec !== undefined
              ? Math.max(retryAfterSec, result.retryAfterSec)
              : result.retryAfterSec;
        }
        lastStatus = sawRateLimit ? 429 : result.status;
        if (result.status === 429 || !sawRateLimit) {
          lastError = result.error;
        }
        if (
          canCascadeTtsFallback({
            currentModel: model,
            nextModel,
            status: result.status,
            sawRateLimit,
            stopModelLoop: result.stopModelLoop,
          })
        ) {
          logger.warn({ model, status: result.status, userId: user.id }, "Gemini TTS model unavailable; trying fallback");
          continue;
        }
        break;
      }

      const { buffer, mimeType } = normalizeAudioPayload(result.data, result.mimeType);

      await refundChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD);
      spendReserved = false;
      const { estimatedCostUsd, usageEstimated } = calculateTtsCostUsd({
        model,
        usage: result.usage,
        speechChars: speechText.length,
      });
      await recordSpend(user.id, estimatedCostUsd);
      await recordUsageEvent({
        userId: user.id,
        kind: "tts",
        provider: "google",
        model,
        inputChars: speechText.length,
        outputChars: buffer.length,
        estimatedCostUsd,
        metadata: buildTtsUsageMetadata({
          expressive,
          isContinuation,
          emotion,
          usage: result.usage,
          usageEstimated,
        }),
      });

      const responseHeaders: Record<string, string> = {
        "Content-Type": mimeType,
        "Content-Length": String(buffer.length),
        "X-Kaori-Emotion": emotion,
        "X-Kaori-Model": model,
        "Cache-Control": "no-store, no-cache, max-age=0",
        "X-Content-Type-Options": "nosniff",
      };
      if (result.usage) {
        responseHeaders["X-Kaori-Total-Tokens"] = String(result.usage.totalTokens);
      }

      return new Response(new Uint8Array(buffer), {
        status: 200,
        headers: responseHeaders,
      });
    }

    if (spendReserved) {
      await refundChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD);
      spendReserved = false;
    }

    const responseStatus = lastStatus === 429 ? 429 : 502;
    return NextResponse.json(
      responseStatus === 429 && retryAfterSec !== undefined
        ? { error: lastError, retryAfterSec }
        : { error: lastError },
      {
        status: responseStatus,
        ...(responseStatus === 429 && retryAfterSec !== undefined
          ? { headers: { "Retry-After": String(retryAfterSec) } }
          : {}),
      }
    );
  } catch (err) {
    if (spendReserved) {
      await refundChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD).catch(() => {});
    }
    const message = err instanceof Error ? err.message : "";
    if (/daily spend limit/i.test(message)) {
      logger.warn({ userId: user.id }, "POST /api/tts spend limit reached");
      return NextResponse.json({ error: message }, { status: 429 });
    }
    if (isTimeoutError(err)) {
      logger.warn({ err, userId: user.id }, "POST /api/tts upstream timeout");
      return NextResponse.json(
        { error: "TTS provider timed out. Please try again." },
        { status: 504 }
      );
    }
    logger.error({ err, userId: user.id }, "POST /api/tts error");
    return NextResponse.json({ error: "Failed to synthesize speech" }, { status: 500 });
  }
}
