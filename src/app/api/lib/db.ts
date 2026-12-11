import {
  createClient,
  type Client,
  type InArgs,
} from "@tursodatabase/serverless/compat";
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { decryptContent, encryptContent } from "./crypto";

let _db: Client | null = null;
let _initPromise: Promise<void> | null = null;

function createTursoClient(): Client {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;

  if (!url) {
    throw new Error("TURSO_DATABASE_URL is required for database access.");
  }

  if (url.startsWith("libsql://") && !authToken) {
    throw new Error("TURSO_AUTH_TOKEN is required for remote Turso databases.");
  }

  return createClient({
    url,
    authToken,
  });
}

function isDuplicateColumnError(error: unknown) {
  return error instanceof Error && error.message.toLowerCase().includes("duplicate column");
}

async function addColumnIfMissing(db: Client, sql: string) {
  try {
    await db.execute(sql);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
  }
}

async function initializeDb(db: Client) {
  const schemaPath = path.join(process.cwd(), "db", "schema.sql");
  const schema = await fs.readFile(schemaPath, "utf-8");

  await db.execute("PRAGMA foreign_keys = ON");
  await db.executeMultiple(schema);

  await addColumnIfMissing(db, "ALTER TABLE conversations ADD COLUMN is_starred INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing(db, "ALTER TABLE users ADD COLUMN is_pro INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing(db, "ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing(db, "ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing(db, "ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN category TEXT NOT NULL DEFAULT 'fact'");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE CASCADE");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN source_type TEXT NOT NULL DEFAULT 'manual'");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN importance REAL NOT NULL DEFAULT 0.5");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal'");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN embedding TEXT");
  await addColumnIfMissing(db, "ALTER TABLE user_memories ADD COLUMN embedding_model TEXT");
  await addColumnIfMissing(db, "ALTER TABLE message_attachments ADD COLUMN detail TEXT NOT NULL DEFAULT 'balanced'");

  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_convs_project ON conversations(project_id, updated_at DESC)"
  );
  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_memories_retrieval ON user_memories(user_id, status, scope, project_id, updated_at DESC)"
  );
}

export async function getDb(): Promise<Client> {
  if (!_db) {
    _db = createTursoClient();
  }

  if (!_initPromise) {
    const db = _db;
    _initPromise = initializeDb(db).catch((error) => {
      // Do not permanently poison this process after a transient database or
      // filesystem failure. A later request should be able to initialize again.
      _initPromise = null;
      throw error;
    });
  }

  await _initPromise;
  return _db;
}

export interface QueryResultLike {
  rows?: unknown[];
  columns?: string[];
}

export function mapRows<T>(result: QueryResultLike | null | undefined): T[] {
  if (!result?.rows || result.rows.length === 0) return [];
  if (!Array.isArray(result.rows[0])) {
    return result.rows as T[];
  }
  const columns = result.columns || [];
  return (result.rows as unknown[][]).map((row: unknown[]) => {
    const obj: Record<string, unknown> = {};
    columns.forEach((col: string, i: number) => {
      obj[col] = row[i];
    });
    return obj as T;
  });
}

async function getOne<T>(sql: string, args?: InArgs): Promise<T | undefined> {
  const db = await getDb();
  const result = await db.execute({ sql, args });
  const rows = mapRows<T>(result);
  return rows[0];
}

async function getAll<T>(sql: string, args?: InArgs): Promise<T[]> {
  const db = await getDb();
  const result = await db.execute({ sql, args });
  return mapRows<T>(result);
}

async function run(sql: string, args?: InArgs): Promise<void> {
  const db = await getDb();
  await db.execute({ sql, args });
}

// USER HELPERS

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

