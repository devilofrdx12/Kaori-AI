import { NextResponse } from "next/server";
import crypto from "crypto";
import {
  getRefreshTokenCookie,
  hashRefreshToken,
  issueAccessToken,
  issueRefreshToken,
  requireAjax,
  setAuthCookies,
  getClientIp,
  clearAuthCookies,
  REFRESH_TTL,
} from "../../lib/auth-utils";
import {
  findRefreshTokenByHash,
  deleteRefreshToken,
  consumeRefreshToken,
  insertRefreshToken,
  findUserById,
} from "../../lib/db";
import { logger } from "../../lib/logger";

/**
 * POST /api/auth/refresh
 * Reads kaori_refresh cookie → validates against DB → issues new tokens.
 * Rotates: deletes old refresh token, issues new one (prevents replay).
 */
export async function POST(req: Request) {
  try {
    requireAjax(req);

    const refreshRaw = await getRefreshTokenCookie();
    if (!refreshRaw) {
      return NextResponse.json(
        { error: "No refresh token" },
        { status: 401 }
      );
    }

    const hash = hashRefreshToken(refreshRaw);
    const stored = await findRefreshTokenByHash(hash);

    // Do NOT clear auth cookies on !stored: without the Phase 2 server-side
    // rotation grace-window ledger, a missing row may mean a concurrent tab
    // just rotated this token and already set fresh valid cookies.
    if (!stored) {
      return NextResponse.json(
        { error: "Invalid or recently rotated refresh token", code: "REFRESH_CONFLICT" },
        { status: 401 }
      );
    }

    if (stored.expires_at < Math.floor(Date.now() / 1000)) {
      await clearAuthCookies();
      return NextResponse.json(
        { error: "Invalid or expired refresh token" },
        { status: 401 }
      );
    }

    // Verify user still exists
    const user = await findUserById(stored.user_id);
    if (!user) {
      await deleteRefreshToken(stored.id);
      await clearAuthCookies();
      return NextResponse.json(
        { error: "User not found" },
        { status: 401 }
      );
    }

    // Atomically consume the old token. This prevents concurrent requests from
    // replaying one refresh token and each receiving a valid replacement.
    // Do NOT clear auth cookies on a lost race: a concurrent winner may have
    // already rotated and set fresh valid cookies in the browser.
    if (!(await consumeRefreshToken(stored.id))) {
      return NextResponse.json(
        { error: "Session refresh already in progress", code: "REFRESH_CONFLICT" },
        { status: 401 }
      );
    }

    const sessionId = crypto.randomUUID();
    const { raw: newRaw, hash: newHash } = issueRefreshToken();
    await insertRefreshToken({
      id: sessionId,
      user_id: stored.user_id,
      token_hash: newHash,
      expires_at: Math.floor(Date.now() / 1000) + REFRESH_TTL,
      user_agent: req.headers.get("user-agent") || undefined,
      ip: getClientIp(req),
    });

    const newAccess = issueAccessToken(
      user.id,
      user.email,
      sessionId,
      user.token_version ?? 0
    );
    await setAuthCookies(newAccess, newRaw);

    logger.info({ userId: user.id }, "Token refreshed");

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof Response) return err;

    logger.error({ err }, "Refresh token error");
    return NextResponse.json(
      { error: "Unable to refresh the session right now." },
      { status: 500 }
    );
  }
}
