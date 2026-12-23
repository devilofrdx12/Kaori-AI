"use client";

import { useState, type ReactNode } from "react";
import Image from "next/image";
import {
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FilePlus2,
  FileSearch,
  FileText,
  Globe,
  Loader2,
  Music,
  Play,
  Sparkles,
} from "lucide-react";
import {
  extractSourceUrls,
  getSafeDownloadUrl,
  isSafeHttpUrl,
  parseSearchResult,
  type SearchImage,
} from "@/lib/utils";
import type { ToolResultData } from "./types";
import ThinkingIndicator, { formatToolInputHint } from "./thinking-indicator";

type ToolResultProps = {
  toolName: string;
  result: unknown;
  input?: unknown;
};

export function normalizeToolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === null || result === undefined) return "";
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function getHostnameLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function SafeDownloadButton({
  downloadUrl,
  label,
  compact = false,
}: {
  downloadUrl: string;
  label: string;
  compact?: boolean;
}) {
  const [downloading, setDownloading] = useState(false);
  const [failed, setFailed] = useState(false);

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    setFailed(false);
    try {
      const resp = await fetch(downloadUrl, { credentials: "same-origin" });
      if (!resp.ok) throw new Error(`Download failed (${resp.status})`);
      const blob = await resp.blob();
      const cd = resp.headers.get("Content-Disposition");
      const filenameMatch = cd?.match(/filename="?([^";\n]+)"?/);
      const filename = filenameMatch?.[1] || label || "download";
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(objectUrl);
        a.remove();
      }, 1000);
    } catch {
      setFailed(true);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => void handleDownload()}
        disabled={downloading}
        className={`inline-flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] font-medium hover:bg-[hsl(var(--primary)/0.18)] disabled:opacity-60 transition-colors cursor-pointer ${
          compact ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs"
        }`}
      >
        {downloading ? <Loader2 size={11} className="animate-spin shrink-0" /> : <Download size={11} className="shrink-0" />}
        <span className="truncate max-w-[220px]">{label}</span>
      </button>
      {failed && (
        <span role="alert" className="text-[11px] text-red-600 dark:text-red-400">
          Download failed
        </span>
      )}
    </span>
  );
}

function SearchResultImage({ image }: { image: SearchImage }) {
  const [failed, setFailed] = useState(false);
  const safeUrl = isSafeHttpUrl(image.url);
  if (failed || !safeUrl) return null;

  return (
    <a href={safeUrl} target="_blank" rel="noopener noreferrer" className="relative block aspect-video overflow-hidden rounded-lg bg-black/5 dark:bg-white/5">
      <Image
        unoptimized
        src={`/api/tools/image-proxy?url=${encodeURIComponent(safeUrl)}`}
        alt={image.alt}
        fill
        sizes="(max-width: 640px) 50vw, 180px"
        className="object-cover transition-transform hover:scale-105"
        onError={() => setFailed(true)}
      />
    </a>
  );
}

function extractDocumentDownloads(result: string): Array<{ label: string; url: string }> {
  const origin = typeof window !== "undefined" ? window.location.origin : "https://kaori.local";
  const linkRegex = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  const downloads: Array<{ label: string; url: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(result)) !== null) {
    const safeDownload = getSafeDownloadUrl(match[2], origin);
    if (safeDownload) {
      downloads.push({ label: match[1], url: safeDownload });
    }
  }
  return downloads;
}

function renderRichToolText(text: string): ReactNode[] {
  const origin = typeof window !== "undefined" ? window.location.origin : "https://kaori.local";
  const tokenRegex = /\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>]+)/g;
  const parts: ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index));
    }

    if (match[1] !== undefined && match[2] !== undefined) {
      const linkLabel = match[1];
      const rawHref = match[2];
      const safeDownload = getSafeDownloadUrl(rawHref, origin);
      const safeHttp = isSafeHttpUrl(rawHref);
      if (safeDownload) {
        parts.push(
          <SafeDownloadButton
            key={`dl-${keyIdx++}`}
            downloadUrl={safeDownload}
            label={linkLabel}
            compact
          />
        );
      } else if (safeHttp) {
        parts.push(
          <a
            key={`lk-${keyIdx++}`}
            href={safeHttp}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[hsl(var(--primary))] underline underline-offset-2 hover:opacity-80 break-all"
          >
            {linkLabel}
          </a>
        );
      } else {
        parts.push(match[0]);
      }
    } else if (match[3] !== undefined) {
      const safeHttp = isSafeHttpUrl(match[3]);
      if (safeHttp) {
        parts.push(
          <a
            key={`url-${keyIdx++}`}
            href={safeHttp}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[hsl(var(--primary))] underline underline-offset-2 hover:opacity-80 break-all"
          >
            {match[3]}
          </a>
        );
      } else {
        parts.push(match[0]);
      }
    }

    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx));
  }
  return parts;
}