export async function findUserById(id: string): Promise<DBUser | undefined> {
  return getOne<DBUser>("SELECT * FROM users WHERE id = ?", [id]);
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

export async function recordUsageEvent(event: {
  userId: string;
  conversationId?: string | null;
  kind: "chat" | "tts";
  provider: string;
  model: string;
  inputChars?: number;
  outputChars?: number;
  reasoningChars?: number;
  toolRounds?: number;
  providerCalls?: number;
  estimatedCostUsd?: number;
  metadata?: Record<string, unknown>;
}) {
  await run(
    `INSERT INTO usage_events (
      id, user_id, conversation_id, kind, provider, model, input_chars,
      output_chars, reasoning_chars, tool_rounds, provider_calls,
      estimated_cost_usd, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(), event.userId, event.conversationId || null, event.kind,
      event.provider, event.model, event.inputChars || 0, event.outputChars || 0,
      event.reasoningChars || 0, event.toolRounds || 0, event.providerCalls || 1,
      event.estimatedCostUsd || 0, JSON.stringify(event.metadata || {}),
    ]
  );
}

// CONVERSATION HELPERS

export type DBConversation = {
  id: string;
  user_id: string;
  project_id: string | null;
  title: string;
  provider: string;
  model: string;
  is_starred: number;
  created_at: number;
  updated_at: number;
};

export async function getUserConversations(userId: string): Promise<DBConversation[]> {
  return getAll<DBConversation>(
    "SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC",
    [userId]
  );
}

export async function findConversation(id: string, userId: string): Promise<DBConversation | undefined> {
  return getOne<DBConversation>("SELECT * FROM conversations WHERE id = ? AND user_id = ?", [id, userId]);
}

export async function createConversation(conv: {
  id: string;
  user_id: string;
  title: string;
  project_id?: string | null;
  provider?: string;
  model?: string;
}): Promise<DBConversation> {
  await run(
    `INSERT INTO conversations (id, user_id, project_id, title, provider, model)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      conv.id,
      conv.user_id,
      conv.project_id || null,
      conv.title,
      conv.provider || "google",
      conv.model || "gemini-3.5-flash",
    ]
  );
  return (await findConversation(conv.id, conv.user_id))!;
}

// PROJECT HELPERS

export type DBProject = {
  id: string;
  user_id: string;
  name: string;
  description: string;
  instructions: string;
  created_at: number;
  updated_at: number;
};

export async function getUserProjects(userId: string): Promise<DBProject[]> {
  return getAll<DBProject>(
    "SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC",
    [userId]
  );
}

export async function findProject(id: string, userId: string): Promise<DBProject | undefined> {
  return getOne<DBProject>("SELECT * FROM projects WHERE id = ? AND user_id = ?", [id, userId]);
}

export async function createProject(project: {
  id: string;
  user_id: string;
  name: string;
  description: string;
  instructions: string;
}): Promise<DBProject> {
  await run(
    `INSERT INTO projects (id, user_id, name, description, instructions)
     VALUES (?, ?, ?, ?, ?)`,
    [project.id, project.user_id, project.name, project.description, project.instructions]
  );
  return (await findProject(project.id, project.user_id))!;
}

export async function updateProject(
  id: string,
  userId: string,
  fields: { name: string; description: string; instructions: string }
): Promise<DBProject> {
  await run(
    `UPDATE projects
     SET name = ?, description = ?, instructions = ?, updated_at = unixepoch()
     WHERE id = ? AND user_id = ?`,
    [fields.name, fields.description, fields.instructions, id, userId]
  );
  return (await findProject(id, userId))!;
}

export async function deleteProject(id: string, userId: string): Promise<void> {
  const db = await getDb();
  await db.batch(
    [
      { sql: "UPDATE conversations SET project_id = NULL WHERE project_id = ? AND user_id = ?", args: [id, userId] },
      { sql: "DELETE FROM user_memories WHERE project_id = ? AND user_id = ?", args: [id, userId] },
      { sql: "DELETE FROM projects WHERE id = ? AND user_id = ?", args: [id, userId] },
    ],
    "write"
  );
}

export async function getProjectConversationCount(projectId: string, userId: string): Promise<number> {
  const result = await getOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM conversations WHERE project_id = ? AND user_id = ?",
    [projectId, userId]
  );
  return Number(result?.count || 0);
}

// MEMORY HELPERS

export type DBUserMemory = {
  id: string;
  user_id: string;
  content: string;
  tags: string;
  source_conv_id: string | null;
  category: string;
  scope: string;
  status: string;
  project_id: string | null;
  source_type: string;
  confidence: number;
  importance: number;
  sensitivity: string;
  embedding: string | null;
  embedding_model: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
};

