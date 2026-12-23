import { v4 as uuid } from "uuid";
import { computePartialSpendSettlement } from "../chat-helpers";
import type { KaoriContentBlock, KaoriMessage } from "../core-types";
import { encryptContent } from "../crypto";
import { getDb, insertMessage } from "../db";
import { logger } from "../logger";
import {
  DAILY_LIMIT,
  DAILY_PRO_LIMIT,
  estimateChatCostUsd,
  recordSpend,
  refundChatSpend,
} from "../spend-guard";
import type { ChatFeatureMode } from "./types";

export function buildAssistantPayload(content: string, thinking?: string): string {
  return thinking
    ? JSON.stringify([{ type: "thinking", text: thinking }, { type: "text", text: content }])
    : content;
}

export async function persistAssistantMessageWithRetry({
  chatId,
  content,
  thinking,
  userId,
}: {
  chatId: string;
  content: string;
  thinking?: string;
  userId: string;
}): Promise<void> {
  const payload = buildAssistantPayload(content, thinking);
  const message = {
    id: uuid(),
    conversation_id: chatId,
    role: "assistant" as const,
    content: encryptContent(payload),
  };

  try {
    await insertMessage(message);
  } catch (firstError) {
    logger.warn(
      { error: firstError, userId },
      "Final assistant save failed; retrying with a fresh database cursor"
    );
    try {
      await insertMessage(message);
    } catch (retryError) {
      // If the first request committed but its response was lost, retrying the
      // same ID reports a duplicate even though persistence succeeded.
      if (/unique|constraint|primary key/i.test(String(retryError))) return;
      throw retryError;
    }
  }
}

export async function persistToolAssistantTurn({
  chatId,
  assistantContent,
  roundThinking,
}: {
  chatId: string;
  assistantContent: KaoriContentBlock[];
  roundThinking: string;
}): Promise<void> {
  const trimmedThinking = roundThinking.trim();
  const dbAssistantContent = trimmedThinking
    ? [{ type: "thinking" as const, text: trimmedThinking }, ...assistantContent]
    : assistantContent;
  await insertMessage({
    id: uuid(),
    conversation_id: chatId,
    role: "assistant",
    content: encryptContent(JSON.stringify(dbAssistantContent)),
  });
}

export async function persistToolResultsTurn({
  chatId,
  toolResults,
  primaryToolUseId,
}: {
  chatId: string;
  toolResults: KaoriContentBlock[];
  primaryToolUseId?: string;
}): Promise<void> {
  await insertMessage({
    id: uuid(),
    conversation_id: chatId,
    role: "user",
    content: encryptContent(JSON.stringify(toolResults)),
    tool_use_id: primaryToolUseId || "tool_result",
  });
}

