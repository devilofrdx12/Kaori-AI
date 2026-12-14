import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_THINKING_CAP,
  MODEL_OPTIONS,
  THINKING_CAP_OPTIONS,
  modelSupportsVision,
  resolveThinkingCapForModel,
} from "@/components/types";
import ModelSelector from "@/components/model-selector";
import ChatInput from "@/components/chat-input";
import CodeBlock from "@/components/code-block";
import {
  extractSourceUrls,
  extractThinkingAndContent,
  getSafeDownloadUrl,
  isSafeHttpUrl,
} from "./utils";
import {
  StreamInterruptedError,
  fetchChat,
  isNetworkFailure,
  sendMessage,
} from "./chat-api";
import { deleteMemory, updateProject } from "./workspace-api";

test("THINKING_CAP_OPTIONS matches DEFAULT_THINKING_CAP='low' and resolves thinkingCap only for capable models", () => {
  assert.equal(DEFAULT_THINKING_CAP, "low");
  const lowMeta = THINKING_CAP_OPTIONS.find((opt) => opt.id === "low");
  const highMeta = THINKING_CAP_OPTIONS.find((opt) => opt.id === "high");
  assert.ok(lowMeta?.description.includes("Hydrogen default"));
  assert.ok(!highMeta?.description.includes("Hydrogen default"));

  assert.equal(resolveThinkingCapForModel("gemini-4-hydrogen", undefined), "low");
  assert.equal(resolveThinkingCapForModel("gemini-4-hydrogen", "high"), "high");
  assert.equal(resolveThinkingCapForModel("openai/gpt-oss-120b", "high"), undefined);
  assert.equal(resolveThinkingCapForModel("gemini-3.8-flash", "xhigh"), undefined);
  assert.equal(modelSupportsVision("gemini-4-hydrogen"), true);
  assert.equal(modelSupportsVision("openai/gpt-oss-120b"), false);
  assert.ok(MODEL_OPTIONS.some((m) => m.id === "gemini-4-hydrogen"));
});

test("extractSourceUrls preserves Title/URL pairs even when snippets contain markdown links and trims trailing punctuation", () => {
  const searchResult = [
    "Search mode: general; searched at: 2026-12-14T10:00:00Z",
    "",
    "── SOURCE 1 ──",
    "Title: Gemini 4 Hydrogen Release Notes",
    "URL: https://ai.google.dev/hydrogen/notes.",
    "Evidence: Read [details](https://snippet-noise.example/ignore-me) or (https://example.org/wiki_(test)).",
    "── END SOURCE 1 ──",
    "",
    "── SOURCE 2 ──",
    "Title: Kaori Architecture Guide",
    "URL: https://docs.kaori.dev/architecture",
    "Evidence: Overview of routing.",
    "── END SOURCE 2 ──",
    "",
    "── SOURCE 3 ──",
    "Title: Source Three",
    "URL: https://example.com/3",
    "Evidence: Three",
    "── END SOURCE 3 ──",
    "",
    "── SOURCE 4 ──",
    "Title: Source Four",
    "URL: https://example.com/4",
    "Evidence: Four",
    "── END SOURCE 4 ──",
    "",
    "── SOURCE 5 ──",
    "Title: Source Five",
    "URL: https://example.com/5",
    "Evidence: Five",
    "── END SOURCE 5 ──",
    "",
    "── SOURCE 6 ──",
    "Title: Source Six",
    "URL: https://example.com/6",
    "Evidence: Six",
    "── END SOURCE 6 ──",
  ].join("\n");

  const sources = extractSourceUrls(searchResult);
  assert.equal(sources.length, 6, "Should extract all 6 structured sources without dropping after snippet markdown links");
  assert.deepEqual(sources[0], {
    title: "Gemini 4 Hydrogen Release Notes",
    url: "https://ai.google.dev/hydrogen/notes",
  });
  assert.deepEqual(sources[5], {
    title: "Source Six",
    url: "https://example.com/6",
  });

  const bareSources = extractSourceUrls(
    "Check (https://en.wikipedia.org/wiki/C_(programming_language)). Also https://example.org/foo,!"
  );
  assert.equal(bareSources[0]?.url, "https://en.wikipedia.org/wiki/C_(programming_language)");
  assert.equal(bareSources[1]?.url, "https://example.org/foo");
});

test("getSafeDownloadUrl normalizes paths and blocks traversal, encoded slashes, and external origins", () => {
  assert.equal(getSafeDownloadUrl("/api/download/doc-123", "https://kaori.app"), "/api/download/doc-123");
  assert.equal(
    getSafeDownloadUrl("https://kaori.app/api/download/doc-123?raw=1", "https://kaori.app"),
    "/api/download/doc-123?raw=1"
  );
  assert.equal(getSafeDownloadUrl("/api/download/../chats", "https://kaori.app"), null);
  assert.equal(getSafeDownloadUrl("/api/download/..%2fauth/google", "https://kaori.app"), null);
  assert.equal(getSafeDownloadUrl("/api/download/..\\chats", "https://kaori.app"), null);
  assert.equal(getSafeDownloadUrl("//evil.com/api/download/doc-123", "https://kaori.app"), null);
  assert.equal(getSafeDownloadUrl("https://evil.com/api/download/doc-123", "https://kaori.app"), null);
  assert.equal(getSafeDownloadUrl("/api/download/doc-123/extra", "https://kaori.app"), null);

  assert.equal(isSafeHttpUrl("javascript:alert(1)"), null);
  assert.equal(isSafeHttpUrl("https://example.com/path"), "https://example.com/path");
});

