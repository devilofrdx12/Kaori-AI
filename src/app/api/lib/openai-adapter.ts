import { KaoriMessage, KaoriTool } from "./core-types";
import { logger } from "./logger";

function extractStreamErrorMessage(parsed: unknown): string | null {
  const events = Array.isArray(parsed) ? parsed : [parsed];
  for (const event of events) {
    if (event && typeof event === "object" && "error" in event && (event as any).error) {
      const err = (event as any).error;
      if (typeof err === "string") return err;
      if (typeof err === "object" && typeof err.message === "string") return err.message;
      return "Unknown provider stream error";
    }
  }
  return null;
}

async function verifyStreamStart(response: Response): Promise<ReadableStream<Uint8Array>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Provider returned an empty response body");

  const chunks: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let buffer = "";

  const checkLineForStreamStart = (line: string): boolean => {
    if (!line.startsWith("data:")) return false;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return false;
    const parsed = JSON.parse(data);
    const errMsg = extractStreamErrorMessage(parsed);
    if (errMsg) {
      throw new Error(`Provider stream error: ${errMsg}`);
    }
    return true;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    chunks.push(value);
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      try {
        if (!checkLineForStreamStart(line)) continue;
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        await reader.cancel().catch(() => {});
        throw error;
      }

      return new ReadableStream({
        async start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) break;
              controller.enqueue(next.value);
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
      });
    }
  }

  buffer += decoder.decode();
  const trailing = buffer.trim();
  if (trailing) {
    try {
      for (const line of buffer.split("\n")) {
        checkLineForStreamStart(line);
      }
      if (trailing.startsWith("[") || trailing.startsWith("{")) {
        const errMsg = extractStreamErrorMessage(JSON.parse(trailing));
        if (errMsg) {
          throw new Error(`Provider stream error: ${errMsg}`);
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }

  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function withIdleTimeout(
  stream: ReadableStream<Uint8Array>,
  timeoutMs = 120_000
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const armTimeout = () => {
        if (timeout) clearTimeout(timeout);
        timeout = setTimeout(() => {
          timedOut = true;
          void reader.cancel("Provider stream idle timeout").catch(() => {});
          controller.error(new Error("The AI provider stopped responding. Please retry."));
        }, timeoutMs);
      };

      try {
        armTimeout();
        while (true) {
          const next = await reader.read();
          if (timedOut) return;
          if (next.done) break;
          armTimeout();
          controller.enqueue(next.value);
        }
        if (timeout) clearTimeout(timeout);
        controller.close();
      } catch (error) {
        if (timeout) clearTimeout(timeout);
        if (timedOut) return;
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

export type ConvertMessagesOptions = {
  omitImageDetail?: boolean;
};

// Convert Kaori messages to OpenAI format
export function convertMessages(
  messages: KaoriMessage[],
  options?: ConvertMessagesOptions
) {
  const openAiMessages: any[] = [];
  const omitImageDetail = Boolean(options?.omitImageDetail);
  
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      openAiMessages.push({ role: msg.role, content: msg.content });
    } else {
      const toolCalls: any[] = [];
      const contentArray: any[] = [];
      let hasImage = false;
      
      for (const block of msg.content) {
        if (block.type === "text") {
          contentArray.push({ type: "text", text: block.text });
        } else if (block.type === "image" && block.source) {
          hasImage = true;
          const imageUrl: { url: string; detail?: "low" | "high" | "auto" } = {
            url: `data:${block.source.media_type};base64,${block.source.data}`,
          };
          if (!omitImageDetail) {
            imageUrl.detail = block.source.detail === "fast"
              ? "low"
              : block.source.detail === "high"
              ? "high"
              : "auto";
          }
          contentArray.push({
            type: "image_url",
            image_url: imageUrl,
          });
        } else if (block.type === "tool_use") {
          const tc: any = {
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input)
            }
          };
          if (block.extra_content) {
            tc.extra_content = block.extra_content;
          }
          toolCalls.push(tc);
        } else if (block.type === "tool_result") {
          openAiMessages.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: block.content
          });
        }
      }
      
      if (contentArray.length > 0 || toolCalls.length > 0) {
        const m: any = { role: msg.role };

        if (contentArray.length > 0) {
          if (hasImage) {
            m.content = contentArray;
          } else {
            m.content = contentArray.map(c => c.text).join("\n").trim();
          }
        }

        if (toolCalls.length > 0) {
          m.tool_calls = toolCalls;
          m.content = m.content || null;
        }
        openAiMessages.push(m);
      }
    }
  }
  return openAiMessages;
}

