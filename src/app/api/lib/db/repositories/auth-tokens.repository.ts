import { getDb, getOne, run } from "../client";

export const REFRESH_GRACE_WINDOW_SEC = 30;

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

export async function recordRefreshTokenRotation(rotation: {
  oldTokenHash: string;
  userId: string;
  newSessionId: string;
  nowSec?: number;
  graceWindowSec?: number;
}): Promise<void> {
  const now = rotation.nowSec ?? Math.floor(Date.now() / 1000);
  const graceWindow = rotation.graceWindowSec ?? REFRESH_GRACE_WINDOW_SEC;
  const db = await getDb();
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
        args: [now - 24 * 60 * 60],
      },
    ],
    "write"
  );
}

export async function findRefreshTokenRotationByHash(
  oldTokenHash: string
): Promise<DBRefreshTokenRotation | undefined> {
  return getOne<DBRefreshTokenRotation>(
    "SELECT * FROM refresh_token_rotations WHERE old_token_hash = ?",
    [oldTokenHash]
  );
}

export async function deleteUserRefreshTokens(userId: string) {
  const db = await getDb();
  await db.batch(
    [
      { sql: "DELETE FROM refresh_token_rotations WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM refresh_tokens WHERE user_id = ?", args: [userId] },
    ],
    "write"
  );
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
