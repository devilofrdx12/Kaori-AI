import { decryptContent, encryptContent } from "../../crypto";
import { getAll, getOne, run } from "../client";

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

export async function deleteMessagesFrom(
  conversationId: string,
  userId: string,
  messageId: string
) {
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
    [
      attachment.id,
      attachment.user_id,
      attachment.conversation_id,
      attachment.message_id,
      attachment.filename,
      attachment.mime_type,
      attachment.detail,
      encryptContent(attachment.base64_data),
      Math.floor((attachment.base64_data.length * 3) / 4),
    ]
  );
}

export async function getConversationAttachments(
  conversationId: string,
  userId: string
): Promise<DBMessageAttachment[]> {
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
