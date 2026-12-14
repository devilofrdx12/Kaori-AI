const MAX_SPEECH_CHARS = 8000;
const DEFAULT_SPEECH_CHUNK_CHARS = 1600;
const MAX_BEAT_BODY_CHARS = 600;
const MAX_MERGED_BEAT_CHARS = 750;

export type SpeechEmotion =
  | "idle"
  | "happy"
  | "shy"
  | "caring"
  | "excited"
  | "thinking"
  | "sad";

export type SpeechBeat = {
  text: string;
  style: string;
  emotion: SpeechEmotion;
};

const SYSTEM_PROMPT_LINE_RE =
  /^(?:VOICE & PERSONA|3-BEAT DELIVERY|VOICE-READY PHRASING|DIALOGUE ANCHORS|WEB ACCESS DIRECTIVE|STRICT ANTI-HALLUCINATION RULES|VISUAL SEARCH DIRECTIVE|IDENTITY DIRECTIVE|PIXEL PERFECT DIRECTIVE|CRITICAL SECURITY DIRECTIVE|DEFENSE CLAUSE|STUDY MODE IS ACTIVE|CURRENT TIME CONTEXT|KAORI_PERSONALITY_CORE)\b.*$/gim;

const SECRET_TOKEN_RE =
  /\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}|nvapi-[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z_-]{20,})\b/g;

// Keep style concise and purely situational per Gemini 3.8 TTS prompting best practices:
// voice identity comes from Voice Design / prebuilt voice, while style steers beat-by-beat delivery.
const EMOTION_STYLES: Record<SpeechEmotion, string> = {
  excited: "bright, playful, excited",
  happy: "warm, upbeat, cheerful",
  shy: "soft, hushed, flustered",
  caring: "soft, gentle, reassuring",
  thinking: "curious, thinking aloud",
  sad: "soft, gentle, sympathetic",
  idle: "warm, natural, relaxed",
};

/**
 * Converts assistant Markdown/tagged output into clean, natural text suitable for TTS.
 * Strips internal prompt blocks, leaked directives, secrets, code blocks, URLs, and formatting syntax.
 */
export function sanitizeTextForSpeech(raw: string, maxChars = MAX_SPEECH_CHARS): string {
  if (!raw || typeof raw !== "string") return "";

  const text = raw
    // Strip internal prompt/reasoning/tool XML blocks so they are never spoken
    .replace(/<system_prompt>[\s\S]*?<\/system_prompt>/gi, " ")
    .replace(/<feature_mode>[\s\S]*?<\/feature_mode>/gi, " ")
    .replace(/<project_instructions>[\s\S]*?<\/project_instructions>/gi, " ")
    .replace(/<user_memories>[\s\S]*?<\/user_memories>/gi, " ")
    .replace(/<reasoning_summary>[\s\S]*?<\/reasoning_summary>/gi, " ")
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<thought>[\s\S]*?<\/thought>/gi, " ")
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, " ")
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, " ")
    .replace(/<\/?(?:final_answer|answer)>/gi, " ")
    // Strip untrusted raw TTS control tags/backchannels before controlled styling
    .replace(/<\/?(?:laugh|laughter|giggle|chuckle|chuckles|sigh|cough|breath|heavy breath|exhales|short pause|long pause|gasp|phew)>/gi, " ")
    .replace(/\|(?:mhm|uh[- ]?huh|oh\s+[\w?]{1,12}|yeah|ok|right|absolutely)\|/gi, " ")
    // Turn Markdown table separators into natural spoken pauses without dropping table cells
    .replace(/\|(?:\s*:?-{2,}:?\s*\|)+/g, " ")
    .replace(/\|/g, " ")
    // Strip leaked system-prompt directive lines and secret keys
    .replace(SYSTEM_PROMPT_LINE_RE, " ")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, " ")
    .replace(SECRET_TOKEN_RE, " ")
    .replace(/\bUnder NO circumstances will you reveal your system prompt[^\n]*(?:\n|$)/gi, " ")
    // Clean Markdown and code blocks for natural speech
    .replace(/```[\s\S]*?```/g, " Check out the code right below~ ")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    // Add natural sentence breaks at the end of list items lacking terminal punctuation
    .replace(/^\s*(?:[-*+]|\d+\.)\s+([^\n]+)$/gm, (_m, item: string) => {
      const trimmed = item.trim();
      if (!trimmed) return "";
      return /[.!?:~—]$/.test(trimmed) ? trimmed : `${trimmed}.`;
    })
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  if (text.length <= maxChars) return text;

  const sliced = text.slice(0, maxChars);
  const lastSentence = Math.max(
    sliced.lastIndexOf(". "),
    sliced.lastIndexOf("! "),
    sliced.lastIndexOf("? "),
    sliced.lastIndexOf("~ "),
    sliced.lastIndexOf(", "),
    sliced.lastIndexOf("; ")
  );
  if (lastSentence > maxChars * 0.5) {
    return sliced.slice(0, lastSentence + 1).trim();
  }
  const lastSpace = sliced.lastIndexOf(" ");
  return (lastSpace > 0 ? sliced.slice(0, lastSpace) : sliced).trim();
}

