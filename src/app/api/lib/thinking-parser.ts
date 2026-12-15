export function createReasoningSummaryParser(
  onSummary: (text: string) => void,
  onAnswer: (text: string) => void
) {
  const OPEN_TAGS = ["<reasoning_summary>", "<think>", "<thought>", "<reasoning>"] as const;
  const CLOSE_TAGS = ["</reasoning_summary>", "</think>", "</thought>", "</reasoning>"] as const;
  const CLOSE_TAG_BY_OPEN: Record<string, string> = {
    "<reasoning_summary>": "</reasoning_summary>",
    "<think>": "</think>",
    "<thought>": "</thought>",
    "<reasoning>": "</reasoning>",
  };
  const ANSWER_OPEN_TAGS = ["<final_answer>", "<answer>"] as const;
  const ANSWER_CLOSE_TAGS = ["</final_answer>", "</answer>"] as const;

  let phase: "prefix" | "summary" | "answer_prefix" | "answer" | "passthrough" = "prefix";
  let activeCloseTag = "</reasoning_summary>";
  let activeAnswerCloseTag = "</final_answer>";
  let buffer = "";

  const emitBeforePartialMarkers = (markers: readonly string[], emit: (text: string) => void) => {
    const lowerBuffer = buffer.toLowerCase();
    const maxLen = Math.max(...markers.map((marker) => marker.length));
    let held = Math.min(buffer.length, maxLen - 1);
    while (held > 0) {
      const suffix = lowerBuffer.slice(-held);
      if (markers.some((marker) => marker.toLowerCase().startsWith(suffix))) {
        break;
      }
      held -= 1;
    }
    const safeLength = buffer.length - held;
    if (safeLength > 0) emit(buffer.slice(0, safeLength));
    buffer = buffer.slice(safeLength);
  };

  const push = (chunk: string) => {
    buffer += chunk;
    while (buffer) {
      if (phase === "prefix") {
        const trimmed = buffer.replace(/^\s+/, "");
        if (!trimmed) {
          if (buffer.length > 50) {
            phase = "passthrough";
            continue;
          }
          return;
        }

        const lowerTrimmed = trimmed.toLowerCase();
        let matchedTag: string | null = null;
        let isPartial = false;
        for (const tag of OPEN_TAGS) {
          if (lowerTrimmed.startsWith(tag)) {
            matchedTag = tag;
            break;
          }
          if (tag.startsWith(lowerTrimmed)) {
            isPartial = true;
          }
        }

        if (matchedTag) {
          const tagIdx = buffer.toLowerCase().indexOf(matchedTag);
          buffer = buffer.slice(tagIdx + matchedTag.length);
          activeCloseTag = CLOSE_TAG_BY_OPEN[matchedTag] || "</reasoning_summary>";
          phase = "summary";
          continue;
        }

        if (isPartial) {
          return;
        }

        phase = "passthrough";
        continue;
      }

      if (phase === "summary") {
        const lowerBuffer = buffer.toLowerCase();
        const closeAt = lowerBuffer.indexOf(activeCloseTag);
        if (closeAt >= 0) {
          onSummary(buffer.slice(0, closeAt));
          buffer = buffer.slice(closeAt + activeCloseTag.length);
          phase = "answer_prefix";
          continue;
        }

        let otherCloseAt = -1;
        let matchedOtherCloseTag = "";
        for (const ct of CLOSE_TAGS) {
          const idx = lowerBuffer.indexOf(ct);
          if (idx >= 0 && (otherCloseAt === -1 || idx < otherCloseAt)) {
            otherCloseAt = idx;
            matchedOtherCloseTag = ct;
          }
        }
        if (otherCloseAt >= 0) {
          onSummary(buffer.slice(0, otherCloseAt));
          buffer = buffer.slice(otherCloseAt + matchedOtherCloseTag.length);
          phase = "answer_prefix";
          continue;
        }

        emitBeforePartialMarkers(CLOSE_TAGS, onSummary);
        return;
      }

      if (phase === "answer_prefix") {
        const trimmed = buffer.replace(/^\s+/, "");
        if (!trimmed) {
          if (buffer.length > 50) {
            phase = "passthrough";
            continue;
          }
          return;
        }

        const lowerTrimmed = trimmed.toLowerCase();
        let matchedAnswerTag: string | null = null;
        let isPartial = false;
        for (const tag of ANSWER_OPEN_TAGS) {
          if (lowerTrimmed.startsWith(tag)) {
            matchedAnswerTag = tag;
            break;
          }
          if (tag.startsWith(lowerTrimmed)) {
            isPartial = true;
          }
        }

        if (matchedAnswerTag) {
          const tagIdx = buffer.toLowerCase().indexOf(matchedAnswerTag);
          buffer = buffer.slice(tagIdx + matchedAnswerTag.length);
          activeAnswerCloseTag = matchedAnswerTag === "<answer>" ? "</answer>" : "</final_answer>";
          phase = "answer";
          continue;
        }

        if (isPartial) {
          return;
        }

        phase = "passthrough";
        continue;
      }

      if (phase === "answer") {
        const lowerBuffer = buffer.toLowerCase();
        let closeAt = -1;
        let matchedCloseTag = "";
        for (const tag of ANSWER_CLOSE_TAGS) {
          const idx = lowerBuffer.indexOf(tag);
          if (idx >= 0 && (closeAt === -1 || idx < closeAt)) {
            closeAt = idx;
            matchedCloseTag = tag;
          }
        }

        if (closeAt >= 0) {
          onAnswer(buffer.slice(0, closeAt));
          buffer = buffer.slice(closeAt + matchedCloseTag.length);
          phase = "passthrough";
          continue;
        }

        emitBeforePartialMarkers([activeAnswerCloseTag], onAnswer);
        return;
      }

      if (phase === "passthrough") {
        const lowerBuffer = buffer.toLowerCase();
        let earliestIdx = -1;
        let matchedTag = "";
        for (const tag of OPEN_TAGS) {
          const idx = lowerBuffer.indexOf(tag);
          if (idx >= 0 && (earliestIdx === -1 || idx < earliestIdx)) {
            earliestIdx = idx;
            matchedTag = tag;
          }
        }

        if (earliestIdx >= 0) {
          if (earliestIdx > 0) {
            onAnswer(buffer.slice(0, earliestIdx));
          }
          buffer = buffer.slice(earliestIdx + matchedTag.length);
          activeCloseTag = CLOSE_TAG_BY_OPEN[matchedTag] || "</think>";
          phase = "summary";
          continue;
        }

        emitBeforePartialMarkers(OPEN_TAGS, onAnswer);
        return;
      }

      return;
    }
  };

  return {
    push,
    flush() {
      if (!buffer) return;
      if (phase === "summary") onSummary(buffer);
      else onAnswer(buffer);
      buffer = "";
    },
  };
}
