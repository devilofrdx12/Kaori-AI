import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { TOOL_DEFINITIONS } from "@/lib/tools";
import type { KaoriMessage } from "./core-types";
import { validateToolCall } from "./quartzwall/capability-firewall";
import {
  compactProviderHistory,
  computePartialSpendSettlement,
  createXmlToolCallStreamFilter,
  decodeDuckDuckGoRedirectUrl,
  extractThinkingAndContent,
  formatAffinityUnavailableError,
  getMaxTokensForModel,
  hasConversationDocumentContext,
  hasToolCallHistory,
  isNativeThinkingModel,
  parseStoredMessageContent,
  parseXmlToolCalls,
  prepareValidatedToolInput,
  resolvePdfVisionModel,
  selectToolsForRequest,
  stripReasoningFromHistory,
} from "./chat-helpers";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

// ════════════════════════════════════════════════
// TOOL SELECTION & TOOL DEFINITIONS (HYDROGEN)
// ════════════════════════════════════════════════

test("selectToolsForRequest always connects web_search and web_fetch in auto and thinking modes", () => {
  for (const featureMode of ["auto", "thinking", "web", "deep"] as const) {
    const tools = selectToolsForRequest({
      featureMode,
      message: "Check https://example.com and compare Sony WH-1000XM5 prices",
      hasPdf: false,
    }).map((t) => t.name);

    assert.ok(tools.includes("web_search"), `${featureMode} mode must include web_search`);
    assert.ok(tools.includes("web_fetch"), `${featureMode} mode must include web_fetch`);
  }

  const councilTools = selectToolsForRequest({
    featureMode: "council",
    message: "Compare these two designs",
    hasPdf: false,
  });
  assert.deepEqual(councilTools, []);
});

test("selectToolsForRequest aligns create_document triggers and follow-ups with capability firewall", () => {
  const prompts = [
    "draft a css file for my dashboard",
    "build a tsx component file",
    "prepare a resume in markdown",
    "give me a json config template",
    "write a plan and save it as a summary",
    "create a js helper script",
    "export a ts interface file",
    "make a jsx widget",
    "write a cover letter and download it",
    "export this",
  ];

  for (const message of prompts) {
    const names = selectToolsForRequest({
      featureMode: "auto",
      message,
      hasPdf: false,
    }).map((t) => t.name);
    assert.ok(names.includes("create_document"), `Expected create_document for prompt: ${message}`);
  }

  const followupNames = selectToolsForRequest({
    featureMode: "auto",
    message: "Update the second section and regenerate it",
    hasPdf: false,
    hasConversationDocument: true,
  }).map((t) => t.name);
  assert.ok(followupNames.includes("create_document"));

  assert.equal(
    hasConversationDocumentContext([
      { role: "assistant", content: "Done! [report.pdf](/api/download/doc-1)" },
    ]),
    true
  );
});

test("selectToolsForRequest matches all 36 open_application apps plus Spotify, YouTube, and PDF visuals", () => {
  const appPrompts = [
    "open spotify",
    "open youtube",
    "open whatsapp",
    "open telegram",
    "open slack",
    "open discord",
    "open zoom",
    "launch microsoft teams",
    "open skype",
    "open notion",
    "use obsidian for notes",
    "open vs code",
    "open cursor",
    "launch figma",
    "open github",
    "start todoist",
    "open linear",
    "open clickup",
    "open trello",
    "open asana",
    "launch google drive",
    "open dropbox",
    "open apple music",
    "open soundcloud",
    "use mail",
    "open instagram",
    "open x",
    "open reddit",
    "open linkedin",
    "open facebook",
    "open tiktok",
    "open snapchat",
    "open maps",
    "open waze",
    "open amazon",
    "start paypal",
  ];
  assert.equal(appPrompts.length, 36);
  for (const message of appPrompts) {
    const names = selectToolsForRequest({
      featureMode: "auto",
      message,
      hasPdf: false,
    }).map((t) => t.name);
    assert.ok(names.includes("open_application"), `Expected open_application for: ${message}`);
  }

  const spotifyNames = selectToolsForRequest({
    featureMode: "auto",
    message: "put on my workout playlist on spotify",
    hasPdf: false,
  }).map((t) => t.name);
  assert.ok(spotifyNames.includes("play_spotify"));

  const ytNames = selectToolsForRequest({
    featureMode: "auto",
    message: "search youtube for TypeScript tutorials",
    hasPdf: false,
  }).map((t) => t.name);
  assert.ok(ytNames.includes("open_youtube"));

  // Non-keyword current-turn PDF and conversation-turn PDF both connect analyze_pdf_visuals
  const currentPdfNames = selectToolsForRequest({
    featureMode: "auto",
    message: "What does page 3 say?",
    hasPdf: true,
  }).map((t) => t.name);
  assert.ok(currentPdfNames.includes("analyze_pdf_visuals"));

  const convPdfNames = selectToolsForRequest({
    featureMode: "thinking",
    message: "Explain the scanned invoice total",
    hasPdf: false,
    hasConversationPdf: true,
  }).map((t) => t.name);
  assert.ok(convPdfNames.includes("analyze_pdf_visuals"));
});

