import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import net from "node:net";
import type { Agent, RequestInit as UndiciRequestInit } from "undici";

const MAX_REDIRECTS = 3;

export const BLOCKED_FETCH_DOMAINS = [
  "pastebin.com",
  "ghostbin.co",
  "hastebin.com",
  "0bin.net",
  "evil.com",
  "attacker.io",
] as const;

export function isPrivateIpv4(ip: string): boolean {
  const rawParts = ip.split(".");
  if (rawParts.length !== 4) return true;
  const parts = rawParts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // RFC 6598 CGNAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) || // RFC 6890 IETF Protocol Assignments
    (a === 192 && b === 0 && c === 2) || // RFC 5737 TEST-NET-1
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // RFC 2544 Benchmarking
    (a === 198 && b === 51 && c === 100) || // RFC 5737 TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // RFC 5737 TEST-NET-3
    a >= 224
  );
}

function parseTrailingIpv4ToHextets(token: string): [number, number] | null {
  const parts = token.split(".");
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255 || String(value) !== part) return null;
    octets.push(value);
  }

  return [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
}

function parseIpv6Segment(tokens: string[], allowTrailingIpv4: boolean): number[] | null {
  const hextets: number[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const isLast = i === tokens.length - 1;

    if (isLast && allowTrailingIpv4 && token.includes(".")) {
      const ipv4Hextets = parseTrailingIpv4ToHextets(token);
      if (!ipv4Hextets) return null;
      hextets.push(ipv4Hextets[0], ipv4Hextets[1]);
      continue;
    }

    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    hextets.push(parseInt(token, 16));
  }

  return hextets;
}

function parseIpv6Hextets(rawIp: string): number[] | null {
  const ip = rawIp.trim().toLowerCase();
  if (!ip || ip.includes("%")) return null;

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  if (doubleColonParts.length === 1) {
    const tokens = doubleColonParts[0].split(":");
    const hextets = parseIpv6Segment(tokens, true);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const [leftRaw, rightRaw] = doubleColonParts;
  const leftTokens = leftRaw ? leftRaw.split(":") : [];
  const rightTokens = rightRaw ? rightRaw.split(":") : [];

  const leftHextets = parseIpv6Segment(leftTokens, false);
  const rightHextets = parseIpv6Segment(rightTokens, rightTokens.length > 0);
  if (!leftHextets || !rightHextets) return null;

  const totalExplicit = leftHextets.length + rightHextets.length;
  if (totalExplicit >= 8) return null;

  const zeroCount = 8 - totalExplicit;
  return [...leftHextets, ...new Array<number>(zeroCount).fill(0), ...rightHextets];
}

function hextetsToIpv4(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

export function isPrivateIpv6(ip: string): boolean {
  const h = parseIpv6Hextets(ip);
  if (!h) return true;

  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;

  // Unspecified ::/128 and Loopback ::1/128
  if (h.every((word) => word === 0)) return true;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) {
    return isPrivateIpv4(hextetsToIpv4(h6, h7));
  }

  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765 / RFC 6890)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true;
  }

  // Discard-Only 100::/64 (RFC 6666)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // Unique Local fc00::/7 (0xfc00..0xfdff)
  if ((h0 & 0xfe00) === 0xfc00) return true;

  // Link-Local fe80::/10 (0xfe80..0xfebf)
  if ((h0 & 0xffc0) === 0xfe80) return true;

  // Site-Local fec0::/10 (0xfec0..0xfeff)
  if ((h0 & 0xffc0) === 0xfec0) return true;

  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) return true;

  // Teredo 2001:0000::/32, Benchmarking 2001:0002::/48, Documentation 2001:0db8::/32
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8 || (h1 === 0x0002 && h2 === 0x0000))) {
    return true;
  }

  // 6to4 2002::/16 (embedded IPv4 in words 1 & 2)
  if (h0 === 0x2002) {
    return isPrivateIpv4(hextetsToIpv4(h1, h2));
  }

  // NAT64 0064:ff9b::/96 and 0064:ff9b:0001::/48
  if (h0 === 0x0064 && h1 === 0xff9b) {
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    if (h2 === 0x0001) return true;
  }

  return false;
}

export function isPrivateIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) return isPrivateIpv6(ip);
  return true;
}

