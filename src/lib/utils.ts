export type SearchImage = { url: string; alt: string };

const IMAGE_MARKER = "KAORI_SEARCH_IMAGES_JSON:";

export function parseSearchResult(result: string): { text: string; images: SearchImage[] } {
  const markerIndex = result.lastIndexOf(IMAGE_MARKER);
  if (markerIndex < 0) return { text: result, images: [] };

  const text = result.slice(0, markerIndex).trim();
  try {
    const parsed = JSON.parse(result.slice(markerIndex + IMAGE_MARKER.length).trim());
    if (!Array.isArray(parsed)) return { text, images: [] };
    const images = parsed.filter(
      (image): image is SearchImage =>
        image !== null &&
        typeof image === "object" &&
        typeof image.url === "string" &&
        /^https?:\/\//i.test(image.url) &&
        typeof image.alt === "string"
    ).slice(0, 6);
    return { text, images };
  } catch {
    return { text, images: [] };
  }
}

export function isSafeHttpUrl(href: unknown): string | null {
  if (typeof href !== "string") return null;
  const trimmed = href.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Normalizes and validates same-origin document download links under `/api/download/<id>`,
 * blocking `..` path traversal, encoded slashes, and cross-origin URLs.
 */
export function getSafeDownloadUrl(href: unknown, baseOrigin = "https://kaori.local"): string | null {
  if (typeof href !== "string") return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.includes("\\")) return null;
  try {
    const parsed = new URL(trimmed, baseOrigin);
    if (parsed.origin !== baseOrigin) return null;
    if (!parsed.pathname.startsWith("/api/download/")) return null;
    if (/%2f|%5c/i.test(parsed.pathname)) return null;
    const docSegment = parsed.pathname.slice("/api/download/".length);
    if (!docSegment || docSegment.includes("/") || docSegment === "." || docSegment === "..") {
      return null;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function cleanExtractedUrl(raw: string): { url: string; hostname: string } | null {
  let cleaned = raw.trim().replace(/^[<"'`]+/, "").replace(/[.,;:!?'"`>]+$/, "");
  // Strip unmatched trailing ) or ] (e.g. "(https://example.com).") while preserving balanced Wikipedia parens
  while (cleaned.endsWith(")") || cleaned.endsWith("]")) {
    const closing = cleaned[cleaned.length - 1];
    const opening = closing === ")" ? "(" : "[";
    const openCount = cleaned.split(opening).length - 1;
    const closeCount = cleaned.split(closing).length - 1;
    if (closeCount <= openCount) break;
    cleaned = cleaned.slice(0, -1).replace(/[.,;:!?'"`>]+$/, "");
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return {
      url: parsed.toString(),
      hostname: parsed.hostname.replace(/^www\./, ""),
    };
  } catch {
    return null;
  }
}

/** Extracts source URLs from web search / fetch result text while preserving titles. */
export function extractSourceUrls(text: string): { title: string; url: string }[] {
  if (!text) return [];
  const structuredSources: { title: string; url: string }[] = [];
  const lines = text.split(/\r?\n/);
  let pendingTitle: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^──\s*(?:END\s+)?SOURCE\b/i.test(line)) {
      pendingTitle = null;
      continue;
    }
    const inlineTitleUrl = /^Title:\s*(.+?)\s+(?:URL|Source):\s*(https?:\/\/\S+)/i.exec(line);
    if (inlineTitleUrl) {
      const cleaned = cleanExtractedUrl(inlineTitleUrl[2]);
      if (cleaned) {
        structuredSources.push({
          title: inlineTitleUrl[1].trim() || cleaned.hostname,
          url: cleaned.url,
        });
      }
      pendingTitle = null;
      continue;
    }
    const titleMatch = /^Title:\s*(.+)$/i.exec(line);
    if (titleMatch) {
      pendingTitle = titleMatch[1].trim() || null;
      continue;
    }
    const urlMatch = /^(?:URL|Source):\s*(https?:\/\/\S+)/i.exec(line);
    if (urlMatch) {
      const cleaned = cleanExtractedUrl(urlMatch[1]);
      if (cleaned) {
        structuredSources.push({
          title: pendingTitle || cleaned.hostname,
          url: cleaned.url,
        });
      }
      pendingTitle = null;
    }
  }

  const dedupe = (items: { title: string; url: string }[]) => {
    const seen = new Set<string>();
    return items.filter((item) => {
      if (seen.has(item.url)) return false;
      seen.add(item.url);
      return true;
    }).slice(0, 10);
  };

  if (structuredSources.length > 0) {
    return dedupe(structuredSources);
  }

  const fallbackSources: { title: string; url: string }[] = [];
  const markdownLinkRegex = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = markdownLinkRegex.exec(text)) !== null) {
    const cleaned = cleanExtractedUrl(match[2]);
    if (cleaned) {
      fallbackSources.push({
        title: match[1].trim() || cleaned.hostname,
        url: cleaned.url,
      });
    }
  }

  const bareUrlRegex = /(https?:\/\/[^\s<>]+)/g;
  while ((match = bareUrlRegex.exec(text)) !== null) {
    const cleaned = cleanExtractedUrl(match[1]);
    if (cleaned) {
      fallbackSources.push({
        title: cleaned.hostname,
        url: cleaned.url,
      });
    }
  }

  return dedupe(fallbackSources);
}

