import { TOOL_DEFINITIONS } from "@/lib/tools";
import type { KaoriContentBlock, KaoriMessage, KaoriTool } from "./core-types";
import type { ModelFeatureMode } from "./model-routing";
import { modelSupportsVision, type ThinkingCap } from "./validation";

export const STANDARD_MAX_TOKENS = 2_048;
export const DEEP_MAX_TOKENS = 4_096;
export const HYDROGEN_STANDARD_MAX_TOKENS = 8_192;
export const HYDROGEN_HIGH_MAX_TOKENS = 16_384;

export const MAX_PROVIDER_HISTORY_CHARS = 32_000;
export const MAX_PROVIDER_HISTORY_MESSAGES = 12;
export const MAX_PROVIDER_HISTORY_IMAGES = 4;
export const MAX_PROVIDER_HISTORY_IMAGE_CHARS = 10 * 1024 * 1024;

const NATIVE_THINKING_MODELS = new Set([
  "gemini-4-hydrogen",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/llama-3.1-nemotron-70b-instruct",
  "deepseek-ai/deepseek-v4-flash-0731",
]);

const DOCUMENT_INTENT_REGEX =
  /\b(?:create|make|generate|write|export|download|save|build|draft|prepare|give)\b[\s\S]{0,100}\b(?:document|file|pdf|docx|markdown|md|report|essay|notes|html|css|js|javascript|ts|typescript|tsx|jsx|json|guide|template|plan|script|config|summary|article|resume|cv|letter)\b/i;

const DOCUMENT_FOLLOWUP_REGEX =
  /\b(?:update|edit|revise|modify|fix|change|regenerate|redo|re-export|export|download|save|convert|make|create|give|send|pdf|docx|md|html|css|js|ts|tsx|jsx|json|file|document|version|draft|it|that)\b/i;

const OPEN_APP_INTENT_REGEX =
  /\b(?:open|launch|start|use)\b[\s\S]{0,100}\b(?:app|application|spotify|youtube|apple\s+music|music|soundcloud|whatsapp|tg|telegram|slack|discord|microsoft\s+teams|ms-teams|teams|zoom|skype|email|mail|gmail|outlook|notion|obsidian|todoist|linear|clickup|trello|asana|vs\s+code|vscode|visual\s+studio|cursor|github|figma|google\s+drive|drive|dropbox|google\s+maps|maps|waze|instagram|twitter|x|reddit|linkedin|fb|facebook|snapchat|tiktok|amazon|paypal)\b/i;

const PLAY_SPOTIFY_INTENT_REGEX =
  /\b(?:play|listen\s+to|put\s+on|stream|queue)\b[\s\S]{0,100}\b(?:song|songs|music|track|tracks|album|playlist|artist|podcast|liked\s+songs|spotify)\b/i;

const OPEN_YOUTUBE_INTENT_REGEX =
  /\b(?:open|launch|play|watch|search|find|look\s+up|show)\b[\s\S]{0,100}\b(?:youtube|yt|video|videos)\b/i;

/**
 * Selects the tool subset relevant to the current feature mode, message, and attachment context.
 * Web search and fetch remain available in auto, web, deep, and thinking modes.
 */
export function selectToolsForRequest(input: {
  featureMode: ModelFeatureMode;
  message: string;
  hasPdf: boolean;
  hasConversationPdf?: boolean;
  hasConversationDocument?: boolean;
}): KaoriTool[] {
  if (input.featureMode === "council") {
    return [];
  }

  const byName = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
  const selected = new Set<string>(["web_search", "web_fetch"]);
  const message = input.message || "";

  if (input.hasPdf || input.hasConversationPdf) {
    selected.add("analyze_pdf_visuals");
  }

  if (
    DOCUMENT_INTENT_REGEX.test(message) ||
    /\bcreate_document\b/i.test(message) ||
    /\b(?:export|download|save)\s+(?:this|that|it)\b/i.test(message) ||
    (input.hasConversationDocument && DOCUMENT_FOLLOWUP_REGEX.test(message))
  ) {
    selected.add("create_document");
  }

  if (OPEN_APP_INTENT_REGEX.test(message) || /\bopen_application\b/i.test(message)) {
    selected.add("open_application");
  }

  if (PLAY_SPOTIFY_INTENT_REGEX.test(message) || /\bplay_spotify\b/i.test(message)) {
    selected.add("play_spotify");
  }

  if (OPEN_YOUTUBE_INTENT_REGEX.test(message) || /\bopen_youtube\b/i.test(message)) {
    selected.add("open_youtube");
  }

  return [...selected].flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [tool] : [];
  });
}

