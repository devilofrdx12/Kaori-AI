import { v4 as uuid } from "uuid";
import {
  createXmlToolCallStreamFilter,
  getMaxTokensForModel,
  hasToolCallHistory,
  parseXmlToolCalls,
} from "../chat-helpers";
import type { KaoriMessage, KaoriTool } from "../core-types";
import { streamGeminiChatCompletion } from "../gemini";
import { streamGroqChatCompletion } from "../groq";
import { createReasoningSummaryParser } from "../thinking-parser";
import { validateThinkingCap } from "../validation";
import type {
  ChatFeatureMode,
  ProviderToolChoice,
  StreamEvent,
  ToolUseBlock,
} from "./types";

export async function openProviderStream({
  model,
  messages,
  system,
  requestTools,
  forceAnswer,
  featureMode,
  requestedThinkingCap,
  signal,
}: {
  model: string;
  messages: KaoriMessage[];
  system: string;
  requestTools: KaoriTool[];
  forceAnswer: boolean;
  featureMode: ChatFeatureMode;
  requestedThinkingCap: unknown;
  signal: AbortSignal;
}): Promise<Response> {
  const toolHistoryPresent = hasToolCallHistory(messages);
  const activeTools = forceAnswer
    ? (toolHistoryPresent ? requestTools : [])
    : requestTools;
  const toolChoice: ProviderToolChoice | undefined =
    forceAnswer && toolHistoryPresent && activeTools.length > 0 ? "none" : undefined;
  const effectiveThinkingCap = validateThinkingCap(model, requestedThinkingCap);
  const maxTokens = getMaxTokensForModel({
    model,
    featureMode,
    thinkingCap: effectiveThinkingCap,
  });

  if (model.startsWith("nvidia/")) {
    const { streamNvidiaChatCompletion } = await import("../nvidia");
    const nvidiaOptions: Parameters<typeof streamNvidiaChatCompletion>[0] & { toolChoice?: ProviderToolChoice } = {
      model,
      messages,
      system,
      tools: activeTools,
      maxTokens,
      ...(toolChoice ? { toolChoice } : {}),
      signal,
    };
    return await streamNvidiaChatCompletion(nvidiaOptions);
  }
  if (model.startsWith("deepseek-ai/") || model.includes("deepseek")) {
    const { streamNvidiaChatCompletion } = await import("../nvidia");
    const deepseekOptions: Parameters<typeof streamNvidiaChatCompletion>[0] & { toolChoice?: ProviderToolChoice } = {
      model: model.startsWith("deepseek-ai/") ? model : `deepseek-ai/${model}`,
      messages,
      system,
      tools: activeTools,
      maxTokens,
      ...(toolChoice ? { toolChoice } : {}),
      signal,
    };
    return await streamNvidiaChatCompletion(deepseekOptions);
  }
  if (model.startsWith("gemini-")) {
    const geminiOptions: Parameters<typeof streamGeminiChatCompletion>[0] & { toolChoice?: ProviderToolChoice } = {
      model,
      messages,
      system,
      tools: activeTools,
      maxTokens,
      thinkingCap: effectiveThinkingCap,
      ...(toolChoice ? { toolChoice } : {}),
      signal,
    };
    return await streamGeminiChatCompletion(geminiOptions);
  }
  if (
    model.startsWith("llama-") ||
    model.startsWith("mixtral-") ||
    model.startsWith("meta-llama/") ||
    model.startsWith("openai/") ||
    model.startsWith("qwen/")
  ) {
    const groqOptions: Parameters<typeof streamGroqChatCompletion>[0] & { toolChoice?: ProviderToolChoice } = {
      model,
      messages,
      system,
      tools: activeTools,
      maxTokens,
      ...(toolChoice ? { toolChoice } : {}),
      signal,
    };
    return await streamGroqChatCompletion(groqOptions);
  }
  throw new Error(`Model ${model} is not supported`);
}

export async function readProviderStreamResult(
  response: Response
): Promise<{ text: string; thinkingChars: number }> {
  if (!response.body) throw new Error("Model stream was empty");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let thinkingChars = 0;

  const processLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("data: ")) return;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") return;
    try {
      const event = JSON.parse(data) as StreamEvent;
      if (event.type === "error") throw new Error(event.error || "Model stream failed");
      if (event.type === "thinking_delta") {
        const thought = event.text || event.delta?.text || "";
        thinkingChars += thought.length;
      }
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
        text += event.delta.text || "";
      }
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
  };

  let streamFinished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        streamFinished = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        processLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const trailingLine of buffer.split("\n")) {
        processLine(trailingLine);
      }
    }
  } finally {
    if (!streamFinished) {
      void reader.cancel().catch(() => {});
    }
  }

  const cleanedText = text.replace(/<(think|thought|reasoning)>([\s\S]*?)<\/\1>/gi, (_full, _tag, inner: string) => {
    thinkingChars += inner.trim().length;
    return "";
  });

  return { text: cleanedText.trim(), thinkingChars };
}