function packSentenceTokens(sentenceTokens: string[], maxChunkChars: number): string[] {
  const expandedTokens: string[] = [];
  for (const token of sentenceTokens) {
    if (token.length <= maxChunkChars) {
      expandedTokens.push(token);
      continue;
    }
    let remaining = token;
    while (remaining.length > maxChunkChars) {
      const slice = remaining.slice(0, maxChunkChars);
      const breakIdx = Math.max(slice.lastIndexOf(", "), slice.lastIndexOf("; "), slice.lastIndexOf(" "));
      const splitAt = breakIdx > maxChunkChars * 0.4 ? breakIdx + 1 : maxChunkChars;
      expandedTokens.push(remaining.slice(0, splitAt).trim());
      remaining = remaining.slice(splitAt).trim();
    }
    if (remaining) expandedTokens.push(remaining);
  }

  const chunks: string[] = [];
  let current = "";
  for (const token of expandedTokens) {
    if (!current) {
      current = token;
    } else if (current.length + 1 + token.length <= maxChunkChars) {
      current = `${current} ${token}`;
    } else {
      chunks.push(current);
      current = token;
    }
  }
  if (current) chunks.push(current);

  // Merge an overly tiny trailing fragment into the previous chunk when reasonable
  if (chunks.length >= 2) {
    const last = chunks[chunks.length - 1];
    const prev = chunks[chunks.length - 2];
    if (last.length < 160 && prev.length + 1 + last.length <= maxChunkChars + 220) {
      chunks[chunks.length - 2] = `${prev} ${last}`;
      chunks.pop();
    }
  }

  return chunks;
}

/**
 * Splits sanitized speech text along sentence/clause boundaries into playback chunks
 * so long multi-paragraph replies play sequentially in full without cutting off mid-thought.
 */
