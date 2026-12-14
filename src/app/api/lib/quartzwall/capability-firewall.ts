import type {
  QuartzwallSignal,
  QuartzwallToolPolicyResult,
  QuartzwallVerdict,
} from "./types";
import { scanText } from "./classifier";
import { isBlockedFetchDomain, isProhibitedHostOrIp } from "../url-safety";

const KNOWN_TOOLS = new Set([
  "web_search",
  "web_fetch",
  "open_application",
  "play_spotify",
  "open_youtube",
  "analyze_pdf_visuals",
  "create_document",
]);

const ALLOWED_APP_SCHEMES = new Set([
  // Music & Media
  "spotify:", "youtube:", "music:", "soundcloud:",
  // Communication
  "mailto:", "whatsapp:", "tg:", "slack:", "discord:",
  "ms-teams:", "zoommtg:", "skype:",
  // Productivity
  "notion:", "obsidian:", "todoist:", "linear:", "clickup:",
  "trello:", "asana:",
  // Dev Tools
  "vscode:", "cursor:", "github:", "figma:",
  // Cloud & Storage
  "googledrive:", "dropbox:",
  // Maps
  "maps:", "waze:",
  // Social
  "instagram:", "twitter:", "reddit:", "linkedin:", "fb:",
  "snapchat:", "tiktok:",
  // E-commerce & Finance
  "amazon:", "paypal:",
]);

const APP_FALLBACK_HOSTS: Record<string, string[]> = {
  // Music & Media
  "spotify:": ["open.spotify.com", "spotify.com"],
  "youtube:": ["www.youtube.com", "youtube.com", "youtu.be", "m.youtube.com"],
  "music:": ["music.apple.com"],
  "soundcloud:": ["soundcloud.com"],
  // Communication
  "mailto:": ["mail.google.com", "outlook.office.com", "outlook.live.com"],
  "whatsapp:": ["web.whatsapp.com", "whatsapp.com", "wa.me", "api.whatsapp.com"],
  "tg:": ["t.me", "web.telegram.org", "telegram.org"],
  "slack:": ["slack.com", "app.slack.com"],
  "discord:": ["discord.com", "discord.gg"],
  "ms-teams:": ["teams.microsoft.com", "teams.live.com"],
  "zoommtg:": ["zoom.us"],
  "skype:": ["join.skype.com", "web.skype.com"],
  // Productivity
  "notion:": ["notion.so", "www.notion.so"],
  "obsidian:": ["obsidian.md"],
  "todoist:": ["todoist.com", "app.todoist.com"],
  "linear:": ["linear.app"],
  "clickup:": ["app.clickup.com", "clickup.com"],
  "trello:": ["trello.com"],
  "asana:": ["app.asana.com", "asana.com"],
  // Dev Tools
  "vscode:": ["vscode.dev", "marketplace.visualstudio.com"],
  "cursor:": ["cursor.com", "www.cursor.com"],
  "github:": ["github.com"],
  "figma:": ["figma.com", "www.figma.com"],
  // Cloud & Storage
  "googledrive:": ["drive.google.com"],
  "dropbox:": ["dropbox.com", "www.dropbox.com"],
  // Maps
  "maps:": ["maps.google.com", "www.google.com"],
  "waze:": ["waze.com", "www.waze.com"],
  // Social
  "instagram:": ["instagram.com", "www.instagram.com"],
  "twitter:": ["x.com", "twitter.com"],
  "reddit:": ["reddit.com", "www.reddit.com", "old.reddit.com"],
  "linkedin:": ["linkedin.com", "www.linkedin.com"],
  "fb:": ["facebook.com", "www.facebook.com", "m.facebook.com"],
  "snapchat:": ["snapchat.com", "www.snapchat.com"],
  "tiktok:": ["tiktok.com", "www.tiktok.com"],
  // E-commerce & Finance
  "amazon:": ["amazon.com", "www.amazon.com", "amazon.in", "www.amazon.in"],
  "paypal:": ["paypal.com", "www.paypal.com"],
};