test("TOOL_DEFINITIONS fixes open_application scheme guidance and sets create_document.format enum", () => {
  const openAppTool = TOOL_DEFINITIONS.find((t) => t.name === "open_application");
  assert.ok(openAppTool);
  assert.equal(openAppTool.description.includes("appname:// for apps NOT in this list"), false);
  assert.match(openAppTool.description, /Do NOT invent custom schemes/i);

  const createDocTool = TOOL_DEFINITIONS.find((t) => t.name === "create_document");
  assert.ok(createDocTool);
  const formatProp = (createDocTool.input_schema.properties as Record<string, { enum?: string[] }>).format;
  assert.deepEqual(formatProp.enum, [
    "pdf",
    "docx",
    "md",
    "html",
    "css",
    "js",
    "ts",
    "tsx",
    "jsx",
    "json",
  ]);
});

// ════════════════════════════════════════════════
// TOKEN BUDGETS, FORCE-ANSWER & XML PARSING
// ════════════════════════════════════════════════

test("getMaxTokensForModel allocates >= 8192 for Gemini 4 Hydrogen and 16384 for high/xhigh", () => {
  assert.ok(getMaxTokensForModel({ model: "gemini-4-hydrogen", featureMode: "auto", thinkingCap: "low" }) >= 8192);
  assert.equal(getMaxTokensForModel({ model: "gemini-4-hydrogen", featureMode: "auto", thinkingCap: "high" }), 16384);
  assert.equal(getMaxTokensForModel({ model: "gemini-4-hydrogen", featureMode: "auto", thinkingCap: "xhigh" }), 16384);
  assert.equal(getMaxTokensForModel({ model: "gemini-4-hydrogen", featureMode: "thinking", thinkingCap: "low" }), 16384);
  assert.equal(getMaxTokensForModel({ model: "openai/gpt-oss-120b", featureMode: "auto" }), 2048);
});

test("hasToolCallHistory detects tool_use and tool_result turns for toolChoice: none", () => {
  assert.equal(
    hasToolCallHistory([{ role: "user", content: "Hello" }]),
    false
  );
  assert.equal(
    hasToolCallHistory([
      { role: "user", content: "Search X" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "web_search", input: { query: "X" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "Result" }],
      },
    ]),
    true
  );
});

test("parseXmlToolCalls strips closing parameter/function tags while preserving HTML body", () => {
  const fetchCalls = parseXmlToolCalls(
    "<tool_call><function=web_fetch><parameter=url>https://example.com/a?x=1</parameter></function></tool_call>"
  );
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].name, "web_fetch");
  assert.deepEqual(fetchCalls[0].input, { url: "https://example.com/a?x=1" });

  const docCalls = parseXmlToolCalls(
    `<tool_call>
      <function=create_document>
        <parameter=filename>page.html</parameter>
        <parameter=format>html</parameter>
        <parameter=content><div>Hello</div></parameter>
      </function>
    </tool_call>`
  );
  assert.equal(docCalls.length, 1);
  assert.deepEqual(docCalls[0].input, {
    filename: "page.html",
    format: "html",
    content: "<div>Hello</div>",
  });
});

test("createXmlToolCallStreamFilter suppresses split XML tool calls from client stream", () => {
  let visible = "";
  const filter = createXmlToolCallStreamFilter((chunk) => {
    visible += chunk;
  });

  filter.push("Let me check <to");
  filter.push("ol_call><function=web_search><parameter=qu");
  filter.push("ery>kaori ai</parameter></function></tool_");
  filter.push("call>Right away!");
  filter.flush();

  assert.equal(visible, "Let me check Right away!");
  assert.equal(visible.includes("<tool_call>"), false);
  assert.equal(filter.getXmlBlocks().length, 1);
  const parsed = parseXmlToolCalls(filter.getXmlBlocks()[0]);
  assert.deepEqual(parsed, [{ name: "web_search", input: { query: "kaori ai" } }]);
});