function isHostnameAllowed(hostname: string): boolean {
  const allowlistEnv = process.env.ALLOWED_FETCH_HOSTS;
  if (!allowlistEnv || !allowlistEnv.trim()) return true;

  const allowlist = allowlistEnv
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/\.+$/, ""))
    .filter(Boolean);

  if (allowlist.length === 0) return true;

  return allowlist.some((allowed) => {
    if (allowed.startsWith(".")) {
      const suffix = allowed.slice(1);
      return Boolean(suffix) && (hostname === suffix || hostname.endsWith(allowed));
    }
    return hostname === allowed;
  });
}

/**
 * Result of URL validation — includes the resolved IP to pin fetches against
 * DNS rebinding.  All fields are frozen strings so the validated result cannot
 * be mutated between validation and fetch (TOCTOU).
 */
export type ValidatedUrl = {
  /** The full, validated href (immutable snapshot). */
  readonly href: string;
  /** Original hostname from the URL (lowercase, bracket-stripped). */
  readonly hostname: string;
  /** The first resolved IP address, or the literal IP from the URL. */
  readonly resolvedAddress: string;
};

export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

export function isBlockedFetchDomain(rawHostname: string): boolean {
  const normalized = normalizeHostname(rawHostname).replace(/^www\./, "");
  if (!normalized) return false;
  return BLOCKED_FETCH_DOMAINS.some(
    (domain) => normalized === domain || normalized.endsWith(`.${domain}`)
  );
}

export function isProhibitedHostOrIp(rawHostname: string): boolean {
  const normalized = normalizeHostname(rawHostname);
  if (!normalized) return true;

  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "metadata.google.internal" ||
    normalized === "metadata.goog" ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".local") ||
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    normalized === "::1"
  ) {
    return true;
  }

  return net.isIP(normalized) ? isPrivateIp(normalized) : false;
}

export async function assertPublicHttpUrl(rawUrl: unknown): Promise<ValidatedUrl> {
  if (typeof rawUrl !== "string" || rawUrl.length > 2048) {
    throw new Error("Invalid URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Invalid protocol");
  }

  if (parsed.username || parsed.password) {
    throw new Error("URL credentials are not allowed");
  }

  const normalizedHostname = normalizeHostname(parsed.hostname);

  if (!normalizedHostname) {
    throw new Error("Invalid URL");
  }

  if (!isHostnameAllowed(normalizedHostname)) {
    throw new Error("Hostname is not allowed by configured allowlist");
  }

  if (isProhibitedHostOrIp(normalizedHostname)) {
    throw new Error("Fetching internal networks is prohibited");
  }

  if (isBlockedFetchDomain(normalizedHostname)) {
    throw new Error("Domain is blocked by QUARTZWALL policy");
  }

  if (!net.isIP(normalizedHostname) && parsed.hostname !== normalizedHostname) {
    parsed.hostname = normalizedHostname;
  }

  // IP-literal URL: validate directly, no DNS resolution needed.
  if (net.isIP(normalizedHostname)) {
    return Object.freeze({
      href: parsed.href,
      hostname: normalizedHostname,
      resolvedAddress: normalizedHostname,
    });
  }

  // Hostname URL: resolve DNS once and pin the result.
  let addresses;
  try {
    addresses = await lookup(normalizedHostname, { all: true, verbatim: true });
  } catch {
    throw new Error("Unable to resolve URL host");
  }

  if (!addresses.length || addresses.some(({ address }) => isPrivateIp(address))) {
    throw new Error("Fetching internal networks is prohibited");
  }

  // Return an immutable snapshot — prevents mutation between validation and fetch.
  return Object.freeze({
    href: parsed.href,
    hostname: normalizedHostname,
    resolvedAddress: addresses[0].address,
  });
}

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

export function createPinnedLookup(pinnedHostname: string, pinnedAddress: string) {
  const cleanPinnedHost = normalizeHostname(pinnedHostname);
  const family: 4 | 6 = net.isIPv6(pinnedAddress) ? 6 : 4;

  return (
    hostname: string,
    options: LookupOptions | PinnedLookupCallback,
    maybeCallback?: PinnedLookupCallback
  ) => {
    const callback = typeof options === "function" ? options : maybeCallback;
    const opts = typeof options === "function" ? undefined : options;
    if (!callback) return;

    const cleanLookupHost = normalizeHostname(hostname);
    if (cleanLookupHost === cleanPinnedHost) {
      if (opts?.all) {
        callback(null, [{ address: pinnedAddress, family }]);
      } else {
        callback(null, pinnedAddress, family);
      }
      return;
    }

    // Should never happen — we construct the URL from the validated hostname.
    const err = new Error("Unexpected hostname in pinned fetch") as NodeJS.ErrnoException;
    if (opts?.all) {
      callback(err, []);
    } else {
      callback(err, "", 0);
    }
  };
}

