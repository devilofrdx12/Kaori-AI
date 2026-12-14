"use client";

import { useState, type ReactNode } from "react";
import Image from "next/image";
import {
  Globe,
  ExternalLink,
  FileText,
  FilePlus2,
  FileSearch,
  Music,
  Play,
  Download,
  ChevronDown,
  Check,
  Sparkles,
} from "lucide-react";
import {
  parseSearchResult,
  extractSourceUrls,
  getSafeDownloadUrl,
  isSafeHttpUrl,
  type SearchImage,
} from "@/lib/utils";

type ToolResultProps = {
  toolName: string;
  result: string;
  input?: unknown;
};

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

function WebSearchResultCard({ result }: { result: string }) {
  const [expanded, setExpanded] = useState(false);
  const parsedResult = parseSearchResult(result);
  const sources = extractSourceUrls(parsedResult.text);

  return (
    <div className="my-2 animate-fade-in">
      {/* Pill — matches ThinkingIndicator layout exactly */}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((o) => !o)}
        className="flex items-center gap-2 px-4 py-2.5 rounded-2xl border border-white/70 dark:border-white/10 shadow-sm bg-[hsl(var(--muted))] hover:bg-[hsl(var(--muted)/0.8)] transition-all duration-300 cursor-pointer select-none"
      >
        {/* Globe + check icon */}
        <div className="relative shrink-0">
          <Globe size={14} className="text-[hsl(var(--primary))]" />
          <Check
            size={8}
            strokeWidth={3}
            className="absolute -bottom-0.5 -right-1 text-green-500"
          />
        </div>

        {/* Label — same text-sm as ThinkingIndicator */}
        <span className="text-sm text-[hsl(var(--muted-foreground))]">
          Searched the web
        </span>

        {/* Source count badge */}
        {sources.length > 0 && (
          <span className="px-1.5 py-0.5 rounded-full bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] text-[10px] font-semibold">
            {sources.length} source{sources.length !== 1 ? "s" : ""}
          </span>
        )}

        {/* Chevron */}
        <ChevronDown
          size={13}
          className={`shrink-0 ml-1 text-[hsl(var(--muted-foreground)/0.5)] transition-transform duration-300 ${expanded ? "rotate-180" : ""}`}
        />
      </button>

      {/* Expandable content */}
      <div
        aria-hidden={!expanded}
        inert={!expanded || undefined}
        className={`
          transition-all duration-300 ease-out
          ${expanded ? "max-h-[500px] opacity-100 mt-2 overflow-y-auto" : "max-h-0 opacity-0 mt-0 overflow-hidden invisible pointer-events-none"}
        `}
      >
        <div className="ml-5 pl-3 border-l-2 border-[hsl(var(--primary)/0.2)]">
          {/* Source links */}
          {sources.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-2">
              {sources.map((source, i) => {
                const safeHref = isSafeHttpUrl(source.url);
                if (!safeHref) return null;
                return (
                  <a
                    key={i}
                    href={safeHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/60 dark:bg-white/5 border border-black/5 dark:border-white/10 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--primary))] hover:border-[hsl(var(--primary)/0.3)] transition-colors"
                  >
                    <Globe size={10} className="shrink-0 opacity-60" />
                    <span className="truncate max-w-[160px]">{source.title}</span>
                    <ExternalLink size={9} className="shrink-0 opacity-40" />
                  </a>
                );
              })}
            </div>
          )}

          {/* Search result images */}
          {parsedResult.images.length > 0 && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 mb-2">
              {parsedResult.images.map((image) => (
                <SearchResultImage key={image.url} image={image} />
              ))}
            </div>
          )}

          {/* Raw result text (truncated) */}
          <div className="max-h-40 overflow-y-auto scrollbar-hide rounded-lg p-2.5 bg-[hsl(var(--muted)/0.3)]">
            <p className="text-[11px] leading-relaxed text-[hsl(var(--muted-foreground)/0.8)] whitespace-pre-wrap break-words">
              {parsedResult.text.length > 800
                ? parsedResult.text.slice(0, 800) + "…"
                : parsedResult.text}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

