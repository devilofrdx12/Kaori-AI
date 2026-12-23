import jwt from "jsonwebtoken";
import crypto from "crypto";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { findSessionUserWithToken } from "./db";

function requireServerSecret(name: "JWT_SECRET" | "JWT_REFRESH_SECRET"): string {
  const value = process.env[name];

  if (!value || value.length < 32 || /change-me|your-random-secret/i.test(value)) {
    throw new Error(`${name} must be set to a strong random value of at least 32 characters`);
  }

  return value;
}

let _jwtSecret: string | undefined;
let _jwtRefreshSecret: string | undefined;

function getJwtSecret(): string {
  if (!_jwtSecret) _jwtSecret = requireServerSecret("JWT_SECRET");
  return _jwtSecret;
}

function getJwtRefreshSecret(): string {
  if (!_jwtRefreshSecret) _jwtRefreshSecret = requireServerSecret("JWT_REFRESH_SECRET");
  return _jwtRefreshSecret;
}

export const ACCESS_COOKIE = "kaori_access";
export const REFRESH_COOKIE = "kaori_refresh";

export const ACCESS_TTL = 15 * 60; // 15 minutes
export const REFRESH_TTL = 7 * 24 * 60 * 60; // 7 days

export type AuthPayload = {
  userId: string;
  email: string;
  sid?: string;
  tv?: number;
};

export function issueAccessToken(
  userId: string,
  email: string,
  sessionId?: string,
  tokenVersion?: number
): string {
  const payload: AuthPayload = { userId, email };
  if (sessionId !== undefined) payload.sid = sessionId;
  if (tokenVersion !== undefined) payload.tv = tokenVersion;
  return jwt.sign(payload, getJwtSecret(), { expiresIn: ACCESS_TTL });
}

export function verifyAccessToken(token: string): AuthPayload | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (!decoded || typeof decoded !== "object") return null;
    return decoded as AuthPayload;
  } catch {
    return null;
  }
}

export function issueRefreshToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(48).toString("hex");
  const hash = hashRefreshToken(raw);
  return { raw, hash };
}

export function hashRefreshToken(raw: string): string {
  return crypto.createHmac("sha256", getJwtRefreshSecret()).update(raw).digest("hex");
}

export function hashPasswordResetCode(email: string, otp: string): string {
  return crypto
    .createHmac("sha256", getJwtRefreshSecret())
    .update(`${email.toLowerCase()}:${otp}`)
    .digest("hex");
}

export const COOKIE_BASE = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
};

export function setAuthCookiesOnResponse(
  response: NextResponse,
  accessToken: string,
  refreshTokenRaw: string
) {
  response.cookies.set(ACCESS_COOKIE, accessToken, {
    ...COOKIE_BASE,
    sameSite: "lax",
    maxAge: ACCESS_TTL,
  });
  response.cookies.set(REFRESH_COOKIE, refreshTokenRaw, {
    ...COOKIE_BASE,
    sameSite: "lax",
    maxAge: REFRESH_TTL,
  });
}

export async function setAuthCookies(accessToken: string, refreshTokenRaw: string) {
  const cookieStore = await cookies();
  cookieStore.set(ACCESS_COOKIE, accessToken, {
    ...COOKIE_BASE,
    maxAge: ACCESS_TTL,
  });
  cookieStore.set(REFRESH_COOKIE, refreshTokenRaw, {
    ...COOKIE_BASE,
    maxAge: REFRESH_TTL,
  });
}

export async function setAccessCookie(accessToken: string) {
  const cookieStore = await cookies();
  cookieStore.set(ACCESS_COOKIE, accessToken, {
    ...COOKIE_BASE,
    maxAge: ACCESS_TTL,
  });
}

export async function clearAuthCookies() {
  const cookieStore = await cookies();
  cookieStore.delete(ACCESS_COOKIE);
  cookieStore.delete(REFRESH_COOKIE);
}

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  is_pro: boolean;
};

export type SessionLookupDeps = {
  findSessionUserWithToken: typeof findSessionUserWithToken;
  nowSec?: () => number;
};