export async function streamOpenAiCompatible({
  apiUrl,
  apiKey,
  model,
  messages,
  system,
  tools,
  toolChoice,
  omitImageDetail,
  maxTokens = 4096,
  extraHeaders,
  extraBody,
  signal,
}: {
  apiUrl: string;
  apiKey: string;
  model: string;
  messages: KaoriMessage[];
  system?: string;
  tools?: KaoriTool[];
  toolChoice?: "auto" | "none";
  omitImageDetail?: boolean;
  maxTokens?: number;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
} = {} as any): Promise<Response> {
  let isGoogleApiUrl = false;
  if (typeof apiUrl === "string") {
    try {
      const parsedUrl = new URL(apiUrl);
      isGoogleApiUrl =
        parsedUrl.protocol === "https:" &&
        parsedUrl.hostname === "generativelanguage.googleapis.com";
    } catch {
      isGoogleApiUrl = false;
    }
  }
  const shouldOmitImageDetail = omitImageDetail ?? isGoogleApiUrl;
  const openAiMessages = convertMessages(messages, {
    omitImageDetail: shouldOmitImageDetail,
  });

  if (system) {
    openAiMessages.unshift({ role: "system", content: system });
  }

  const openAiTools = tools?.map(t => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema
    }
  }));

  const body: Record<string, unknown> = {
    model,
    messages: openAiMessages,
    stream: true,
    ...(extraBody || {}),
  };
  if (model.startsWith("gpt-5")) body.max_completion_tokens = maxTokens;
  else body.max_tokens = maxTokens;

  if (openAiTools && openAiTools.length > 0) {
    body.tools = openAiTools;
    body.tool_choice = toolChoice ?? "auto";
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`,
    ...(extraHeaders || {}),
  };

  // Apply a startup deadline for connecting and receiving response headers without
  // cutting off valid long-running streams; still forward client cancellation.
  const startupController = new AbortController();
  const startupTimer = setTimeout(
    () => startupController.abort(new DOMException("Provider connection timed out", "TimeoutError")),
    45_000
  );
  const onClientAbort = () => startupController.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      startupController.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onClientAbort, { once: true });
    }
  }

  let resp: Response;
  try {
    resp = await fetch(apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: startupController.signal,
    });
  } catch (err) {
    signal?.removeEventListener("abort", onClientAbort);
    throw err;
  } finally {
    clearTimeout(startupTimer);
  }

  if (!resp.ok) {
    signal?.removeEventListener("abort", onClientAbort);
    const errBody = await resp.text();
    let userMsg = `API error (${resp.status})`;
    
    if (resp.status === 429) {
      const retryAfter = resp.headers.get("retry-after");
      let extractedSeconds: number | null = null;
      
      if (retryAfter && !isNaN(parseInt(retryAfter, 10))) {
        extractedSeconds = parseInt(retryAfter, 10);
      }
      
      let apiMsg = "";
      try {
        const errJson = JSON.parse(errBody);
        apiMsg = (Array.isArray(errJson) ? errJson[0]?.error?.message : errJson.error?.message) || "";
      } catch {}

      // Fallback to searching the raw body if parsing failed or didn't find the message
      const textToSearch = apiMsg || errBody;
      const retryMatch = textToSearch.match(/try again in ([0-9.]+)s/i) || textToSearch.match(/retry in ([0-9.]+)s/i);
      
      if (retryMatch) {
        extractedSeconds = parseFloat(retryMatch[1]);
      }

      if (extractedSeconds !== null) {
        if (extractedSeconds < 60) {
          userMsg = `Model quota ended. Please try again after ${Math.ceil(extractedSeconds)} seconds.`;
        } else {
          const minutes = Math.ceil(extractedSeconds / 60);
          userMsg = `Model quota ended. Please try again after ${minutes} minute${minutes > 1 ? 's' : ''}.`;
        }
      } else {
        // If we can't find a specific time, at least show the helpful part of the API message
        userMsg = `Model quota ended. ${apiMsg ? apiMsg : "Please try again later."}`;
      }
    } else if (resp.status === 413) {
      logger.warn({ status: resp.status, body: errBody.slice(0, 300) }, "[openai-adapter] Provider rejected oversized request");
      userMsg = "This request is too large for the selected model. Start a new chat or send fewer/smaller attachments, then try again.";
    } else {
      // Log raw body server-side for debugging, but never expose to users.
      // Raw error bodies can contain internal API URLs, deployment IDs,
      // server stack traces, and token usage details.
      logger.error({ status: resp.status, body: errBody.slice(0, 500) }, "[openai-adapter] API error");
      userMsg = `API error (${resp.status}). Please try again or switch models.`;
    }
    
    throw new Error(userMsg);
  }

  const providerStream = await verifyStreamStart(resp);

  const transformStream = createOpenAiToAnthropicTransform();

  return new Response(withIdleTimeout(providerStream).pipeThrough(transformStream), {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-cache, max-age=0",
      "Connection": "keep-alive",
    }
  });
}

function mergeExtraContent(
  base?: Record<string, unknown>,
  incoming?: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!base && !incoming) return undefined;
  if (!base) return { ...incoming };
  if (!incoming) return { ...base };
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    const existing = merged[key];
    if (
      existing &&
      typeof existing === "object" &&
      !Array.isArray(existing) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      merged[key] = {
        ...(existing as Record<string, unknown>),
        ...(value as Record<string, unknown>),
      };
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function createThoughtStreamSplitter() {
  const OPEN_TAG = "<thought>";
  const CLOSE_TAG = "</thought>";
  let inThought = false;
  let buffer = "";

  const emitBeforePartialMarker = (marker: string, emit: (text: string) => void) => {
    const lowerBuffer = buffer.toLowerCase();
    let held = Math.min(buffer.length, marker.length - 1);
    while (held > 0 && !marker.startsWith(lowerBuffer.slice(-held))) held -= 1;
    const safeLength = buffer.length - held;
    if (safeLength > 0) emit(buffer.slice(0, safeLength));
    buffer = buffer.slice(safeLength);
  };

  return {
    push(chunk: string, onThought: (text: string) => void, onText: (text: string) => void) {
      buffer += chunk;
      while (buffer) {
        const lowerBuffer = buffer.toLowerCase();
        if (!inThought) {
          const openIdx = lowerBuffer.indexOf(OPEN_TAG);
          if (openIdx >= 0) {
            if (openIdx > 0) onText(buffer.slice(0, openIdx));
            buffer = buffer.slice(openIdx + OPEN_TAG.length);
            inThought = true;
            continue;
          }
          emitBeforePartialMarker(OPEN_TAG, onText);
          return;
        }

        const closeIdx = lowerBuffer.indexOf(CLOSE_TAG);
        if (closeIdx >= 0) {
          if (closeIdx > 0) onThought(buffer.slice(0, closeIdx));
          buffer = buffer.slice(closeIdx + CLOSE_TAG.length);
          inThought = false;
          continue;
        }
        emitBeforePartialMarker(CLOSE_TAG, onThought);
        return;
      }
    },
    flush(onThought: (text: string) => void, onText: (text: string) => void) {
      if (!buffer) return;
      if (inThought) onThought(buffer);
      else onText(buffer);
      buffer = "";
    },
  };
}

export function createOpenAiToAnthropicTransform(): TransformStream<Uint8Array, Uint8Array> {
  let buffer = "";
  let hasToolCalls = false;
  let lastToolCallIndex = 0;
  let pendingDeltaExtra: Record<string, unknown> | undefined;
  const toolCallsByIndex = new Map<number, {
    id?: string;
    name?: string;
    started: boolean;
    pendingArgs: string[];
    pendingExtra?: Record<string, unknown>;
  }>();
  const thoughtSplitter = createThoughtStreamSplitter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const emitThinking = (controller: TransformStreamDefaultController<Uint8Array>, text: string) => {
    if (!text) return;
    controller.enqueue(encoder.encode(`data: ${JSON.stringify({
      type: "thinking_delta",
      text
    })}\n\n`));
  };

  const emitText = (controller: TransformStreamDefaultController<Uint8Array>, text: string) => {
    if (!text) return;
    controller.enqueue(encoder.encode(`data: ${JSON.stringify({
      type: "content_block_delta",
      delta: { type: "text_delta", text }
    })}\n\n`));
  };

  const processLine = (line: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === "[DONE]") {
      thoughtSplitter.flush(
        (text) => emitThinking(controller, text),
        (text) => emitText(controller, text)
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      return;
    }

    try {
      const parsed = JSON.parse(data);
      const events = Array.isArray(parsed) ? parsed : [parsed];
      for (const event of events) {
        if (!event || typeof event !== "object") continue;
        if (event.error) {
          controller.error(new Error("The AI provider stopped responding. Please retry."));
          return;
        }
        const delta = event.choices?.[0]?.delta;
        const finishReason = event.choices?.[0]?.finish_reason;

        const reasoningChunk = delta?.reasoning_content ?? delta?.reasoning;
        if (typeof reasoningChunk === "string" && reasoningChunk.length > 0) {
          emitThinking(controller, reasoningChunk);
        }

        if (typeof delta?.content === "string" && delta.content.length > 0) {
          thoughtSplitter.push(
            delta.content,
            (text) => emitThinking(controller, text),
            (text) => emitText(controller, text)
          );
        }

        if (delta?.tool_calls && delta.tool_calls.length > 0) {
          hasToolCalls = true;
          for (const tc of delta.tool_calls) {
            let tcIndex = typeof tc.index === "number" ? tc.index : lastToolCallIndex;
            if (typeof tc.index !== "number") {
              const existing = toolCallsByIndex.get(tcIndex);
              if (existing?.started && tc.id && existing.id && tc.id !== existing.id) {
                tcIndex = lastToolCallIndex + 1;
              }
            }
            lastToolCallIndex = tcIndex;

            let state = toolCallsByIndex.get(tcIndex);
            if (!state) {
              state = { started: false, pendingArgs: [] };
              toolCallsByIndex.set(tcIndex, state);
            }

            if (tc.id && !state.id) {
              state.id = tc.id;
            }
            if (tc.function?.name && !state.name) {
              state.name = tc.function.name;
            }

            const chunkExtra = tc.extra_content && typeof tc.extra_content === "object"
              ? (tc.extra_content as Record<string, unknown>)
              : undefined;

            if (!state.started) {
              if (chunkExtra) {
                state.pendingExtra = mergeExtraContent(state.pendingExtra, chunkExtra);
              }
              if (pendingDeltaExtra) {
                state.pendingExtra = mergeExtraContent(pendingDeltaExtra, state.pendingExtra);
                pendingDeltaExtra = undefined;
              }

              if (state.name) {
                state.started = true;
                const resolvedId = state.id || `call_${Date.now()}_${tcIndex}`;
                state.id = resolvedId;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: "content_block_start",
                  index: tcIndex,
                  content_block: {
                    type: "tool_use",
                    id: resolvedId,
                    name: state.name,
                    ...(state.pendingExtra ? { extra_content: state.pendingExtra } : {})
                  }
                })}\n\n`));
                state.pendingExtra = undefined;

                for (const argChunk of state.pendingArgs) {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                    type: "content_block_delta",
                    index: tcIndex,
                    delta: { type: "input_json_delta", partial_json: argChunk }
                  })}\n\n`));
                }
                state.pendingArgs = [];
              }
            } else if (chunkExtra) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                type: "content_block_extra",
                index: tcIndex,
                extra_content: chunkExtra
              })}\n\n`));
            }

            if (tc.function?.arguments) {
              if (state.started) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: "content_block_delta",
                  index: tcIndex,
                  delta: { type: "input_json_delta", partial_json: tc.function.arguments }
                })}\n\n`));
              } else {
                state.pendingArgs.push(tc.function.arguments);
              }
            }
          }
        }

        if (delta?.extra_content && typeof delta.extra_content === "object") {
          const deltaExtra = delta.extra_content as Record<string, unknown>;
          const targetState = toolCallsByIndex.get(lastToolCallIndex);
          if (targetState?.started) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              type: "content_block_extra",
              index: lastToolCallIndex,
              extra_content: deltaExtra
            })}\n\n`));
          } else if (targetState) {
            targetState.pendingExtra = mergeExtraContent(targetState.pendingExtra, deltaExtra);
          } else {
            const startedEntry = [...toolCallsByIndex.entries()].reverse().find(([, s]) => s.started);
            if (startedEntry) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                type: "content_block_extra",
                index: startedEntry[0],
                extra_content: deltaExtra
              })}\n\n`));
            } else {
              pendingDeltaExtra = mergeExtraContent(pendingDeltaExtra, deltaExtra);
            }
          }
        }

        if (finishReason) {
          thoughtSplitter.flush(
            (text) => emitThinking(controller, text),
            (text) => emitText(controller, text)
          );

          for (const [tcIndex, state] of toolCallsByIndex.entries()) {
            if (!state.started && state.pendingArgs.length > 0) {
              state.started = true;
              const resolvedId = state.id || `call_${Date.now()}_${tcIndex}`;
              state.id = resolvedId;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                type: "content_block_start",
                index: tcIndex,
                content_block: {
                  type: "tool_use",
                  id: resolvedId,
                  name: state.name || "unknown",
                  ...(state.pendingExtra ? { extra_content: state.pendingExtra } : {})
                }
              })}\n\n`));
              state.pendingExtra = undefined;
              for (const argChunk of state.pendingArgs) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: "content_block_delta",
                  index: tcIndex,
                  delta: { type: "input_json_delta", partial_json: argChunk }
                })}\n\n`));
              }
              state.pendingArgs = [];
            }
          }

          if (pendingDeltaExtra) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              type: "content_block_extra",
              index: lastToolCallIndex,
              extra_content: pendingDeltaExtra
            })}\n\n`));
            pendingDeltaExtra = undefined;
          }

          const stopReason = (finishReason === "tool_calls" || (finishReason === "stop" && hasToolCalls))
            ? "tool_use"
            : finishReason === "stop"
            ? "end_turn"
            : finishReason;

          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            type: "content_block_stop"
          })}\n\n`));

          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: stopReason }
          })}\n\n`));
        }
      }
    } catch {}
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        processLine(line, controller);
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split("\n")) {
          processLine(line, controller);
        }
      }
      thoughtSplitter.flush(
        (text) => emitThinking(controller, text),
        (text) => emitText(controller, text)
      );
      buffer = "";
    },
  });
}