/**
 * Fetch a validated URL, pinning to the resolved IP to prevent DNS rebinding.
 * The Host header is set to the original hostname so TLS SNI and virtual
 * hosting continue to work correctly.
 */
export async function fetchPublicHttpUrl(
  validated: ValidatedUrl,
  init: RequestInit = {}
): Promise<Response> {
  let current = validated;
  const { Agent: UndiciAgent, fetch: undiciFetch } = await import("undici");

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    let dispatcher: Agent | undefined;

    // Always pin to the resolved IP via undici dispatcher when the hostname
    // differs from the resolved address (i.e. DNS-based hosts). This closes
    // the TOCTOU gap between DNS resolution and the actual TCP connection.
    if (current.hostname !== current.resolvedAddress) {
      dispatcher = new UndiciAgent({
        connect: {
          lookup: createPinnedLookup(current.hostname, current.resolvedAddress),
        },
      });
    }

    const fetchOptions: UndiciRequestInit = {
      ...(init as UndiciRequestInit),
      redirect: "manual",
      ...(dispatcher ? { dispatcher } : {}),
    };

    let response;
    try {
      // Use the frozen href directly — no re-parsing of user-derived input.
      response = await undiciFetch(current.href, fetchOptions);
    } catch (err) {
      await dispatcher?.close().catch(() => {});
      throw err;
    }

    if (![301, 302, 303, 307, 308].includes(response.status)) {
      // Close gracefully so active response body streaming continues while the
      // dispatcher pool does not leak after this request finishes.
      void dispatcher?.close().catch(() => {});
      return response as unknown as Response;
    }

    const location = response.headers.get("location");
    if (!location) {
      void dispatcher?.close().catch(() => {});
      return response as unknown as Response;
    }

    // Drain/cancel the redirect hop body and close its dispatcher before the next hop.
    await response.body?.cancel().catch(() => {});
    await dispatcher?.close().catch(() => {});

    // Re-validate (and re-resolve DNS for) every redirect target.
    current = await assertPublicHttpUrl(new URL(location, current.href).toString());
  }

  throw new Error("Too many redirects");
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
    throw new Error("Remote response is too large");
  }

  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) {
        await reader.cancel("Remote response exceeded the configured size limit");
        throw new Error("Remote response is too large");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const buffer = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(buffer);
}

export async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
    throw new Error("Remote response is too large");
  }
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) {
        await reader.cancel("Remote response exceeded the configured size limit");
        throw new Error("Remote response is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const ACTIVE_HTML_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "noscript",
  "template",
  "svg",
]);
const RAW_TEXT_HTML_TAGS = new Set(["script", "style"]);
const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const CHROME_HTML_TAGS = new Set(["nav", "footer", "header"]);

type QuoteScanState = {
  noDouble: boolean;
  noSingle: boolean;
};

function readTagName(html: string, start: number): string {
  let end = start;
  while (end < html.length) {
    const code = html.charCodeAt(end);
    const isAlphaNum =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 45 || // -
      code === 58 || // :
      code === 95;   // _
    if (!isAlphaNum) break;
    end += 1;
  }
  return end > start ? html.slice(start, end) : "";
}