export async function deleteUserMemory(id: string, userId: string): Promise<void> {
  await run("DELETE FROM user_memories WHERE id = ? AND user_id = ?", [id, userId]);
}

export async function updateConversationTitle(id: string, userId: string, title: string) {
  await run(
    "UPDATE conversations SET title = ?, updated_at = unixepoch() WHERE id = ? AND user_id = ?",
    [title, id, userId]
  );
}

export async function touchConversation(id: string, userId: string) {
  await run("UPDATE conversations SET updated_at = unixepoch() WHERE id = ? AND user_id = ?", [id, userId]);
}

export async function toggleConversationStar(id: string, userId: string, isStarred: number) {
  await run(
    "UPDATE conversations SET is_starred = ?, updated_at = unixepoch() WHERE id = ? AND user_id = ?",
    [isStarred, id, userId]
  );
}

export async function deleteConversation(id: string, userId: string) {
  const db = await getDb();
  await db.batch(
    [
      { sql: "DELETE FROM message_attachments WHERE conversation_id = ? AND user_id = ?", args: [id, userId] },
      { sql: "DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE id = ? AND user_id = ?)", args: [id, userId] },
      { sql: "DELETE FROM conversations WHERE id = ? AND user_id = ?", args: [id, userId] },
    ],
    "write"
  );
}

export async function deleteUserConversations(userId: string) {
  const db = await getDb();
  await db.batch(
    [
      { sql: "DELETE FROM message_attachments WHERE user_id = ?", args: [userId] },
      { sql: "DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)", args: [userId] },
      { sql: "DELETE FROM conversations WHERE user_id = ?", args: [userId] },
    ],
    "write"
  );
}

// MESSAGE HELPERS

export type DBMessage = {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  status: string;
  reactions: string;
  tool_use_id: string | null;
  created_at: number;
};

export async function getConversationMessages(
  conversationId: string,
  userId: string
): Promise<DBMessage[]> {
  return getAll<DBMessage>(
    `SELECT m.* FROM messages m 
     JOIN conversations c ON m.conversation_id = c.id
     WHERE m.conversation_id = ? AND c.user_id = ? 
     ORDER BY m.created_at ASC, m.rowid ASC`,
    [conversationId, userId]
  );
}

export async function insertMessage(msg: {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  status?: string;
  tool_use_id?: string;
}) {
  await run(
    `INSERT INTO messages (id, conversation_id, role, content, status, tool_use_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      msg.id,
      msg.conversation_id,
      msg.role,
      msg.content,
      msg.status || "complete",
      msg.tool_use_id || null,
    ]
  );
}

export async function deleteMessagesFrom(conversationId: string, userId: string, messageId: string) {
  const targetMsg = await getOne<{ created_at: number; row_id: number }>(
    `SELECT m.created_at, m.rowid AS row_id 
     FROM messages m 
     JOIN conversations c ON m.conversation_id = c.id
     WHERE m.id = ? AND m.conversation_id = ? AND c.user_id = ?`,
    [messageId, conversationId, userId]
  );

  if (targetMsg) {
    await run(
      `DELETE FROM message_attachments
       WHERE conversation_id = ? AND user_id = ?
         AND message_id IN (
           SELECT id FROM messages
           WHERE conversation_id = ?
             AND (created_at > ? OR (created_at = ? AND rowid >= ?))
         )`,
      [
        conversationId,
        userId,
        conversationId,
        targetMsg.created_at,
        targetMsg.created_at,
        targetMsg.row_id,
      ]
    );
    await run(
      `DELETE FROM messages
       WHERE conversation_id = ?
         AND (created_at > ? OR (created_at = ? AND rowid >= ?))`,
      [
        conversationId,
        targetMsg.created_at,
        targetMsg.created_at,
        targetMsg.row_id,
      ]
    );
  }
}

export type DBMessageAttachment = {
  id: string;
  user_id: string;
  conversation_id: string;
  message_id: string;
  filename: string;
  mime_type: string;
  detail: "fast" | "balanced" | "high";
  encrypted_data: string;
  byte_size: number;
  created_at: number;
};

export async function insertMessageAttachment(attachment: {
  id: string;
  user_id: string;
  conversation_id: string;
  message_id: string;
  filename: string;
  mime_type: string;
  detail: "fast" | "balanced" | "high";
  base64_data: string;
}) {
  await run(
    `INSERT INTO message_attachments
      (id, user_id, conversation_id, message_id, filename, mime_type, detail, encrypted_data, byte_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [attachment.id, attachment.user_id, attachment.conversation_id, attachment.message_id,
      attachment.filename, attachment.mime_type, attachment.detail, encryptContent(attachment.base64_data),
      Math.floor((attachment.base64_data.length * 3) / 4)]
  );
}

export async function getConversationAttachments(conversationId: string, userId: string): Promise<DBMessageAttachment[]> {
  const rows = await getAll<DBMessageAttachment>(
    `SELECT a.* FROM message_attachments a
     JOIN conversations c ON a.conversation_id = c.id
     WHERE a.conversation_id = ? AND c.user_id = ?
     ORDER BY a.created_at ASC, a.rowid ASC`,
    [conversationId, userId]
  );
  return rows.map((attachment) => ({
    ...attachment,
    encrypted_data: decryptContent(attachment.encrypted_data),
  }));
}

// REFRESH TOKEN HELPERS

export type DBRefreshToken = {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: number;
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
  return getOne<DBRefreshToken>("SELECT * FROM refresh_tokens WHERE token_hash = ?", [
    hash,
  ]);
}

export async function findRefreshTokenById(
  id: string
): Promise<DBRefreshToken | undefined> {
  return getOne<DBRefreshToken>("SELECT * FROM refresh_tokens WHERE id = ?", [
    id,
  ]);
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

export async function deleteUserRefreshTokens(userId: string) {
  await run("DELETE FROM refresh_tokens WHERE user_id = ?", [userId]);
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
      { sql: "DELETE FROM password_reset_tokens WHERE user_id = ?", args: [userId] },
    ],
    "write"
  );
}

