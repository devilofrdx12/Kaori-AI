import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../lib/auth-utils";
import { checkToolRateLimit } from "../lib/rate-limit";
import { readJsonBodyWithLimit, RequestBodyError } from "../lib/request-body";
import { reserveChatSpend, refundChatSpend, recordSpend } from "../lib/spend-guard";
import { resolveSpeechEmotion, sanitizeTextForSpeech } from "../lib/tts-sanitize";
import { logger } from "../lib/logger";
import { recordUsageEvent } from "../lib/db";

const TTS_MODELS = [
  "gemini-3.8-flash-tts",
  "gemini-3.8-flash-lite-tts",
  "gemini-2.5-flash-preview-tts",
] as const;

const ALLOWED_VOICES = new Set(["Leda", "Aoede", "Kore", "Zephyr", "Puck", "Charon", "ja-jp-assistant-7"]);
const TTS_RESERVE_USD = 0.01;
const TTS_COST_PER_1K_CHARS = Number(process.env.TTS_COST_PER_1K_CHARS) > 0
  ? Number(process.env.TTS_COST_PER_1K_CHARS)
  : 0.002;

function estimateTtsCostUsd(characters: number) {
  return (Math.max(1, characters) / 1_000) * TTS_COST_PER_1K_CHARS;
}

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
  | { ok: true; data: string; mimeType: string }
  | { ok: false; status: number; error: string; stopModelLoop?: boolean };

async function callInteractionsTts(args: {
  model: string;
  apiKey: string;
  voice: string;
  contentItems: Array<{ type: "text"; text: string; annotations: Array<{ type: "speech_metadata"; style: string }> }>;
  signal: AbortSignal;
}): Promise<TtsSynthesizeResult> {
  const resp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": args.apiKey,
    },
    body: JSON.stringify({
      model: args.model,
      input: [{ type: "user_input", content: args.contentItems }],
      response_format: { type: "audio" },
      generation_config: {
        speech_config: [{ voice: args.voice }],
      },
    }),
    signal: args.signal,
  });

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      error: `TTS provider returned ${resp.status}`,
      stopModelLoop: resp.status !== 429 && resp.status !== 503 && resp.status !== 404,
    };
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
    return {
      ok: false,
      status: resp.status,
      error: `TTS provider returned ${resp.status}`,
      stopModelLoop: resp.status !== 429 && resp.status !== 503 && resp.status !== 404,
    };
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
  };
}

export async function POST(req: NextRequest) {
  try {
    requireAjax(req);
  } catch (err) {
    if (err instanceof Response) return err;
    throw err;
  }

  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const rateCheck = await checkToolRateLimit(user.id, Boolean(user.is_pro));
  if (!rateCheck.allowed) {
    return NextResponse.json(
      { error: "Rate limit reached. Please wait a moment before playing more audio.", retryAfterSec: rateCheck.retryAfterSec },
      { status: 429 }
    );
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
  const modelsToTry = isContinuation
    ? (["gemini-3.8-flash-lite-tts", "gemini-2.5-flash-preview-tts"] as const)
    : TTS_MODELS;

  const { emotion, plainScript, beats } = resolveSpeechEmotion(speechText);

  let spendReserved = false;
  try {
    await reserveChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD);
    spendReserved = true;

    let lastStatus = 500;
    let lastError = "TTS generation failed";

    for (const model of modelsToTry) {
      let result: TtsSynthesizeResult;

      if (model.startsWith("gemini-3.8-")) {
        const candidateVoices = voiceName.startsWith("voice_") ? [voiceName, "Leda"] : [voiceName];
        const contentItems = expressive
          ? beats.map((beat) => ({
              type: "text" as const,
              text: beat.text,
              annotations: [{ type: "speech_metadata" as const, style: beat.style }],
            }))
          : [
              {
                type: "text" as const,
                text: plainScript,
                annotations: [{ type: "speech_metadata" as const, style: "warm, natural conversational tone" }],
              },
            ];

        result = { ok: false, status: 500, error: "TTS generation failed" };
        for (const candidateVoice of candidateVoices) {
          result = await callInteractionsTts({
            model,
            apiKey,
            voice: candidateVoice,
            contentItems,
            signal: req.signal,
          });
          if (result.ok) break;
          if ((result.status === 400 || result.status === 404) && candidateVoice.startsWith("voice_")) {
            logger.warn({ model, status: result.status, userId: user.id }, "Custom Kaori voice unavailable; falling back to Leda");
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
          signal: req.signal,
        });
      }

      if (!result.ok) {
        lastStatus = result.status;
        lastError = result.error;
        if (!result.stopModelLoop) {
          logger.warn({ model, status: result.status, userId: user.id }, "Gemini TTS model unavailable; trying fallback");
          continue;
        }
        break;
      }

      const { buffer, mimeType } = normalizeAudioPayload(result.data, result.mimeType);

      await refundChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD);
      spendReserved = false;
      const estimatedCostUsd = estimateTtsCostUsd(speechText.length);
      await recordSpend(user.id, estimatedCostUsd);
      await recordUsageEvent({
        userId: user.id,
        kind: "tts",
        provider: "google",
        model,
        inputChars: speechText.length,
        outputChars: buffer.length,
        estimatedCostUsd,
        metadata: { expressive, isContinuation, emotion, estimated: true },
      });

      return new Response(new Uint8Array(buffer), {
        status: 200,
        headers: {
          "Content-Type": mimeType,
          "Content-Length": String(buffer.length),
          "X-Kaori-Emotion": emotion,
          "X-Kaori-Model": model,
          "Cache-Control": "no-store, no-cache, max-age=0",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (spendReserved) {
      await refundChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD);
      spendReserved = false;
    }

    return NextResponse.json(
      { error: lastError },
      { status: lastStatus === 429 ? 429 : 502 }
    );
  } catch (err) {
    if (spendReserved) {
      await refundChatSpend(user.id, Boolean(user.is_pro), TTS_RESERVE_USD).catch(() => {});
    }
    const message = err instanceof Error ? err.message : "Failed to synthesize speech";
    const status = /daily spend limit/i.test(message) ? 429 : 500;
    logger.error({ err, userId: user.id }, "POST /api/tts error");
    return NextResponse.json({ error: message }, { status });
  }
}