function isTagNameStartChar(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagBoundaryChar(ch: string | undefined): boolean {
  return !ch || ch === ">" || ch === "/" || /\s/.test(ch);
}

function scanOpeningTagEnd(
  html: string,
  startAfterTagName: number,
  quoteState: QuoteScanState
): { gt: number; nextPos: number } {
  let i = startAfterTagName;
  while (i < html.length) {
    const ch = html[i];
    if (ch === ">") {
      return { gt: i, nextPos: i + 1 };
    }
    if (ch === '"' && !quoteState.noDouble) {
      const close = html.indexOf('"', i + 1);
      if (close === -1) {
        quoteState.noDouble = true;
        i += 1;
      } else {
        i = close + 1;
      }
      continue;
    }
    if (ch === "'" && !quoteState.noSingle) {
      const close = html.indexOf("'", i + 1);
      if (close === -1) {
        quoteState.noSingle = true;
        i += 1;
      } else {
        i = close + 1;
      }
      continue;
    }
    if (ch === "<") {
      const nextCode = html.charCodeAt(i + 1);
      if (
        isTagNameStartChar(nextCode) ||
        nextCode === 47 || // /
        nextCode === 33    // !
      ) {
        return { gt: -1, nextPos: i };
      }
    }
    i += 1;
  }
  return { gt: -1, nextPos: html.length };
}

function findClosingRawTag(html: string, start: number, tagNameLower: string): number {
  let cursor = start;
  while (cursor < html.length) {
    const idx = html.indexOf("</", cursor);
    if (idx === -1) return html.length;
    const nameEnd = idx + 2 + tagNameLower.length;
    if (
      html.slice(idx + 2, nameEnd).toLowerCase() === tagNameLower &&
      isTagBoundaryChar(html[nameEnd])
    ) {
      const gt = html.indexOf(">", nameEnd);
      return gt === -1 ? html.length : gt + 1;
    }
    cursor = idx + 2;
  }
  return html.length;
}

function skipHtmlBlockElement(
  html: string,
  startAfterOpenGt: number,
  blockTagLower: string,
  quoteState: QuoteScanState
): number {
  let depth = 1;
  let pos = startAfterOpenGt;

  while (pos < html.length && depth > 0) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) return html.length;

    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      pos = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }

    if (html[lt + 1] === "/") {
      const closeTag = readTagName(html, lt + 2);
      const closeLower = closeTag.toLowerCase();
      const afterName = lt + 2 + closeTag.length;
      if (closeLower === blockTagLower && isTagBoundaryChar(html[afterName])) {
        const closeGt = html.indexOf(">", afterName);
        if (closeGt === -1) return html.length;
        depth -= 1;
        pos = closeGt + 1;
        if (depth === 0) return pos;
      } else {
        pos = lt + 2;
      }
      continue;
    }

    if (isTagNameStartChar(html.charCodeAt(lt + 1))) {
      const openTag = readTagName(html, lt + 1);
      const openLower = openTag.toLowerCase();
      const afterName = lt + 1 + openTag.length;
      if (isTagBoundaryChar(html[afterName])) {
        if (RAW_TEXT_HTML_TAGS.has(openLower)) {
          const { gt, nextPos } = scanOpeningTagEnd(html, afterName, quoteState);
          pos = gt === -1 ? nextPos : findClosingRawTag(html, gt + 1, openLower);
          continue;
        }
        if (openLower === blockTagLower) {
          const { gt, nextPos } = scanOpeningTagEnd(html, afterName, quoteState);
          if (gt !== -1) {
            const attrText = html.slice(afterName, gt);
            if (!VOID_HTML_TAGS.has(openLower) && !/\/\s*$/.test(attrText)) {
              depth += 1;
            }
            pos = gt + 1;
          } else {
            pos = nextPos;
          }
          continue;
        }
      }
    }

    pos = lt + 1;
  }

  return pos;
}

function isHiddenTagAttributes(attrText: string): boolean {
  if (!attrText) return false;
  if (/(?:^|\s)hidden(?:\s*=|(?=\s|$))/i.test(attrText)) return true;
  if (/(?:^|\s)aria-hidden\s*=\s*(?:"true"|'true'|true(?=\s|$))/i.test(attrText)) return true;
  if (/\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attrText)) return true;
  return false;
}

function stripHtmlBlocks(
  html: string,
  options: {
    stripTags: Set<string>;
    stripComments: boolean;
    stripHiddenAttrs: boolean;
  }
): { safeHtml: string; removedBlocks: number } {
  const quoteState: QuoteScanState = { noDouble: false, noSingle: false };
  const chunks: string[] = [];
  let removedBlocks = 0;
  let pos = 0;

  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      chunks.push(html.slice(pos));
      break;
    }

    if (lt > pos) {
      chunks.push(html.slice(pos, lt));
    }

    if (options.stripComments && html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      removedBlocks += 1;
      chunks.push(" ");
      pos = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }

    if (isTagNameStartChar(html.charCodeAt(lt + 1))) {
      const tagName = readTagName(html, lt + 1);
      const tagLower = tagName.toLowerCase();
      const afterName = lt + 1 + tagName.length;
      if (isTagBoundaryChar(html[afterName])) {
        const { gt, nextPos } = scanOpeningTagEnd(html, afterName, quoteState);
        if (gt === -1) {
          chunks.push(html.slice(lt, nextPos));
          pos = nextPos;
          continue;
        }

        const attrText = html.slice(afterName, gt);
        const isActive = options.stripTags.has(tagLower);
        const isHidden = options.stripHiddenAttrs && isHiddenTagAttributes(attrText);

        if (isActive || isHidden) {
          if (isHidden) {
            removedBlocks += 1;
          }
          const isSelfClosing =
            !RAW_TEXT_HTML_TAGS.has(tagLower) &&
            (VOID_HTML_TAGS.has(tagLower) || /\/\s*$/.test(attrText));
          if (isSelfClosing) {
            pos = gt + 1;
          } else if (RAW_TEXT_HTML_TAGS.has(tagLower)) {
            pos = findClosingRawTag(html, gt + 1, tagLower);
          } else {
            pos = skipHtmlBlockElement(html, gt + 1, tagLower, quoteState);
          }
          chunks.push(" ");
          continue;
        }

        chunks.push(html.slice(lt, gt + 1));
        pos = gt + 1;
        continue;
      }
    }

    chunks.push("<");
    pos = lt + 1;
  }

  return { safeHtml: chunks.join(""), removedBlocks };
}