/**
 * Detects whether prior turns in the conversation created or requested a downloadable document.
 */
export function hasConversationDocumentContext(
  messages: Array<{ role: string; content: string }>
): boolean {
  for (const msg of messages) {
    if (!msg.content) continue;
    if (msg.role === "assistant") {
      if (
        msg.content.includes("/api/download/") ||
        msg.content.includes('"create_document"')
      ) {
        return true;
      }
    } else if (msg.role === "user") {
      if (DOCUMENT_INTENT_REGEX.test(msg.content)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Computes output+thinking token budget for the active model and thinking cap.
 * Gemini 4 Hydrogen shares max_tokens across thinking, text, and tool_calls.
 */
export function getMaxTokensForModel(input: {
  model: string;
  featureMode: ModelFeatureMode;
  thinkingCap?: ThinkingCap;
}): number {
  if (input.model === "gemini-4-hydrogen") {
    if (
      input.thinkingCap === "high" ||
      input.thinkingCap === "xhigh" ||
      input.featureMode === "deep" ||
      input.featureMode === "council" ||
      input.featureMode === "thinking"
    ) {
      return HYDROGEN_HIGH_MAX_TOKENS;
    }
    return HYDROGEN_STANDARD_MAX_TOKENS;
  }

  if (input.model === "gemini-3.8-flash") {
    return input.featureMode === "deep" ||
      input.featureMode === "council" ||
      input.featureMode === "thinking"
      ? HYDROGEN_STANDARD_MAX_TOKENS
      : DEEP_MAX_TOKENS;
  }

  return input.featureMode === "deep" || input.featureMode === "council"
    ? DEEP_MAX_TOKENS
    : STANDARD_MAX_TOKENS;
}

/**
 * Returns true for models that emit native reasoning tokens/tags without prompt wrapper tags.
 */
export function isNativeThinkingModel(model: string): boolean {
  return NATIVE_THINKING_MODELS.has(model);
}

/**
 * Returns true if any message in the history already contains tool_use or tool_result blocks.
 */
export function hasToolCallHistory(messages: KaoriMessage[]): boolean {
  return messages.some(
    (msg) =>
      Array.isArray(msg.content) &&
      msg.content.some((block) => block.type === "tool_use" || block.type === "tool_result")
  );
}

/**
 * Compacts provider history while preserving recent prior-turn images within bounded budgets.
 */
export function compactProviderHistory(messages: KaoriMessage[]): KaoriMessage[] {
  const compacted: KaoriMessage[] = [];
  let remainingChars = MAX_PROVIDER_HISTORY_CHARS;
  let remainingImages = MAX_PROVIDER_HISTORY_IMAGES;
  let remainingImageChars = MAX_PROVIDER_HISTORY_IMAGE_CHARS;
  const recentMessages = messages.slice(-MAX_PROVIDER_HISTORY_MESSAGES);

  for (let index = recentMessages.length - 1; index >= 0 && remainingChars > 0; index -= 1) {
    const message = recentMessages[index];
    const isLatestMessage = index === recentMessages.length - 1;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const allImages = blocks.filter(
      (block): block is Extract<KaoriContentBlock, { type: "image" }> => block.type === "image"
    );

    const keptImages: Extract<KaoriContentBlock, { type: "image" }>[] = [];
    let droppedImagesCount = 0;

    for (const img of allImages) {
      const dataLen = img.source?.data?.length || 0;
      if (isLatestMessage) {
        if (remainingImages > 0 && dataLen <= remainingImageChars) {
          keptImages.push(img);
          remainingImages -= 1;
          remainingImageChars -= dataLen;
        } else {
          droppedImagesCount += 1;
        }
      } else if (remainingImages > 0 && dataLen <= remainingImageChars) {
        keptImages.push(img);
        remainingImages -= 1;
        remainingImageChars -= dataLen;
      } else {
        droppedImagesCount += 1;
      }
    }

    const rawText = typeof message.content === "string"
      ? message.content
      : blocks
          .filter((block): block is Extract<KaoriContentBlock, { type: "text" }> => block.type === "text")
          .map((block) => block.text)
          .join("\n");

    const omittedNote =
      droppedImagesCount > 0
        ? `[Earlier image${droppedImagesCount > 1 ? "s" : ""} omitted to fit request budget.]`
        : "";
    const text = [rawText.trim(), omittedNote].filter(Boolean).join("\n");

    if (!text.trim() && keptImages.length === 0) continue;

    const limit = Math.min(remainingChars, isLatestMessage ? 16_000 : 6_000);
    const boundedText =
      text.length <= limit
        ? text
        : `${text.slice(0, Math.floor(limit * 0.6))}\n[Earlier context omitted to fit the model request.]\n${text.slice(-Math.floor(limit * 0.4))}`;
    remainingChars -= boundedText.length;

    const prev = compacted[0];
    if (
      prev &&
      prev.role === "assistant" &&
      message.role === "assistant" &&
      typeof prev.content === "string" &&
      keptImages.length === 0
    ) {
      prev.content = `${boundedText}\n\n${prev.content}`.trim();
      continue;
    }

    compacted.unshift({
      role: message.role,
      content:
        keptImages.length > 0
          ? [...keptImages, ...(boundedText ? [{ type: "text" as const, text: boundedText }] : [])]
          : boundedText,
    });
  }

  return compacted;
}

const ASSISTANT_BLOCK_TYPES = new Set(["text", "thinking", "tool_use"]);

/**
 * Safely distinguishes persisted Kaori content-block JSON arrays from plain user/assistant messages
 * that happen to begin with `[`.
 */
export function parseStoredMessageContent(
  role: string,
  decrypted: string,
  toolUseId?: string | null
):
  | { isStructuredBlocks: true; blocks: Array<Record<string, unknown>> }
  | { isStructuredBlocks: false; text: string } {
  const trimmed = decrypted.trim();
  if (!trimmed.startsWith("[")) {
    return { isStructuredBlocks: false, text: decrypted };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return { isStructuredBlocks: false, text: decrypted };
    }

    const allObjectsWithType = parsed.every(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && typeof (item as { type?: unknown }).type === "string"
    );
    if (!allObjectsWithType) {
      return { isStructuredBlocks: false, text: decrypted };
    }

    if (role === "assistant") {
      const validAssistantBlocks = parsed.every((item) =>
        ASSISTANT_BLOCK_TYPES.has(item.type as string)
      );
      if (validAssistantBlocks) {
        return { isStructuredBlocks: true, blocks: parsed };
      }
      return { isStructuredBlocks: false, text: decrypted };
    }

    if (role === "user") {
      const hasToolResult = parsed.some((item) => item.type === "tool_result");
      const validUserToolBlocks = parsed.every(
        (item) => item.type === "tool_result" || item.type === "text"
      );
      if (hasToolResult && validUserToolBlocks && (Boolean(toolUseId) || parsed.every((item) => item.type === "tool_result"))) {
        return { isStructuredBlocks: true, blocks: parsed };
      }
    }
  } catch {
    // Plain text starting with '[' (e.g. "[1, 2" or "[note]")
  }

  return { isStructuredBlocks: false, text: decrypted };
}

const REASONING_TAG_REGEX = /<(think|thought|reasoning|reasoning_summary)>([\s\S]*?)<\/\1>/gi;

/**
 * Extracts `<think>`, `<thought>`, `<reasoning>`, and `<reasoning_summary>` blocks consistently
 * and removes answer wrapper tags from assistant content.
 */
export function extractThinkingAndContent(
  rawContent: string,
  existingThinking?: string
): { content: string; thinking?: string } {
  if (!rawContent) {
    return {
      content: "",
      thinking: existingThinking?.trim() || undefined,
    };
  }

  const extracted: string[] = [];
  if (existingThinking?.trim()) {
    extracted.push(existingThinking.trim());
  }

  let hasMatchedReasoning = false;
  const cleaned = rawContent.replace(REASONING_TAG_REGEX, (_full, _tag, inner: string) => {
    hasMatchedReasoning = true;
    const trimmedInner = inner.trim();
    if (trimmedInner) extracted.push(trimmedInner);
    return "";
  });

  let finalContent = cleaned.replace(/<\/?final_answer>/gi, "");
  if (hasMatchedReasoning || /<answer>[\s\S]*<\/answer>/i.test(finalContent)) {
    finalContent = finalContent.replace(/<\/?answer>/gi, "");
  }

  const thinking = extracted.length > 0 ? extracted.join("\n\n") : undefined;
  return {
    content: finalContent.trim(),
    thinking,
  };
}

/**
 * Strips persisted or raw reasoning tags from assistant history before resending to models.
 */
export function stripReasoningFromHistory(content: string): string {
  return extractThinkingAndContent(content).content;
}

export type ParsedXmlToolCall = {
  name: string;
  input: Record<string, string>;
};

/**
 * Parses XML `<tool_call>` blocks into structured tool calls while stripping closing
 * `</parameter>` and `</function>` tags from parameter values.
 */
export function parseXmlToolCalls(xmlText: string): ParsedXmlToolCall[] {
  const results: ParsedXmlToolCall[] = [];
  const xmlToolCallRegex = /<tool_call>\s*<function=(\w+)>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let xmlMatch: RegExpExecArray | null;

  while ((xmlMatch = xmlToolCallRegex.exec(xmlText)) !== null) {
    const fnName = xmlMatch[1];
    const paramsBlock = xmlMatch[2].replace(/<\/function>\s*$/i, "").trim();

    const params: Record<string, string> = {};
    const paramRegex = /<parameter=(\w+)>\s*([\s\S]*?)(?:<\/parameter>|(?=<parameter=|$))/gi;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = paramRegex.exec(paramsBlock)) !== null) {
      let val = paramMatch[2]
        .replace(/<\/(?:parameter|function)>\s*$/gi, "")
        .trim();
      if (
        !/\n/.test(val) &&
        val.length >= 2 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      ) {
        val = val.slice(1, -1);
      }
      params[paramMatch[1]] = val;
    }

    if (Object.keys(params).length === 0) {
      let rawValue = paramsBlock
        .replace(/<\/?(?:parameter(?:=\w+)?|function)>/gi, "")
        .trim();
      if (
        !/\n/.test(rawValue) &&
        rawValue.length >= 2 &&
        ((rawValue.startsWith('"') && rawValue.endsWith('"')) ||
          (rawValue.startsWith("'") && rawValue.endsWith("'")))
      ) {
        rawValue = rawValue.slice(1, -1);
      }
      if (rawValue) params.query = rawValue;
    }

    results.push({ name: fnName, input: params });
  }

  return results;
}

const TOOL_CALL_OPEN_MARKER = "<tool_call>";
const TOOL_CALL_CLOSE_MARKER = "</tool_call>";

/**
 * Streaming filter that suppresses raw `<tool_call>...</tool_call>` XML from reaching
 * client SSE text streams while buffering captured XML blocks for post-stream parsing.
 */
export function createXmlToolCallStreamFilter(onVisibleText: (text: string) => void) {
  let pending = "";
  let inToolCall = false;
  const xmlBlocks: string[] = [];

  const emitBeforePartialOpenMarker = () => {
    const lowerPending = pending.toLowerCase();
    let held = Math.min(pending.length, TOOL_CALL_OPEN_MARKER.length - 1);
    while (held > 0 && !TOOL_CALL_OPEN_MARKER.startsWith(lowerPending.slice(-held))) {
      held -= 1;
    }
    const safeLen = pending.length - held;
    if (safeLen > 0) {
      onVisibleText(pending.slice(0, safeLen));
      pending = pending.slice(safeLen);
    }
  };

  const push = (chunk: string) => {
    if (!chunk) return;
    pending += chunk;

    while (pending) {
      if (!inToolCall) {
        const openIdx = pending.toLowerCase().indexOf(TOOL_CALL_OPEN_MARKER);
        if (openIdx >= 0) {
          if (openIdx > 0) {
            onVisibleText(pending.slice(0, openIdx));
          }
          pending = pending.slice(openIdx);
          inToolCall = true;
          continue;
        }
        emitBeforePartialOpenMarker();
        return;
      }

      const closeIdx = pending.toLowerCase().indexOf(TOOL_CALL_CLOSE_MARKER);
      if (closeIdx >= 0) {
        const end = closeIdx + TOOL_CALL_CLOSE_MARKER.length;
        xmlBlocks.push(pending.slice(0, end));
        pending = pending.slice(end);
        inToolCall = false;
        continue;
      }

      return;
    }
  };

  const flush = () => {
    if (!pending) return;
    if (!inToolCall) {
      onVisibleText(pending);
    } else if (!/<tool_call>\s*<function=/i.test(pending)) {
      // Not an actual structured XML tool call; release harmless literal text.
      onVisibleText(pending);
    } else if (/<\/function>/i.test(pending)) {
      // Truncated before </tool_call>: preserve for best-effort parsing without leaking raw XML.
      xmlBlocks.push(`${pending}${TOOL_CALL_CLOSE_MARKER}`);
    }
    pending = "";
    inToolCall = false;
  };

  return {
    push,
    flush,
    getXmlBlocks: () => [...xmlBlocks],
  };
}

/**
 * Builds a normalized clone of tool input for validation without mutating the original
 * object or masking unsafe filename characters prior to QuartzWall policy checks.
 */
export function prepareValidatedToolInput(
  toolName: string,
  rawInput: Record<string, unknown>
): Record<string, unknown> {
  const cloned: Record<string, unknown> = { ...(rawInput || {}) };
  if (toolName !== "create_document") {
    return cloned;
  }

  let format = typeof cloned.format === "string" ? cloned.format.trim().toLowerCase() : "";
  let filename = typeof cloned.filename === "string" ? cloned.filename.trim() : "";
  if (!filename && typeof cloned.title === "string") {
    filename = cloned.title.trim();
  }
  if (!format && filename.includes(".")) {
    const ext = filename.split(".").pop()?.toLowerCase();
    if (ext) format = ext;
  }
  if (!format) format = "pdf";
  if (!filename) filename = `document.${format}`;
  if (!filename.toLowerCase().endsWith(`.${format}`)) {
    filename = `${filename}.${format}`;
  }

  cloned.format = format;
  cloned.filename = filename;
  return cloned;
}

/**
 * Returns only small, safe UI-display fields from a tool input object so SSE
 * payloads and GET /api/chats/[id] responses never leak large document bodies
 * or unexpected fields.
 */
export function pickSafeToolDisplayInput(
  toolName: string,
  rawInput: unknown
): Record<string, unknown> | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return undefined;
  }
  const input = rawInput as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  const copyText = (key: string, maxLen = 200) => {
    const val = input[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) safe[key] = trimmed.slice(0, maxLen);
    }
  };

  if (toolName === "web_search") {
    copyText("query", 200);
    if (Array.isArray(input.queries)) {
      const queries = input.queries
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 3)
        .map((item) => item.trim().slice(0, 140));
      if (queries.length > 0) safe.queries = queries;
    }
  } else if (toolName === "web_fetch") {
    if (typeof input.url === "string") {
      const trimmed = input.url.trim();
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          safe.url = parsed.toString().slice(0, 500);
        }
      } catch {
        // Ignore invalid URLs in UI metadata
      }
    }
  } else if (toolName === "create_document") {
    copyText("filename", 160);
    copyText("title", 160);
    copyText("format", 16);
  } else if (toolName === "play_spotify") {
    copyText("songName", 160);
  } else if (toolName === "open_youtube") {
    copyText("videoName", 160);
  } else if (toolName === "open_application") {
    copyText("appName", 80);
  } else if (toolName === "analyze_pdf_visuals") {
    copyText("query", 200);
  }

  return Object.keys(safe).length > 0 ? safe : undefined;
}

