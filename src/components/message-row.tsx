"use client";

import React, { memo, useState, useMemo, type AnchorHTMLAttributes } from "react";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import katex from "katex";
import { Copy, Check, User, Pencil, ChevronDown, Brain, RotateCcw, Download, Globe, Volume2, Square, Loader2 } from "lucide-react";
import { ChatMessage, ToolResultData, UploadFile } from "./types";
import CodeBlock from "./code-block";
import ToolResultCard, {
  SourcesFooterPill,
  ToolResultTimeline,
  collectUniqueSources,
} from "./tool-result-card";
import { preprocessMarkdown } from "./markdown-preprocess";
import { getSafeDownloadUrl } from "@/lib/utils";
import type { Components } from "react-markdown";

/* ── Collapsible thinking block (Claude-style & matching WebSearchResultCard pill UI) ── */
export function ThinkingBlock({
  content,
  isStreaming,
  toolResults,
}: {
  content?: string;
  isStreaming?: boolean;
  toolResults?: ToolResultData[];
}) {
  const [open, setOpen] = useState(isStreaming ? true : false);
  const [prevIsStreaming, setPrevIsStreaming] = useState(isStreaming);
  const wordCount = (content || "").split(/\s+/).filter(Boolean).length;
  const webSearchResults = toolResults?.filter((tr) => tr.toolName === "web_search" || tr.toolName === "web_fetch") || [];
  const hasWebSearch = webSearchResults.length > 0;

  // Auto-expand when streaming starts (React 18+ pattern for updating state based on props)
  if (isStreaming !== prevIsStreaming) {
    setPrevIsStreaming(isStreaming);
    if (isStreaming) {
      setOpen(true);
    }
  }

  return (
    <div className="my-2 animate-fade-in">
      {/* Pill — matches WebSearchResultCard & ThinkingIndicator layout exactly */}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`
          flex items-center gap-2 px-4 py-2.5 rounded-2xl
          border border-white/70 dark:border-white/10 shadow-sm
          bg-[hsl(var(--muted))] hover:bg-[hsl(var(--muted)/0.8)]
          transition-all duration-300 cursor-pointer select-none
          ${isStreaming ? "thinking-shimmer" : ""}
        `}
      >
        {/* Animated brain icon */}
        <div className={`relative shrink-0 ${isStreaming ? "animate-pulse" : ""}`}>
          <Brain
            size={14}
            className="text-[hsl(var(--primary))]"
          />
          {isStreaming ? (
            <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-[hsl(var(--primary))] animate-ping" />
          ) : (
            <Check
              size={8}
              strokeWidth={3}
              className="absolute -bottom-0.5 -right-1 text-green-500"
            />
          )}
        </div>

        {/* Label */}
        <span className="text-sm text-[hsl(var(--muted-foreground))]">
          {isStreaming ? "Thinking…" : "Thought process"}
        </span>

        {/* Web Search badge */}
        {hasWebSearch && (
          <span className="px-1.5 py-0.5 rounded-full bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] text-[10px] font-semibold flex items-center gap-1">
            <Globe size={10} className="shrink-0" />
            <span>Searched web</span>
          </span>
        )}

        {/* Word count badge */}
        {wordCount > 0 && (
          <span className="px-1.5 py-0.5 rounded-full bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] text-[10px] font-semibold">
            {wordCount} words
          </span>
        )}

        {/* Chevron */}
        <ChevronDown
          size={13}
          className={`shrink-0 ml-1 text-[hsl(var(--muted-foreground)/0.5)] transition-transform duration-300 ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {/* Expandable content */}
      <div
        aria-hidden={!open}
        inert={!open || undefined}
        className={`
          transition-all duration-300 ease-out
          ${open
            ? "max-h-[600px] opacity-100 mt-2 overflow-y-auto"
            : "max-h-0 opacity-0 mt-0 overflow-hidden invisible pointer-events-none"}
        `}
      >
        <div className="ml-5 pl-3 border-l-2 border-[hsl(var(--primary)/0.2)] space-y-2">
          {/* Web search tool results inside the thinking part UI */}
          {toolResults && toolResults.length > 0 && (
            <div className="space-y-1">
              {toolResults.map((tr, i) => (
                <ToolResultCard
                  key={`tb-tr-${i}`}
                  toolName={tr.toolName}
                  result={typeof tr.result === "string" ? tr.result : JSON.stringify(tr.result)}
                  input={tr.input}
                />
              ))}
            </div>
          )}

          {/* Thought process text */}
          {content ? (
            <div className={`
              max-h-80 overflow-y-auto scrollbar-hide rounded-lg p-3
              bg-[hsl(var(--muted)/0.3)]
              ${isStreaming ? "thinking-content-stream" : ""}
            `}>
              <p className="text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))] whitespace-pre-wrap font-mono">
                {content}
                {isStreaming && (
                  <span className="inline-block w-[2px] h-[14px] bg-[hsl(var(--primary))] ml-0.5 align-text-bottom animate-pulse" />
                )}
              </p>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).join("");
  if (value && typeof value === "object" && "props" in value) {
    const props = (value as { props?: { children?: unknown } }).props;
    if (props?.children) return extractText(props.children);
  }
  return "";
}

function renderKatexMarkup(expr: string, displayMode: boolean): React.ReactElement | null {
  if (!expr) return null;
  try {
    const html = katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      maxSize: 20,
      maxExpand: 500,
    });
    return (
      <span
        className={
          displayMode
            ? "math-display-block"
            : "inline-math"
        }
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  } catch {
    return null;
  }
}

const SAFE_MARKDOWN_CLASS = /^(?:math|math-inline|math-display|language-[A-Za-z0-9_-]+|hljs(?:-[A-Za-z0-9_-]+)*)$/;

export const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-/, "math-inline", "math-display"]],
    span: [
      ...(defaultSchema.attributes?.span || []).filter((attr) => attr !== "className"),
      ["className", SAFE_MARKDOWN_CLASS],
    ],
    div: [
      ...(defaultSchema.attributes?.div || []).filter((attr) => attr !== "className"),
      ["className", SAFE_MARKDOWN_CLASS],
    ],
  },
};

const memoizedRemarkPlugins = [remarkGfm, remarkMath];
const memoizedRehypePlugins = [
  rehypeRaw,
  [rehypeSanitize, sanitizeSchema],
  [rehypeHighlight, { plainText: ["math"] }],
] as any;

const memoizedComponents: Components = {
  pre: ({ children }: any) => {
    if (React.isValidElement<{ className?: string; children?: unknown }>(children)) {
      const childClass = children.props.className || "";
      const classes = childClass.split(/\s+/);
      if (classes.includes("language-math") || classes.includes("math-display")) {
        const rendered = renderKatexMarkup(extractText(children.props.children).trim(), true);
        if (rendered) return rendered;
      }
      return (
        <CodeBlock className={childClass}>
          {children.props.children}
        </CodeBlock>
      );
    }

    return (
      <pre className="not-prose my-4 overflow-x-auto rounded-2xl p-4 text-[13px] font-mono leading-[1.65] glass-panel whitespace-pre">
        {children}
      </pre>
    );
  },
  code: ({ className, children, ...rest }: any) => {
    const classes = (className || "").split(/\s+/).filter(Boolean);
    const textContent = extractText(children);
    const isMathInline = classes.includes("math-inline");
    const isMathDisplay = classes.includes("math-display");

    if (isMathInline || isMathDisplay) {
      const rendered = renderKatexMarkup(textContent.trim(), isMathDisplay);
      if (rendered) return rendered;
    }

    const isBlock = classes.some((c: string) => c.startsWith("language-"));
    if (isBlock || textContent.includes("\n")) {
      return (
        <CodeBlock className={className}>
          {children}
        </CodeBlock>
      );
    }

    return (
      <code
        className="bg-white/65 dark:bg-black/45 text-on-surface px-1.5 py-0.5 rounded-md text-[13px] font-mono border border-white/20 break-words"
        {...rest}
      >
        {children}
      </code>
    );
  },
  a: ({ href, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>) => {
    const safeDownloadUrl = getSafeDownloadUrl(
      href,
      typeof window !== "undefined" ? window.location.origin : "https://kaori.local"
    );
    if (safeDownloadUrl) {
      const handleDownload = async (e: React.MouseEvent) => {
        e.preventDefault();
        const btn = e.currentTarget as HTMLElement;
        btn.style.opacity = "0.5";
        btn.style.pointerEvents = "none";
        try {
          const resp = await fetch(safeDownloadUrl, { credentials: "same-origin" });
          if (!resp.ok) throw new Error(`Download failed (${resp.status})`);
          const blob = await resp.blob();
          // Extract filename from Content-Disposition header or link text
          const cd = resp.headers.get("Content-Disposition");
          const filenameMatch = cd?.match(/filename="?([^";\n]+)"?/);
          const filename = filenameMatch?.[1] || (typeof children === "string" ? children : "download");
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          // Clean up after a short delay
          setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
        } catch (err) {
          console.error("[download]", err);
          alert("Download failed. Please try again.");
        } finally {
          btn.style.opacity = "";
          btn.style.pointerEvents = "";
        }
      };
      return (
        <button
          type="button"
          onClick={handleDownload as any}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 my-1 rounded-xl bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] text-sm font-medium hover:bg-[hsl(var(--primary)/0.2)] transition-colors cursor-pointer border-none"
        >
          <Download size={14} />
          {children}
        </button>
      );
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[hsl(var(--primary))] underline underline-offset-2 hover:opacity-80 transition-colors break-words"
        {...rest}
      >
        {children}
      </a>
    );
  },
};

export const MessageRow = memo((
  {
    msg,
    isEditing,
    editText,
    setEditText,
    setEditingMessageId,
    onEditSubmit,
    isCopied,
    copyMessage,
    streamingThinking,
    toolInProgress,
    toolInProgressInput,
    onRegenerate,
    isSpeaking,
    isLoadingVoice,
    onToggleSpeak,
  }: {
    msg: ChatMessage;
    isEditing: boolean;
    editText: string;
    setEditText: (v: string) => void;
    setEditingMessageId: (id: string | null) => void;
    onEditSubmit?: (messageId: string, newText: string) => void;
    isCopied: boolean;
    copyMessage: (id: string, text: string) => void;
    streamingThinking?: string;
    toolInProgress?: string | null;
    toolInProgressInput?: unknown;
    onRegenerate?: (messageId: string) => void;
    isSpeaking?: boolean;
    isLoadingVoice?: boolean;
    onToggleSpeak?: (id: string, text: string) => void;
  }) => {
  const processedContent = useMemo(() => preprocessMarkdown(msg.content), [msg.content]);
  const webSources = useMemo(() => collectUniqueSources(msg.toolResults), [msg.toolResults]);

  return (
    <div className="message-enter group relative">
      {msg.role === "user" ? (
        /* ── USER MESSAGE ── */
        <div className="flex justify-end mb-4">
          <div className="max-w-[min(88%,44rem)] flex items-end gap-2">
            {isEditing ? (
              <div className="w-full flex flex-col gap-2 glass-panel p-4 rounded-2xl">
                <textarea
                  title="Edit message"
                  placeholder="Edit message"
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  className="w-full min-h-[100px] bg-transparent text-on-surface text-sm resize-none outline-none font-body"
                />
                <div className="flex justify-end gap-2 mt-2">
                  <button
                    onClick={() => setEditingMessageId(null)}
                    className="px-3 py-1.5 text-xs font-medium rounded-xl hover:bg-white/55 dark:hover:bg-white/10 text-secondary hover-lift active-press"
                  >Cancel</button>
                  <button
                    onClick={() => {
                      if (onEditSubmit && editText.trim() !== msg.content) {
                        onEditSubmit(msg.id, editText);
                      }
                      setEditingMessageId(null);
                    }}
                    disabled={!editText.trim() || editText === msg.content}
                    className="px-3 py-1.5 text-xs font-medium rounded-xl bg-primary text-white disabled:opacity-50 disabled:hover-lift-none disabled:active-press-none hover-lift active-press"
                  >Save & Submit</button>
                </div>
              </div>
            ) : (
              <div className="group/user flex flex-col items-end gap-1">
                <div className="flex flex-col gap-2 w-full max-w-full items-end">
                  {msg.files && msg.files.length > 0 && (
                    <div className="flex flex-wrap gap-2 justify-end mb-1">
                      {msg.files.map((f, i) => (
                        <div key={i} className="flex items-center gap-2 p-2 rounded-xl bg-white/60 dark:bg-white/10 border border-black/5 dark:border-white/10 shadow-sm max-w-full overflow-hidden">
                          {f.type.startsWith("image/") ? (
                            /* eslint-disable-next-line @next/next/no-img-element */
                            <img src={f.url} alt={f.name} className="w-16 h-16 sm:w-20 sm:h-20 object-cover rounded-md" />
                          ) : (
                            <div className="flex items-center gap-2 px-1">
                              <span className="text-2xl">📄</span>
                              <span className="text-xs font-medium text-neutral-600 dark:text-neutral-300 max-w-[120px] truncate">{f.name}</span>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {msg.content && (
                    <div className="px-4 sm:px-5 py-3 rounded-[1.5rem] rounded-br-md neumorphic-raised bg-background text-on-surface text-[15px] leading-relaxed whitespace-pre-wrap break-words font-body">
                      {msg.content}
                    </div>
                  )}
                </div>
                {/* Actions Row */}
                <div className="flex items-center gap-1 mt-1 opacity-60 sm:opacity-0 group-hover/user:opacity-100 transition-opacity mr-2">
                  <button
                    onClick={() => copyMessage(msg.id, msg.content)}
                    title="Copy"
                    className="p-1.5 rounded-full text-secondary hover:bg-white/55 dark:hover:bg-white/10 hover:text-on-surface hover-lift active-press"
                  >
                    {isCopied ? <Check size={14} className="text-green-400" /> : <Copy size={14} />}
                  </button>
                  <button
                    onClick={() => {
                      setEditingMessageId(msg.id);
                      setEditText(msg.content);
                    }}
                    title="Edit"
                    className="p-1.5 rounded-full text-secondary hover:bg-white/55 dark:hover:bg-white/10 hover:text-on-surface hover-lift active-press"
                  >
                    <Pencil size={14} />
                  </button>
                </div>
              </div>
            )}
            <div className="w-7 h-7 rounded-full bg-white/40 dark:bg-black/40 flex items-center justify-center shrink-0 glass-border">
              <User size={14} className="text-secondary" />
            </div>
          </div>
        </div>
      ) : (
        /* ── ASSISTANT MESSAGE ── */
        <div className="flex flex-col mb-4">
          {(msg.content || streamingThinking || msg.thinking || toolInProgress || (msg.toolResults && msg.toolResults.length > 0)) && (
            <div className="flex flex-col">
              <div className="flex-1 min-w-0">
                {/* Inline tool call timeline stays visible outside ThinkingBlock with zero popup card styling */}
                {(toolInProgress || (msg.toolResults && msg.toolResults.length > 0)) && (
                  <ToolResultTimeline
                    toolResults={msg.toolResults}
                    activeTool={toolInProgress}
                    activeToolInput={toolInProgressInput}
                  />
                )}
                {(msg.content || streamingThinking || msg.thinking) && (
                  <div className="py-1 transition-colors duration-300">

                    {/* Show thinking block if this is the streaming message with thinking, or a saved message with thinking */}
                    {(streamingThinking || msg.thinking) && (
                      <ThinkingBlock
                        content={streamingThinking || msg.thinking || ""}
                        isStreaming={!!streamingThinking}
                      />
                    )}
                    <div className="prose dark:prose-invert max-w-none">
                      <ReactMarkdown
                        remarkPlugins={memoizedRemarkPlugins}
                        rehypePlugins={memoizedRehypePlugins}
                        components={memoizedComponents}
                      >
                        {processedContent}
                      </ReactMarkdown>
                    </div>
                  </div>
                )}
                {msg.content && webSources.length > 0 && (
                  <SourcesFooterPill sources={webSources} />
                )}
              </div>
            </div>
          )}

          {/* Copy & Voice buttons */}
          {msg.id !== "__streaming__" && msg.content && (
            <div className="mt-2 flex items-center gap-3">
              <button
                onClick={() => copyMessage(msg.id, msg.content)}
                className="flex items-center gap-1 text-xs text-secondary hover:text-on-surface opacity-60 sm:opacity-0 sm:group-hover:opacity-100 hover-lift active-press"
              >
                {isCopied ? (
                  <>
                    <Check size={12} className="text-green-400" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy size={12} />
                    Copy
                  </>
                )}
              </button>
              {onToggleSpeak && (
                <button
                  type="button"
                  onClick={() => onToggleSpeak(msg.id, msg.content)}
                  className={`flex items-center gap-1 text-xs hover-lift active-press transition-opacity cursor-pointer ${
                    isSpeaking || isLoadingVoice
                      ? "text-primary opacity-100 font-medium"
                      : "text-secondary hover:text-on-surface opacity-85 hover:opacity-100"
                  }`}
                  title={isSpeaking ? "Stop Kaori voice" : "Listen to Kaori"}
                >
                  {isLoadingVoice ? (
                    <>
                      <Loader2 size={12} className="animate-spin" />
                      Speaking…
                    </>
                  ) : isSpeaking ? (
                    <>
                      <Square size={11} className="fill-current" />
                      Stop
                    </>
                  ) : (
                    <>
                      <Volume2 size={12} />
                      Listen
                    </>
                  )}
                </button>
              )}
            </div>
          )}

          {/* Recoverable response state */}
          {(msg.stopped || msg.retryable) && (
            <div className="mt-6 mb-2 flex flex-col items-start opacity-70 animate-fade-in">
              <div className="w-full flex items-center gap-4">
                <div className="flex-1 h-[1px] bg-gradient-to-r from-[hsl(var(--border))] to-transparent"></div>
                <span className="text-[11px] font-medium text-secondary tracking-wide">
                  {msg.error ? "The request failed" : "You stopped this response"}
                </span>
                <div className="flex-1 h-[1px] bg-gradient-to-r from-transparent to-[hsl(var(--border))]"></div>
              </div>
              <div className="mt-1 flex items-center">
                <button
                  onClick={() => onRegenerate?.(msg.id)}
                  className="flex items-center justify-center w-7 h-7 rounded-full bg-transparent hover:bg-black/5 dark:hover:bg-white/10 text-secondary hover:text-on-surface transition-all active:scale-95 -ml-1"
                  title="Retry response"
                >
                  <RotateCcw size={14} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}, (prevProps, nextProps) => {
  const filesEqual = (a?: UploadFile[], b?: UploadFile[]) => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (
        a[i].url !== b[i].url ||
        a[i].data !== b[i].data ||
        a[i].name !== b[i].name ||
        a[i].type !== b[i].type ||
        a[i].detail !== b[i].detail
      ) {
        return false;
      }
    }
    return true;
  };
  const toolResultsEqual = (a?: ToolResultData[], b?: ToolResultData[]) => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (
        a[i].toolName !== b[i].toolName ||
        a[i].result !== b[i].result ||
        a[i].input !== b[i].input
      ) {
        return false;
      }
    }
    return true;
  };
  return (
    prevProps.msg.id === nextProps.msg.id &&
    prevProps.msg.content === nextProps.msg.content &&
    prevProps.isEditing === nextProps.isEditing &&
    (prevProps.isEditing ? prevProps.editText === nextProps.editText : true) &&
    prevProps.isCopied === nextProps.isCopied &&
    prevProps.isSpeaking === nextProps.isSpeaking &&
    prevProps.isLoadingVoice === nextProps.isLoadingVoice &&
    prevProps.streamingThinking === nextProps.streamingThinking &&
    prevProps.toolInProgress === nextProps.toolInProgress &&
    prevProps.toolInProgressInput === nextProps.toolInProgressInput &&
    prevProps.msg.stopped === nextProps.msg.stopped &&
    prevProps.msg.error === nextProps.msg.error &&
    prevProps.msg.retryable === nextProps.msg.retryable &&
    prevProps.msg.thinking === nextProps.msg.thinking &&
    filesEqual(prevProps.msg.files, nextProps.msg.files) &&
    toolResultsEqual(prevProps.msg.toolResults, nextProps.msg.toolResults) &&
    prevProps.onEditSubmit === nextProps.onEditSubmit &&
    prevProps.onRegenerate === nextProps.onRegenerate &&
    prevProps.onToggleSpeak === nextProps.onToggleSpeak &&
    prevProps.copyMessage === nextProps.copyMessage
  );
});
MessageRow.displayName = "MessageRow";