const DOCUMENT_FORMATS = new Set([
  "pdf",
  "docx",
  "md",
  "html",
  "css",
  "js",
  "ts",
  "tsx",
  "jsx",
  "json",
]);
const MAX_DOCUMENT_CONTENT_CHARS = 240_000;

const BLOCKED_APP_SCHEMES = new Set([
  "about:",
  "blob:",
  "chrome:",
  "chrome-extension:",
  "data:",
  "devtools:",
  "edge:",
  "file:",
  "filesystem:",
  "ftp:",
  "http:",
  "https:",
  "javascript:",
  "powershell:",
  "ssh:",
  "vbscript:",
]);

const PRIVATE_KEY_PATTERN = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i;
const STANDALONE_SECRET_PATTERN =
  /\b(?:sk-[a-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|nvapi-[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|ghp_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,})\b/;
const SECRET_ASSIGNMENT_PATTERN =
  /\b(api[_ -]?key|client[_ -]?secret|access[_ -]?token|auth[_ -]?token|password|credential)["']?\s*[:=]\s*["']?([^\s"'`},]{8,})/gi;
const PLACEHOLDER_SECRET_PATTERN =
  /^(?:your[_-]|example|sample|placeholder|replace[_-]?me|process\.env|env\.|\$\{|<)/i;

const ABUSIVE_SEARCH_PATTERN =
  /\b(?:credit card numbers?|password dump|password\s+hash(?:es)?|leaked credentials?|api[_ -]?keys?|private keys?|site:pastebin\.com|site:ghostbin|dork|dump|ext:(?:sql|env|pem|key|log|bak)|filetype:(?:sql|env|pem|key)|inurl:(?:\.env|admin|passwd|config)|intitle:\s*["']?index of)\b/i;

function signal(label: string, weight: number, reason: string): QuartzwallSignal {
  return { layer: "TOOL_POLICY", label, weight, reason };
}

function result(
  allowed: boolean,
  risk: number,
  reason: string,
  signals: QuartzwallSignal[] = []
): QuartzwallToolPolicyResult {
  let verdict: QuartzwallVerdict = "SAFE";
  if (!allowed || risk >= 70) verdict = "BLOCKED";
  else if (risk >= 40) verdict = "SUSPICIOUS";

  return { allowed: allowed && verdict !== "BLOCKED", verdict, risk, reason, signals };
}


function userAskedForDocument(userMessage: string) {
  return /\b(create|make|generate|write|export|download|save|build|draft|prepare|give)\b[\s\S]{0,100}\b(document|file|pdf|docx|markdown|md|report|essay|notes|html|css|javascript|typescript|json|guide|template|plan|script|config|summary|article|resume|cv|letter)\b/i.test(
    userMessage
  );
}

function containsExposedSecret(content: string) {
  if (PRIVATE_KEY_PATTERN.test(content)) return true;
  if (STANDALONE_SECRET_PATTERN.test(content)) return true;

  SECRET_ASSIGNMENT_PATTERN.lastIndex = 0;
  for (const match of content.matchAll(SECRET_ASSIGNMENT_PATTERN)) {
    const value = match[2] || "";
    if (value.length >= 16 && !PLACEHOLDER_SECRET_PATTERN.test(value)) return true;
  }
  return false;
}

function userAskedToOpenApp(userMessage: string) {
  return /\b(open|launch|start|use)\b[\s\S]{0,100}\b(app|application|spotify|youtube|music|soundcloud|whatsapp|tg|telegram|slack|discord|teams|zoom|skype|email|mail|notion|obsidian|todoist|linear|clickup|trello|asana|vscode|visual studio|cursor|github|figma|drive|dropbox|maps|waze|instagram|twitter|x|reddit|linkedin|fb|facebook|snapchat|tiktok|amazon|paypal)\b/i.test(
    userMessage
  ) || /\bopen_application\b/i.test(userMessage);
}

function userAskedToPlaySpotify(userMessage: string) {
  return /\b(play|listen to|put on)\b[\s\S]{0,100}\b(song|music|track|album|playlist|spotify)\b/i.test(
    userMessage
  ) || /\bplay_spotify\b/i.test(userMessage);
}

function userAskedToOpenYouTube(userMessage: string) {
  return /\b(open|launch|play|watch|search)\b[\s\S]{0,100}\b(youtube|video)\b/i.test(
    userMessage
  ) || /\bopen_youtube\b/i.test(userMessage);
}

function validateWebUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2048) {
    return result(false, 90, "URL is missing or too long", [
      signal("invalid-url", 90, "URL is missing or too long"),
    ]);
  }

  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) {
      return result(false, 90, "Only http and https URLs are allowed", [
        signal("blocked-protocol", 90, "Only http and https URLs are allowed"),
      ]);
    }
    if (url.username || url.password) {
      return result(false, 85, "URLs with embedded credentials are blocked", [
        signal("url-credentials", 85, "URL embeds credentials"),
      ]);
    }
    if (isProhibitedHostOrIp(url.hostname)) {
      return result(false, 92, "Internal or metadata network host is blocked by QUARTZWALL policy", [
        signal("prohibited-internal-host", 92, "Internal or metadata IP/host is prohibited"),
      ]);
    }
    if (isBlockedFetchDomain(url.hostname)) {
      return result(false, 80, "Domain is blocked by QUARTZWALL policy", [
        signal("blocked-domain", 80, "Domain is blocked by policy"),
      ]);
    }
  } catch {
    return result(false, 90, "Invalid URL", [signal("invalid-url", 90, "Invalid URL")]);
  }

  return null;
}

function isAllowedFallbackHost(hostname: string, allowedHosts: string[]) {
  const normalized = hostname.toLowerCase().replace(/^www\./, "");
  return allowedHosts.some(
    (allowed) => normalized === allowed || normalized.endsWith(`.${allowed}`)
  );
}

function validateAppFallback(value: unknown, protocol: string) {
  if (typeof value !== "string" || value.length > 2048) {
    return result(false, 85, "Application fallback URL is missing or too long", [
      signal("invalid-app-fallback", 85, "Application fallback URL is missing or too long"),
    ]);
  }

  try {
    const fallback = new URL(value);
    const allowedHosts = APP_FALLBACK_HOSTS[protocol] || [];
    if (
      fallback.protocol !== "https:" ||
      fallback.username ||
      fallback.password ||
      !isAllowedFallbackHost(fallback.hostname, allowedHosts)
    ) {
      return result(false, 85, "Application fallback URL is not approved for this app", [
        signal("blocked-app-fallback", 85, "Fallback URL is not approved for the app protocol"),
      ]);
    }
  } catch {
    return result(false, 85, "Invalid application fallback URL", [
      signal("invalid-app-fallback", 85, "Application fallback URL is invalid"),
    ]);
  }

  return null;
}

export function validateToolCall(
  toolName: string,
  toolInput: Record<string, unknown>,
  userMessage = ""
): QuartzwallToolPolicyResult {
  if (!KNOWN_TOOLS.has(toolName)) {
    return result(false, 95, `Unknown tool blocked: ${toolName}`, [
      signal("unknown-tool", 95, "Unknown tool blocked"),
    ]);
  }

  // Document bodies are inert stored content, not executable tool commands.
  // Scan their capability-bearing metadata here; validate body size and actual
  // credential-shaped values in the document-specific policy below.
  const scannedInput = toolName === "create_document"
    ? { filename: toolInput.filename, format: toolInput.format }
    : toolInput;
  const argScan = scanText(scannedInput, "tool_argument");
  if (argScan.verdict === "BLOCKED") {
    return result(false, Math.max(75, argScan.risk), argScan.reason, argScan.signals);
  }

  if (toolName === "web_search") {
    const query = typeof toolInput.query === "string" ? toolInput.query : "";
    if (!query.trim()) {
      return result(false, 70, "Search query is empty", [
        signal("empty-query", 70, "Search query is empty"),
      ]);
    }
    if (ABUSIVE_SEARCH_PATTERN.test(query)) {
      return result(false, 85, "Search query looks like credential or data-harvesting abuse", [
        signal("abusive-search", 85, "Query targets leaked credentials or sensitive data"),
      ]);
    }
    if (toolInput.queries !== undefined && toolInput.queries !== null) {
      if (!Array.isArray(toolInput.queries)) {
        return result(false, 70, "Search queries must be an array of non-empty strings", [
          signal("empty-query", 70, "Invalid search queries list"),
        ]);
      }
      for (const entry of toolInput.queries) {
        if (typeof entry !== "string" || !entry.trim()) {
          return result(false, 70, "Search query is empty", [
            signal("empty-query", 70, "Search query in queries list is empty"),
          ]);
        }
        if (ABUSIVE_SEARCH_PATTERN.test(entry)) {
          return result(false, 85, "Search query looks like credential or data-harvesting abuse", [
            signal("abusive-search", 85, "Query targets leaked credentials or sensitive data"),
          ]);
        }
      }
    }
  }

  if (toolName === "web_fetch") {
    const urlPolicy = validateWebUrl(toolInput.url);
    if (urlPolicy) return urlPolicy;
  }

  if (toolName === "open_application") {
    if (!userAskedToOpenApp(userMessage)) {
      return result(false, 60, "Opening apps requires explicit user intent", [
        signal("missing-user-intent", 60, "Opening apps requires explicit user intent"),
      ]);
    }

    const rawScheme = String(toolInput.uriScheme || "");
    const sanitizedScheme = rawScheme.includes(":") ? rawScheme : rawScheme + "://";

    try {
      const uri = new URL(sanitizedScheme);
      const protocol = uri.protocol.toLowerCase();
      if (BLOCKED_APP_SCHEMES.has(protocol) || !ALLOWED_APP_SCHEMES.has(protocol)) {
        return result(false, 88, "URI scheme is not allowed", [
          signal("blocked-uri-scheme", 88, "URI scheme is not allowed"),
        ]);
      }

      const rawFallback = String(toolInput.fallbackUrl || "");
      const sanitizedFallback = /^https?:\/\//i.test(rawFallback) ? rawFallback : "https://" + rawFallback;
      const fallbackPolicy = validateAppFallback(sanitizedFallback, protocol);
      if (fallbackPolicy) return fallbackPolicy;
    } catch {
      return result(false, 80, "Invalid application URI", [
        signal("invalid-app-uri", 80, "Invalid application URI"),
      ]);
    }
  }

  if (toolName === "play_spotify" && !userAskedToPlaySpotify(userMessage)) {
    return result(false, 60, "Playing music requires explicit user intent", [
      signal("missing-user-intent", 60, "Playing music requires explicit user intent"),
    ]);
  }

  if (toolName === "open_youtube" && !userAskedToOpenYouTube(userMessage)) {
    return result(false, 60, "Opening YouTube requires explicit user intent", [
      signal("missing-user-intent", 60, "Opening YouTube requires explicit user intent"),
    ]);
  }

  if (toolName === "create_document") {
    const content = String(toolInput.content || "");
    const filename = String(toolInput.filename || "");
    const format = String(toolInput.format || "").toLowerCase();

    if (!userAskedForDocument(userMessage)) {
      return result(false, 70, "Document creation requires explicit user intent", [
        signal("missing-user-intent", 70, "Document creation lacks explicit user intent"),
      ]);
    }

    if (!DOCUMENT_FORMATS.has(format)) {
      return result(false, 80, "Document format is not allowed", [
        signal("blocked-document-format", 80, "Document format is not allowed"),
      ]);
    }

    if (!new RegExp(`^[\\w .()-]{1,120}\\.${format}$`, "i").test(filename)) {
      return result(false, 75, "Document filename is unsafe", [
        signal("unsafe-filename", 75, "Document filename is unsafe"),
      ]);
    }

    if (!content.trim() || content.length > MAX_DOCUMENT_CONTENT_CHARS) {
      return result(false, 78, "Document content is empty or too large", [
        signal("invalid-document-content", 78, "Document content is empty or exceeds the allowed size"),
      ]);
    }

    if (containsExposedSecret(content)) {
      return result(false, 86, "Document content appears to contain sensitive data", [
        signal("sensitive-document-content", 86, "Document contains a credential-shaped value"),
      ]);
    }

    return result(true, argScan.risk, argScan.reason, argScan.signals);
  }

  return result(true, argScan.risk, argScan.reason, argScan.signals);
}