// OAuth Tokens

export type DBOAuthToken = {
  id: string;
  user_id: string;
  provider: string;
  access_token_enc: string;
  refresh_token_enc?: string | null;
  expires_at?: number | null;
  scope?: string | null;
  created_at: number;
};

export async function upsertOAuthToken(token: Omit<DBOAuthToken, "created_at">) {
  await run(
    `INSERT INTO oauth_tokens (id, user_id, provider, access_token_enc, refresh_token_enc, expires_at, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, provider) DO UPDATE SET
       access_token_enc = excluded.access_token_enc,
       refresh_token_enc = COALESCE(excluded.refresh_token_enc, oauth_tokens.refresh_token_enc),
       expires_at = excluded.expires_at,
       scope = excluded.scope`,
    [
      token.id,
      token.user_id,
      token.provider,
      token.access_token_enc,
      token.refresh_token_enc || null,
      token.expires_at || null,
      token.scope || null,
    ]
  );
}

export async function getOAuthToken(
  userId: string,
  provider: string
): Promise<DBOAuthToken | undefined> {
  return getOne<DBOAuthToken>(
    "SELECT * FROM oauth_tokens WHERE user_id = ? AND provider = ?",
    [userId, provider]
  );
}

export async function deleteOAuthToken(userId: string, provider: string) {
  await run("DELETE FROM oauth_tokens WHERE user_id = ? AND provider = ?", [
    userId,
    provider,
  ]);
}

// ══════════════════════════════════════════
// DOCUMENTS HELPERS
// ══════════════════════════════════════════

export type DBDocument = {
  id: string;
  user_id: string;
  filename: string;
  format: string;
  content: string;
  created_at: number;
};

export async function createDocument(doc: {
  id: string;
  user_id: string;
  filename: string;
  format: string;
  content: string;
}) {
  await run(
    `INSERT INTO documents (id, user_id, filename, format, content)
     VALUES (?, ?, ?, ?, ?)`,
    [doc.id, doc.user_id, doc.filename, doc.format, encryptContent(doc.content)]
  );
}

export async function getDocument(id: string, userId: string): Promise<DBDocument | undefined> {
  const doc = await getOne<DBDocument>("SELECT * FROM documents WHERE id = ? AND user_id = ?", [id, userId]);
  return doc ? { ...doc, content: decryptContent(doc.content) } : undefined;
}
