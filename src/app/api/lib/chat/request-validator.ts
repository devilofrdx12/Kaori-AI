import { NextResponse } from "next/server";
import {
  modelSupportsVision,
  validateMessage,
  validateModel,
  validateUploadFiles,
  type ValidatedUploadFile,
} from "../validation";
import type { ChatFeatureMode } from "./types";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ValidatedChatRequest {
  chatId: string;
  validatedMessage: string;
  validatedFiles: ValidatedUploadFile[];
  validatedModel: string;
  featureMode: ChatFeatureMode;
  hasImages: boolean;
  studyMode: boolean;
  clientMessageId: string | null;
  editMessageId: string | undefined;
  requestedThinkingCap: unknown;
  lastPdfBase64: string | undefined;
}

export type ParseChatRequestResult =
  | { ok: true; data: ValidatedChatRequest }
  | { ok: false; response: Response };

export function parseAndValidateChatRequest(
  requestBody: Record<string, unknown>
): ParseChatRequestResult {
  const chatId = typeof requestBody.chatId === "string" && UUID_PATTERN.test(requestBody.chatId)
    ? requestBody.chatId
    : "";
  const message = typeof requestBody.message === "string" ? requestBody.message : "";
  const messageId = typeof requestBody.messageId === "string" ? requestBody.messageId : undefined;
  const editMessageId = typeof requestBody.editMessageId === "string" && UUID_PATTERN.test(requestBody.editMessageId)
    ? requestBody.editMessageId
    : undefined;
  const clientMessageId = typeof messageId === "string" && UUID_PATTERN.test(messageId)
    ? messageId
    : null;
  const model = requestBody.model;
  const files = requestBody.files;
  const studyMode = requestBody.studyMode === true;
  const requestedFeatureMode = requestBody.featureMode;
  const requestedThinkingCap = requestBody.thinkingCap;

  if (!chatId || (!message && !(Array.isArray(files) && files.length > 0))) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ error: "chatId and message are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  let validatedFiles: ValidatedUploadFile[];
  let validatedMessage: string;
  try {
    validatedFiles = validateUploadFiles(files);
    validatedMessage = (!message || !message.trim()) && validatedFiles.length > 0
      ? ""
      : validateMessage(message);
  } catch (validationError) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: validationError instanceof Error ? validationError.message : "Invalid request input" },
        { status: 400 }
      ),
    };
  }

  const validatedModel = validateModel(model);
  const featureMode: ChatFeatureMode =
    requestedFeatureMode === "web" ||
    requestedFeatureMode === "deep" ||
    requestedFeatureMode === "thinking" ||
    requestedFeatureMode === "council"
      ? requestedFeatureMode
      : "auto";
  const hasImages = validatedFiles.some((file) => file.type.startsWith("image/"));

  if (featureMode === "council" && hasImages) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ error: "Model Council currently supports text and extracted PDF text, but not image uploads." }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  if (hasImages && !modelSupportsVision(validatedModel)) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          error: "This model cannot analyze images. Switch to Gemini 4 Hydrogen, Gemini 3.5 Flash, Nemotron Nano Omni, or DeepSeek V4 Flash.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  let lastPdfBase64: string | undefined;
  for (const f of validatedFiles) {
    if (f.type === "application/pdf") {
      const cleanData = f.data.includes(",") ? f.data.split(",")[1] : f.data;
      lastPdfBase64 = cleanData.replace(/\s/g, "");
    }
  }

  return {
    ok: true,
    data: {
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
      lastPdfBase64,
    },
  };
}