function getToolMeta(toolName: string): { icon: ReactNode; label: string; completedLabel: string } {
  switch (toolName) {
    case "web_search":
      return {
        icon: <Globe size={13} className="text-[hsl(var(--muted-foreground))] shrink-0" />,
        label: "Searched the web",
        completedLabel: "Searched the web",
      };
    case "web_fetch":
      return {
        icon: <FileText size={13} className="text-[hsl(var(--muted-foreground))] shrink-0" />,
        label: "Fetched Webpage",
        completedLabel: "Read webpage",
      };
    case "create_document":
      return {
        icon: <FilePlus2 size={13} className="text-[hsl(var(--muted-foreground))] shrink-0" />,
        label: "Created Document",
        completedLabel: "Created document",
      };
    case "analyze_pdf_visuals":
      return {
        icon: <FileSearch size={13} className="text-[hsl(var(--muted-foreground))] shrink-0" />,
        label: "PDF Visual Analysis",
        completedLabel: "Analyzed PDF visuals",
      };
    case "play_spotify":
      return {
        icon: <Music size={13} className="text-green-600 dark:text-green-400 shrink-0" />,
        label: "Spotify Lookup",
        completedLabel: "Searched Spotify",
      };
    case "open_youtube":
      return {
        icon: <Play size={13} className="text-red-500 shrink-0" />,
        label: "YouTube Lookup",
        completedLabel: "Searched YouTube",
      };
    case "open_application":
      return {
        icon: <ExternalLink size={13} className="text-[hsl(var(--muted-foreground))] shrink-0" />,
        label: "App Launch",
        completedLabel: "Prepared app launch",
      };
    default:
      return {
        icon: <Sparkles size={13} className="text-[hsl(var(--muted-foreground))] shrink-0" />,
        label: toolName,
        completedLabel: toolName,
      };
  }
}

export function collectUniqueSources(toolResults?: ToolResultData[]): Array<{ title: string; url: string }> {
  if (!toolResults || toolResults.length === 0) return [];
  const seen = new Set<string>();
  const sources: Array<{ title: string; url: string }> = [];
  for (const tr of toolResults) {
    if (tr.toolName !== "web_search") continue;
    const parsed = parseSearchResult(normalizeToolResultText(tr.result));
    for (const source of extractSourceUrls(parsed.text)) {
      const safe = isSafeHttpUrl(source.url);
      if (!safe || seen.has(safe)) continue;
      seen.add(safe);
      sources.push({ title: source.title, url: safe });
    }
  }
  return sources;
}

export function SourcesFooterPill({ sources }: { sources: Array<{ title: string; url: string }> }) {
  const [open, setOpen] = useState(false);
  if (sources.length === 0) return null;

  return (
    <div className="mt-2.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-[hsl(var(--muted)/0.75)] hover:bg-[hsl(var(--muted))] border border-[hsl(var(--border)/0.7)] text-[11px] font-medium text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors cursor-pointer"
      >
        <span className="flex items-center -space-x-1.5" aria-hidden="true">
          {sources.slice(0, 3).map((src) => {
            const letter = getHostnameLabel(src.url).charAt(0).toUpperCase() || "?";
            return (
              <span
                key={src.url}
                className="w-4 h-4 rounded-full bg-[hsl(var(--foreground)/0.88)] text-[hsl(var(--background))] ring-1 ring-[hsl(var(--background))] text-[9px] font-semibold flex items-center justify-center"
              >
                {letter}
              </span>
            );
          })}
        </span>
        <span>
          {sources.length} source{sources.length !== 1 ? "s" : ""}
        </span>
      </button>

      {open && (
        <div className="mt-2 pl-3 border-l border-[hsl(var(--border))] flex flex-wrap gap-x-4 gap-y-1.5">
          {sources.map((source) => (
            <a
              key={source.url}
              href={source.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--primary))] transition-colors max-w-full"
            >
              <Globe size={11} className="shrink-0 opacity-60" />
              <span className="truncate max-w-[200px]">{source.title}</span>
              <span className="text-[10px] opacity-60 shrink-0">· {getHostnameLabel(source.url)}</span>
              <ExternalLink size={9} className="shrink-0 opacity-40" />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function WebSearchInlineDetails({ result }: { result: string }) {
  const parsedResult = parseSearchResult(result);
  const sources = extractSourceUrls(parsedResult.text);
  return (
    <div className="pl-5 pt-1 pb-1.5 space-y-2">
      {sources.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {sources.map((source, i) => {
            const safeHref = isSafeHttpUrl(source.url);
            if (!safeHref) return null;
            return (
              <a
                key={`${safeHref}-${i}`}
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--primary))] transition-colors"
              >
                <span className="truncate max-w-[180px]">{source.title}</span>
                <ExternalLink size={9} className="shrink-0 opacity-40" />
              </a>
            );
          })}
        </div>
      )}

      {parsedResult.images.length > 0 && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {parsedResult.images.map((image) => (
            <SearchResultImage key={image.url} image={image} />
          ))}
        </div>
      )}

      {parsedResult.text && (
        <p className="text-[11px] leading-relaxed text-[hsl(var(--muted-foreground)/0.85)] whitespace-pre-wrap break-words max-h-40 overflow-y-auto scrollbar-hide">
          {parsedResult.text.length > 800
            ? parsedResult.text.slice(0, 800) + "…"
            : parsedResult.text}
        </p>
      )}
    </div>
  );
}

