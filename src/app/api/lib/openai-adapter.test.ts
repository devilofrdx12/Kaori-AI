import test from "node:test";
import assert from "node:assert/strict";
import {
  convertMessages,
  createOpenAiToAnthropicTransform,
  streamOpenAiCompatible,
} from "./openai-adapter";
import { streamGeminiChatCompletion } from "./gemini";
import { streamNvidiaChatCompletion } from "./nvidia";
import { streamGroqChatCompletion } from "./groq";
import { KaoriMessage, KaoriTool } from "./core-types";

test("convertMessages: converts simple text user message", () => {
  const messages: KaoriMessage[] = [
    { role: "user", content: "Hello world" }
  ];
  const result = convertMessages(messages);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], { role: "user", content: "Hello world" });
});

test("convertMessages: converts assistant tool_use without extra_content", () => {
  const messages: KaoriMessage[] = [
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call_123",
          name: "create_document",
          input: { filename: "report.pdf", format: "pdf", content: "test" }
        }
      ]
    }
  ];
  const result = convertMessages(messages);
  assert.equal(result.length, 1);
  assert.equal(result[0].role, "assistant");
  assert.equal(result[0].content, null);
  assert.equal(result[0].tool_calls.length, 1);
  assert.deepEqual(result[0].tool_calls[0], {
    id: "call_123",
    type: "function",
    function: {
      name: "create_document",
      arguments: JSON.stringify({ filename: "report.pdf", format: "pdf", content: "test" })
    }
  });
});

test("convertMessages: preserves extra_content on tool_use for Google Gemini", () => {
  const googleExtraContent = {
    google: {
      thought_signature: "sig_abc123xyz"
    }
  };
  const messages: KaoriMessage[] = [
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call_gemini_456",
          name: "create_document",
          input: { filename: "notes.pdf", format: "pdf", content: "Notes content" },
          extra_content: googleExtraContent
        }
      ]
    }
  ];
  const result = convertMessages(messages);
  assert.equal(result.length, 1);
  assert.equal(result[0].role, "assistant");
  assert.equal(result[0].content, null);
  assert.equal(result[0].tool_calls.length, 1);
  assert.deepEqual(result[0].tool_calls[0].extra_content, googleExtraContent);
  assert.equal(result[0].tool_calls[0].function.name, "create_document");
});

test("convertMessages: converts tool_result to tool role message with tool_call_id", () => {
  const messages: KaoriMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_gemini_456",
          content: JSON.stringify({ success: true, docId: "doc_999" })
        }
      ]
    }
  ];
  const result = convertMessages(messages);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    role: "tool",
    tool_call_id: "call_gemini_456",
    content: JSON.stringify({ success: true, docId: "doc_999" })
  });
});

test("convertMessages: converts multi-turn chat with text, tool_use, and tool_result", () => {
  const googleExtraContent = {
    google: {
      thought_signature: "sig_def456"
    }
  };
  const messages: KaoriMessage[] = [
    { role: "user", content: "Create a PDF of meeting minutes" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "I'll create that PDF for you right away." },
        {
          type: "tool_use",
          id: "call_minutes_789",
          name: "create_document",
          input: { filename: "meeting_minutes.pdf", format: "pdf", content: "# Meeting Minutes" },
          extra_content: googleExtraContent
        }
      ]
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_minutes_789",
          content: "Document created successfully! Download it here: [meeting_minutes.pdf](/api/download/doc-abc)"
        }
      ]
    }
  ];
  const result = convertMessages(messages);
  assert.equal(result.length, 3);
  assert.equal(result[0].role, "user");
  assert.equal(result[0].content, "Create a PDF of meeting minutes");

  assert.equal(result[1].role, "assistant");
  assert.equal(result[1].content, "I'll create that PDF for you right away.");
  assert.equal(result[1].tool_calls.length, 1);
  assert.deepEqual(result[1].tool_calls[0].extra_content, googleExtraContent);

  assert.equal(result[2].role, "tool");
  assert.equal(result[2].tool_call_id, "call_minutes_789");
});

test("createOpenAiToAnthropicTransform: preserves parallel tool calls by index and flushes trailing line", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const sseChunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_0", function: { name: "web_search", arguments: '{"que' } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: "call_1", function: { name: "web_fetch", arguments: '{"ur' } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"kaori"}' } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: 'l":"https://example.com"}' } }] } }] })}\n\n`,
    // Deliberately omit trailing newline on final event to test flush()
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
  ];

  const inputStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });

  const reader = inputStream.pipeThrough(createOpenAiToAnthropicTransform()).getReader();
  let combined = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    combined += decoder.decode(value, { stream: true });
  }

  const events = combined
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));

  const starts = events.filter((e) => e.type === "content_block_start");
  assert.equal(starts.length, 2);
  assert.equal(starts[0].index, 0);
  assert.equal(starts[0].content_block.name, "web_search");
  assert.equal(starts[1].index, 1);
  assert.equal(starts[1].content_block.name, "web_fetch");

  const args0 = events
    .filter((e) => e.type === "content_block_delta" && e.index === 0)
    .map((e) => e.delta.partial_json)
    .join("");
  const args1 = events
    .filter((e) => e.type === "content_block_delta" && e.index === 1)
    .map((e) => e.delta.partial_json)
    .join("");

  assert.deepEqual(JSON.parse(args0), { query: "kaori" });
  assert.deepEqual(JSON.parse(args1), { url: "https://example.com" });
  assert.ok(events.some((e) => e.type === "message_delta" && e.delta?.stop_reason === "tool_use"));
});

