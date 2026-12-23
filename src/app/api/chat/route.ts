import { after, NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../lib/auth-utils";
import {
  findConversation,
  deleteMessagesFrom,
  getDb,
  insertMessage,
} from "../lib/db";
import {
  KaoriContentBlock,
  KaoriMessage,
} from "../lib/core-types";
import { handleApiError } from "../lib/http";
import { encryptContent } from "../lib/crypto";
import { checkChatRateLimit, checkHeavyChatRateLimit } from "../lib/rate-limit";
import {
  CHAT_REQUEST_RESERVE_USD,
  reserveChatSpend,
  estimateChatCostUsd,
} from "../lib/spend-guard";
import { getTrustedAppOrigin } from "../lib/app-origin";
import {
  logQuartzwallEvent,
  scanText,
} from "../lib/quartzwall";
import { logger } from "../lib/logger";
import { readJsonBodyWithLimit, RequestBodyError } from "../lib/request-body";
import { v4 as uuid } from "uuid";
import {
  handleExplicitMemoryCommand,
  suggestMemoriesFromMessage,
} from "../lib/memory/service";
import {
  formatAffinityUnavailableError,
  selectToolsForRequest,
} from "../lib/chat-helpers";
import {
  MAX_CHAT_REQUEST_BYTES,
  type ToolUseBlock,
} from "../lib/chat/types";
import { parseAndValidateChatRequest } from "../lib/chat/request-validator";
import { buildChatContext } from "../lib/chat/context-builder";
import {
  consumeProviderStream,
  openProviderStream,
} from "../lib/chat/provider-stream";
import { prepareModelCouncil } from "../lib/chat/council";
import {
  buildQuartzwallBlockReply,
  createTextStreamResponse,
  encodeSseEvent,
} from "../lib/chat/sse";
import { executeAuthorizedToolBatch } from "../lib/chat/tool-executor";
import {
  finalizeChatSpend,
  persistAssistantMessageWithRetry,
  persistPartialAssistantMessage,
  persistToolAssistantTurn,
  persistToolResultsTurn,
  settleChatSpendOnError,
} from "../lib/chat/persistence";

// Hosted reasoning models can have a long cold start before streaming begins.
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  let userId: string | undefined;
  try {
    requireAjax(req);

    const user = await getSessionUser();
    if (!user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    userId = user.id;

    let requestBody: Record<string, unknown>;
    try {
      requestBody = await readJsonBodyWithLimit(req, MAX_CHAT_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
    const trustedAppOrigin = getTrustedAppOrigin(req);
    const parsedRequest = parseAndValidateChatRequest(requestBody);
    if (!parsedRequest.ok) {
      return parsedRequest.response;
    }
    const {
      chatId,
      validatedMessage,
      validatedFiles,
      validatedModel,
      featureMode,
      hasImages,
      studyMode,
      clientMessageId,
      editMessageId,
      requestedThinkingCap,
      lastPdfBase64: initialLastPdfBase64,
    } = parsedRequest.data;

    // ── Prompt injection check ──
    const inputScan = scanText(validatedMessage, "user_input");
    if (inputScan.verdict !== "SAFE") {
      await logQuartzwallEvent({
        userId: user.id,
        type: "INPUT_SCAN",
        verdict: inputScan.verdict,
        risk: inputScan.risk,
        reason: inputScan.reason,
        signals: inputScan.signals,
        metadata: { context: "user_input", attackType: inputScan.attackType },
      });
    }

    if (inputScan.verdict === "BLOCKED") {
      logger.warn({ userId: user.id, risk: inputScan.risk }, "QUARTZWALL blocked prompt injection attempt");
      return createTextStreamResponse(buildQuartzwallBlockReply(inputScan));
    }

    // ── Rate limiting + ownership check in parallel (still returns 429 before 404, zero writes before both pass) ──
    const isHeavyMode = featureMode === "council" || featureMode === "deep";
    const [rateCheck, heavyRateCheck, conv] = await Promise.all([
      checkChatRateLimit(user.id, user.is_pro),
      isHeavyMode ? checkHeavyChatRateLimit(user.id, user.is_pro) : Promise.resolve(null),
      findConversation(chatId, user.id),
    ]);
    if (!rateCheck.allowed) {
      return new Response(
        JSON.stringify({
          error: `Rate limit reached. Try again in ${rateCheck.retryAfterSec}s.`,
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    }

    if (heavyRateCheck && !heavyRateCheck.allowed) {
      return new Response(
        JSON.stringify({
          error: `Heavy feature limit reached. Try again in ${heavyRateCheck.retryAfterSec}s.`,
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    }

    if (!conv || conv.user_id !== user.id) {
      return new Response(JSON.stringify({ error: "Chat not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    // ── Save user message + attachments + touch conversation atomically in ONE round trip ──
    const userMsgId = editMessageId || clientMessageId || uuid();
    if (editMessageId || clientMessageId) {
      await deleteMessagesFrom(chatId, user.id, userMsgId);
    }
    const writeStatements: Array<{ sql: string; args: (string | number | null)[] }> = [
      {
        sql: `INSERT INTO messages (id, conversation_id, role, content, status, tool_use_id)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [userMsgId, chatId, "user", encryptContent(validatedMessage), "complete", null],
      },
    ];
    for (const file of validatedFiles) {
      if (!file.type.startsWith("image/") && file.type !== "application/pdf") continue;
      const rawData = file.data.includes(",") ? file.data.split(",")[1] : file.data;
      const base64Data = rawData.replace(/\s/g, "");
      writeStatements.push({
        sql: `INSERT INTO message_attachments
                (id, user_id, conversation_id, message_id, filename, mime_type, detail, encrypted_data, byte_size)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          uuid(),
          user.id,
          chatId,
          userMsgId,
          file.name,
          file.type,
          file.detail,
          encryptContent(base64Data),
          Math.floor((base64Data.length * 3) / 4),
        ],
      });
    }
    writeStatements.push({
      sql: "UPDATE conversations SET updated_at = unixepoch() WHERE id = ? AND user_id = ?",
      args: [chatId, user.id],
    });
    const db = await getDb();
    await db.batch(writeStatements, "write");

    // Never intercept messages carrying attached files (images/PDFs) as text-only memory commands.
    const memoryCommandReply = validatedFiles.length === 0
      ? await handleExplicitMemoryCommand({
          userId: user.id,
          conversationId: chatId,
          projectId: conv.project_id,
          message: validatedMessage,
        })
      : null;
    if (memoryCommandReply) {
      await insertMessage({
        id: uuid(),
        conversation_id: chatId,
        role: "assistant",
        content: encryptContent(memoryCommandReply),
      });
      return createTextStreamResponse(memoryCommandReply);
    }

    // ── Build message history and dynamic system prompt ──
    const {
      anthropicMessages,
      systemPrompt,
      memories,
      resolvedModel,
      hasConversationPdf,
      hasConversationDocument,
      lastPdfBase64,
    } = await buildChatContext({
      userId: user.id,
      chatId,
      userMsgId,
      projectId: conv.project_id,
      validatedMessage,
      validatedFiles,
      validatedModel,
      featureMode,
      studyMode,
      hasImages,
      initialLastPdfBase64,
    });



    // ── Create streaming response ──
    let streamCompletedSuccessfully = false;
    let finalizePendingSpend: (() => Promise<void>) | null = null;
    let resolveStreamSettled: () => void = () => {};
    const streamSettled = new Promise<void>((resolve) => {
      resolveStreamSettled = resolve;
    });
    const runMemorySuggestion = () =>
      suggestMemoriesFromMessage({
        userId: user.id,
        conversationId: chatId,
        projectId: conv.project_id,
        message: validatedMessage,
      }).catch((error) => logger.warn({ error, userId: user.id }, "Memory suggestion failed"));
    let scheduledWithAfter = false;
    try {
      after(async () => {
        await streamSettled;
        if (!streamCompletedSuccessfully) return;
        await Promise.all([
          finalizePendingSpend ? finalizePendingSpend() : Promise.resolve(),
          runMemorySuggestion(),
        ]);
      });
      scheduledWithAfter = true;
    } catch {
      // Non-request contexts (e.g. direct unit test invocation) fall back below.
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        let spendReserved = false;
        const requestReserveUsd = featureMode === "council"
          ? CHAT_REQUEST_RESERVE_USD * 3
          : CHAT_REQUEST_RESERVE_USD;
        let fullAssistantContent = "";
        let roundThinking = "";
        let totalOutputChars = 0;
        let totalThinkingChars = 0;
        let completedRoundsCostUsd = 0;
        let councilEstimatedCostUsd = 0;
        let councilFallbackModel: string | null = null;
        let councilSynthesisModel: string | null = null;
        let activeModel = resolvedModel;
        let providerCallCount = 0;
        let toolRounds = 0;
        try {
          if (memories.length > 0) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              type: "memory_context",
              memories: memories.map((memory) => ({
                id: memory.id,
                reason: memory.reason,
                category: memory.category,
                scope: memory.scope,
              })),
            })}\n\n`));
          }
          const currentMessages = [...anthropicMessages];
          const requestTools = selectToolsForRequest({
            featureMode,
            message: validatedMessage,
            hasPdf: validatedFiles.some((file) => file.type === "application/pdf"),
            hasConversationPdf,
            hasConversationDocument,
          });
          let toolUseBlocks: ToolUseBlock[] = [];
          let shouldContinue = true;
          let forceAnswer = false;
          let councilPrepared = false;

          while (shouldContinue) {
            shouldContinue = false;

            activeModel = resolvedModel;
            let response;

            const attemptStream = async (model: string, streamMessages: KaoriMessage[] = currentMessages) => {
              if (!spendReserved) {
                await reserveChatSpend(user.id, Boolean(user.is_pro), requestReserveUsd);
                spendReserved = true;
              }
              providerCallCount += 1;
              return openProviderStream({
                model,
                messages: streamMessages,
                system: systemPrompt,
                requestTools,
                forceAnswer,
                featureMode,
                requestedThinkingCap,
                signal: req.signal,
              });
            };

            if (featureMode === "council" && !councilPrepared) {
              councilPrepared = true;
              forceAnswer = true;
              const council = await prepareModelCouncil({
                userId: user.id,
                resolvedModel,
                validatedMessage,
                currentMessages,
                reserveSpendOnce: async () => {
                  if (!spendReserved) {
                    await reserveChatSpend(user.id, Boolean(user.is_pro), requestReserveUsd);
                    spendReserved = true;
                  }
                },
                attemptStream,
                emitCouncilStatus: (payload) => {
                  controller.enqueue(encodeSseEvent(encoder, { type: "council_status", ...payload }));
                },
                onUsageDelta: (delta) => {
                  totalOutputChars += delta.outputCharsDelta;
                  totalThinkingChars += delta.thinkingCharsDelta;
                  councilEstimatedCostUsd += delta.estimatedCostUsdDelta;
                },
              });
              currentMessages.splice(0, currentMessages.length, ...council.councilMessages);
              councilSynthesisModel = council.synthesisModel;
              councilFallbackModel = council.fallbackModel;
            }

            try {
              const responseModel = featureMode === "council" && councilSynthesisModel
                ? councilSynthesisModel
                : resolvedModel;
              activeModel = responseModel;
              response = await attemptStream(responseModel);
            } catch (err: unknown) {
              const responseModel = featureMode === "council" && councilSynthesisModel
                ? councilSynthesisModel
                : resolvedModel;
              if (featureMode === "council" && councilFallbackModel && councilFallbackModel !== responseModel) {
                logger.warn(
                  { userId: user.id, requestedModel: responseModel, fallbackModel: councilFallbackModel },
                  "Council synthesis model unavailable; using a responding council model"
                );
                activeModel = councilFallbackModel;
                response = await attemptStream(councilFallbackModel);
              } else {
                const errMsg = err instanceof Error ? err.message : "";
                const affinityError = formatAffinityUnavailableError(responseModel, errMsg);
                if (affinityError) {
                  logger.warn(
                    { userId: user.id, model: responseModel },
                    "Selected AI model unavailable; preserving model affinity"
                  );
                  throw new Error(affinityError);
                }

                throw err;
              }
            }

            if (!response) {
              throw new Error("Stream failed to initialize");
            }
            const parsedToolCalls = await consumeProviderStream({
              response,
              forceAnswer,
              emitText: (text) => {
                if (!text) return;
                fullAssistantContent += text;
                controller.enqueue(encodeSseEvent(encoder, { type: "text", text }));
              },
              emitThinking: (text) => {
                if (!text) return;
                roundThinking += text;
                totalThinkingChars += text.length;
                controller.enqueue(encodeSseEvent(encoder, { type: "thinking_delta", text }));
              },
              emitToolUseStart: (tool) => {
                controller.enqueue(encodeSseEvent(encoder, { type: "tool_use_start", tool }));
              },
            });
            toolUseBlocks.push(...parsedToolCalls);

            // If model wants to use tools, execute them and continue
            if (!forceAnswer && toolUseBlocks.length > 0) {
              toolRounds += 1;
              const assistantContent: KaoriContentBlock[] = [];
              if (fullAssistantContent) {
                assistantContent.push({
                  type: "text",
                  text: fullAssistantContent,
                });
              }
              for (const tool of toolUseBlocks) {
                assistantContent.push({
                  type: "tool_use",
                  id: tool.id,
                  name: tool.name,
                  input: tool.input,
                  ...(tool.extra_content ? { extra_content: tool.extra_content } : {}),
                });
              }
              currentMessages.push({
                role: "assistant",
                content: assistantContent,
              });
              await persistToolAssistantTurn({
                chatId,
                assistantContent,
                roundThinking,
              });

              // Execute tools and add results
              const { toolResults } = await executeAuthorizedToolBatch({
                toolUseBlocks,
                userId: user.id,
                validatedMessage,
                lastPdfBase64,
                baseUrl: trustedAppOrigin,
                cookieHeader: req.headers.get("cookie") || undefined,
                activeModel,
                signal: req.signal,
                emitEvent: (payload) => controller.enqueue(encodeSseEvent(encoder, payload)),
                onUsageDelta: (delta) => {
                  totalOutputChars += delta.outputCharsDelta;
                  completedRoundsCostUsd += delta.costUsdDelta;
                },
              });

              currentMessages.push({ role: "user", content: toolResults });
              await persistToolResultsTurn({
                chatId,
                toolResults,
                primaryToolUseId: toolUseBlocks[0]?.id,
              });

              totalOutputChars += fullAssistantContent.length;
              completedRoundsCostUsd += estimateChatCostUsd(
                activeModel,
                fullAssistantContent.length + roundThinking.length
              );
              fullAssistantContent = "";
              roundThinking = "";
              toolUseBlocks = [];
              if (featureMode === "web" || toolRounds >= 2) forceAnswer = true;
              shouldContinue = true;
            }
          }

          // Save final assistant text response if non-empty
          if (fullAssistantContent.trim()) {
            try {
              await persistAssistantMessageWithRetry({
                chatId,
                content: fullAssistantContent,
                thinking: roundThinking.trim() || undefined,
                userId: user.id,
              });
            } catch (persistenceError) {
              // The model response has already been delivered successfully.
              // A storage outage must not be reported as an AI generation error.
              logger.error(
                { error: persistenceError, userId: user.id, chatId },
                "Completed response could not be persisted"
              );
            }
          }

          // ── Spend tracking: refund the flat reserve and record actual cost + usage in ONE batch ──
          if (spendReserved) {
            totalOutputChars += fullAssistantContent.length;
            finalizePendingSpend = () =>
              finalizeChatSpend({
                userId: user.id,
                isPro: Boolean(user.is_pro),
                chatId,
                featureMode,
                activeModel,
                requestReserveUsd,
                councilEstimatedCostUsd,
                fullAssistantContent,
                roundThinking,
                totalOutputChars,
                totalThinkingChars,
                systemPromptLength: systemPrompt.length,
                currentMessages,
                toolRounds,
                providerCallCount,
                toolCount: requestTools.length,
              });
          }

          // Flush `done` immediately on Next.js requests; `after()` runs spend finalization
          // and memory extraction concurrently once the response finishes.
          streamCompletedSuccessfully = true;
          resolveStreamSettled();
          if (!scheduledWithAfter) {
            if (finalizePendingSpend) {
              await finalizePendingSpend();
            }
            void runMemorySuggestion();
          }

          controller.enqueue(encodeSseEvent(encoder, { type: "done" }));
          controller.close();
        } catch (err: unknown) {
          resolveStreamSettled();
          if (spendReserved) {
            await settleChatSpendOnError({
              userId: user.id,
              isPro: Boolean(user.is_pro),
              featureMode,
              model: activeModel || validatedModel,
              requestReserveUsd,
              councilEstimatedCostUsd,
              completedRoundsCostUsd,
              fullAssistantContent,
              roundThinking,
              totalOutputChars,
              totalThinkingChars,
              toolRounds,
            });
          }

          await persistPartialAssistantMessage({
            chatId,
            content: fullAssistantContent,
            thinking: roundThinking,
            userId: user.id,
          });

          const errorMessage = err instanceof Error && err.message
            ? err.message
            : "An unexpected error occurred";
          logger.error({ err, userId: user.id }, "Stream error");
          try {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: "error",
                  error: errorMessage,
                })}\n\n`
              )
            );
            controller.close();
          } catch {
            // Controller might be already closed if the user aborted
          }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-cache, max-age=0",
        Connection: "keep-alive",
        "X-Content-Type-Options": "nosniff",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (err) {
    return handleApiError(err, {
      route: "POST /api/chat",
      userId,
      fallbackError: "Internal server error",
    });
  }
}