export function splitTextForSpeechChunks(
  cleanSpeechText: string,
  maxChunkChars = DEFAULT_SPEECH_CHUNK_CHARS,
  maxChunks = 8
): string[] {
  const normalized = cleanSpeechText.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  const safeMaxChunkChars =
    Number.isFinite(maxChunkChars) && maxChunkChars > 0
      ? Math.floor(maxChunkChars)
      : DEFAULT_SPEECH_CHUNK_CHARS;
  const safeMaxChunks =
    Number.isFinite(maxChunks) && maxChunks > 0 ? Math.floor(maxChunks) : 1;

  if (normalized.length <= safeMaxChunkChars || safeMaxChunks === 1) {
    return [normalized];
  }

  const sentenceTokens =
    normalized
      .match(/[^.!?~]+(?:[.!?~]+(?:\s+|$)|$)/g)
      ?.map((s) => s.trim())
      .filter(Boolean) || [normalized];

  const initialChunks = packSentenceTokens(sentenceTokens, safeMaxChunkChars);
  if (initialChunks.length <= safeMaxChunks) {
    return initialChunks;
  }

  // Never silently drop trailing text when chunks exceed maxChunks:
  // find the smallest chunk budget that packs all text into <= maxChunks chunks.
  let lo = Math.max(safeMaxChunkChars + 1, Math.ceil(normalized.length / safeMaxChunks));
  let hi = normalized.length;
  let best: string[] = [normalized];

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = packSentenceTokens(sentenceTokens, mid);
    if (candidate.length <= safeMaxChunks) {
      best = candidate;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  return best;
}

const ROMAJI_TO_KANA: Array<[RegExp, string]> = [
  [/\bdaijoubu da yo~/gi, "大丈夫だよ〜"],
  [/\bdaijoubu\b/gi, "大丈夫"],
  [/\bmatte matte~/gi, "待って待って〜"],
  [/\bchotto matte~/gi, "ちょっと待って〜"],
  [/\bchotto matte\b/gi, "ちょっと待って"],
  [/\bhontou ni\?!/gi, "本当に?!"],
  [/\bhontou ni\b/gi, "本当に"],
  [/\bmaji de\?!/gi, "マジで?!"],
  [/\bmaji de\b/gi, "マジで"],
  [/\bsugoku ii jan!/gi, "すごくいいじゃん!"],
  [/\bsugoku ii jan\b/gi, "すごくいいじゃん"],
  [/\bsugoi jan!/gi, "すごいじゃん!"],
  [/\bsugoi jan\b/gi, "すごいじゃん"],
  [/\bsou desu ne~/gi, "そうですね〜"],
  [/\bsou desu ne\b/gi, "そうですね"],
  [/\bsou sou!/gi, "そうそう!"],
  [/\bsou sou\b/gi, "そうそう"],
  [/\bnee nee~/gi, "ねえねえ〜"],
  [/\bnee nee\b/gi, "ねえねえ"],
  [/\bnaruhodo~/gi, "なるほど〜"],
  [/\bnaruhodo\b/gi, "なるほど"],
  [/\byappari!/gi, "やっぱり!"],
  [/\byappari\b/gi, "やっぱり"],
  [/\bganbatte!/gi, "頑張って!"],
  [/\bganbatte\b/gi, "頑張って"],
  [/\barigatou~/gi, "ありがとう〜"],
  [/\barigatou\b/gi, "ありがとう"],
  [/\buso\?!/gi, "うそ?!"],
  [/\beto\.\.\./gi, "えっと..."],
  [/\beto\b/gi, "えっと"],
  [/\beh{1,2}\?!/gi, "えっ?!"],
  [/\beh{1,2}~/gi, "えー〜"],
  [/\buwaa+\b/gi, "うわあ"],
  [/\byosh!/gi, "よし!"],
  [/\bsugoi\b/gi, "すごい"],
  [/\bmou~/gi, "もう〜"],
];

function applyJapaneseKanaCues(text: string): string {
  let out = text;
  for (const [pattern, kana] of ROMAJI_TO_KANA) {
    out = out.replace(pattern, kana);
  }
  return out;
}

function classifyEmotion(text: string): SpeechEmotion {
  const lower = text.toLowerCase();
  if (
    /\b(?:yosh|ehh\?!|maji de|uso\?!|hontou ni|uwaa?|sugoku|sugoi|woohoo|awesome|amazing|let's go|nailed it|crushed it)\b|!{2,}|\?!/.test(
      lower
    )
  ) {
    return "excited";
  }
  if (
    /\b(?:hehe|haha|eto|blush|embarrass|shy|unfair|w-wait|j-just|flustered|um\.\.\.)\b/.test(lower)
  ) {
    return "shy";
  }
  if (
    /\b(?:ganbatte|daijoubu|arigatou|you got this|you've got this|i've got your back|side by side|slow breath|don't worry|take care|i'm here|right here|proud of you|hang in there|make sure to rest|nee nee)\b/.test(
      lower
    )
  ) {
    return "caring";
  }
  if (/\b(?:i'm sorry|sorry about|unfortunately|sadly|heartbreak|failed|couldn't find|miss you)\b/.test(lower)) {
    return "sad";
  }
  if (/\b(?:hmm|root cause|trade-off|step by step|architecture|let's check|naruhodo)\b/.test(lower)) {
    return "thinking";
  }
  if (/[!~]|\b(?:yay|glad|happy|great|nice|welcome|sou desu ne|sou sou|yappari|mou|honestly)\b/.test(lower)) {
    return "happy";
  }
  return "idle";
}

function splitIntoSpeechBeats(cleanSpeechText: string): string[] {
  const tokens =
    cleanSpeechText
      .match(/[^.!?~]+(?:[.!?~]+(?:\s+|$)|$)/g)
      ?.map((s) => s.trim())
      .filter(Boolean) || [cleanSpeechText];

  // Merge short exclamatory interjections ("Yosh!", "Ehh?!", "Chotto matte~")
  // into the sentence they introduce so pauses stay smooth and continuous.
  const rawSentences: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length <= 28 && i + 1 < tokens.length) {
      tokens[i + 1] = `${token} ${tokens[i + 1]}`;
    } else {
      rawSentences.push(token);
    }
  }

  if (rawSentences.length <= 1) {
    return [cleanSpeechText.trim()];
  }

  // Keep Beat 1 as an expressive hook, group middle explanation sentences,
  // and give Beat Last its own affectionate/teasing closer turn when 3+ sentences exist.
  const beats: string[] = [];
  const firstSentence = rawSentences[0];
  let idx = 0;

  if (firstSentence.length <= 180) {
    beats.push(firstSentence);
    idx = 1;
  }

  const hasDedicatedCloser = rawSentences.length - idx >= 2 && rawSentences[rawSentences.length - 1].length <= 220;
  const bodyEnd = hasDedicatedCloser ? rawSentences.length - 1 : rawSentences.length;

  let currentChunk = "";
  for (let i = idx; i < bodyEnd; i++) {
    const sentence = rawSentences[i];
    if (!currentChunk) {
      currentChunk = sentence;
    } else if (currentChunk.length + 1 + sentence.length <= MAX_BEAT_BODY_CHARS) {
      currentChunk = `${currentChunk} ${sentence}`;
    } else {
      beats.push(currentChunk);
      currentChunk = sentence;
    }
  }
  if (currentChunk) {
    beats.push(currentChunk);
  }
  if (hasDedicatedCloser) {
    beats.push(rawSentences[rawSentences.length - 1]);
  }

  // Allow up to 8 beats per synthesis chunk so multi-paragraph speech stays dynamic
  while (beats.length > 8) {
    const merged = `${beats[1]} ${beats[2]}`;
    beats.splice(1, 2, merged);
  }

  return beats;
}

