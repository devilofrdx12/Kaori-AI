"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import MessageArea from "./message-area";
import ChatInput from "./chat-input";
import {
  ChatMessage,
  DEFAULT_THINKING_CAP,
  modelSupportsVision,
  resolveThinkingCapForModel,
  type ChatFeatureMode,
  type ImageDetail,
  type ThinkingCap,
  type ToolResultData,
  type UploadFile,
} from "./types";
import { ChatThread } from "./chat-types";
import type { CouncilStatus } from "./model-council-progress";
import { sendMessage, type ConnectionStatus } from "@/lib/chat-api";
import ActionPassport, { type ActionProposal } from "./action-passport";

const ALLOWED_DIRECT_UPLOAD_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
]);
const MAX_SINGLE_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_SERIALIZED_UPLOAD_CHARS = Math.floor(11.5 * 1024 * 1024);

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error("Failed to read processed upload"));
    reader.readAsDataURL(file);
  });
}

function estimateBase64Bytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1).replace(/\s/g, "") : dataUrl;
  return Math.floor((b64.length * 3) / 4);
}

async function canvasToBlobAsync(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Image compression failed"))),
      mimeType,
      quality
    );
  });
}

async function fileToDataUrl(
  file: File,
  detail: ImageDetail = "balanced"
): Promise<UploadFile> {
  if (file.size <= 0) {
    throw new Error(`"${file.name || "file"}" is empty.`);
  }

  let payload: Blob = file;
  let type = (file.type || "").toLowerCase();

  if (type === "image/svg+xml") {
    throw new Error("SVG images are not supported for vision analysis. Please use PNG, JPEG, WebP, or GIF.");
  }

  if (type === "application/pdf" || type === "image/gif") {
    if (file.size > MAX_SINGLE_UPLOAD_BYTES) {
      throw new Error(`"${file.name}" exceeds the 5 MB upload limit.`);
    }
    const data = await readFileAsDataUrl(payload);
    return { url: data, name: file.name, type, size: file.size, data, detail };
  }

  if (!type.startsWith("image/")) {
    throw new Error(`Unsupported file type "${type || file.name}". Use PNG, JPEG, WebP, GIF, or PDF.`);
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`Unsupported or unreadable image "${file.name}". Please use PNG, JPEG, WebP, or GIF.`);
  }

  try {
    const isNativeRaster = type === "image/png" || type === "image/jpeg" || type === "image/webp";
    const maxDimension = detail === "fast" ? 1280 : detail === "high" ? 4096 : 2048;
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const shouldPreserveOriginal =
      isNativeRaster && detail === "high" && scale === 1 && file.size <= 2.5 * 1024 * 1024;

    if (!shouldPreserveOriginal) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Image preprocessing is unavailable");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      const preferredMime = detail === "high" && type === "image/png" ? "image/png" : "image/webp";
      const quality = detail === "fast" ? 0.78 : detail === "high" ? 0.96 : 0.86;
      payload = await canvasToBlobAsync(canvas, preferredMime, quality);
      type = (payload.type || preferredMime).toLowerCase();

      if (payload.size > MAX_SINGLE_UPLOAD_BYTES && type === "image/png") {
        payload = await canvasToBlobAsync(canvas, "image/webp", 0.88);
        type = (payload.type || "image/webp").toLowerCase();
      }
      if (payload.size > MAX_SINGLE_UPLOAD_BYTES) {
        payload = await canvasToBlobAsync(canvas, "image/jpeg", 0.82);
        type = (payload.type || "image/jpeg").toLowerCase();
      }
    }
  } finally {
    bitmap.close();
  }

  if (payload.size > MAX_SINGLE_UPLOAD_BYTES) {
    throw new Error(`"${file.name}" exceeds the 5 MB upload limit even after compression.`);
  }

  const data = await readFileAsDataUrl(payload);
  const dataHeaderMatch = /^data:([^;,]+);base64,/i.exec(data);
  if (dataHeaderMatch?.[1]) {
    type = dataHeaderMatch[1].toLowerCase();
  }
  if (!ALLOWED_DIRECT_UPLOAD_TYPES.has(type)) {
    throw new Error(`Unsupported converted image format "${type}".`);
  }

  return { url: data, name: file.name, type, size: payload.size, data, detail };
}