async function readTransformEvents(sseChunks: string[]) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const inputStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });

  const reader = inputStream.pipeThrough(createOpenAiToAnthropicTransform()).getReader();
  let combined = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    combined += decoder.decode(value, { stream: true });
  }
  combined += decoder.decode();

  return combined
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));
}

test("convertMessages: includes detail by default and omits image_url.detail when omitImageDetail is true", () => {
  const messages: KaoriMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "AAAA", detail: "high" },
        },
        { type: "text", text: "What is this?" },
      ],
    },
  ];

  const defaultConverted = convertMessages(messages);
  assert.equal(defaultConverted[0].content[0].image_url.detail, "high");
  assert.equal(defaultConverted[0].content[0].image_url.url, "data:image/png;base64,AAAA");

  const googleConverted = convertMessages(messages, { omitImageDetail: true });
  assert.equal("detail" in googleConverted[0].content[0].image_url, false);
  assert.equal(googleConverted[0].content[0].image_url.url, "data:image/png;base64,AAAA");
});

test("createOpenAiToAnthropicTransform: extracts split <thought> tags and reasoning_content into thinking_delta", async () => {
  const events = await readTransformEvents([
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Native reason. " } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "<tho" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "ught>Internal step</tho" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "ught>Final answer" }, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ]);

  const thinking = events
    .filter((e) => e.type === "thinking_delta")
    .map((e) => e.text)
    .join("");
  const answer = events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta.text)
    .join("");

  assert.equal(thinking, "Native reason. Internal step");
  assert.equal(answer, "Final answer");
});

test("createOpenAiToAnthropicTransform: preserves tc.id when function.name arrives later and forwards delta.extra_content", async () => {
  const events = await readTransformEvents([
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: "call_preserved_999", extra_content: { google: { thought_signature: "sig_part_1" } } }],
        },
      }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{ index: 0, function: { name: "web_search", arguments: '{"query":"test"}' } }],
        },
      }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          extra_content: { google: { thought_signature: "sig_part_2" } },
        },
        finish_reason: "tool_calls",
      }],
    })}\n\n`,
  ]);

  const start = events.find((e) => e.type === "content_block_start");
  assert.ok(start);
  assert.equal(start.content_block.id, "call_preserved_999");
  assert.equal(start.content_block.name, "web_search");
  assert.deepEqual(start.content_block.extra_content, {
    google: { thought_signature: "sig_part_1" },
  });

  const extra = events.find((e) => e.type === "content_block_extra");
  assert.ok(extra);
  assert.equal(extra.index, 0);
  assert.deepEqual(extra.extra_content, {
    google: { thought_signature: "sig_part_2" },
  });
});

test("createOpenAiToAnthropicTransform: errors cleanly on array-wrapped [{ error }] SSE payload", async () => {
  const encoder = new TextEncoder();
  const inputStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}\n\n`));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify([{ error: { message: "Stream aborted" } }])}\n\n`));
      controller.close();
    },
  });

  const reader = inputStream.pipeThrough(createOpenAiToAnthropicTransform()).getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await assert.rejects(() => reader.read(), /stopped responding/i);
});

test("streamOpenAiCompatible: rejects array-wrapped [{ error }] on stream start", async () => {
  const origFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  try {
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify([{ error: { message: "Invalid image_url detail" } }])}\n\n`)
            );
            controller.close();
          },
        }),
        { status: 200 }
      );

    await assert.rejects(
      () =>
        streamOpenAiCompatible({
          apiUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
          apiKey: "test-key",
          model: "gemini-4-hydrogen",
          messages: [{ role: "user", content: "Hi" }],
        }),
      /Provider stream error: Invalid image_url detail/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("streamOpenAiCompatible: auto-omits image_url.detail on Google endpoint, keeps on non-Google, and passes toolChoice", async () => {
  const origFetch = globalThis.fetch;
  const capturedBodies: Array<{ url: string; body: any }> = [];
  const encoder = new TextEncoder();
  const sampleTools: KaoriTool[] = [
    {
      name: "web_search",
      description: "Search",
      input_schema: { type: "object", properties: { query: { type: "string" } } },
    },
  ];
  const messages: KaoriMessage[] = [
    {
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA", detail: "high" } },
        { type: "text", text: "Describe" },
      ],
    },
  ];

  try {
    globalThis.fetch = async (url, init) => {
      capturedBodies.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`));
            controller.close();
          },
        }),
        { status: 200 }
      );
    };

    await streamOpenAiCompatible({
      apiUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      apiKey: "k",
      model: "gemini-4-hydrogen",
      messages,
      tools: sampleTools,
      toolChoice: "none",
    });

    await streamOpenAiCompatible({
      apiUrl: "https://integrate.api.nvidia.com/v1/chat/completions",
      apiKey: "k",
      model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      messages,
      tools: sampleTools,
    });

    assert.equal("detail" in capturedBodies[0].body.messages[0].content[0].image_url, false);
    assert.equal(capturedBodies[0].body.tool_choice, "none");

    assert.equal(capturedBodies[1].body.messages[0].content[0].image_url.detail, "high");
    assert.equal(capturedBodies[1].body.tool_choice, "auto");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("streamGeminiChatCompletion: clamps minimal->low, passes toolChoice, and preserves model affinity on 503", async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GOOGLE_GENERATIVE_AI_KEY;
  const encoder = new TextEncoder();
  const requests: any[] = [];
  const sampleTools: KaoriTool[] = [
    { name: "web_search", description: "Search", input_schema: { type: "object" } },
  ];

  try {
    process.env.GOOGLE_GENERATIVE_AI_KEY = "test-google-key";
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (requests.length === 1) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`));
              controller.close();
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error: { message: "Overloaded" } }), { status: 503 });
    };

    await streamGeminiChatCompletion({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "Hi" }],
      tools: sampleTools,
      toolChoice: "none",
      thinkingCap: "minimal",
    });

    assert.equal(requests[0].model, "gemini-4-hydrogen");
    assert.equal(requests[0].reasoning_effort, "low");
    assert.equal(requests[0].tool_choice, "none");

    await assert.rejects(
      () =>
        streamGeminiChatCompletion({
          model: "gemini-4-hydrogen",
          messages: [{ role: "user", content: "Hi" }],
          thinkingCap: "high",
        }),
      /gemini-4-hydrogen.*unavailable|503/i
    );
    // Must not silently fall back to gemini-flash-lite-latest (only 1 fetch attempt for the 503 call)
    assert.equal(requests.length, 2);
    assert.equal(requests[1].model, "gemini-4-hydrogen");
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GOOGLE_GENERATIVE_AI_KEY;
    else process.env.GOOGLE_GENERATIVE_AI_KEY = origKey;
  }
});

