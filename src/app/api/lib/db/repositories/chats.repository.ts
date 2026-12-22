import { getAll, getDb, getOne, run } from "../client";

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
  return getOne<DBConversation>(
    "SELECT * FROM conversations WHERE id = ? AND user_id = ?",
    [id, userId]
  );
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