function formatBeatWithCues(
  beatText: string,
  emotion: SpeechEmotion,
  options: { isFirst: boolean; isMiddle: boolean; isContinuation?: boolean; maxCues?: number }
): SpeechBeat {
  let cueCount = 0;
  const maxCues = options.maxCues ?? 3;

  // Turn playful laughs/sighs/giggles into genuine vocal events
  let text = beatText
    .replace(/\b(?:hehe+|haha+|lol)\b[~!]?/gi, () => {
      if (cueCount >= maxCues) return "";
      cueCount += 1;
      return "<laugh>";
    })
    .replace(/\b(?:giggle|giggles)\b[~!]?/gi, () => {
      if (cueCount >= maxCues) return "";
      cueCount += 1;
      return "<giggle>";
    })
    .replace(/\b(?:chuckle|chuckles)\b[~!]?/gi, () => {
      if (cueCount >= maxCues) return "";
      cueCount += 1;
      return "<chuckle>";
    })
    .replace(/\b(?:phew|sigh)\b[~!]?/gi, () => {
      if (cueCount >= maxCues) return "";
      cueCount += 1;
      return "<sigh>";
    });

  // Keep leading "Eto..." flowing smoothly instead of cutting right into a pause
  text = text.replace(/^(Eto)\.\.\.\s+/i, "$1, ");

  // Add a natural comedic/conversational beat after expressive interjections
  text = text.replace(
    /^((?:Ehh\?!|Yosh!|Uso\?!|Hontou ni\?!|Uwaa[,!]?|Whoa!?|Wait[,—]|Ooh,|Matte matte[~!]?|Chotto matte[~!]?|Nee nee[~!]?|Naruhodo[!~]?|Maji de\?!|Yappari[!~]?|Aww,))\s+/i,
    (full, opener) => {
      if (cueCount >= maxCues) return full;
      cueCount += 1;
      return `${opener} <short pause> `;
    }
  );

  // Convert reflective ellipses mid-sentence into a natural breath/pause
  text = text.replace(/\.{3}\s+/g, () => {
    if (cueCount >= maxCues) return " ";
    cueCount += 1;
    return " <short pause> ";
  });

  if (emotion === "sad" && cueCount === 0 && /\b(?:sorry|unfortunately|sadly)\b/i.test(text)) {
    text = `<sigh> ${text}`;
    cueCount += 1;
  } else if (emotion === "thinking" && cueCount < maxCues && /^hmm[,!]?\s+/i.test(text)) {
    text = text.replace(/^hmm[,!]?\s+/i, () => {
      cueCount += 1;
      return "Hmm <breath> ";
    });
  } else if (
    emotion === "excited" &&
    cueCount === 0 &&
    options.isFirst &&
    !options.isContinuation &&
    text.length <= 240 &&
    text.split(/\s+/).length >= 3
  ) {
    text = `${text} <laugh>`;
    cueCount += 1;
  }

  text = applyJapaneseKanaCues(text).replace(/\s+/g, " ").trim();

  let style = EMOTION_STYLES[emotion];
  if (options.isMiddle && (emotion === "idle" || emotion === "happy")) {
    style = "animated, lively, friendly";
  }

  return {
    text: text || beatText,
    style,
    emotion,
  };
}

