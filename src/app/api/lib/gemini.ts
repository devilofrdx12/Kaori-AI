import { KaoriMessage, KaoriTool } from "./core-types";
import { streamOpenAiCompatible } from "./openai-adapter";
import type { ThinkingCap } from "./validation";

const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

export function getGeminiKey(): string {
  const key = process.env.GOOGLE_GENERATIVE_AI_KEY;
  if (!key) throw new Error("GOOGLE_GENERATIVE_AI_KEY is not set in environment variables");
  return key;
}

export async function streamGeminiChatCompletion({
  model,
  messages,
  system,
  tools,
  toolChoice,
  maxTokens = 8192,
  thinkingCap,
  signal,
}: {
  model: string;
  messages: KaoriMessage[];
  system?: string;
  tools?: KaoriTool[];
  toolChoice?: "auto" | "none";
  maxTokens?: number;
  thinkingCap?: ThinkingCap;
  signal?: AbortSignal;
}): Promise<Response> {
  const apiKey = getGeminiKey();

  // If gemini-3.5-flash or generic gemini-flash is specified, route to the fastest,
  // verified healthy Google Flash-Lite model (gemini-flash-lite-latest).
  const targetModel = (model === "gemini-3.5-flash" || model === "gemini-flash")
    ? "gemini-flash-lite-latest"
    : model;

  // Google gemini-4-hydrogen rejects reasoning_effort: "minimal" with HTTP 400;
  // clamp "minimal" to "low" while preserving other valid thinking caps.
  const normalizedThinkingCap = thinkingCap === "minimal" ? "low" : thinkingCap;
  const extraBody: Record<string, unknown> | undefined = normalizedThinkingCap
    ? { reasoning_effort: normalizedThinkingCap }
    : undefined;

  try {
    return await streamOpenAiCompatible({
      apiUrl: GEMINI_API_URL,
      apiKey,
      model: targetModel,
      messages,
      system,
      tools,
      toolChoice,
      maxTokens,
      extraBody,
      signal,
    });
  } catch (err: any) {
    // Preserve model affinity and telemetry accuracy on overload/503 instead of
    // silently switching models or dropping thinkingCap/billing attribution.
    if (/503|unavailable|high demand|overload/i.test(err?.message || "")) {
      throw new Error(
        `The selected model (${model}) is temporarily unavailable (503). Your request was not switched to another model. Please retry shortly.`
      );
    }
    throw err;
  }
}