test("streamNvidiaChatCompletion: sends thinking kwargs for all supportsThinking models and forwards toolChoice", async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.NVIDIA_API_KEY;
  const encoder = new TextEncoder();
  const requests: any[] = [];
  const sampleTools: KaoriTool[] = [
    { name: "web_search", description: "Search", input_schema: { type: "object" } },
  ];

  try {
    process.env.NVIDIA_API_KEY = "test-nvidia-key";
    globalThis.fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`));
            controller.close();
          },
        }),
        { status: 200 }
      );
    };

    for (const model of [
      "nvidia/nemotron-3-ultra-550b-a55b",
      "nvidia/llama-3.1-nemotron-70b-instruct",
      "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    ]) {
      await streamNvidiaChatCompletion({
        model,
        messages: [{ role: "user", content: "Reason" }],
        tools: sampleTools,
        toolChoice: "none",
      });
    }

    await streamNvidiaChatCompletion({
      model: "deepseek-ai/deepseek-v4-flash-0731",
      messages: [{ role: "user", content: "Reason" }],
      tools: sampleTools,
    });

    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(requests[i].chat_template_kwargs, { enable_thinking: true });
      assert.equal(requests[i].reasoning_budget, 16384);
      assert.ok(requests[i].max_tokens >= 16384);
      assert.equal(requests[i].tool_choice, "none");
    }

    assert.equal(requests[3].reasoning_effort, "high");
    assert.equal(requests[3].tool_choice, "auto");
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = origKey;
  }
});

test("streamGroqChatCompletion: forwards toolChoice and signal", async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GROQ_API_KEY;
  const encoder = new TextEncoder();
  const controller = new AbortController();
  let capturedBody: any;
  let capturedSignal: AbortSignal | undefined;

  try {
    process.env.GROQ_API_KEY = "test-groq-key";
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      capturedSignal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`));
            c.close();
          },
        }),
        { status: 200 }
      );
    };

    await streamGroqChatCompletion({
      model: "openai/gpt-oss-120b",
      messages: [{ role: "user", content: "Hi" }],
      tools: [{ name: "web_search", description: "Search", input_schema: { type: "object" } }],
      toolChoice: "none",
      signal: controller.signal,
    });

    assert.equal(capturedBody.tool_choice, "none");
    assert.ok(capturedSignal, "Expected AbortSignal to be forwarded to fetch");
    assert.equal(capturedSignal.aborted, false);
    controller.abort();
    assert.equal(capturedSignal.aborted, true);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origKey;
  }
});