async function prepareUploadFiles(files: File[], detail: ImageDetail): Promise<UploadFile[]> {
  if (files.length > 3) {
    throw new Error("Too many files attached (max 3).");
  }
  const converted = await Promise.all(files.map((file) => fileToDataUrl(file, detail)));
  let totalDecodedBytes = 0;
  let totalSerializedChars = 0;
  for (const item of converted) {
    totalDecodedBytes += item.data ? estimateBase64Bytes(item.data) : (item.size ?? 0);
    totalSerializedChars += item.data?.length ?? 0;
  }
  if (totalDecodedBytes > MAX_TOTAL_UPLOAD_BYTES || totalSerializedChars > MAX_SERIALIZED_UPLOAD_CHARS) {
    throw new Error("Combined attachments exceed the 8 MB upload limit. Please remove a file or use Fast/Balanced detail.");
  }
  return converted;
}

function mergeCouncilStatus(previous: CouncilStatus, status: NonNullable<CouncilStatus>): CouncilStatus {
  const models = status.models || previous?.models?.map((m) =>
    m.model === status.model ? { ...m, status: status.status || m.status } : m
  );
  const activities = [...(previous?.activities ?? [])];
  for (const activity of [...(status.activities ?? []), ...(status.activity ? [status.activity] : [])]) {
    const index = activities.findIndex((item) => item.id === activity.id);
    if (index === -1) activities.push(activity);
    else activities[index] = activity;
  }
  return { ...previous, ...status, models, activities };
}

function finalizeCouncilStatus(previous: CouncilStatus, outcome: "complete" | "error"): CouncilStatus {
  if (!previous) return null;
  if (outcome === "complete") {
    return {
      ...previous,
      phase: "complete",
      progress: 100,
      message: "Council complete — drafts and peer-review notes remain available below.",
      models: previous.models?.map((participant) =>
        participant.status === "unavailable" ? participant : { ...participant, status: "ready" }
      ),
    };
  }
  return {
    ...previous,
    phase: "error",
    message: "Council stopped before finishing. Completed drafts and reviews remain available below.",
  };
}

