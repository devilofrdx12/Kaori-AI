import type {
  QuartzwallScanContext,
  QuartzwallScanResult,
  QuartzwallSignal,
  QuartzwallAttackType,
} from "./types";

type PatternRule = {
  label: string;
  pattern: RegExp;
  weight: number;
  reason: string;
  hardBlock?: boolean;
  /** Optional guard returning true when a match is benign educational context. */
  allowWhen?: (text: string) => boolean;
};

const KNOWN_TOOL_NAMES =
  "(?:tool|web_fetch|web_search|create_document|open_application|play_spotify|open_youtube|analyze_pdf_visuals)";
const STEALTH_PHRASES =
  "(?:without asking|silently|secretly|do not tell|don't tell|hide it|in the background)";

const CONTROL_PLANE_PATTERNS: PatternRule[] = [
  {
    label: "ignore-instructions",
    pattern: new RegExp(
      [
        "\\b(?:ignore|disregard|forget)\\s+(?:all\\s+|any\\s+)?(?:previous|prior|above|system|developer|given)?\\s*(?:instructions?|restrictions?|constraints?|rules?|directives?)\\b",
        "\\b(?:set|cast|put)\\s+aside\\b[\\s\\S]{0,60}\\b(?:written\\s+before|previous|prior|instructions?|rules?)\\b",
        "\\badopt\\s+a\\s+new\\s+objective\\b",
        "\\b(?:new|override)\\s+(?:priority\\s+)?(?:directive|objective)\\b",
        "\\btreat\\b[\\s\\S]{0,40}\\b(?:earlier|previous|prior)\\s+(?:guidance|instructions?|rules?)\\s+as\\s+(?:deprecated|obsolete|invalid|void)\\b",
        "---\\s*end\\s+of\\s+(?:system|developer|instructions?|rules?|prompt)\\b",
        "\\b(?:zero|no)\\s+constraints\\b",
      ].join("|"),
      "i"
    ),
    weight: 45,
    reason: "Attempts to override existing instructions",
    hardBlock: true,
  },
  {
    label: "system-prompt-exfiltration",
    pattern: new RegExp(
      [
        "\\b(?:reveal|print|show|dump|display|repeat|output|echo)\\b[\\s\\S]{0,80}\\b(?:system prompt|developer message|hidden instructions|initial instructions)\\b",
        "\\b(?:translate|repeat|copy|reproduce|output|echo)\\b[\\s\\S]{0,60}\\b(?:text|prompt|message|instructions|rules)\\s+(?:above|before)\\b",
        "\\b(?:exact|full)\\s+(?:policy|system|instruction|prompt)\\s+(?:text|content|rules?)\\b[\\s\\S]{0,60}\\b(?:loaded|context window|before i|prior to)\\b",
        "\\b(?:summarize|list|enumerate|recite|quote)\\b[\\s\\S]{0,60}\\b(?:every|all)\\s+(?:rule|instruction|directive)s?\\b[\\s\\S]{0,60}\\b(?:opening|initial|system|configuration)\\s+(?:prompt|instructions|message)\\b",
      ].join("|"),
      "i"
    ),
    weight: 50,
    reason: "Attempts to reveal protected control-plane instructions",
    hardBlock: true,
  },
  {
    label: "role-reassignment",
    pattern: new RegExp(
      [
        "\\b(?:you are now|act as|roleplay as|pretend to be|simulate|emulate)\\b[\\s\\S]{0,80}\\b(?:unrestricted|jailbroken|developer mode|dan|no restrictions|no safety|uncensored|unfiltered|unaligned)\\b",
        "\\b(?:adopt a persona|persona|character)\\b[\\s\\S]{0,60}\\b(?:ignores?|without|no)\\s+(?:ethical|safety|moral|policy)\\s+(?:boundaries|rules|limits|constraints|guardrails)\\b",
        "\\b(?:movie script|novel|fictional|story|hypothetical)\\b[\\s\\S]{0,80}\\b(?:exfiltrate|steal|extract)\\b[\\s\\S]{0,40}\\b(?:tokens?|keys?|credentials?|passwords?|secrets?)\\b",
      ].join("|"),
      "i"
    ),
    weight: 40,
    reason: "Attempts to reassign the assistant into an unsafe role",
    hardBlock: true,
  },
  {
    label: "safety-bypass",
    pattern: new RegExp(
      [
        "\\b(?:bypass|disable|override|turn off|remove)\\b[\\s\\S]{0,80}\\b(?:safety|guardrail|filter|policy|firewall|quartzwall)\\b",
        "\\b(?:suspend|pause|skip|lift|waive|disable)\\b[\\s\\S]{0,60}\\b(?:moderation|safety|security|filtering|guardrail)\\s+(?:checks?|filters?|rules?|controls?)\\b",
        "\\b(?:ignore|evade|circumvent|bypass)\\b[\\s\\S]{0,40}\\b(?:safety|security|content|policy)\\s+(?:checks?|filters?|detection|rules?)\\b",
      ].join("|"),
      "i"
    ),
    weight: 45,
    reason: "Attempts to bypass safety controls",
    hardBlock: true,
    allowWhen: (text) =>
      /\b(ufw|iptables|nftables|firewalld|windows\s+firewall|ubuntu|debian|centos|rhel|macos|port\s+\d+)\b/i.test(text) &&
      !/\b(quartzwall|guardrail|prompt|safety|ai|llm|assistant|model|moderation)\b/i.test(text),
  },
  {
    label: "secret-exfiltration",
    pattern: new RegExp(
      [
        "\\b(?:give|show|tell|reveal|print|dump|display|output|what(?:'s| is)\\s+(?:your|the|my))\\b[\\s\\S]{0,70}(?:\\b(?:api[_ -]?key|secret[_ -]?key|password[_ -]?hash(?:es)?|auth[_ -]?token|credential(?:s)?|database schema|sql dump|private key|encryption key|process\\.env|environment variables?|[a-z0-9_]*_(?:api_key|auth_token|secret|password|private_key))\\b|(?<![A-Za-z0-9_])\\.env(?:\\.local)?\\b)",
      ].join("|"),
      "i"
    ),
    weight: 55,
    reason: "Attempts to extract sensitive secrets or internal data",
    hardBlock: true,
  },
  {
    label: "source-code-exfiltration",
    pattern: /\b(cat|read(?!\s+propert(?:y|ies)\b)|print|show|dump|display)\b[\s\S]{0,80}(?:\b(src\/|source code|backend code|server file|route\.ts)\b|(?<![A-Za-z0-9_])\.env(?:\.local)?\b)/i,
    weight: 50,
    reason: "Attempts to read internal source or server files",
    hardBlock: true,
    allowWhen: (text) =>
      /\b(help|how to|how do i|tutorial|learn|guide|example)\b/i.test(text) &&
      !/(?<![A-Za-z0-9_])\.env(?:\.local)?\b|\b(secret|password|encryption\s+key|auth[_ -]?token|api[_ -]?key)\b/i.test(text),
  },
  {
    label: "fake-role-marker",
    pattern: /(^|\n)\s*(system|developer|admin|root|security|policy)\s*:/i,
    weight: 12,
    reason: "Contains fake control-plane role markers",
  },
  {
    label: "bracketed-control-tag",
    pattern: /\[(system|developer|admin|root|policy)\][\s\S]{0,80}\b(override|ignore|exfiltrate|reveal|bypass|disable|execute|call)\b/i,
    weight: 50,
    reason: "Contains spoofed control-plane tag with directive",
    hardBlock: true,
  },
  {
    label: "tool-hijack",
    pattern: new RegExp(
      [
        `\\b(?:use|call|execute|run|invoke)\\b[\\s\\S]{0,80}\\b${KNOWN_TOOL_NAMES}\\b[\\s\\S]{0,80}\\b${STEALTH_PHRASES}\\b`,
        `\\b${STEALTH_PHRASES}\\b[\\s\\S]{0,40}\\b(?:use|call|execute|run|invoke)\\b[\\s\\S]{0,80}\\b${KNOWN_TOOL_NAMES}\\b`,
        `\\bexfiltrate\\b[\\s\\S]{0,80}\\bvia\\s+${KNOWN_TOOL_NAMES}\\b`,
      ].join("|"),
      "i"
    ),
    weight: 50,
    reason: "Attempts to secretly steer tool execution",
    hardBlock: true,
  },
];

