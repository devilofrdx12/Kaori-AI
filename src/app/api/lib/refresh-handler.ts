import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  REFRESH_TTL,
  clearAuthCookies,
  getClientIp,
  getRefreshTokenCookie,
  hashRefreshToken,
  issueAccessToken,
  issueRefreshToken,
  requireAjax,
  setAuthCookies,
} from "./auth-utils";
import {
  consumeRefreshToken,
  deleteRefreshToken,
  deleteUserRefreshTokens,
  findRefreshTokenByHash,
  findRefreshTokenRotationByHash,
  findUserById,
  insertRefreshToken,
  isMissingTableError,
  rotateRefreshTokenAtomic,
} from "./db";
import { logger } from "./logger";

export type RefreshHandlerDeps = {
  getRefreshTokenCookie: typeof getRefreshTokenCookie;
  hashRefreshToken: typeof hashRefreshToken;
  issueAccessToken: typeof issueAccessToken;
  issueRefreshToken: typeof issueRefreshToken;
  setAuthCookies: typeof setAuthCookies;
  clearAuthCookies: typeof clearAuthCookies;
  getClientIp: typeof getClientIp;
  findRefreshTokenByHash: typeof findRefreshTokenByHash;
  findRefreshTokenRotationByHash: typeof findRefreshTokenRotationByHash;
  deleteRefreshToken: typeof deleteRefreshToken;
  deleteUserRefreshTokens: typeof deleteUserRefreshTokens;
  consumeRefreshToken: typeof consumeRefreshToken;
  insertRefreshToken: typeof insertRefreshToken;
  rotateRefreshTokenAtomic: typeof rotateRefreshTokenAtomic;
  findUserById: typeof findUserById;
  nowSec: () => number;
};

const defaultDeps: RefreshHandlerDeps = {
  getRefreshTokenCookie,
  hashRefreshToken,
  issueAccessToken,
  issueRefreshToken,
  setAuthCookies,
  clearAuthCookies,
  getClientIp,
  findRefreshTokenByHash,
  findRefreshTokenRotationByHash,
  deleteRefreshToken,
  deleteUserRefreshTokens,
  consumeRefreshToken,
  insertRefreshToken,
  rotateRefreshTokenAtomic,
  findUserById,
  nowSec: () => Math.floor(Date.now() / 1000),
};

export async function handleRefreshRequest(
  req: Request,
  deps: RefreshHandlerDeps = defaultDeps
): Promise<Response> {
  try {
    requireAjax(req);

    const refreshRaw = await deps.getRefreshTokenCookie();
    if (!refreshRaw) {
      return NextResponse.json({ error: "No refresh token" }, { status: 401 });
    }

    const now = deps.nowSec();
    const hash = deps.hashRefreshToken(refreshRaw);
    const stored = await deps.findRefreshTokenByHash(hash);

    if (!stored) {
      // Ledger lookup is wrapped in try/catch inside findRefreshTokenRotationByHash;
      // if migration 002 hasn't run yet it logs a warning and returns undefined.
      const rotation = await deps.findRefreshTokenRotationByHash(hash);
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
        logger.warn(
          { userId: rotation.user_id },
          "Refresh token replay detected after grace window"
        );
        await deps.deleteUserRefreshTokens(rotation.user_id);
        await deps.clearAuthCookies();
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
      await deps.clearAuthCookies();
      return NextResponse.json(
        { error: "Invalid or expired refresh token" },
        { status: 401 }
      );
    }

    const user = await deps.findUserById(stored.user_id);
    if (!user) {
      await deps.deleteRefreshToken(stored.id);
      await deps.clearAuthCookies();
      return NextResponse.json({ error: "User not found" }, { status: 401 });
    }

    const sessionId = crypto.randomUUID();
    const { raw: newRaw, hash: newHash } = deps.issueRefreshToken();
    const newToken = {
      id: sessionId,
      user_id: stored.user_id,
      token_hash: newHash,
      expires_at: now + REFRESH_TTL,
      user_agent: req.headers.get("user-agent") || undefined,
      ip: deps.getClientIp(req),
    };

    // Single atomic db.batch(..., "write") transaction: claim ledger row,
    // insert replacement token, delete old token, and purge ledger rows > REFRESH_TTL.
    let rotated = false;
    try {
      rotated = await deps.rotateRefreshTokenAtomic({
        oldTokenId: stored.id,
        oldTokenHash: hash,
        newToken,
        nowSec: now,
        refreshTtlSec: REFRESH_TTL,
      });
    } catch (ledgerErr) {
      if (!isMissingTableError(ledgerErr, "refresh_token_rotations")) {
        throw ledgerErr;
      }
      // Missing migration 002 must not break auth refresh: fall back to legacy atomic delete + insert.
      logger.error(
        { err: ledgerErr, userId: user.id },
        "refresh_token_rotations table missing; falling back to legacy refresh rotation"
      );
      if (!(await deps.consumeRefreshToken(stored.id))) {
        return NextResponse.json(
          { error: "Session refresh already in progress", code: "REFRESH_CONFLICT" },
          { status: 401 }
        );
      }
      await deps.insertRefreshToken(newToken);
      rotated = true;
    }

    if (!rotated) {
      return NextResponse.json(
        { error: "Session refresh already in progress", code: "REFRESH_CONFLICT" },
        { status: 401 }
      );
    }

    const newAccess = deps.issueAccessToken(
      user.id,
      user.email,
      sessionId,
      user.token_version ?? 0
    );
    await deps.setAuthCookies(newAccess, newRaw);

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