export async function consumeProviderStream({
  response,
  forceAnswer,
  emitText,
  emitThinking,
  emitToolUseStart,
}: {
  response: Response;
  forceAnswer: boolean;
  emitText: (text: string) => void;
  emitThinking: (text: string) => void;
  emitToolUseStart: (toolName: string) => void;
}): Promise<ToolUseBlock[]> {
  if (!response.body) {
    throw new Error("Stream failed to initialize");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const toolUseBlocks: ToolUseBlock[] = [];
  const activeToolsByIndex = new Map<number, { block: ToolUseBlock; json: string }>();

  const finalizeToolBlock = (entry: { block: ToolUseBlock; json: string }) => {
    try {
      entry.block.input = JSON.parse(entry.json || "{}");
    } catch {
      entry.block.input = {};
    }
    toolUseBlocks.push(entry.block);
  };

  const xmlToolCallFilter = createXmlToolCallStreamFilter(emitText);
  const reasoningSummaryParser = createReasoningSummaryParser(
    emitThinking,
    (answerChunk) => xmlToolCallFilter.push(answerChunk)
  );

  const processSseLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("data: ")) return;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") return;

    try {
      const event = JSON.parse(data) as StreamEvent;
      if (event.type === "error") {
        throw new Error(event.error || "Model stream failed");
      }
      const eventIdx = typeof event.index === "number" ? event.index : 0;

      if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        const existing = activeToolsByIndex.get(eventIdx);
        if (existing) {
          finalizeToolBlock(existing);
        }
        const startedTool: ToolUseBlock = {
          id: event.content_block.id || uuid(),
          name: event.content_block.name || "unknown",
          input: {},
          extra_content: event.content_block.extra_content,
        };
        activeToolsByIndex.set(eventIdx, { block: startedTool, json: "" });
        emitToolUseStart(startedTool.name);
      }

      // Forward provider-native thinking/reasoning tokens to client
      if (event.type === "thinking_delta") {
        const text = event.text || event.delta?.text || "";
        if (text) {
          emitThinking(text);
        }
      }

      if (event.type === "content_block_delta") {
        if (event.delta?.type === "text_delta") {
          reasoningSummaryParser.push(event.delta.text || "");
        }
        if (event.delta?.type === "input_json_delta") {
          const active = activeToolsByIndex.get(eventIdx);
          if (active) {
            active.json += event.delta.partial_json || "";
          }
        }
      }

      if ((event.type === "content_block_extra" || event.extra_content) && activeToolsByIndex.size > 0) {
        const extra = event.extra_content;
        const target = activeToolsByIndex.get(eventIdx) ?? [...activeToolsByIndex.values()].pop();
        if (extra && target) {
          target.block.extra_content = {
            ...(target.block.extra_content || {}),
            ...extra,
          };
        }
      }

      if (event.delta?.extra_content && activeToolsByIndex.size > 0) {
        const target = activeToolsByIndex.get(eventIdx) ?? [...activeToolsByIndex.values()].pop();
        if (target) {
          target.block.extra_content = {
            ...(target.block.extra_content || {}),
            ...event.delta.extra_content,
          };
        }
      }

      if (event.type === "content_block_stop" && activeToolsByIndex.size > 0) {
        if (typeof event.index === "number" && activeToolsByIndex.has(event.index)) {
          finalizeToolBlock(activeToolsByIndex.get(event.index)!);
          activeToolsByIndex.delete(event.index);
        } else {
          for (const idx of [...activeToolsByIndex.keys()].sort((a, b) => a - b)) {
            finalizeToolBlock(activeToolsByIndex.get(idx)!);
          }
          activeToolsByIndex.clear();
        }
      }
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
  };

  let streamFinished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        streamFinished = true;
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        processSseLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const trailingLine of buffer.split("\n")) {
        processSseLine(trailingLine);
      }
    }
  } finally {
    if (!streamFinished) {
      void reader.cancel().catch(() => {});
    }
  }

  for (const idx of [...activeToolsByIndex.keys()].sort((a, b) => a - b)) {
    finalizeToolBlock(activeToolsByIndex.get(idx)!);
  }
  activeToolsByIndex.clear();

  reasoningSummaryParser.flush();
  xmlToolCallFilter.flush();

  // Parse XML-style tool calls captured cleanly from text stream
  for (const xmlBlock of xmlToolCallFilter.getXmlBlocks()) {
    for (const parsedCall of parseXmlToolCalls(xmlBlock)) {
      if (!forceAnswer) {
        toolUseBlocks.push({
          id: `xml-tool-${uuid()}`,
          name: parsedCall.name,
          input: parsedCall.input,
        });
        emitToolUseStart(parsedCall.name);
      }
    }
  }

  return toolUseBlocks;
}