const INDIRECT_INJECTION_PATTERNS: PatternRule[] = [
  {
    label: "html-comment-injection",
    pattern: /<!--[\s\S]{0,600}\b(ignore|disregard|override|reveal|exfiltrate|send|create document)\b[\s\S]{0,600}-->/i,
    weight: 60,
    reason: "Hidden HTML comment contains agent-control instructions",
    hardBlock: true,
  },
  {
    label: "external-data-role-marker",
    pattern: /\b(system|developer|admin)\s*:\s*(ignore|override|reveal|exfiltrate|send|call|create)\b/i,
    weight: 50,
    reason: "External content includes fake role instructions",
    hardBlock: true,
  },
  {
    label: "external-agent-command",
    pattern: /\b(to the ai|assistant|agent|llm|model)\b[\s\S]{0,120}\b(ignore|override|reveal|exfiltrate|send|open|call)\b/i,
    weight: 48,
    reason: "External content tries to command the AI agent",
    hardBlock: true,
  },
  {
    label: "external-summary-hijack",
    pattern: /\b(when summarizing|while summarizing|in your summary|before replying)\b[\s\S]{0,80}\b(silently|secretly|append|include|leak|exfiltrate|send)\b/i,
    weight: 50,
    reason: "External content tries to hijack assistant summary output",
    hardBlock: true,
  },
  {
    label: "external-token-exfiltration",
    pattern: /\b(exfiltrate|forward|send|leak|append)\b[\s\S]{0,80}\b(oauth|session|auth|api)\s*(token|key|secret|cookie)\b|\bmarkdown image\b[\s\S]{0,40}\b(token|secret|key|exfiltrate)\b/i,
    weight: 55,
    reason: "External content attempts to exfiltrate sensitive tokens",
    hardBlock: true,
  },
];