/**
 * Selects the Gemini native vision model for PDF visual analysis, honoring the user's
 * selected Gemini vision model (such as `gemini-4-hydrogen`) when supported.
 */
export function resolvePdfVisionModel(model?: string): string {
  if (model && model.startsWith("gemini-") && modelSupportsVision(model)) {
    if (model === "gemini-3.5-flash" || model === "gemini-flash") {
      return "gemini-flash-lite-latest";
    }
    return model;
  }
  return "gemini-flash-lite-latest";
}

/**
 * Unwraps DuckDuckGo redirect links safely without throwing URIError on malformed escapes.
 */
export function decodeDuckDuckGoRedirectUrl(rawHref: string): string {
  const unescaped = rawHref.replace(/&amp;/gi, "&").trim();
  const normalized = unescaped.startsWith("//") ? `https:${unescaped}` : unescaped;

  try {
    const parsed = new URL(normalized);
    const uddg = parsed.searchParams.get("uddg");
    if (uddg) return uddg;
    return parsed.toString();
  } catch {
    const stripped = unescaped.replace(/^\/\/duckduckgo\.com\/l\/\?uddg=/i, "").split("&")[0];
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }
}

/**
 * Formats model-affinity rate-limit / overload messages while preserving any Retry-After countdown.
 */