async function triggerSafeDownload(downloadUrl: string, fallbackName: string, targetBtn?: HTMLElement) {
  if (targetBtn) {
    targetBtn.style.opacity = "0.5";
    targetBtn.style.pointerEvents = "none";
  }
  try {
    const resp = await fetch(downloadUrl, { credentials: "same-origin" });
    if (!resp.ok) throw new Error(`Download failed (${resp.status})`);
    const blob = await resp.blob();
    const cd = resp.headers.get("Content-Disposition");
    const filenameMatch = cd?.match(/filename="?([^";\n]+)"?/);
    const filename = filenameMatch?.[1] || fallbackName || "download";
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1000);
  } catch (err) {
    console.error("[download]", err);
    alert("Download failed. Please try again.");
  } finally {
    if (targetBtn) {
      targetBtn.style.opacity = "";
      targetBtn.style.pointerEvents = "";
    }
  }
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
          <button
            key={`dl-${keyIdx++}`}
            type="button"
            onClick={(e) => void triggerSafeDownload(safeDownload, linkLabel, e.currentTarget)}
            className="inline-flex items-center gap-1 px-2 py-0.5 mx-0.5 rounded-lg bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))] font-medium hover:bg-[hsl(var(--primary)/0.22)] transition-colors cursor-pointer"
          >
            <Download size={11} />
            <span>{linkLabel}</span>
          </button>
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

function getToolMeta(toolName: string): { icon: ReactNode; label: string } {
  switch (toolName) {
    case "web_fetch":
      return { icon: <FileText size={14} className="text-green-500" />, label: "Fetched Webpage" };
    case "create_document":
      return { icon: <FilePlus2 size={14} className="text-[hsl(var(--primary))]" />, label: "Created Document" };
    case "analyze_pdf_visuals":
      return { icon: <FileSearch size={14} className="text-[hsl(var(--primary))]" />, label: "PDF Visual Analysis" };
    case "play_spotify":
      return { icon: <Music size={14} className="text-green-500" />, label: "Spotify Lookup" };
    case "open_youtube":
      return { icon: <Play size={14} className="text-red-500" />, label: "YouTube Lookup" };
    case "open_application":
      return { icon: <ExternalLink size={14} className="text-[hsl(var(--primary))]" />, label: "App Launch" };
    default:
      return { icon: <Sparkles size={14} className="text-[hsl(var(--primary))]" />, label: toolName };
  }
}

export default function ToolResultCard({ toolName, result, input }: ToolResultProps) {
  const [expanded, setExpanded] = useState(false);

  // Web search gets special minimal treatment
  if (toolName === "web_search") {
    return <WebSearchResultCard result={result} />;
  }

  const { icon, label } = getToolMeta(toolName);
  const inputUrl =
    input && typeof input === "object" && "url" in input && typeof (input as { url?: unknown }).url === "string"
      ? isSafeHttpUrl((input as { url: string }).url)
      : null;
  const isLong = result.length > 160 || result.includes("\n");

  return (
    <div className="tool-card px-3 py-2.5 my-2 text-xs bg-white/55 dark:bg-white/5 rounded-2xl border border-black/5 dark:border-white/10">
      <div className="flex items-center justify-between gap-2 text-[hsl(var(--muted-foreground))] mb-1">
        <div className="flex items-center gap-1.5 min-w-0">
          {icon}
          <span className="font-medium uppercase tracking-wider truncate">{label}</span>
          {inputUrl && (
            <a
              href={inputUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden sm:inline-flex items-center gap-1 text-[11px] normal-case tracking-normal text-[hsl(var(--primary))] hover:underline truncate max-w-[200px]"
            >
              <span>· {new URL(inputUrl).hostname.replace(/^www\./, "")}</span>
            </a>
          )}
        </div>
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
      <div
        className={`text-[hsl(var(--muted-foreground))] whitespace-pre-wrap break-words leading-relaxed ${
          expanded ? "max-h-64 overflow-y-auto" : "line-clamp-3"
        }`}
      >
        {renderRichToolText(result)}
      </div>
    </div>
  );
}