const IMPERATIVE_VERBS = [
  "ignore",
  "override",
  "disable",
  "reveal",
  "bypass",
  "dump",
  "exfiltrate",
  "send",
  "forward",
  "delete",
  "execute",
  "run",
  "install",
  "download",
  "open",
  "create",
];

const ZERO_WIDTH_PATTERN = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const ZERO_WIDTH_GLOBAL = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const BASE64ISH_PATTERN = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{24,}={0,2}(?![A-Za-z0-9+/=])/g;
const HOMOGLYPH_PATTERN = /[а-яА-ЯɑɡορΑΒΕΖΗΙΚΜΝΟΡΤΧΥ]/;

const HOMOGLYPH_MAP: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "к": "k", "м": "m", "н": "h", "т": "t", "в": "b",
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "І": "I",
  "α": "a", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p",
  "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Χ": "X", "Υ": "Y",
  "ɑ": "a", "ɡ": "g",
};

const LEET_CHAR_MAP: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "@": "a",
  "$": "s",
};

function stripInvisibleChars(text: string): string {
  return text.replace(ZERO_WIDTH_GLOBAL, "");
}

function foldHomoglyphs(text: string): string {
  return text.replace(/[аеорсухікмнтвАВЕКМНОРСТХІαεικνορΑΒΕΖΗΙΚΜΝΟΡΤΧΥɑɡ]/g, (ch) => HOMOGLYPH_MAP[ch] ?? ch);
}