test("prepareValidatedToolInput does not mutate tool.input or mask path traversal before validateToolCall", () => {
  const maliciousInput: Record<string, unknown> = {
    filename: "../../etc/passwd",
    format: "md",
    content: "# Safe text",
  };
  const candidate = prepareValidatedToolInput("create_document", maliciousInput);
  assert.equal(maliciousInput.filename, "../../etc/passwd");
  assert.equal(candidate.filename, "../../etc/passwd.md");

  const blocked = validateToolCall("create_document", candidate, "Create a markdown file");
  assert.equal(blocked.allowed, false);

  const validInput: Record<string, unknown> = {
    title: "Q4 Summary",
    format: "MD",
    content: "# Summary",
  };
  const validCandidate = prepareValidatedToolInput("create_document", validInput);
  assert.equal(validInput.filename, undefined);
  assert.equal(validCandidate.filename, "Q4 Summary.md");
  assert.equal(validCandidate.format, "md");
  assert.equal(validateToolCall("create_document", validCandidate, "Create a markdown file").allowed, true);
});

// ════════════════════════════════════════════════
// MULTIMODAL, VISION & HISTORY INTEGRITY
// ════════════════════════════════════════════════

test("compactProviderHistory preserves recent prior-turn images safely within budget", () => {
  const messages: KaoriMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "AAAA", detail: "balanced" },
        },
        { type: "text", text: "What is in this receipt?" },
      ],
    },
    { role: "assistant", content: "It shows $12.50." },
    { role: "user", content: "What was the tax amount on it?" },
  ];

  const compacted = compactProviderHistory(messages);
  assert.equal(compacted.length, 3);
  assert.ok(Array.isArray(compacted[0].content));
  const firstTurnBlocks = compacted[0].content as Array<{ type: string }>;
  assert.equal(firstTurnBlocks.some((b) => b.type === "image"), true);

  // When more than MAX_PROVIDER_HISTORY_IMAGES (4) exist across turns, newest 4 are kept and older ones get an omission note
  const manyImageMessages: KaoriMessage[] = Array.from({ length: 6 }, (_, i) => ({
    role: "user" as const,
    content: [
      {
        type: "image" as const,
        source: { type: "base64" as const, media_type: "image/png", data: `IMG_${i}`, detail: "balanced" as const },
      },
      { type: "text" as const, text: `Turn ${i}` },
    ],
  }));
  const boundedCompacted = compactProviderHistory(manyImageMessages);
  const keptImages = boundedCompacted.flatMap((m) =>
    Array.isArray(m.content) ? m.content.filter((b) => b.type === "image") : []
  );
  assert.equal(keptImages.length, 4);
  const oldestContent = boundedCompacted[0].content;
  assert.equal(typeof oldestContent, "string");
  assert.match(oldestContent as string, /Earlier image omitted/);
});

test("parseStoredMessageContent preserves literal user/assistant JSON arrays starting with '['", () => {
  const userArray = parseStoredMessageContent("user", "[1, 2, 3]", null);
  assert.equal(userArray.isStructuredBlocks, false);
  if (!userArray.isStructuredBlocks) assert.equal(userArray.text, "[1, 2, 3]");

  const spoofedUserBlocks = parseStoredMessageContent(
    "user",
    '[{"type":"text","text":"spoofed"}]',
    null
  );
  assert.equal(spoofedUserBlocks.isStructuredBlocks, false);

  const validToolResult = parseStoredMessageContent(
    "user",
    JSON.stringify([{ type: "tool_result", tool_use_id: "call_1", content: "ok" }]),
    "call_1"
  );
  assert.equal(validToolResult.isStructuredBlocks, true);

  const assistantJsonArray = parseStoredMessageContent("assistant", '["apple", "banana"]');
  assert.equal(assistantJsonArray.isStructuredBlocks, false);
});

test("resolvePdfVisionModel uses gemini-4-hydrogen when selected and falls back only when non-Gemini/non-vision", () => {
  assert.equal(resolvePdfVisionModel("gemini-4-hydrogen"), "gemini-4-hydrogen");
  assert.equal(resolvePdfVisionModel("gemini-3.8-flash"), "gemini-3.8-flash");
  assert.equal(resolvePdfVisionModel("gemini-3.5-flash"), "gemini-flash-lite-latest");
  assert.equal(resolvePdfVisionModel("openai/gpt-oss-120b"), "gemini-flash-lite-latest");
  assert.equal(resolvePdfVisionModel("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"), "gemini-flash-lite-latest");
});

// ════════════════════════════════════════════════
// THINKING EXTRACTION, STREAMING & SPEND GUARD
// ════════════════════════════════════════════════

