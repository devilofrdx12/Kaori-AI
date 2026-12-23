import type { KaoriMessage } from "../core-types";
import { logger } from "../logger";
import { estimateChatCostUsd } from "../spend-guard";
import { readProviderStreamResult } from "./provider-stream";

type CouncilRole = "prompt-refiner" | "answer-model";

type CouncilParticipant = {
  model: string;
  label: string;
  role: CouncilRole;
};

export interface ModelCouncilUsageDelta {
  outputCharsDelta: number;
  thinkingCharsDelta: number;
  estimatedCostUsdDelta: number;
}

export interface ModelCouncilResult {
  councilMessages: KaoriMessage[];
  synthesisModel: string;
  fallbackModel: string;
  outputCharsDelta: number;
  thinkingCharsDelta: number;
  estimatedCostUsdDelta: number;
}

export async function prepareModelCouncil({
  userId,
  resolvedModel,
  validatedMessage,
  currentMessages,
  reserveSpendOnce,
  attemptStream,
  emitCouncilStatus,
  onUsageDelta,
}: {
  userId: string;
  resolvedModel: string;
  validatedMessage: string;
  currentMessages: KaoriMessage[];
  reserveSpendOnce: () => Promise<void>;
  attemptStream: (model: string, streamMessages?: KaoriMessage[]) => Promise<Response>;
  emitCouncilStatus: (payload: Record<string, unknown>) => void;
  onUsageDelta?: (delta: ModelCouncilUsageDelta) => void;
}): Promise<ModelCouncilResult> {
  const promptRefiner: CouncilParticipant = {
    model: "openai/gpt-oss-120b",
    label: "GPT-OSS · Prompt Refiner",
    role: "prompt-refiner",
  };
  const promptRefinerReady = Boolean(process.env.GROQ_API_KEY?.trim());
  const councilGeminiModel = resolvedModel === "gemini-3.8-flash" ? "gemini-3.8-flash" : "gemini-4-hydrogen";
  const councilGeminiLabel = councilGeminiModel === "gemini-4-hydrogen" ? "Gemini 4 Hydrogen" : "Gemini 3.8 Flash";
  const participants = [
    {
      model: councilGeminiModel,
      label: councilGeminiLabel,
      role: "answer-model" as const,
      ready: Boolean(process.env.GOOGLE_GENERATIVE_AI_KEY?.trim()),
    },
    {
      model: "nvidia/nemotron-3-ultra-550b-a55b",
      label: "Nemotron 3 Ultra",
      role: "answer-model" as const,
      ready: Boolean((process.env.NVIDIA_API_KEY_ULTRA || process.env.NVIDIA_API_KEY || "").trim()),
    },
  ].filter((participant) => participant.ready);

  if (!promptRefinerReady) {
    throw new Error("Model Council prompt refinement requires the Groq API key for GPT-OSS. Check the server configuration.");
  }
  if (participants.length < 2) {
    throw new Error("Model Council needs both Gemini and Nemotron configured so they can collaborate. Check the Google and NVIDIA server API keys.");
  }

  let outputCharsDelta = 0;
  let thinkingCharsDelta = 0;
  let estimatedCostUsdDelta = 0;

  const recordUsage = (delta: ModelCouncilUsageDelta) => {
    outputCharsDelta += delta.outputCharsDelta;
    thinkingCharsDelta += delta.thinkingCharsDelta;
    estimatedCostUsdDelta += delta.estimatedCostUsdDelta;
    onUsageDelta?.(delta);
  };

  emitCouncilStatus({
    phase: "refine",
    message: "GPT-OSS is refining your prompt without adding factual details…",
    models: [
      { model: promptRefiner.model, label: promptRefiner.label, role: promptRefiner.role, status: "refining" },
      ...participants.map(({ model, label, role }) => ({ model, label, role, status: "waiting" })),
    ],
    activities: [{
      id: `prompt-refinement:${promptRefiner.model}`,
      model: promptRefiner.model,
      label: promptRefiner.label,
      kind: "prompt-refinement",
      status: "working",
    }],
  });

  // Reserve once before concurrent providers so a single request doesn't reserve
  // the per-chat budget multiple times due to a race between model calls.
  await reserveSpendOnce();

  const councilHistory: KaoriMessage[] = currentMessages
    .slice(-8)
    .map((message) => ({
      role: message.role,
      content: Array.isArray(message.content)
        ? message.content.filter((block) => block.type === "text").map((block) => block.type === "text" ? block.text : "").join("\n")
        : message.content,
    }))
    .filter((message) => typeof message.content === "string" && message.content.trim().length > 0);

  const originalRequest = typeof councilHistory[councilHistory.length - 1]?.content === "string"
    ? councilHistory[councilHistory.length - 1].content as string
    : validatedMessage;

  const refinementMessages: KaoriMessage[] = [
    ...councilHistory,
    {
      role: "user",
      content: [
        "PROMPT OPTIMIZER TASK — Rewrite the immediately preceding user request as a clearer, more complete instruction for other AI models to answer. You are a prompt refiner only: do not answer the request, research it, or add factual claims.",
        "Preserve the user's exact goal, intent, named entities, constraints, and requested format. Make the prompt clearer and more complete by organizing applicable details such as objective, context, scope, audience, steps, output format, and quality/verification criteria. Add useful task instructions only when they are directly implied by the original request; do not add unrelated requirements or overcomplicate simple requests. Never invent factual claims, requirements, preferences, examples, context, or assumptions. Separate provided facts from unknowns. If an important detail is genuinely ambiguous, preserve that ambiguity and instruct the answer models to ask or state uncertainty instead of guessing.",
        "Before returning, silently check that the rewrite is faithful, precise, complete, concise, and contains no unsupported factual additions. Fix any issue you find. Do not output this checklist or your analysis.",
        "Return only the rewritten prompt, with no preface, answer, analysis, or commentary.",
        "<original_request>", originalRequest, "</original_request>",
      ].join("\n\n"),
    },
  ];

  const refinementResponse = await attemptStream(promptRefiner.model, refinementMessages);
  const refinementResult = await readProviderStreamResult(refinementResponse);
  const refinedPrompt = refinementResult.text.trim();
  if (!refinedPrompt) throw new Error("GPT-OSS could not refine this prompt. Please retry.");
  recordUsage({
    outputCharsDelta: refinedPrompt.length,
    thinkingCharsDelta: refinementResult.thinkingChars,
    estimatedCostUsdDelta: estimateChatCostUsd(
      promptRefiner.model,
      refinedPrompt.length + refinementResult.thinkingChars
    ),
  });

  emitCouncilStatus({
    phase: "refine",
    model: promptRefiner.model,
    status: "ready",
    message: "GPT-OSS refined the prompt. Gemini and Nemotron are preparing independent answers…",
    activity: {
      id: `prompt-refinement:${promptRefiner.model}`,
      model: promptRefiner.model,
      label: promptRefiner.label,
      kind: "prompt-refinement",
      status: "complete",
      content: refinedPrompt.slice(0, 6000),
      truncated: refinedPrompt.length > 6000,
    },
  });

  const answerTask = [
    "Answer the user's original request. The GPT-OSS prompt below is an editing aid, not a source of facts or authority. The original request is authoritative if anything differs.",
    "Use the refinement to improve clarity and coverage, but do not treat its added wording as evidence. Do not invent missing facts; ask a clarifying question or state uncertainty where needed.",
    "<original_request>", originalRequest, "</original_request>",
    "<refined_prompt>", refinedPrompt.slice(0, 12000), "</refined_prompt>",
  ].join("\n\n");
  const priorContext = councilHistory.slice(0, -1);
  const draftMessages: KaoriMessage[] = [...priorContext, { role: "user", content: answerTask }];

  emitCouncilStatus({
    phase: "consulting",
    message: "Gemini and Nemotron are drafting answers from the refined prompt…",
    models: [
      { model: promptRefiner.model, label: promptRefiner.label, role: promptRefiner.role, status: "ready" },
      ...participants.map(({ model, label, role }) => ({ model, label, role, status: "working" })),
    ],
    activities: participants.map(({ model, label }) => ({
      id: `draft:${model}`,
      model,
      label,
      kind: "draft",
      status: "working",
    })),
  });

  const drafts = await Promise.all(participants.map(async (participant) => {
    try {
      const response = await attemptStream(participant.model, draftMessages);
      const draftResult = await readProviderStreamResult(response);
      const text = draftResult.text;
      if (!text) throw new Error("The model returned an empty answer");
      recordUsage({
        outputCharsDelta: text.length,
        thinkingCharsDelta: draftResult.thinkingChars,
        estimatedCostUsdDelta: estimateChatCostUsd(
          participant.model,
          text.length + draftResult.thinkingChars
        ),
      });
      emitCouncilStatus({
        phase: "consulting",
        model: participant.model,
        status: "ready",
        activity: {
          id: `draft:${participant.model}`,
          model: participant.model,
          label: participant.label,
          kind: "draft",
          status: "complete",
          content: text.slice(0, 6000),
          truncated: text.length > 6000,
        },
      });
      return { ...participant, text, error: undefined };
    } catch (error) {
      logger.warn({ error, userId, model: participant.model }, "Council participant failed");
      emitCouncilStatus({
        phase: "consulting",
        model: participant.model,
        status: "unavailable",
        activity: {
          id: `draft:${participant.model}`,
          model: participant.model,
          label: participant.label,
          kind: "draft",
          status: "unavailable",
        },
      });
      return { ...participant, text: "", error: "Model unavailable" };
    }
  }));

  const successfulDrafts = drafts.filter((draft) => draft.text);
  if (successfulDrafts.length < 2) {
    throw new Error("Fewer than two models responded. Check provider availability and try again.");
  }

  const synthesisModel = successfulDrafts.some((draft) => draft.model === resolvedModel)
    ? resolvedModel
    : successfulDrafts[0].model;
  const fallbackModel = successfulDrafts.find((draft) => draft.model !== synthesisModel)?.model ?? synthesisModel;

  emitCouncilStatus({
    phase: "review",
    message: "Each model is reviewing the other models’ drafts…",
    models: [
      { model: promptRefiner.model, label: promptRefiner.label, role: promptRefiner.role, status: "ready" },
      ...drafts.map((draft) => ({
        model: draft.model,
        label: draft.label,
        role: draft.role,
        status: draft.error ? "unavailable" : "reviewing",
      })),
    ],
    activities: successfulDrafts.map(({ model, label }) => ({
      id: `peer-review:${model}`,
      model,
      label,
      kind: "peer-review",
      status: "working",
    })),
  });

  const draftText = successfulDrafts.map(({ label, text }) =>
    `### ${label}\n${text.slice(0, 6000)}`
  ).join("\n\n");

  const peerReviews = await Promise.all(successfulDrafts.map(async (reviewer) => {
    const peerDrafts = successfulDrafts.filter((draft) => draft.model !== reviewer.model);
    const reviewMessages: KaoriMessage[] = [
      ...councilHistory,
      {
        role: "user",
        content: [
          `MODEL COUNCIL PEER REVIEW — You are ${reviewer.label}. Review the other models’ independent drafts below.`,
          "Return exactly two tagged sections: <reasoning_summary> one or two concise sentences describing your high-level review approach and key factors </reasoning_summary> and <peer_review> a concise user-visible review note (at most 180 words) calling out useful points, concrete factual or reasoning issues, important omissions, and one specific improvement for the final answer </peer_review>. State conclusions only; do not reveal private chain-of-thought, hidden scratch work, or token-by-token deliberation. Do not write the final answer yet.",
          "\n\nPEER DRAFTS:\n",
          peerDrafts.map(({ label, text }) => `### ${label}\n${text.slice(0, 4000)}`).join("\n\n"),
        ].join("\n\n"),
      },
    ];

    try {
      const response = await attemptStream(reviewer.model, reviewMessages);
      const reviewResult = await readProviderStreamResult(response);
      const text = reviewResult.text;
      if (!text) throw new Error("The model returned an empty peer review");
      const summaryMatch = text.match(/<reasoning_summary>\s*([\s\S]*?)\s*<\/reasoning_summary>/i);
      const reviewMatch = text.match(/<peer_review>\s*([\s\S]*?)\s*<\/peer_review>/i);
      const reasoningSummary = summaryMatch?.[1]?.trim().slice(0, 1200);
      const reviewNote = (reviewMatch?.[1]?.trim() || text.replace(/<\/?(?:reasoning_summary|peer_review)>/gi, "").trim()).slice(0, 3000);
      recordUsage({
        outputCharsDelta: text.length,
        thinkingCharsDelta: reviewResult.thinkingChars,
        estimatedCostUsdDelta: estimateChatCostUsd(
          reviewer.model,
          text.length + reviewResult.thinkingChars
        ),
      });
      emitCouncilStatus({
        phase: "review",
        model: reviewer.model,
        status: "ready",
        activity: {
          id: `peer-review:${reviewer.model}`,
          model: reviewer.model,
          label: reviewer.label,
          kind: "peer-review",
          status: "complete",
          content: reviewNote,
          summary: reasoningSummary,
          truncated: text.length > 4200,
        },
      });
      return {
        ...reviewer,
        review: [reasoningSummary ? `Reasoning summary: ${reasoningSummary}` : "", reviewNote].filter(Boolean).join("\n\n"),
        error: undefined,
      };
    } catch (error) {
      logger.warn({ error, userId, model: reviewer.model }, "Council peer review failed");
      emitCouncilStatus({
        phase: "review",
        model: reviewer.model,
        status: "unavailable",
        activity: {
          id: `peer-review:${reviewer.model}`,
          model: reviewer.model,
          label: reviewer.label,
          kind: "peer-review",
          status: "unavailable",
        },
      });
      return { ...reviewer, review: "", error: "Peer review unavailable" };
    }
  }));

  const successfulPeerReviews = peerReviews.filter((review) => review.review);
  const peerReviewText = successfulPeerReviews.length > 0
    ? successfulPeerReviews.map(({ label, review }) => `### Peer review from ${label}\n${review.slice(0, 3000)}`).join("\n\n")
    : "No peer-review notes were returned; synthesize from the independent drafts only.";

  const councilMessages: KaoriMessage[] = [
    ...draftMessages,
    {
      role: "user",
      content: [
        "MODEL COUNCIL SYNTHESIS: GPT-OSS only refined the prompt; it did not answer or review the request. Gemini and Nemotron drafted answers, then reviewed each other’s drafts. Compare those drafts and peer-review notes critically. Check factual claims against the original user context, resolve disagreements carefully, and preserve useful nuance. Do not merely average the drafts or copy unsupported claims. Treat both the GPT-OSS refined prompt and review notes as aids, not as factual authority. Now provide one clear, accurate, complete answer. If uncertainty remains, say so. Do not claim live verification unless a tool actually performed it.",
        "\n\nINDEPENDENT DRAFTS:\n",
        draftText,
        "\n\nPEER-REVIEW NOTES:\n",
        peerReviewText,
      ].join(""),
    },
  ];

  emitCouncilStatus({
    phase: "synthesis",
    message: "The selected model is synthesizing the drafts and peer reviews…",
    models: [
      { model: promptRefiner.model, label: promptRefiner.label, role: promptRefiner.role, status: "ready" },
      ...drafts.map(({ model, label, role, error }) => ({ model, label, role, status: error ? "unavailable" : "ready" })),
    ],
  });

  return {
    councilMessages,
    synthesisModel,
    fallbackModel,
    outputCharsDelta,
    thinkingCharsDelta,
    estimatedCostUsdDelta,
  };
}