test("extractThinkingAndContent extracts <thought>/<reasoning>/<reasoning_summary>/<think> globally and preserves code fences", () => {
  const input = [
    "<THOUGHT>First native thought</thought>",
    "<reasoning_summary>High-level summary</reasoning_summary>",
    "<final_answer>",
    "Final visible answer.",
    "```xml",
    "<thought>Example inside code block must remain literal</thought>",
    "```",
    "<reasoning>Second block</REASONING>",
    "<tool_call><function=web_search><parameter=query>test</parameter></function></tool_call>",
    "</final_answer>",
  ].join("\n");

  const parsed = extractThinkingAndContent(input);
  assert.equal(
    parsed.thinking,
    "First native thought\n\nHigh-level summary\n\nSecond block"
  );
  assert.ok(parsed.content.includes("Final visible answer."));
  assert.ok(parsed.content.includes("<thought>Example inside code block must remain literal</thought>"));
  assert.ok(!parsed.content.includes("First native thought"));
  assert.ok(!parsed.content.includes("<tool_call>"));
  assert.ok(!parsed.content.includes("<final_answer>"));
});

test("isNetworkFailure narrows errors and does not treat generic callback TypeErrors as network outages", () => {
  assert.equal(isNetworkFailure(new StreamInterruptedError()), true);
  assert.equal(isNetworkFailure(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkFailure(new TypeError("Cannot read properties of undefined (reading 'foo')")), false);
  assert.equal(isNetworkFailure(new Error("Stream parser validation failed")), false);
  assert.equal(isNetworkFailure(new Error("Request aborted by user")), false);
});

test("sendMessage flushes trailing decoder bytes and SSE buffer without trailing newline", async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const payload =
    'data: {"type":"text","text":"こんにちは"}\n\ndata: {"type":"done"}';
  const fullBytes = encoder.encode(payload);
  // Split directly inside a multi-byte UTF-8 character and omit final newline
  const splitAt = fullBytes.indexOf(0xe3) + 1;

  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(fullBytes.slice(0, splitAt));
          controller.enqueue(fullBytes.slice(splitAt));
          controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    )) as typeof fetch;

  try {
    let text = "";
    let doneCount = 0;
    const errors: string[] = [];
    await sendMessage({
      chatId: "chat-123",
      message: "hello",
      model: "gemini-4-hydrogen",
      onText: (chunk) => {
        text += chunk;
      },
      onDone: () => {
        doneCount += 1;
      },
      onError: (err) => {
        errors.push(err);
      },
    });
    assert.deepEqual(errors, []);
    assert.equal(text, "こんにちは");
    assert.equal(doneCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat-api and workspace-api encode IDs and surface invalid JSON errors", async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    requestedUrls.push(url);
    if (url.startsWith("/api/projects/")) {
      return new Response("<html>Bad Gateway</html>", { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    await fetchChat("chat/with?special=1");
    await deleteMemory("mem/with#hash");
    assert.equal(requestedUrls[0], "/api/chats/chat%2Fwith%3Fspecial%3D1");
    assert.equal(requestedUrls[1], "/api/memories/mem%2Fwith%23hash");

    await assert.rejects(
      () => updateProject("proj/1", { name: "A", description: "B", instructions: "C" }),
      /Failed to parse API response/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ModelSelector, ChatInput, and CodeBlock render expected Hydrogen controls and case-insensitive previews", () => {
  const selectorFallbackHtml = renderToStaticMarkup(
    React.createElement(ModelSelector, {
      model: "non-existent-model",
      onChange: () => {},
    })
  );
  assert.ok(
    selectorFallbackHtml.includes("Gemini 3.5 Flash"),
    "Unknown model should fall back to Gemini 3.5 Flash, not GPT-OSS 120B"
  );

  const chatInputHtml = renderToStaticMarkup(
    React.createElement(ChatInput, {
      onSend: () => {},
      model: "gemini-4-hydrogen",
      onModelChange: () => {},
      thinkingCap: "low",
      onThinkingCapChange: () => {},
    })
  );
  assert.ok(chatInputHtml.includes("Gemini 4 Hydrogen"));
  assert.ok(chatInputHtml.includes("Thinking cap") && chatInputHtml.includes("Low"));

  const codeBlockHtml = renderToStaticMarkup(
    React.createElement(
      CodeBlock,
      {
        className: "language-HTML",
      },
      "<div>Hi</div>"
    )
  );
  assert.ok(codeBlockHtml.includes("Preview"), "Uppercase language-HTML should enable Preview tab");
});
