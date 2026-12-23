import { decryptContent } from "../../crypto";
import { getAll, getDb, getOne, mapRows, run } from "../client";
import type { DBMessage, DBMessageAttachment } from "./messages.repository";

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

export type DBConversationListItem = Pick<
  DBConversation,
  "id" | "project_id" | "title" | "is_starred" | "created_at" | "updated_at"
>;

export type DBConversationDetail = Pick<
  DBConversation,
  "id" | "user_id" | "title" | "is_starred" | "created_at" | "updated_at"
>;

export type DBConversationMessageDetail = Pick<
  DBMessage,
  "id" | "role" | "content" | "tool_use_id" | "created_at"
>;

export type DBConversationAttachmentDetail = Pick<
  DBMessageAttachment,
  "message_id" | "filename" | "mime_type" | "detail" | "encrypted_data" | "byte_size"
>;

export type ConversationDetailBatch = {
  conversation: DBConversationDetail;
  messages: DBConversationMessageDetail[];
  attachments: DBConversationAttachmentDetail[];
};

export type ConversationDetailDeps = {
  getDb?: typeof getDb;
  decrypt?: typeof decryptContent;
};

export async function getUserConversations(userId: string): Promise<DBConversationListItem[]> {
  return getAll<DBConversationListItem>(
    `SELECT id, project_id, title, is_starred, created_at, updated_at
     FROM conversations
     WHERE user_id = ?
     ORDER BY updated_at DESC`,
    [userId]
  );
}

export async function findConversation(id: string, userId: string): Promise<DBConversation | undefined> {
  return getOne<DBConversation>(
    "SELECT * FROM conversations WHERE id = ? AND user_id = ?",
    [id, userId]
  );
}

/**
 * Fetches a user-scoped conversation together with its messages and attachments
 * in a single read transaction using narrow column projections.
 *
 * Returns `null` without decrypting attachments if the conversation does not
 * exist or does not belong to `userId`.
 */
export async function getConversationDetailBatch(
  id: string,
  userId: string,
  deps: ConversationDetailDeps = {}
): Promise<ConversationDetailBatch | null> {
  const db = await (deps.getDb ?? getDb)();
  const decrypt = deps.decrypt ?? decryptContent;

  const [convResult, msgResult, attachmentResult] = await db.batch(
    [
      {
        sql: `SELECT id, user_id, title, is_starred, created_at, updated_at
              FROM conversations
              WHERE id = ? AND user_id = ?`,
        args: [id, userId],
      },
      {
        sql: `SELECT m.id, m.role, m.content, m.tool_use_id, m.created_at
              FROM messages m
              JOIN conversations c ON m.conversation_id = c.id
              WHERE m.conversation_id = ? AND c.user_id = ?
              ORDER BY m.created_at ASC, m.rowid ASC`,
        args: [id, userId],
      },
      {
        sql: `SELECT a.message_id, a.filename, a.mime_type, a.detail, a.encrypted_data, a.byte_size
              FROM message_attachments a
              JOIN conversations c ON a.conversation_id = c.id
              WHERE a.conversation_id = ? AND c.user_id = ?
              ORDER BY a.created_at ASC, a.rowid ASC`,
        args: [id, userId],
      },
    ],
    "read"
  );

  const conversation = mapRows<DBConversationDetail>(convResult)[0];
  if (!conversation || conversation.user_id !== userId) {
    return null;
  }

  const messages = mapRows<DBConversationMessageDetail>(msgResult);
  const attachments = mapRows<DBConversationAttachmentDetail>(attachmentResult).map(
    (attachment) => ({
      ...attachment,
      encrypted_data: decrypt(attachment.encrypted_data),
    })
  );

  return { conversation, messages, attachments };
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

export async function updateConversationTitle(id: string, userId: string, title: string) {
  await run(
    "UPDATE conversations SET title = ?, updated_at = unixepoch() WHERE id = ? AND user_id = ?",
    [title, id, userId]
  );
}

export async function touchConversation(id: string, userId: string) {
  await run(
    "UPDATE conversations SET updated_at = unixepoch() WHERE id = ? AND user_id = ?",
    [id, userId]
  );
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