const THINKING_TAG_REGEX = /<(think|thought|reasoning|reasoning_summary)>([\s\S]*?)<\/\1>/gi;
const ANSWER_WRAPPER_TAG_REGEX = /<\/?(?:answer|final_answer)>/gi;
const TOOL_CALL_XML_REGEX = /<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi;

function splitFencedSegments(text: string): Array<{ isFence: boolean; text: string }> {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const segments: Array<{ isFence: boolean; text: string }> = [];
  let buffer: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flush = (isFence: boolean) => {
    if (buffer.length > 0) {
      segments.push({ isFence, text: buffer.join("\n") });
      buffer = [];
    }
  };

  for (const line of lines) {
    if (!inFence) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch && !(openMatch[1][0] === "`" && (openMatch[2] || "").includes("`"))) {
        flush(false);
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        buffer.push(line);
        continue;
      }
      buffer.push(line);
    } else {
      buffer.push(line);
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        flush(true);
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  flush(inFence);
  return segments;
}

export function stripXmlToolCalls(text: string): string {
  if (!text || !/<tool_call>/i.test(text)) return text;
  return splitFencedSegments(text)
    .map((seg) => (seg.isFence ? seg.text : seg.text.replace(TOOL_CALL_XML_REGEX, "")))
    .join("\n")
    .trim();
}

/**
 * Extracts `<think>`, `<thought>`, `<reasoning>`, and `<reasoning_summary>` blocks
 * globally and case-insensitively outside fenced code blocks, strips `<answer>`/`<final_answer>`
 * wrapper tags and `<tool_call>` XML, and combines with any pre-existing thinking string.
 */
export function extractThinkingAndContent(
  rawContent: string,
  existingThinking?: string
): { content: string; thinking?: string } {
  if (typeof rawContent !== "string") {
    return { content: "", thinking: existingThinking };
  }

  const extractedThoughts: string[] = [];
  const cleanedSegments = splitFencedSegments(rawContent).map((seg) => {
    if (seg.isFence) return seg.text;

    let part = seg.text.replace(TOOL_CALL_XML_REGEX, "");
    part = part.replace(THINKING_TAG_REGEX, (_full, _tag: string, inner: string) => {
      const trimmedInner = inner.trim();
      if (trimmedInner) extractedThoughts.push(trimmedInner);
      return "";
    });
    part = part.replace(ANSWER_WRAPPER_TAG_REGEX, "");
    return part;
  });

  const content = cleanedSegments.join("\n").trim();
  const baseThinking = existingThinking?.trim() || "";
  const extraThoughts = extractedThoughts.filter((t) => !baseThinking.includes(t));
  const combinedThinking = [baseThinking, ...extraThoughts].filter(Boolean).join("\n\n").trim();

  return {
    content,
    thinking: combinedThinking || undefined,
  };
}
