import type { Client } from "@tursodatabase/serverless/compat";
import { logger } from "../../logger";
import { getDb, getOne, run } from "../client";

export const REFRESH_GRACE_WINDOW_SEC = 30;
export const DEFAULT_REFRESH_TTL_SEC = 7 * 24 * 60 * 60;

export function isMissingTableError(error: unknown, tableName?: string, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const record = error as { message?: unknown; cause?: unknown };
  const msg = typeof record.message === "string" ? record.message.toLowerCase() : "";
  if (msg.includes("no such table")) {
    return tableName ? msg.includes(tableName.toLowerCase()) : true;
  }
  return record.cause ? isMissingTableError(record.cause, tableName, depth + 1) : false;
}

export type DBRefreshToken = {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: number;
};

export type DBRefreshTokenRotation = {
  old_token_hash: string;
  user_id: string;
  new_session_id: string;
  rotated_at: number;
  grace_expires_at: number;
};

export async function insertRefreshToken(token: {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: number;
  user_agent?: string;
  ip?: string;
}) {
  await run(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      token.id,
      token.user_id,
      token.token_hash,
      token.expires_at,
      token.user_agent || null,
      token.ip || null,
    ]
  );
}

export async function findRefreshTokenByHash(
  hash: string
): Promise<DBRefreshToken | undefined> {
  return getOne<DBRefreshToken>(
    "SELECT * FROM refresh_tokens WHERE token_hash = ?",
    [hash]
  );
}

export async function findRefreshTokenById(
  id: string
): Promise<DBRefreshToken | undefined> {
  return getOne<DBRefreshToken>(
    "SELECT * FROM refresh_tokens WHERE id = ?",
    [id]
  );
}

export async function deleteRefreshToken(id: string) {
  await run("DELETE FROM refresh_tokens WHERE id = ?", [id]);
}

/**
 * Atomically consumes a refresh token. Returning false means another request
 * already used (or revoked) it, so callers must not mint a replacement.
 */
export async function consumeRefreshToken(id: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: "DELETE FROM refresh_tokens WHERE id = ?",
    args: [id],
  });
  return Number(result.rowsAffected ?? 0) === 1;
}

/**
 * Atomically rotates a refresh token, inserts its replacement, records the
 * rotation ledger row (for grace-window & replay detection), and purges
 * ledger entries older than REFRESH_TTL — all in one serialized write batch.
 *
 * Returns `true` only for the single winning caller; concurrent losers get `false`.
 */
export async function rotateRefreshTokenAtomic(params: {
  oldTokenId: string;
  oldTokenHash: string;
  newToken: {
    id: string;
    user_id: string;
    token_hash: string;
    expires_at: number;
    user_agent?: string;
    ip?: string;
  };
  nowSec?: number;
  graceWindowSec?: number;
  refreshTtlSec?: number;
  client?: Pick<Client, "batch">;
}): Promise<boolean> {
  const now = params.nowSec ?? Math.floor(Date.now() / 1000);
  const graceWindow = params.graceWindowSec ?? REFRESH_GRACE_WINDOW_SEC;
  const refreshTtl = params.refreshTtlSec ?? DEFAULT_REFRESH_TTL_SEC;
  const db = params.client ?? (await getDb());

  const results = await db.batch(
    [
      {
        sql: `INSERT OR IGNORE INTO refresh_token_rotations
                (old_token_hash, user_id, new_session_id, rotated_at, grace_expires_at)
              SELECT token_hash, user_id, ?, ?, ?
              FROM refresh_tokens
              WHERE id = ? AND token_hash = ?`,
        args: [
          params.newToken.id,
          now,
          now + graceWindow,
          params.oldTokenId,
          params.oldTokenHash,
        ],
      },
      {
        sql: `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, user_agent, ip)
              SELECT ?, ?, ?, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM refresh_token_rotations
                WHERE old_token_hash = ? AND new_session_id = ?
              )`,
        args: [
          params.newToken.id,
          params.newToken.user_id,
          params.newToken.token_hash,
          params.newToken.expires_at,
          params.newToken.user_agent || null,
          params.newToken.ip || null,
          params.oldTokenHash,
          params.newToken.id,
        ],
      },
      {
        sql: `DELETE FROM refresh_tokens
              WHERE id = ? AND EXISTS (
                SELECT 1 FROM refresh_token_rotations
                WHERE old_token_hash = ? AND new_session_id = ?
              )`,
        args: [params.oldTokenId, params.oldTokenHash, params.newToken.id],
      },
      {
        sql: "DELETE FROM refresh_token_rotations WHERE grace_expires_at < ?",
        args: [now - refreshTtl],
      },
    ],
    "write"
  );

  // Statement index 1 inserts the replacement row iff statement 0 claimed old_token_hash.
  return Number(results[1]?.rowsAffected ?? 0) === 1;
}