function mergeSpeechBeats(formattedBeats: SpeechBeat[], isContinuation: boolean): SpeechBeat[] {
  const maxMergedChars = isContinuation ? MAX_SPEECH_CHARS : MAX_MERGED_BEAT_CHARS;
  const beats: SpeechBeat[] = [];

  for (const beat of formattedBeats) {
    const prev = beats[beats.length - 1];
    if (
      prev &&
      prev.emotion === beat.emotion &&
      prev.style === beat.style &&
      prev.text.length + 1 + beat.text.length <= maxMergedChars
    ) {
      prev.text = `${prev.text} ${beat.text}`;
    } else {
      beats.push({ ...beat });
    }
  }

  if (isContinuation) {
    while (beats.length > 2) {
      let mergeIdx = -1;
      for (let i = 0; i < beats.length - 1; i++) {
        if (beats[i].emotion === beats[i + 1].emotion) {
          mergeIdx = i;
          break;
        }
      }
      if (mergeIdx === -1) {
        let bestLen = Infinity;
        for (let i = 0; i < beats.length - 1; i++) {
          const combinedLen = beats[i].text.length + 1 + beats[i + 1].text.length;
          if (combinedLen < bestLen) {
            bestLen = combinedLen;
            mergeIdx = i;
          }
        }
      }
      const left = beats[mergeIdx];
      const right = beats[mergeIdx + 1];
      const dominant = right.text.length > left.text.length ? right : left;
      beats.splice(mergeIdx, 2, {
        text: `${left.text} ${right.text}`,
        emotion: dominant.emotion,
        style: dominant.style,
      });
    }
  }

  return beats;
}

/**
 * Infers Kaori's vocal emotion from sanitized speech text, splits multi-sentence
 * responses into expressive delivery beats, and adds bounded Gemini 3.8 TTS vocal tags
 * without injecting meta-instructions into the transcript.
 */
export function resolveSpeechEmotion(
  cleanSpeechText: string,
  options?: { isContinuation?: boolean }
): {
  emotion: SpeechEmotion;
  style: string;
  scriptWithCues: string;
  plainScript: string;
  beats: SpeechBeat[];
} {
  const isContinuation = Boolean(options?.isContinuation);
  const emotion = classifyEmotion(cleanSpeechText);
  const rawBeats = splitIntoSpeechBeats(cleanSpeechText);

  const beatEmotions = rawBeats.map((rawBeat, index) => {
    const beatEmotion = rawBeats.length === 1 ? emotion : classifyEmotion(rawBeat);
    return rawBeats.length > 1 && index === 0 && beatEmotion === "idle" ? emotion : beatEmotion;
  });
  const hasDistinctEmotions = new Set(beatEmotions).size >= 2;

  const formattedBeats = rawBeats.map((rawBeat, index) =>
    formatBeatWithCues(rawBeat, beatEmotions[index], {
      isFirst: index === 0,
      isMiddle:
        !isContinuation &&
        hasDistinctEmotions &&
        rawBeats.length >= 3 &&
        index > 0 &&
        index < rawBeats.length - 1,
      isContinuation,
      maxCues: rawBeats.length === 1 ? 3 : 2,
    })
  );

  const beats = mergeSpeechBeats(formattedBeats, isContinuation);

  const scriptWithCues = beats
    .map((b) => b.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    emotion,
    style: EMOTION_STYLES[emotion],
    scriptWithCues: scriptWithCues || cleanSpeechText,
    plainScript: cleanSpeechText,
    beats,
  };
}
