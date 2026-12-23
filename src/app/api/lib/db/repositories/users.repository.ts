import { getDb, getOne, run } from "../client";

export type DBUser = {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  email_verified: number;
  token_version: number;
  relationship_xp: number;
  daily_spend_usd: number;
  spend_reset_date: number;
  briefing_cache: string | null;
  briefing_generated_at: number | null;
  is_pro: number;
  created_at: number;
};

export async function findUserByEmail(email: string): Promise<DBUser | undefined> {
  return getOne<DBUser>(
    "SELECT * FROM users WHERE email = ? COLLATE NOCASE",
    [email.toLowerCase()]
  );
}

export type DBSessionUserWithToken = {
  id: string;
  name: string;
  email: string;
  is_pro: number;
  token_version: number;
  session_user_id: string;
  session_expires_at: number;
};

export async function findUserById(id: string): Promise<DBUser | undefined> {
  return getOne<DBUser>("SELECT * FROM users WHERE id = ?", [id]);
}

/**
 * Fetches the minimal session user fields together with the owning refresh
 * token row in a single narrow JOIN query. Never selects `password_hash` or
 * unrelated profile columns.
 */
export async function findSessionUserWithToken(
  userId: string,
  sessionId: string
): Promise<DBSessionUserWithToken | undefined> {
  return getOne<DBSessionUserWithToken>(
    `SELECT u.id, u.name, u.email, u.is_pro, u.token_version,
            rt.user_id AS session_user_id, rt.expires_at AS session_expires_at
     FROM users u
     JOIN refresh_tokens rt ON rt.id = ? AND rt.user_id = u.id
     WHERE u.id = ?`,
    [sessionId, userId]
  );
}

export async function createUser(user: {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  email_verified?: number;
}): Promise<DBUser> {
  await run(
    `INSERT INTO users (id, name, email, password_hash, email_verified)
     VALUES (?, ?, ?, ?, ?)`,
    [user.id, user.name, user.email, user.password_hash, user.email_verified ?? 0]
  );
  return (await findUserById(user.id))!;
}

export async function updateUserProStatus(id: string, isPro: boolean) {
  await run("UPDATE users SET is_pro = ? WHERE id = ?", [isPro ? 1 : 0, id]);
}

export async function markUserEmailVerified(userId: string) {
  await run(
    "UPDATE users SET email_verified = 1, updated_at = unixepoch() WHERE id = ?",
    [userId]
  );
}

export async function updateUserPassword(userId: string, passwordHash: string) {
  await run(
    "UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = unixepoch() WHERE id = ?",
    [passwordHash, userId]
  );
}

/**
 * Replaces an unverified user's password hash, bumps token_version, and revokes
 * existing refresh/reset tokens in one write transaction.
 */
export async function invalidateUserCredentialsAndSessions(
  userId: string,
  newPasswordHash: string
) {
  const db = await getDb();
  await db.batch(
    [
      {
        sql: "UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = unixepoch() WHERE id = ?",
        args: [newPasswordHash, userId],
      },
      { sql: "DELETE FROM refresh_tokens WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM refresh_token_rotations WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM password_reset_tokens WHERE user_id = ?", args: [userId] },
    ],
    "write"
  );
}

export async function deleteUserAccount(userId: string) {
  const db = await getDb();
  await db.batch(
    [
      { sql: "DELETE FROM message_attachments WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)", args: [userId] },
      { sql: "DELETE FROM conversations WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM memory_events WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM user_memories WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM memory_settings WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM projects WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM oauth_tokens WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM refresh_token_rotations WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM refresh_tokens WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM password_reset_tokens WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM scheduled_tasks WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM monitors WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM prompt_templates WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM study_sessions WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM rate_limits WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM quartzwall_events WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM usage_events WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM tasks WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM snippets WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM documents WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM users WHERE id = ?", args: [userId] },
    ],
    "write"
  );
}
