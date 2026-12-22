import { randomUUID } from "node:crypto";
import { run } from "../client";

export async function recordUsageEvent(event: {
  userId: string;
  conversationId?: string | null;
  kind: "chat" | "tts";
  provider: string;
  model: string;
  inputChars?: number;
  outputChars?: number;
  reasoningChars?: number;
  toolRounds?: number;
  providerCalls?: number;
  estimatedCostUsd?: number;
  metadata?: Record<string, unknown>;
}) {
  await run(
    `INSERT INTO usage_events (
      id, user_id, conversation_id, kind, provider, model, input_chars,
      output_chars, reasoning_chars, tool_rounds, provider_calls,
      estimated_cost_usd, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      event.userId,
      event.conversationId || null,
      event.kind,
      event.provider,
      event.model,
      event.inputChars || 0,
      event.outputChars || 0,
      event.reasoningChars || 0,
      event.toolRounds || 0,
      event.providerCalls || 1,
      event.estimatedCostUsd || 0,
      JSON.stringify(event.metadata || {}),
    ]
  );
}