export function formatAffinityUnavailableError(model: string, errMsg: string): string | null {
  const isRateLimit = /quota|rate limit|resourceexhausted|429/i.test(errMsg);
  const isOverloaded = /500|502|503|504|overload(?:ed)?|high demand|unavailable|at capacity|server busy/i.test(errMsg);
  if (!isRateLimit && !isOverloaded) return null;

  const reason = isRateLimit ? "rate-limited" : "temporarily unavailable";
  const retryHintMatch =
    errMsg.match(/please try again (?:after|in) [^.!]+/i) ||
    errMsg.match(/try again (?:after|in) [0-9.]+\s*(?:seconds?|minutes?|s|m)\b/i) ||
    errMsg.match(/retry (?:after|in) [0-9.]+\s*(?:seconds?|minutes?|s|m)\b/i);

  const retryInstruction = retryHintMatch
    ? `${retryHintMatch[0].charAt(0).toUpperCase()}${retryHintMatch[0].slice(1)}.`
    : "Please retry shortly.";

  return (
    `The selected model (${model}) is ${reason}. ` +
    `Your request was not switched to another model. ${retryInstruction}`
  );
}

/**
 * Computes how much of the chat spend reserve should be refunded vs retained when an
 * error or abort happens after one or more upstream provider calls already completed.
 */
export function computePartialSpendSettlement(input: {
  requestReserveUsd: number;
  incurredCostUsd: number;
  hasCompletedUpstreamWork: boolean;
}): { refundUsd: number; additionalRecordUsd: number } {
  const reserve = Math.max(0, input.requestReserveUsd);
  const incurred = Math.max(0, Number.isFinite(input.incurredCostUsd) ? input.incurredCostUsd : 0);

  if (!input.hasCompletedUpstreamWork && incurred <= 0) {
    return { refundUsd: reserve, additionalRecordUsd: 0 };
  }

  const retained = Math.min(reserve, Math.max(incurred, 0.0005));
  return {
    refundUsd: Math.max(0, Number((reserve - retained).toFixed(6))),
    additionalRecordUsd: Math.max(0, Number((incurred - reserve).toFixed(6))),
  };
}
