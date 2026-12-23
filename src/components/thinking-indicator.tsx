"use client";

import {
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
import Image from "next/image";
import { isSafeHttpUrl } from "@/lib/utils";

export function formatToolInputHint(toolName: string, input?: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;

  if (toolName === "web_search") {
    if (typeof record.query === "string" && record.query.trim()) {
      return `"${record.query.trim().slice(0, 72)}"`;
    }
    if (Array.isArray(record.queries)) {
      const first = record.queries.find((q): q is string => typeof q === "string" && q.trim().length > 0);
      if (first) return `"${first.trim().slice(0, 72)}"`;
    }
    return null;
  }

  if (toolName === "web_fetch" && typeof record.url === "string") {
    const safeUrl = isSafeHttpUrl(record.url);
    if (!safeUrl) return null;
    try {
      const parsed = new URL(safeUrl);
      const host = parsed.hostname.replace(/^www\./, "");
      const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.slice(0, 28) : "";
      return `${host}${path}`;
    } catch {
      return null;
    }
  }

  if (toolName === "create_document") {
    if (typeof record.filename === "string" && record.filename.trim()) {
      return record.filename.trim().slice(0, 64);
    }
    if (typeof record.title === "string" && record.title.trim()) {
      return record.title.trim().slice(0, 64);
    }
    return null;
  }

  if (toolName === "play_spotify" && typeof record.songName === "string" && record.songName.trim()) {
    return record.songName.trim().slice(0, 64);
  }

  if (toolName === "open_youtube" && typeof record.videoName === "string" && record.videoName.trim()) {
    return record.videoName.trim().slice(0, 64);
  }

  if (toolName === "open_application" && typeof record.appName === "string" && record.appName.trim()) {
    return record.appName.trim().slice(0, 48);
  }

  return null;
}

function getToolIndicatorMeta(toolName: string): { icon: React.ReactNode; label: string } {
  switch (toolName) {
    case "web_search":
      return {
        icon: <Globe size={13} className="text-[hsl(var(--primary))] shrink-0" />,
        label: "Searching the web…",
      };
    case "web_fetch":
      return {
        icon: <FileText size={13} className="text-[hsl(var(--primary))] shrink-0" />,
        label: "Reading webpage…",
      };
    case "create_document":
      return {
        icon: <FilePlus2 size={13} className="text-[hsl(var(--primary))] shrink-0" />,
        label: "Creating document…",
      };
    case "analyze_pdf_visuals":
      return {
        icon: <FileSearch size={13} className="text-[hsl(var(--primary))] shrink-0" />,
        label: "Analyzing PDF visuals…",
      };
    case "play_spotify":
      return {
        icon: <Music size={13} className="text-green-600 dark:text-green-400 shrink-0" />,
        label: "Searching Spotify…",
      };
    case "open_youtube":
      return {
        icon: <Play size={13} className="text-red-500 shrink-0" />,
        label: "Searching YouTube…",
      };
    case "open_application":
      return {
        icon: <ExternalLink size={13} className="text-[hsl(var(--primary))] shrink-0" />,
        label: "Preparing app launch…",
      };
    default:
      return {
        icon: <Sparkles size={13} className="text-[hsl(var(--primary))] shrink-0" />,
        label: `Using ${toolName}…`,
      };
  }
}

export default function ThinkingIndicator({
  toolName,
  input,
  inline = false,
}: {
  toolName?: string;
  input?: unknown;
  inline?: boolean;
}) {
  const toolMeta = toolName ? getToolIndicatorMeta(toolName) : null;
  const hint = toolName ? formatToolInputHint(toolName, input) : null;

  if (inline && toolMeta) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-2 py-1 text-[13px] leading-snug min-w-0 animate-fade-in"
      >
        {toolMeta.icon}
        <span className="inline-tool-shimmer truncate">
          {toolMeta.label.replace(/…$/, "")}
          {hint ? ` · ${hint}` : "…"}
        </span>
        <span className="w-1.5 h-1.5 rounded-full bg-[hsl(var(--primary))] shrink-0 animate-pulse" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 px-4 py-2 animate-fade-in">
      <div className="w-7 h-7 rounded-full overflow-hidden shrink-0 border border-white/70 dark:border-white/10 shadow-sm">
        <Image src="/kaori-avatar.png" alt="Kaori" width={28} height={28} className="w-full h-full object-cover" />
      </div>
      <div className="flex items-center gap-2 py-1 text-[13px] text-[hsl(var(--muted-foreground))] min-w-0">
        {toolMeta ? (
          <>
            {toolMeta.icon}
            <span className="inline-tool-shimmer truncate">
              {toolMeta.label}
              {hint ? ` · ${hint}` : ""}
            </span>
          </>
        ) : (
          <>
            <Loader2 size={13} className="text-[hsl(var(--primary))] animate-spin shrink-0" />
            <span>Thinking…</span>
          </>
        )}
      </div>
    </div>
  );
}