/**
 * Linear-time O(N) HTML cleaner that removes comments, active elements
 * (script/style/iframe/noscript/template/svg), and hidden blocks including
 * arbitrarily nested child elements.
 */
export function removeHiddenAndActiveContent(html: string): {
  safeHtml: string;
  removedHiddenBlocks: number;
} {
  const { safeHtml, removedBlocks } = stripHtmlBlocks(html, {
    stripTags: ACTIVE_HTML_TAGS,
    stripComments: true,
    stripHiddenAttrs: true,
  });
  return { safeHtml, removedHiddenBlocks: removedBlocks };
}

/**
 * Linear-time O(N) removal of `<nav>`, `<footer>`, and `<header>` chrome blocks.
 */
export function stripChromeElements(html: string): string {
  return stripHtmlBlocks(html, {
    stripTags: CHROME_HTML_TAGS,
    stripComments: false,
    stripHiddenAttrs: false,
  }).safeHtml;
}

/**
 * Linear-time O(N) HTML tag stripper that avoids quadratic backtracking on
 * unclosed `<` tokens.
 */
export function stripHtmlTagsLinear(input: string): string {
  const chunks: string[] = [];
  let pos = 0;

  while (pos < input.length) {
    const lt = input.indexOf("<", pos);
    if (lt === -1) {
      chunks.push(input.slice(pos));
      break;
    }
    if (lt > pos) {
      chunks.push(input.slice(pos, lt));
    }
    const gt = input.indexOf(">", lt + 1);
    if (gt === -1) {
      chunks.push(input.slice(lt));
      break;
    }
    chunks.push(" ");
    pos = gt + 1;
  }

  return chunks.join("");
}

/**
 * Safely unwraps DuckDuckGo redirect URLs (`uddg` query param) without double
 * decoding or throwing `URIError` on malformed percent encodings.
 */
export function unwrapDuckDuckGoUrl(rawUrl: string): string {
  const normalized = rawUrl.trim().replace(/^\/\//, "https://");

  try {
    const parsed = new URL(normalized);
    const wrappedUrl = parsed.searchParams.get("uddg");
    if (wrappedUrl) {
      return wrappedUrl.trim().replace(/^\/\//, "https://");
    }
    return parsed.toString();
  } catch {
    try {
      const decoded = decodeURIComponent(normalized);
      try {
        const parsed = new URL(decoded);
        const wrappedUrl = parsed.searchParams.get("uddg");
        if (wrappedUrl) {
          return wrappedUrl.trim().replace(/^\/\//, "https://");
        }
        return parsed.toString();
      } catch {
        return decoded;
      }
    } catch {
      return normalized;
    }
  }
}

/**
 * Validates and deduplicates primary + optional secondary search queries
 * without dropping the 3rd distinct entry in `extraQueries`.
 */
export function buildSearchQueryList(
  primaryQuery: unknown,
  extraQueries: unknown,
  validateQuery: (value: unknown) => string,
  maxExtraQueries = 3
): string[] {
  const validatedPrimary = validateQuery(primaryQuery);
  const result = [validatedPrimary];
  const seen = new Set([validatedPrimary.toLowerCase()]);

  if (Array.isArray(extraQueries)) {
    let addedExtra = 0;
    for (const candidate of extraQueries) {
      const validated = validateQuery(candidate);
      const key = validated.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (addedExtra < maxExtraQueries) {
        result.push(validated);
        addedExtra += 1;
      }
    }
  }

  return result;
}
