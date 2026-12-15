import { streamOpenAiCompatible } from "./openai-adapter";
import { KaoriMessage, KaoriTool } from "./core-types";

const THINKING_NVIDIA_MODELS = new Set([
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/llama-3.1-nemotron-70b-instruct",
]);

export async function streamNvidiaChatCompletion({
  model,
  messages,
  system,
  tools,
  toolChoice,
  maxTokens = 4096,
  signal,
}: {
  model: string;
  messages: KaoriMessage[];
  system?: string;
  tools?: KaoriTool[];
  toolChoice?: "auto" | "none";
  maxTokens?: number;
  signal?: AbortSignal;
}): Promise<Response> {
  let apiKey = process.env.NVIDIA_API_KEY?.trim();
  if (model.includes("nano")) {
    apiKey = process.env.NVIDIA_API_KEY_NANO?.trim() || apiKey;
  } else if (model.includes("ultra")) {
    apiKey = process.env.NVIDIA_API_KEY_ULTRA?.trim() || apiKey;
  } else if (model.startsWith("deepseek-ai/")) {
    apiKey = process.env.NVIDIA_DEEPSEEK_API_KEY?.trim() || apiKey;
  }

  if (!apiKey) {
    throw new Error(`NVIDIA API Key for ${model} is not configured.`);
  }

  const extraBody: Record<string, unknown> = {};
  const requestSignal = signal;

  if (model.startsWith("deepseek-ai/")) {
    extraBody.reasoning_effort = model.endsWith("-pro") ? "max" : "high";
  } else if (
    THINKING_NVIDIA_MODELS.has(model) ||
    model.includes("reasoning") ||
    model.includes("ultra") ||
    model.includes("nemotron")
  ) {
    extraBody.chat_template_kwargs = { enable_thinking: true };
    extraBody.reasoning_budget = 16384;
    maxTokens = Math.max(maxTokens, 16384);
  }
  return await streamOpenAiCompatible({
    apiUrl: "https://integrate.api.nvidia.com/v1/chat/completions",
    apiKey,
    model,
    messages,
    system,
    tools,
    toolChoice,
    maxTokens,
    extraBody,
    signal: requestSignal,
  });
}