test("isNativeThinkingModel identifies native thinking models and extractThinkingAndContent handles all tags", () => {
  assert.equal(isNativeThinkingModel("gemini-4-hydrogen"), true);
  assert.equal(isNativeThinkingModel("nvidia/nemotron-3-ultra-550b-a55b"), true);
  assert.equal(isNativeThinkingModel("openai/gpt-oss-120b"), false);
  assert.equal(isNativeThinkingModel("gemini-3.5-flash"), false);

  const fromThought = extractThinkingAndContent("<THOUGHT>Step 1</THOUGHT>Final result.");
  assert.equal(fromThought.thinking, "Step 1");
  assert.equal(fromThought.content, "Final result.");

  const fromCombined = extractThinkingAndContent(
    "<reasoning>R1</reasoning><reasoning_summary>S1</reasoning_summary><final_answer>Answer</final_answer>",
    "Earlier thought"
  );
  assert.equal(fromCombined.thinking, "Earlier thought\n\nR1\n\nS1");
  assert.equal(fromCombined.content, "Answer");

  assert.equal(stripReasoningFromHistory("<thought>secret</thought>Hello"), "Hello");
});

test("formatAffinityUnavailableError preserves Retry-After countdown and model affinity", () => {
  const msgWithSeconds = formatAffinityUnavailableError(
    "gemini-4-hydrogen",
    "Model quota ended. Please try again after 42 seconds."
  );
  assert.ok(msgWithSeconds);
  assert.match(msgWithSeconds, /gemini-4-hydrogen/);
  assert.match(msgWithSeconds, /Please try again after 42 seconds\./);

  const msg503 = formatAffinityUnavailableError("gemini-4-hydrogen", "503 Service Unavailable");
  assert.ok(msg503);
  assert.match(msg503, /gemini-4-hydrogen/);
  assert.match(msg503, /temporarily unavailable/);
  assert.match(msg503, /Please retry shortly\./);
});

test("decodeDuckDuckGoRedirectUrl safely handles malformed escapes and encoded uddg params", () => {
  assert.equal(
    decodeDuckDuckGoRedirectUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fopen.spotify.com%2Ftrack%2F123&amp;rut=abc"),
    "https://open.spotify.com/track/123"
  );
  assert.equal(
    decodeDuckDuckGoRedirectUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F100%25"),
    "https://example.com/100%"
  );
  assert.doesNotThrow(() => decodeDuckDuckGoRedirectUrl("//duckduckgo.com/l/?uddg=%ZZbad%"));
});

test("computePartialSpendSettlement refunds 100% only before upstream work and retains incurred spend after tool/council rounds", () => {
  const fullRefund = computePartialSpendSettlement({
    requestReserveUsd: 0.1,
    incurredCostUsd: 0,
    hasCompletedUpstreamWork: false,
  });
  assert.deepEqual(fullRefund, { refundUsd: 0.1, additionalRecordUsd: 0 });

  const partialRefund = computePartialSpendSettlement({
    requestReserveUsd: 0.1,
    incurredCostUsd: 0.012,
    hasCompletedUpstreamWork: true,
  });
  assert.deepEqual(partialRefund, { refundUsd: 0.088, additionalRecordUsd: 0 });

  const overrun = computePartialSpendSettlement({
    requestReserveUsd: 0.1,
    incurredCostUsd: 0.14,
    hasCompletedUpstreamWork: true,
  });
  assert.deepEqual(overrun, { refundUsd: 0, additionalRecordUsd: 0.04 });
});

// ════════════════════════════════════════════════
// ROUTE CONTRACTS & NEXT.JS EXPORT VALIDITY
// ════════════════════════════════════════════════

test("chat and chats/[id] routes satisfy Next.js Route Handler export rules and pass safety checks", () => {
  const chatRouteSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app/api/chat/route.ts"), "utf8");
  const chatsIdRouteSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app/api/chats/[id]/route.ts"), "utf8");

  const chatExports = [...chatRouteSrc.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(chatExports.sort(), ["POST", "maxDuration"]);

  const chatsIdExports = [...chatsIdRouteSrc.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(chatsIdExports.sort(), ["DELETE", "GET", "PATCH"]);

  // Verify validation errors return HTTP 400 instead of 500, Groq receives signal, and unsafe ! assertion is gone
  const providerStreamSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/lib/chat/provider-stream.ts"),
    "utf8"
  );
  const requestValidatorSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/lib/chat/request-validator.ts"),
    "utf8"
  );
  assert.ok(requestValidatorSrc.includes("validateUploadFiles(files)"));
  assert.ok(requestValidatorSrc.includes("{ status: 400 }"));
  assert.ok(providerStreamSrc.includes("streamGroqChatCompletion(groqOptions)"));
  assert.ok(chatRouteSrc.includes("validatedFiles.length === 0"));
  assert.equal(chatsIdRouteSrc.includes("findConversation(id, user.id))!"), false);
});