export async function recordRefreshTokenRotation(rotation: {
  oldTokenHash: string;
  userId: string;
  newSessionId: string;
  nowSec?: number;
  graceWindowSec?: number;
  refreshTtlSec?: number;
}): Promise<void> {
  const now = rotation.nowSec ?? Math.floor(Date.now() / 1000);
  const graceWindow = rotation.graceWindowSec ?? REFRESH_GRACE_WINDOW_SEC;
  const refreshTtl = rotation.refreshTtlSec ?? DEFAULT_REFRESH_TTL_SEC;
  const db = await getDb();
  try {
    await db.batch(
      [
        {
          sql: `INSERT OR REPLACE INTO refresh_token_rotations
                  (old_token_hash, user_id, new_session_id, rotated_at, grace_expires_at)
                VALUES (?, ?, ?, ?, ?)`,
          args: [
            rotation.oldTokenHash,
            rotation.userId,
            rotation.newSessionId,
            now,
            now + graceWindow,
          ],
        },
        {
          sql: "DELETE FROM refresh_token_rotations WHERE grace_expires_at < ?",
          args: [now - refreshTtl],
        },
      ],
      "write"
    );
  } catch (err) {
    logger.error(
      { err, userId: rotation.userId },
      "Failed to write refresh_token_rotations ledger; continuing without grace entry"
    );
  }
}

export async function findRefreshTokenRotationByHash(
  oldTokenHash: string
): Promise<DBRefreshTokenRotation | undefined> {
  try {
    return await getOne<DBRefreshTokenRotation>(
      "SELECT * FROM refresh_token_rotations WHERE old_token_hash = ?",
      [oldTokenHash]
    );
  } catch (err) {
    logger.error(
      { err },
      "Failed to read refresh_token_rotations ledger; continuing without grace lookup"
    );
    return undefined;
  }
}

export async function deleteUserRefreshTokens(userId: string) {
  const db = await getDb();
  try {
    await db.batch(
      [
        { sql: "DELETE FROM refresh_token_rotations WHERE user_id = ?", args: [userId] },
        { sql: "DELETE FROM refresh_tokens WHERE user_id = ?", args: [userId] },
      ],
      "write"
    );
  } catch (err) {
    if (isMissingTableError(err, "refresh_token_rotations")) {
      logger.error({ userId }, "refresh_token_rotations table missing; deleting active refresh tokens only");
      await run("DELETE FROM refresh_tokens WHERE user_id = ?", [userId]);
      return;
    }
    throw err;
  }
}

// Password Reset Tokens

export type DBPasswordResetToken = {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: number;
};

export async function insertPasswordResetToken(token: {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: number;
}) {
  await run(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at)
     VALUES (?, ?, ?, ?)`,
    [token.id, token.user_id, token.token_hash, token.expires_at]
  );
}

export async function findPasswordResetTokenByHash(
  hash: string
): Promise<DBPasswordResetToken | undefined> {
  return getOne<DBPasswordResetToken>(
    "SELECT * FROM password_reset_tokens WHERE token_hash = ?",
    [hash]
  );
}

export async function deletePasswordResetToken(id: string) {
  await run("DELETE FROM password_reset_tokens WHERE id = ?", [id]);
}

/**
 * Atomically consumes a password reset token. Returning false means another
 * request already used or invalidated it.
 */
export async function consumePasswordResetToken(id: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: "DELETE FROM password_reset_tokens WHERE id = ?",
    args: [id],
  });
  return Number(result.rowsAffected ?? 0) === 1;
}

export async function deleteUserPasswordResetTokens(userId: string) {
  await run("DELETE FROM password_reset_tokens WHERE user_id = ?", [userId]);
}
