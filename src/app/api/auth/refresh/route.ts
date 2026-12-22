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
  findRefreshTokenRotationByHash,
  deleteRefreshToken,
  deleteUserRefreshTokens,
  consumeRefreshToken,
  insertRefreshToken,
  recordRefreshTokenRotation,
  findUserById,
} from "../../lib/db";
import { logger } from "../../lib/logger";

/**
 * POST /api/auth/refresh
 * Reads kaori_refresh cookie → validates against DB → issues new tokens.
 * Rotates atomically and records a short grace-window entry in
 * refresh_token_rotations (migration 002) so concurrent requests carrying a
 * just-rotated token receive REFRESH_CONFLICT without wiping valid cookies,
 * while replays after the grace window revoke all sessions for that user.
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

    const now = Math.floor(Date.now() / 1000);
    const hash = hashRefreshToken(refreshRaw);
    const stored = await findRefreshTokenByHash(hash);

    if (!stored) {
      const rotation = await findRefreshTokenRotationByHash(hash);
      if (rotation) {
        if (rotation.grace_expires_at >= now) {
          // Concurrent request presented a just-rotated token within the grace window.
          // Do NOT clear cookies; let the client verify / retry with the newly set cookies.
          return NextResponse.json(
            { error: "Session refresh already completed", code: "REFRESH_CONFLICT" },
            { status: 401 }
          );
        }
        // Replay detected after the grace window expired: revoke all sessions for this user.
        logger.warn({ userId: rotation.user_id }, "Refresh token replay detected after grace window");
        await deleteUserRefreshTokens(rotation.user_id);
        await clearAuthCookies();
        return NextResponse.json(
          { error: "Invalid or expired refresh token" },
          { status: 401 }
        );
      }
      // Token is neither active nor in the rotation ledger; return 401 without
      // clearing cookies so unrelated valid session cookies are never wiped.
      return NextResponse.json(
        { error: "Invalid or expired refresh token" },
        { status: 401 }
      );
    }

    if (stored.expires_at < now) {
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
      expires_at: now + REFRESH_TTL,
      user_agent: req.headers.get("user-agent") || undefined,
      ip: getClientIp(req),
    });

    await recordRefreshTokenRotation({
      oldTokenHash: hash,
      userId: user.id,
      newSessionId: sessionId,
      nowSec: now,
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