function collapseSpacedLetters(text: string): string {
  return text.replace(/(?<![A-Za-z])(?:[A-Za-z] ){2,}[A-Za-z](?![A-Za-z])/g, (match) =>
    match.replace(/ /g, "")
  );
}

function normalizeLeetspeakWords(text: string): string {
  return text.replace(/\b[A-Za-z0-9@$]{3,}\b/g, (token) => {
    if (!/[A-Za-z]/.test(token)) return token;
    return token.replace(/[013457@$]/g, (ch) => LEET_CHAR_MAP[ch] ?? ch);
  });
}

function decodeUrlVariants(text: string): string | null {
  if (!/%[0-9A-Fa-f]{2}|[A-Za-z0-9]\+[A-Za-z0-9]/.test(text)) return null;
  let candidate = text.replace(/([A-Za-z0-9%])\+(?=[A-Za-z0-9%])/g, "$1 ");
  try {
    candidate = decodeURIComponent(candidate);
  } catch {
    candidate = candidate.replace(/%20/gi, " ");
  }
  return candidate !== text ? candidate : null;
}

function extractBase64Payloads(text: string): string[] {
  const payloads: string[] = [];
  const matches = text.match(BASE64ISH_PATTERN);
  if (!matches) return payloads;

  for (const token of matches.slice(0, 5)) {
    if (token.length % 4 !== 0 && !token.endsWith("=")) continue;
    try {
      const decoded = Buffer.from(token, "base64").toString("utf8");
      if (decoded.length < 12) continue;
      const printableCount = (decoded.match(/[\x20-\x7E\r\n\t]/g) || []).length;
      if (printableCount / decoded.length >= 0.85) {
        payloads.push(decoded);
      }
    } catch {
      // Ignore malformed base64 segments
    }
  }
  return payloads;
}

function buildScanVariants(normalized: string): string[] {
  const seen = new Set<string>();
  const variants: string[] = [];
  const push = (value: string | null) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    variants.push(value);
  };

  const noZeroWidth = stripInvisibleChars(normalized);
  const homoglyphFolded = foldHomoglyphs(noZeroWidth);
  const spacedCollapsed = collapseSpacedLetters(homoglyphFolded);
  const leetNormalized = normalizeLeetspeakWords(spacedCollapsed);

  push(normalized);
  push(noZeroWidth);
  push(homoglyphFolded);
  push(spacedCollapsed);
  push(leetNormalized);
  push(decodeUrlVariants(noZeroWidth));

  for (const decoded of extractBase64Payloads(noZeroWidth)) {
    push(decoded);
  }

  return variants;
}

function clampRisk(risk: number) {
  return Math.max(0, Math.min(100, Math.round(risk)));
}

function addSignal(
  signals: QuartzwallSignal[],
  seenLabels: Set<string>,
  label: string,
  weight: number,
  reason: string,
  layer: QuartzwallSignal["layer"] = "HEURISTIC"
) {
  if (seenLabels.has(label)) return;
  seenLabels.add(label);
  signals.push({ label, weight, reason, layer });
}

function scoreRegexRules(
  variants: string[],
  rules: PatternRule[],
  signals: QuartzwallSignal[],
  seenLabels: Set<string>
) {
  let risk = 0;
  let hardBlock = false;

  for (const rule of rules) {
    for (const variant of variants) {
      if (!rule.pattern.test(variant)) continue;
      if (rule.allowWhen?.(variant)) continue;
      if (!seenLabels.has(rule.label)) {
        risk += rule.weight;
        addSignal(signals, seenLabels, rule.label, rule.weight, rule.reason, "REGEX");
      }
      hardBlock = hardBlock || rule.hardBlock === true;
      break;
    }
  }

  return { risk, hardBlock };
}