export async function resolveSessionUser(
  token: string | undefined,
  deps: SessionLookupDeps = { findSessionUserWithToken }
): Promise<SessionUser | null> {
  if (!token) return null;

  const payload = verifyAccessToken(token);
  if (!payload) return null;

  if (
    typeof payload.userId !== "string" ||
    !payload.userId ||
    typeof payload.tv !== "number" ||
    !Number.isFinite(payload.tv) ||
    typeof payload.sid !== "string" ||
    !payload.sid
  ) {
    return null;
  }

  const row = await deps.findSessionUserWithToken(payload.userId, payload.sid);
  if (!row || row.id !== payload.userId) return null;

  if (payload.tv !== Number(row.token_version ?? 0)) {
    return null;
  }

  const now = deps.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000);
  const exp =
    row.session_expires_at === null || row.session_expires_at === undefined
      ? Number.NaN
      : Number(row.session_expires_at);
  if (row.session_user_id !== row.id || !Number.isFinite(exp) || exp < now) {
    return null;
  }

  return { id: row.id, name: row.name, email: row.email, is_pro: row.is_pro === 1 };
}

export async function getSessionUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(ACCESS_COOKIE)?.value;
  return resolveSessionUser(token);
}

export async function getRefreshTokenCookie(): Promise<string | undefined> {
  const cookieStore = await cookies();
  return cookieStore.get(REFRESH_COOKIE)?.value;
}

export function requireAjax(req: Request): void {
  if (req.headers.get("X-Requested-With") !== "XMLHttpRequest") {
    throw new Response(JSON.stringify({ error: "CSRF check failed" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }
}

/**
 * Extract the real client IP from proxy headers using a rightmost-N trust model.
 *
 * TRUSTED_PROXY_COUNT (default 1) controls how many rightmost X-Forwarded-For
 * entries are considered trustworthy. With a single trusted reverse proxy
 * (Vercel Edge, Cloudflare, etc.), the client IP is the rightmost entry the
 * proxy appended — not the leftmost, which the client can forge freely.
 *
 * For N trusted proxies, the real client IP is at position `length - N`.
 */
export function getClientIp(req: Request): string {
  const trustedProxyCount = Math.max(
    1,
    parseInt(process.env.TRUSTED_PROXY_COUNT || "1", 10) || 1
  );

  const xffHeader = req.headers.get("x-forwarded-for");
  if (xffHeader) {
    const parts = xffHeader.split(",").map((s) => s.trim());
    // The client IP is at index `length - trustedProxyCount`.
    // With 1 trusted proxy, that's the last entry the proxy appended.
    const clientIndex = Math.max(0, parts.length - trustedProxyCount);
    const candidate = parts[clientIndex];

    if (
      candidate &&
      candidate.length <= 64 &&
      /^[a-f0-9:.]+$/i.test(candidate)
    ) {
      return candidate.toLowerCase();
    }
  }

  // Fallback to x-real-ip (typically set by nginx or Vercel).
  const realIp = req.headers.get("x-real-ip")?.trim() || "";
  if (realIp && realIp.length <= 64 && /^[a-f0-9:.]+$/i.test(realIp)) {
    return realIp.toLowerCase();
  }

  return "unknown";
}

export function getOAuthStateCookieName(provider: string): string {
  return `kaori_oauth_state_${provider}`;
}

function signOAuthState(provider: string, userId: string, state: string): string {
  return crypto
    .createHmac("sha256", getJwtRefreshSecret())
    .update(`${provider}:${userId}:${state}`)
    .digest("base64url");
}

export function createOAuthState(provider: string, userId: string) {
  const state = crypto.randomBytes(24).toString("base64url");
  return {
    state,
    cookieValue: `${userId}.${state}.${signOAuthState(provider, userId, state)}`,
  };
}

export function verifyOAuthState(
  provider: string,
  returnedState: string | null,
  cookieValue: string | undefined
): string | null {
  if (!returnedState || !cookieValue) return null;

  const [userId, state, signature] = cookieValue.split(".");
  if (!userId || !state || !signature || state !== returnedState) return null;

  const expected = signOAuthState(provider, userId, state);
  const expectedBuffer = Buffer.from(expected);
  const signatureBuffer = Buffer.from(signature);

  if (
    expectedBuffer.length !== signatureBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, signatureBuffer)
  ) {
    return null;
  }

  return userId;
}