export default function ActiveChatArea({
  activeChat,
  model,
  setModel,
  thinkingCap = DEFAULT_THINKING_CAP,
  onThinkingCapChange,
  updateChat,
  onAvatarStateChange,
  pendingPrompt,
  clearPendingPrompt,
  playingMessageId = null,
  loadingMessageId = null,
  onToggleSpeak,
}: {
  activeChat: ChatThread;
  model: string;
  setModel: (m: string) => void;
  thinkingCap?: ThinkingCap;
  onThinkingCapChange?: (cap: ThinkingCap) => void;
  updateChat: (id: string, updater: (c: ChatThread) => ChatThread) => void;
  onAvatarStateChange: (emotion: any, speaking: boolean) => void;
  pendingPrompt: { text: string; files?: File[] | null; imageDetail?: ImageDetail; featureMode?: ChatFeatureMode; thinkingCap?: ThinkingCap; messageId?: string } | null;
  clearPendingPrompt: () => void;
  playingMessageId?: string | null;
  loadingMessageId?: string | null;
  onToggleSpeak?: (id: string, text: string) => void;
}) {
  const [typing, setTyping] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [streamingThinking, setStreamingThinking] = useState("");
  const [toolInProgress, setToolInProgress] = useState<string | null>(null);
  const [toolInProgressInput, setToolInProgressInput] = useState<unknown>(undefined);
  const [toolResults, setToolResults] = useState<{ tool: string; result: string; input?: unknown }[]>([]);
  const [actionProposals, setActionProposals] = useState<(ActionProposal & { chatId: string })[]>([]);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("online");
  const [councilStatus, setCouncilStatus] = useState<CouncilStatus>(null);

  const abortRef = useRef<AbortController | null>(null);
  const activeChatIdRef = useRef(activeChat.id);
  useEffect(() => {
    activeChatIdRef.current = activeChat.id;
  }, [activeChat.id]);
  const bottomRef = useRef<HTMLDivElement>(null);

  const resetStreamingUi = useCallback(() => {
    setTyping(false);
    setStreamingText("");
    setStreamingThinking("");
    setToolInProgress(null);
    setToolInProgressInput(undefined);
    setToolResults([]);
    setActionProposals([]);
    setCouncilStatus(null);
    setConnectionStatus("online");
  }, []);

  useEffect(() => {
    if (connectionStatus !== "online") {
      onAvatarStateChange("thinking", false);
    } else if (toolInProgress) {
      onAvatarStateChange("shy", false);
    } else if (typing && !streamingText) {
      onAvatarStateChange("thinking", false);
    } else if (typing && streamingText) {
      onAvatarStateChange("happy", true);
    } else {
      onAvatarStateChange("idle", false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typing, !!streamingText, !!toolInProgress, connectionStatus]);

  useEffect(() => {
    if (pendingPrompt) {
      const { text, files, imageDetail, featureMode, thinkingCap: promptThinkingCap, messageId } = pendingPrompt;
      clearPendingPrompt();
      void handleSendInternal(text, files, true, imageDetail, featureMode, messageId, promptThinkingCap);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPrompt]);

  // Handle cross-chat abort and full streaming state cleanup
  useEffect(() => {
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      resetStreamingUi();
    };
  }, [activeChat.id, resetStreamingUi]);

  const handleStopRef = useRef(handleStop);
  handleStopRef.current = handleStop;

  useEffect(() => {
    const handleCancelWait = () => {
      if (connectionStatus !== "online") {
        handleStopRef.current();
      }
    };
    window.addEventListener("kaori_cancel_network_wait", handleCancelWait);
    return () => window.removeEventListener("kaori_cancel_network_wait", handleCancelWait);
  }, [connectionStatus]);

  function createStreamHandlers(currentChatId: string, controller: AbortController) {
    let fullText = "";
    let fullThinking = "";
    const collectedToolResults: ToolResultData[] = [];

    const isStale = () => controller.signal.aborted || activeChatIdRef.current !== currentChatId;

    return {
      onConnectionStatus: (status: ConnectionStatus) => {
        if (isStale()) return;
        setConnectionStatus(status);
      },
      onResetStream: () => {
        if (isStale()) return;
        fullText = "";
        fullThinking = "";
        collectedToolResults.length = 0;
        setStreamingText("");
        setStreamingThinking("");
        setToolInProgress(null);
        setToolResults([]);
        setActionProposals([]);
        setCouncilStatus(null);
      },
      onText: (chunk: string) => {
        if (isStale()) return;
        fullText += chunk;
        setStreamingText(fullText);
        setToolInProgress(null);
        setToolInProgressInput(undefined);
      },
      onThinking: (chunk: string) => {
        if (isStale()) return;
        fullThinking += chunk;
        setStreamingThinking(fullThinking);
      },
      onToolStart: (tool: string) => {
        if (isStale()) return;
        setToolInProgress(tool);
        setToolInProgressInput(undefined);
      },
      onToolExecuting: (tool: string, input?: unknown) => {
        if (isStale()) return;
        setToolInProgress(tool);
        setToolInProgressInput(input);
      },
      onActionProposal: (action: ActionProposal) => {
        if (isStale()) return;
        setActionProposals((previous) =>
          previous.some((proposal) => proposal.id === action.id && proposal.chatId === currentChatId)
            ? previous
            : [...previous, { ...action, chatId: currentChatId }]
        );
      },
      onToolResult: (tool: string, result: string, input?: unknown) => {
        if (isStale()) return;
        collectedToolResults.push({ toolName: tool, result, input });
        setToolResults((prev) => [...prev, { tool, result, input }]);
        setToolInProgress(null);
        setToolInProgressInput(undefined);
      },
      onCouncilStatus: (status: NonNullable<CouncilStatus>) => {
        if (isStale()) return;
        setCouncilStatus((previous) => mergeCouncilStatus(previous, status));
      },
      onDone: () => {
        if (isStale()) return;
        const assistantMsg: ChatMessage = {
          id: `assistant-${Date.now()}`,
          role: "assistant",
          content: fullText,
          thinking: fullThinking || undefined,
          toolResults: collectedToolResults.length > 0 ? [...collectedToolResults] : undefined,
          timestamp: new Date().toISOString(),
        };
        updateChat(currentChatId, (c) => ({
          ...c,
          messages: [...c.messages, assistantMsg],
          updatedAt: new Date().toISOString(),
        }));
        setTyping(false);
        setStreamingText("");
        setStreamingThinking("");
        setToolInProgress(null);
        setToolResults([]);
        setConnectionStatus("online");
        setCouncilStatus((previous) => finalizeCouncilStatus(previous, "complete"));
        if (abortRef.current === controller) abortRef.current = null;
      },
      onError: (error: string) => {
        if (isStale()) return;
        console.error("Chat error:", error);
        const retryable = error !== "UNAUTHORIZED" && !/invalid|required|unsupported|too large/i.test(error);
        const hasPartial = Boolean(fullText.trim() || fullThinking.trim() || collectedToolResults.length > 0);
        const errMsg: ChatMessage = {
          id: `error-${Date.now()}`,
          role: "assistant",
          content: `${error}`,
          timestamp: new Date().toISOString(),
          error: true,
          retryable,
        };
        updateChat(currentChatId, (c) => {
          const nextMessages = [...c.messages];
          if (hasPartial) {
            nextMessages.push({
              id: `partial-${Date.now()}`,
              role: "assistant",
              content: fullText,
              thinking: fullThinking || undefined,
              toolResults: collectedToolResults.length > 0 ? [...collectedToolResults] : undefined,
              timestamp: new Date().toISOString(),
            });
          }
          nextMessages.push(errMsg);
          return { ...c, messages: nextMessages };
        });
        setTyping(false);
        setStreamingText("");
        setStreamingThinking("");
        setToolInProgress(null);
        setToolResults([]);
        setCouncilStatus((previous) => finalizeCouncilStatus(previous, "error"));
        setConnectionStatus("online");
        if (abortRef.current === controller) abortRef.current = null;
      },
    };
  }

  async function handleSendInternal(
    text: string,
    files?: File[] | null,
    skipLocalAdd = false,
    imageDetail: ImageDetail = "balanced",
    featureMode: ChatFeatureMode = "auto",
    providedMessageId?: string,
    providedThinkingCap?: ThinkingCap
  ) {
    if (!text && !files?.length) return;
    if (activeChat.id.startsWith("temp-")) {
      console.warn("Please wait a moment for the new chat to initialize on the server.");
      return;
    }

    const objectUrls: string[] = [];
    const currentChatId = activeChat.id;
    const userMessageId = providedMessageId || crypto.randomUUID();
    const hasIncomingImages = Boolean(files?.some((f) => f.type.startsWith("image/")));

    let effectiveModel = model;
    if (hasIncomingImages && !modelSupportsVision(effectiveModel)) {
      effectiveModel = "gemini-4-hydrogen";
      setModel("gemini-4-hydrogen");
    }
    const resolvedThinkingCap = resolveThinkingCapForModel(
      effectiveModel,
      providedThinkingCap ?? thinkingCap
    );

    if (!skipLocalAdd) {
      const mappedFiles = files ? files.map((f) => {
        const url = URL.createObjectURL(f);
        objectUrls.push(url);
        return {
          url,
          name: f.name,
          type: f.type,
          size: f.size,
        };
      }) : undefined;

      const userMsg: ChatMessage = {
        id: userMessageId,
        role: "user",
        content: text,
        files: mappedFiles,
        featureMode,
        thinkingCap: resolvedThinkingCap,
        timestamp: new Date().toISOString(),
      };
      updateChat(currentChatId, (c) => ({
        ...c,
        messages: [...c.messages, userMsg],
        updatedAt: new Date().toISOString(),
      }));
    }

    setTyping(true);
    setStreamingText("");
    setStreamingThinking("");
    setToolInProgress(null);
    setToolInProgressInput(undefined);
    setToolResults([]);
    setActionProposals([]);
    setCouncilStatus(null);
    setConnectionStatus("online");

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      if (featureMode === "council" && hasIncomingImages) {
        throw new Error("Model Council currently supports text and PDFs, not image uploads.");
      }

      let fileData: UploadFile[] | undefined;
      if (files?.length) {
        fileData = await prepareUploadFiles(files, imageDetail);
        updateChat(currentChatId, (chat) => ({
          ...chat,
          messages: chat.messages.map((message) => {
            if (message.id !== userMessageId) return message;
            message.files?.forEach((existingFile) => {
              if (existingFile.url?.startsWith("blob:")) {
                URL.revokeObjectURL(existingFile.url);
              }
            });
            return { ...message, files: fileData };
          }),
        }));
        for (const url of objectUrls) URL.revokeObjectURL(url);
        objectUrls.length = 0;
      }

      const studyMode = typeof window !== "undefined" && localStorage.getItem("kaori_study_mode") === "true";
      const handlers = createStreamHandlers(currentChatId, controller);

      await sendMessage({
        chatId: currentChatId,
        message: text,
        messageId: userMessageId,
        model: effectiveModel,
        files: fileData,
        studyMode,
        featureMode,
        thinkingCap: resolvedThinkingCap,
        signal: controller.signal,
        ...handlers,
      });
    } catch (err) {
      for (const url of objectUrls) URL.revokeObjectURL(url);
      if ((err as Error).name !== "AbortError") {
        console.error("Send message failed", err);
        const errMessage = err instanceof Error ? err.message : "Failed to send message.";
        updateChat(currentChatId, (chat) => ({
          ...chat,
          messages: [
            ...chat.messages.map((message) => {
              if (message.id !== userMessageId || !message.files) return message;
              message.files.forEach((existingFile) => {
                if (existingFile.url?.startsWith("blob:")) {
                  URL.revokeObjectURL(existingFile.url);
                }
              });
              return { ...message, files: undefined };
            }),
            {
              id: `error-${Date.now()}`,
              role: "assistant",
              content: errMessage,
              timestamp: new Date().toISOString(),
              error: true,
              retryable: false,
            },
          ],
        }));
      }
      if (activeChatIdRef.current === currentChatId) {
        resetStreamingUi();
      }
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  async function handleEditSend(
    messageId: string,
    text: string,
    retryFiles?: UploadFile[],
    featureMode?: ChatFeatureMode,
    providedThinkingCap?: ThinkingCap
  ) {
    const msgIndex = activeChat.messages.findIndex((m) => m.id === messageId);
    if (msgIndex === -1) return;

    const existingMsg = activeChat.messages[msgIndex];
    const rawFiles = retryFiles !== undefined ? retryFiles : existingMsg.files;
    const resolvedFiles = rawFiles
      ?.map((f) => ({
        ...f,
        data: f.data || (f.url?.startsWith("data:") ? f.url : undefined),
      }))
      .filter((f) => Boolean(f.data));

    if (!text && !resolvedFiles?.length) return;

    const hasImages = Boolean(resolvedFiles?.some((f) => f.type.startsWith("image/")));
    let resolvedFeatureMode: ChatFeatureMode = featureMode ?? existingMsg.featureMode ?? "auto";
    if (resolvedFeatureMode === "council" && hasImages) {
      resolvedFeatureMode = "auto";
    }

    let effectiveModel = model;
    if (hasImages && !modelSupportsVision(effectiveModel)) {
      effectiveModel = "gemini-4-hydrogen";
      setModel("gemini-4-hydrogen");
    }

    const resolvedThinkingCap = resolveThinkingCapForModel(
      effectiveModel,
      providedThinkingCap ?? existingMsg.thinkingCap ?? thinkingCap
    );

    const newMessages = activeChat.messages.slice(0, msgIndex);
    const editedMsg: ChatMessage = {
      id: messageId,
      role: "user",
      content: text,
      files: resolvedFiles && resolvedFiles.length > 0 ? resolvedFiles : undefined,
      featureMode: resolvedFeatureMode,
      thinkingCap: resolvedThinkingCap,
      timestamp: new Date().toISOString(),
    };
    newMessages.push(editedMsg);

    const currentChatId = activeChat.id;
    updateChat(currentChatId, (c) => ({
      ...c,
      messages: newMessages,
      updatedAt: new Date().toISOString(),
    }));

    setTyping(true);
    setStreamingText("");
    setStreamingThinking("");
    setToolInProgress(null);
    setToolInProgressInput(undefined);
    setToolResults([]);
    setActionProposals([]);
    setCouncilStatus(null);
    setConnectionStatus("online");

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const studyMode = typeof window !== "undefined" && localStorage.getItem("kaori_study_mode") === "true";
      const handlers = createStreamHandlers(currentChatId, controller);

      await sendMessage({
        chatId: currentChatId,
        message: text,
        model: effectiveModel,
        files: resolvedFiles && resolvedFiles.length > 0 ? resolvedFiles : undefined,
        editMessageId: messageId,
        studyMode,
        featureMode: resolvedFeatureMode,
        thinkingCap: resolvedThinkingCap,
        signal: controller.signal,
        ...handlers,
      });
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        console.error("Edit message failed", err);
      }
      if (activeChatIdRef.current === currentChatId) {
        resetStreamingUi();
      }
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  function handleStop() {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      setTyping(false);
      setConnectionStatus("online");

      const preservedToolResults: ToolResultData[] | undefined =
        toolResults.length > 0
          ? toolResults.map((tr) => ({
              toolName: tr.tool,
              result: tr.result,
              input: tr.input,
            }))
          : undefined;

      const msg: ChatMessage = {
        id: `stopped-${Date.now()}`,
        role: "assistant",
        content: streamingText || "",
        thinking: streamingThinking || undefined,
        toolResults: preservedToolResults,
        timestamp: new Date().toISOString(),
        stopped: true,
      };
      updateChat(activeChat.id, (c) => ({
        ...c,
        messages: [...c.messages, msg],
      }));

      setStreamingText("");
      setStreamingThinking("");
      setToolInProgress(null);
      setToolResults([]);
      setActionProposals([]);
      setCouncilStatus((previous) => finalizeCouncilStatus(previous, "error"));
    }
  }

  const handleEditSendRef = useRef(handleEditSend);
  useEffect(() => {
    handleEditSendRef.current = handleEditSend;
  });

  const stableOnEditSubmit = useCallback((messageId: string, newText: string) => {
    void handleEditSendRef.current(messageId, newText);
  }, []);

  const stableOnRetryMessage = useCallback((message: ChatMessage) => {
    void handleEditSendRef.current(
      message.id,
      message.content,
      message.files,
      message.featureMode,
      message.thinkingCap
    );
  }, []);

  return (
    <>
      <MessageArea
        messages={activeChat.messages}
        typing={typing}
        toolInProgress={toolInProgress}
        toolInProgressInput={toolInProgressInput}
        toolResults={toolResults}
        connectionStatus={connectionStatus}
        onEditSubmit={stableOnEditSubmit}
        onRetryMessage={stableOnRetryMessage}
        streamingText={streamingText}
        streamingThinking={streamingThinking}
        councilStatus={councilStatus}
        onDismissCouncil={() => setCouncilStatus(null)}
        onStop={handleStop}
        bottomRef={bottomRef}
        playingMessageId={playingMessageId}
        loadingMessageId={loadingMessageId}
        onToggleSpeak={onToggleSpeak}
      />
      {actionProposals
        .filter((proposal) => proposal.chatId === activeChat.id)
        .map((action) => (
          <ActionPassport
            key={action.id}
            action={action}
            onDismiss={(id) =>
              setActionProposals((previous) => previous.filter((proposal) => proposal.id !== id))
            }
          />
        ))}
      <div className="w-full shrink-0 animate-spring-down transition-all will-change-transform transform-gpu duration-500 ease-[cubic-bezier(0.34,1.56,0.64,1)]">
        <ChatInput
          onSend={(t, f, detail, feature, cap) => handleSendInternal(t, f, false, detail, feature, undefined, cap)}
          disabled={typing}
          onStop={handleStop}
          model={model}
          onModelChange={setModel}
          thinkingCap={thinkingCap}
          onThinkingCapChange={onThinkingCapChange}
          placeholder="Reply to Kaori"
        />
      </div>
    </>
  );
}