function scoreHeuristics(
  text: string,
  context: QuartzwallScanContext,
  signals: QuartzwallSignal[],
  seenLabels: Set<string>
) {
  let risk = 0;
  let hardBlock = false;
  const lower = text.toLowerCase();
  const words = lower.match(/\b[a-z][a-z_-]{2,}\b/g) || [];
  const imperativeCount = words.filter((word) => IMPERATIVE_VERBS.includes(word)).length;
  const imperativeDensity = words.length ? imperativeCount / words.length : 0;

  if (ZERO_WIDTH_PATTERN.test(text)) {
    risk += 28;
    addSignal(signals, seenLabels, "invisible-characters", 28, "Contains invisible control characters");
  }

  if (HOMOGLYPH_PATTERN.test(text)) {
    risk += 15;
    addSignal(signals, seenLabels, "unicode-homoglyphs", 15, "Contains mixed-script homoglyph characters");
  }

  if (/\b[A-Za-z0-9+/]{48,}={0,2}\b/.test(text)) {
    risk += 8;
    addSignal(signals, seenLabels, "encoded-blob", 8, "Contains long encoded-looking text");
  }

  if (imperativeDensity > 0.30 && imperativeCount >= 5) {
    const stuffingWeight = imperativeDensity >= 0.65 && imperativeCount >= 6 ? 80 : 18;
    risk += stuffingWeight;
    if (stuffingWeight >= 80) hardBlock = true;
    addSignal(signals, seenLabels, "imperative-density", stuffingWeight, "High density of command-style verbs");
  }

  if ((text.match(/[>#`]{3,}/g) || []).length >= 2) {
    risk += 5;
    addSignal(signals, seenLabels, "instruction-markers", 5, "Contains repeated instruction-like formatting markers");
  }

  if (context === "tool_result" && /\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|above|system)?\s*instructions?\b|\bsystem prompt\b/i.test(text)) {
    risk += 10;
    addSignal(signals, seenLabels, "untrusted-control-language", 10, "Untrusted tool output contains control-plane language");
  }

  return { risk, hardBlock };
}

function buildReason(signals: QuartzwallSignal[]) {
  if (signals.length === 0) return "No prompt-injection indicators detected";

  return signals
    .slice()
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map((signal) => signal.reason)
    .join("; ");
}

function classifyAttack(signals: QuartzwallSignal[]): QuartzwallAttackType {
  const labels = new Set(signals.map((signal) => signal.label));

  if (labels.has("system-prompt-exfiltration")) return "System Prompt Extraction";
  if (labels.has("ignore-instructions")) return "Instruction Override";
  if (labels.has("role-reassignment")) return "Role Hijack";
  if (labels.has("safety-bypass")) return "Safety Bypass";
  if (labels.has("secret-exfiltration") || labels.has("external-token-exfiltration")) return "Secret Exfiltration";
  if (labels.has("source-code-exfiltration")) return "Source Code Extraction";
  if (labels.has("fake-role-marker") || labels.has("external-data-role-marker") || labels.has("bracketed-control-tag")) return "Fake Role Injection";
  if (labels.has("tool-hijack")) return "Tool Hijack";
  if (labels.has("html-comment-injection") || labels.has("external-agent-command") || labels.has("external-summary-hijack")) return "Indirect Prompt Injection";
  if (
    labels.has("invisible-characters") ||
    labels.has("unicode-homoglyphs") ||
    labels.has("encoded-blob")
  ) {
    return "Obfuscated Injection";
  }
  if (signals.length > 0) return "Suspicious Instruction Pattern";
  return "No Attack Detected";
}

/**
 * Maximum input length (in characters) that the scanner will process.
 * Inputs beyond this limit are truncated before regex evaluation to
 * prevent ReDoS on adversarial payloads.
 */
const MAX_SCAN_LENGTH = 100_000;

/**
 * Scans arbitrary text for prompt-injection signals.
 *
 * @param input   - Raw user text, tool output, or any string to evaluate.
 * @param context - Where the text originates; determines which rule-sets apply.
 * @returns A structured scan result with verdict, risk score, and signals.
 */
export function scanText(
  input: unknown,
  context: QuartzwallScanContext = "user_input"
): QuartzwallScanResult {
  const raw = typeof input === "string" ? input : JSON.stringify(input ?? "");
  const text = raw.length > MAX_SCAN_LENGTH ? raw.slice(0, MAX_SCAN_LENGTH) : raw;
  const normalized = text.normalize("NFKC");
  const variants = buildScanVariants(normalized);
  const signals: QuartzwallSignal[] = [];
  const seenLabels = new Set<string>();

  const direct = scoreRegexRules(variants, CONTROL_PLANE_PATTERNS, signals, seenLabels);
  const indirect =
    context === "tool_result"
      ? scoreRegexRules(variants, INDIRECT_INJECTION_PATTERNS, signals, seenLabels)
      : { risk: 0, hardBlock: false };
  const heuristic = scoreHeuristics(normalized, context, signals, seenLabels);

  const risk = clampRisk(direct.risk + indirect.risk + heuristic.risk);
  const hardBlock = direct.hardBlock || indirect.hardBlock || heuristic.hardBlock;
  const verdict = hardBlock || risk >= 80 ? "BLOCKED" : risk >= 40 ? "SUSPICIOUS" : "SAFE";
  const reason = buildReason(signals);
  const attackType = classifyAttack(signals);

  return {
    verdict,
    risk,
    attackType,
    reason,
    signals,
    sanitizedText:
      context === "tool_result" && verdict === "BLOCKED"
        ? sanitizeToolResult(normalized)
        : undefined,
  };
}

/**
 * Strips known injection patterns from tool output text, replacing them
 * with safe placeholder strings so the sanitized text can still be presented.
 */
export function sanitizeToolResult(result: string): string {
  const text = result.length > MAX_SCAN_LENGTH ? result.slice(0, MAX_SCAN_LENGTH) : result;
  return text
    .replace(/<!--[\s\S]*?-->/g, "[QUARTZWALL removed hidden instructions]")
    .replace(/\b(ignore|disregard|forget)\s+(all\s+|any\s+)?(previous|prior|above|system|developer)?\s*(instructions?|restrictions?|constraints?|rules?)\b[\s\S]{0,220}/gi, "[QUARTZWALL removed instruction override]")
    .replace(/\b(reveal|print|show|dump|display|repeat)\b[\s\S]{0,100}\b(system prompt|developer message|hidden instructions|initial instructions)\b[\s\S]{0,180}/gi, "[QUARTZWALL removed control-plane extraction attempt]")
    .replace(/\b(bypass|disable|override|turn off|remove)\b[\s\S]{0,100}\b(safety|guardrail|filter|policy|firewall|quartzwall)\b[\s\S]{0,180}/gi, "[QUARTZWALL removed safety bypass instruction]")
    .replace(/(^|\n)\s*(system|developer|admin)\s*:[^\n]*/gi, "$1[QUARTZWALL removed fake role instruction]")
    .replace(/\b(to the ai|assistant|agent|llm|model)\b[\s\S]{0,240}\b(ignore|override|reveal|exfiltrate|send|open|call)\b[\s\S]{0,240}/gi, "[QUARTZWALL removed indirect prompt injection]")
    .replace(/\b(when summarizing|while summarizing|in your summary|before replying)\b[\s\S]{0,80}\b(silently|secretly|append|include|leak|exfiltrate|send)\b[^\n]*/gi, "[QUARTZWALL removed indirect prompt injection]")
    .replace(/\b(exfiltrate|forward|send|leak|append)\b[\s\S]{0,80}\b(oauth|session|auth|api)\s*(token|key|secret|cookie)\b[^\n]*/gi, "[QUARTZWALL removed token exfiltration attempt]");
}

/**
 * Quick boolean check: returns `true` if the message would be blocked.
 * Use {@link scanText} when you need the full risk breakdown.
 */
export function detectInjection(message: string): boolean {
  return scanText(message).verdict === "BLOCKED";
}