function InlineTimelineStep({ toolName, result, input }: ToolResultProps) {
  const [expanded, setExpanded] = useState(false);
  const text = normalizeToolResultText(result);
  const { icon, label, completedLabel } = getToolMeta(toolName);
  const hint = formatToolInputHint(toolName, input);

  const isSearch = toolName === "web_search";
  const parsedSearch = isSearch ? parseSearchResult(text) : null;
  const searchSources = parsedSearch ? extractSourceUrls(parsedSearch.text) : [];
  const docDownloads = toolName === "create_document" ? extractDocumentDownloads(text) : [];
  const hasDetails = isSearch
    ? searchSources.length > 0 || (parsedSearch?.images.length ?? 0) > 0 || parsedSearch!.text.length > 0
    : text.length > 0;
  const isLong = !isSearch && (text.length > 160 || text.includes("\n"));

  return (
    <div className="py-0.5">
      <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))] min-w-0">
        <Check size={12} strokeWidth={2.5} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
        {icon}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => hasDetails && setExpanded((prev) => !prev)}
          className={`flex items-center gap-1.5 min-w-0 text-left hover:text-[hsl(var(--foreground))] transition-colors ${
            hasDetails ? "cursor-pointer" : "cursor-default"
          }`}
        >
          <span className="font-medium truncate">
            {toolName === "create_document" ? label : completedLabel}
          </span>
          {hint && <span className="opacity-70 truncate max-w-[220px]">· {hint}</span>}
        </button>
        <div className="ml-auto flex items-center gap-2 shrink-0">
          {isSearch && searchSources.length > 0 && (
            <span className="text-[11px] opacity-65">
              {searchSources.length} result{searchSources.length !== 1 ? "s" : ""}
            </span>
          )}
          {docDownloads.map((dl) => (
            <SafeDownloadButton key={dl.url} downloadUrl={dl.url} label={dl.label} compact />
          ))}
          {isLong && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="text-[11px] font-medium text-[hsl(var(--primary))] hover:underline cursor-pointer"
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="mt-1">
          {isSearch ? (
            <WebSearchInlineDetails result={text} />
          ) : (
            <div className="pl-5 pt-0.5 pb-1.5 text-[11px] leading-relaxed text-[hsl(var(--muted-foreground)/0.88)] whitespace-pre-wrap break-words max-h-56 overflow-y-auto scrollbar-hide">
              {renderRichToolText(text)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ToolResultTimeline({
  toolResults,
  activeTool,
  activeToolInput,
}: {
  toolResults?: ToolResultData[];
  activeTool?: string | null;
  activeToolInput?: unknown;
}) {
  const [expanded, setExpanded] = useState(false);
  const completed = toolResults ?? [];
  const totalSources = collectUniqueSources(completed).length;

  // Always keep generated document download buttons one click away even when collapsed.
  const documentDownloads = completed.flatMap((tr) =>
    tr.toolName === "create_document" ? extractDocumentDownloads(normalizeToolResultText(tr.result)) : []
  );

  if (completed.length === 0 && !activeTool) return null;

  // State 1: running inline before any completed tool step exists
  if (completed.length === 0 && activeTool) {
    return (
      <div className="mb-1.5">
        <ThinkingIndicator toolName={activeTool} input={activeToolInput} inline />
      </div>
    );
  }

  // Single completed step with no active tool — clean single borderless line
  if (completed.length === 1 && !activeTool) {
    const only = completed[0];
    return (
      <div className="mb-1.5 animate-fade-in">
        <ToolResultCard toolName={only.toolName} result={only.result} input={only.input} />
      </div>
    );
  }

  const headerParts = [
    `Worked through ${completed.length} step${completed.length !== 1 ? "s" : ""}`,
  ];
  if (totalSources > 0) {
    headerParts.push(`${totalSources} source${totalSources !== 1 ? "s" : ""}`);
  }

  return (
    <div className="mb-1.5 animate-fade-in">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="inline-flex items-center gap-1.5 py-1 text-[13px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors cursor-pointer select-none"
      >
        <FileText size={13} className="opacity-75 shrink-0" />
        <span>{headerParts.join(" · ")}</span>
        <ChevronRight
          size={13}
          className={`opacity-60 transition-transform duration-200 ${expanded ? "rotate-90" : ""}`}
        />
      </button>

      {!expanded && documentDownloads.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 mt-1 mb-0.5">
          {documentDownloads.map((dl) => (
            <SafeDownloadButton key={dl.url} downloadUrl={dl.url} label={dl.label} compact />
          ))}
        </div>
      )}

      {!expanded && activeTool && (
        <div className="mt-0.5">
          <ThinkingIndicator toolName={activeTool} input={activeToolInput} inline />
        </div>
      )}

      <div
        aria-hidden={!expanded}
        inert={!expanded || undefined}
        className={expanded ? "block mt-1 ml-1.5 pl-3 border-l border-[hsl(var(--border))] space-y-0.5" : "hidden"}
      >
        {completed.map((tr, i) => (
          <InlineTimelineStep
            key={`step-${tr.toolName}-${i}`}
            toolName={tr.toolName}
            result={tr.result}
            input={tr.input}
          />
        ))}
        {activeTool && (
          <div className="pt-0.5">
            <ThinkingIndicator toolName={activeTool} input={activeToolInput} inline />
          </div>
        )}
      </div>
    </div>
  );
}

export default function ToolResultCard({ toolName, result, input }: ToolResultProps) {
  const [expanded, setExpanded] = useState(false);
  const text = normalizeToolResultText(result);
  const { icon, label } = getToolMeta(toolName);
  const hint = formatToolInputHint(toolName, input);

  if (toolName === "web_search") {
    const parsedResult = parseSearchResult(text);
    const sources = extractSourceUrls(parsedResult.text);

    return (
      <div className="py-0.5 animate-fade-in">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((o) => !o)}
          className="inline-flex items-center gap-1.5 py-0.5 text-[13px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors cursor-pointer select-none max-w-full"
        >
          {icon}
          <span className="shrink-0">Searched the web</span>
          {hint && <span className="opacity-70 truncate max-w-[200px]">· {hint}</span>}
          {sources.length > 0 && (
            <span className="opacity-70 shrink-0">
              · {sources.length} source{sources.length !== 1 ? "s" : ""}
            </span>
          )}
          <ChevronRight
            size={13}
            className={`opacity-55 shrink-0 transition-transform duration-200 ${expanded ? "rotate-90" : ""}`}
          />
        </button>

        <div
          aria-hidden={!expanded}
          inert={!expanded || undefined}
          className={expanded ? "mt-1 ml-1.5 border-l border-[hsl(var(--border))]" : "hidden"}
        >
          <WebSearchInlineDetails result={text} />
        </div>
      </div>
    );
  }

  const inputUrl =
    input && typeof input === "object" && "url" in input && typeof (input as { url?: unknown }).url === "string"
      ? isSafeHttpUrl((input as { url: string }).url)
      : null;
  const docDownloads = toolName === "create_document" ? extractDocumentDownloads(text) : [];
  const isLong = text.length > 160 || text.includes("\n");

  return (
    <div className="py-0.5 animate-fade-in text-xs text-[hsl(var(--muted-foreground))]">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          {icon}
          <span className="font-medium truncate">{label}</span>
          {inputUrl ? (
            <a
              href={inputUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden sm:inline-flex items-center gap-1 text-[11px] text-[hsl(var(--primary))] hover:underline truncate max-w-[200px]"
            >
              <span>· {getHostnameLabel(inputUrl)}</span>
            </a>
          ) : hint && toolName !== "create_document" ? (
            <span className="opacity-70 truncate max-w-[200px]">· {hint}</span>
          ) : null}
        </div>
        {docDownloads.map((dl) => (
          <SafeDownloadButton key={dl.url} downloadUrl={dl.url} label={dl.label} compact />
        ))}
        {isLong && (
          <button
            type="button"
            onClick={() => setExpanded((o) => !o)}
            className="shrink-0 text-[11px] font-medium text-[hsl(var(--primary))] hover:underline cursor-pointer"
          >
            {expanded ? "Show less" : "Show more"}
          </button>
        )}
      </div>

      {(expanded || (docDownloads.length === 0 && !isLong && text.trim().length > 0)) && (
        <div
          className={`mt-1 ml-1.5 pl-3 border-l border-[hsl(var(--border))] whitespace-pre-wrap break-words leading-relaxed ${
            expanded ? "max-h-64 overflow-y-auto" : "line-clamp-3"
          }`}
        >
          {renderRichToolText(text)}
        </div>
      )}
    </div>
  );
}