export async function finalizeChatSpend({
  userId,
  isPro,
  chatId,
  featureMode,
  activeModel,
  requestReserveUsd,
  councilEstimatedCostUsd,
  fullAssistantContent,
  roundThinking,
  totalOutputChars,
  totalThinkingChars,
  systemPromptLength,
  currentMessages,
  toolRounds,
  providerCallCount,
  toolCount,
}: {
  userId: string;
  isPro: boolean;
  chatId: string;
  featureMode: ChatFeatureMode;
  activeModel: string;
  requestReserveUsd: number;
  councilEstimatedCostUsd: number;
  fullAssistantContent: string;
  roundThinking: string;
  totalOutputChars: number;
  totalThinkingChars: number;
  systemPromptLength: number;
  currentMessages: KaoriMessage[];
  toolRounds: number;
  providerCallCount: number;
  toolCount: number;
}): Promise<void> {
  try {
    const db = await getDb();
    const limit = isPro ? DAILY_PRO_LIMIT : DAILY_LIMIT;
    const refundUsd = Number.isFinite(requestReserveUsd) && requestReserveUsd > 0
      ? Math.min(requestReserveUsd, limit)
      : 0;
    const estimatedCost = featureMode === "council"
      ? councilEstimatedCostUsd + estimateChatCostUsd(
          activeModel,
          fullAssistantContent.length + roundThinking.length
        )
      : estimateChatCostUsd(activeModel, totalOutputChars + totalThinkingChars);

    // Refund reserve, record actual estimated cost, and insert usage telemetry in ONE round trip.
    const statements: Array<{ sql: string; args: (string | number | null)[] }> = [];
    if (refundUsd > 0) {
      statements.push({
        sql: `UPDATE users
              SET daily_spend_usd = MAX(0, daily_spend_usd - ?)
              WHERE id = ?`,
        args: [refundUsd, userId],
      });
    }
    if (Number.isFinite(estimatedCost) && estimatedCost > 0) {
      statements.push({
        sql: "UPDATE users SET daily_spend_usd = daily_spend_usd + ? WHERE id = ?",
        args: [estimatedCost, userId],
      });
    }
    statements.push({
      sql: `INSERT INTO usage_events (
        id, user_id, conversation_id, kind, provider, model, input_chars,
        output_chars, reasoning_chars, tool_rounds, provider_calls,
        estimated_cost_usd, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        uuid(),
        userId,
        chatId,
        "chat",
        activeModel.startsWith("gemini-")
          ? "google"
          : activeModel.startsWith("nvidia/") || activeModel.startsWith("deepseek")
            ? "nvidia"
            : "groq",
        activeModel,
        systemPromptLength + JSON.stringify(currentMessages).length,
        totalOutputChars,
        totalThinkingChars,
        toolRounds,
        providerCallCount,
        estimatedCost,
        JSON.stringify({ featureMode, toolCount, estimated: true }),
      ],
    });
    await db.batch(statements, "write");
  } catch (spendErr) {
    logger.warn(
      { error: spendErr, userId },
      "Failed to finalize spend tracking; reserve remains as conservative estimate"
    );
  }
}

export async function settleChatSpendOnError({
  userId,
  isPro,
  featureMode,
  model,
  requestReserveUsd,
  councilEstimatedCostUsd,
  completedRoundsCostUsd,
  fullAssistantContent,
  roundThinking,
  totalOutputChars,
  totalThinkingChars,
  toolRounds,
}: {
  userId: string;
  isPro: boolean;
  featureMode: ChatFeatureMode;
  model: string;
  requestReserveUsd: number;
  councilEstimatedCostUsd: number;
  completedRoundsCostUsd: number;
  fullAssistantContent: string;
  roundThinking: string;
  totalOutputChars: number;
  totalThinkingChars: number;
  toolRounds: number;
}): Promise<void> {
  try {
    const currentRoundCost = estimateChatCostUsd(
      model,
      fullAssistantContent.length + roundThinking.length
    );
    const incurredCostUsd = featureMode === "council"
      ? councilEstimatedCostUsd + (
          fullAssistantContent.length + roundThinking.length > 0 ? currentRoundCost : 0
        )
      : completedRoundsCostUsd + (
          fullAssistantContent.length + roundThinking.length > 0 ? currentRoundCost : 0
        );
    const hasCompletedUpstreamWork =
      toolRounds > 0 ||
      councilEstimatedCostUsd > 0 ||
      completedRoundsCostUsd > 0 ||
      totalOutputChars > 0 ||
      totalThinkingChars > 0 ||
      fullAssistantContent.length > 0 ||
      roundThinking.length > 0;
    const settlement = computePartialSpendSettlement({
      requestReserveUsd,
      incurredCostUsd,
      hasCompletedUpstreamWork,
    });
    if (settlement.refundUsd > 0) {
      await refundChatSpend(userId, isPro, settlement.refundUsd);
    }
    if (settlement.additionalRecordUsd > 0) {
      await recordSpend(userId, settlement.additionalRecordUsd);
    }
  } catch (refundErr) {
    logger.warn({ refundErr, userId }, "Failed to settle spend reserve on stream error");
  }
}

export async function persistPartialAssistantMessage({
  chatId,
  content,
  thinking,
  userId,
}: {
  chatId: string;
  content: string;
  thinking: string;
  userId: string;
}): Promise<void> {
  if (!content.trim()) return;
  try {
    const payload = buildAssistantPayload(content, thinking.trim() || undefined);
    await insertMessage({
      id: uuid(),
      conversation_id: chatId,
      role: "assistant",
      content: encryptContent(payload),
    });
  } catch (dbErr) {
    logger.error({ dbErr, userId }, "Failed to save partial message on stream error");
  }
}
