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

function getToolIndicatorMeta(toolName: string): { icon: React.ReactNode; label: string } {
  switch (toolName) {
    case "web_search":
      return {
        icon: <Globe size={14} className="text-[hsl(var(--primary))] animate-pulse" />,
        label: "Searching the web…",
      };
    case "web_fetch":
      return {
        icon: <FileText size={14} className="text-[hsl(var(--primary))] animate-pulse" />,
        label: "Reading webpage…",
      };
    case "create_document":
      return {
        icon: <FilePlus2 size={14} className="text-[hsl(var(--primary))] animate-pulse" />,
        label: "Creating document…",
      };
    case "analyze_pdf_visuals":
      return {
        icon: <FileSearch size={14} className="text-[hsl(var(--primary))] animate-pulse" />,
        label: "Analyzing PDF visuals…",
      };
    case "play_spotify":
      return {
        icon: <Music size={14} className="text-green-500 animate-pulse" />,
        label: "Searching Spotify…",
      };
    case "open_youtube":
      return {
        icon: <Play size={14} className="text-red-500 animate-pulse" />,
        label: "Searching YouTube…",
      };
    case "open_application":
      return {
        icon: <ExternalLink size={14} className="text-[hsl(var(--primary))] animate-pulse" />,
        label: "Preparing app launch…",
      };
    default:
      return {
        icon: <Sparkles size={14} className="text-[hsl(var(--primary))] animate-pulse" />,
        label: `Using ${toolName}…`,
      };
  }
}

export default function ThinkingIndicator({ toolName }: { toolName?: string }) {
  const toolMeta = toolName ? getToolIndicatorMeta(toolName) : null;
  return (
    <div className="flex items-center gap-3 px-4 py-2 animate-fade-in">
      <div className="w-7 h-7 rounded-full overflow-hidden shrink-0 border border-white/70 dark:border-white/10 shadow-sm">
        <Image src="/kaori-avatar.png" alt="Kaori" width={28} height={28} className="w-full h-full object-cover" />
      </div>
      <div className="flex items-center gap-2 px-4 py-2.5 rounded-2xl thinking-shimmer border border-white/70 dark:border-white/10 shadow-sm">
        {toolMeta ? (
          <>
            {toolMeta.icon}
            <span className="text-sm text-[hsl(var(--muted-foreground))]">
              {toolMeta.label}
            </span>
          </>
        ) : (
          <>
            <Loader2 size={14} className="text-[hsl(var(--primary))] animate-spin" />
            <span className="text-sm text-[hsl(var(--muted-foreground))]">Thinking…</span>
          </>
        )}
      </div>
    </div>
  );
}
