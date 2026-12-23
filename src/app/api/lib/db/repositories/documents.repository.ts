import { decryptContent, encryptContent } from "../../crypto";
import { getOne, run } from "../client";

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

export async function getDocument(
  id: string,
  userId: string
): Promise<DBDocument | undefined> {
  const doc = await getOne<DBDocument>(
    "SELECT * FROM documents WHERE id = ? AND user_id = ?",
    [id, userId]
  );
  return doc ? { ...doc, content: decryptContent(doc.content) } : undefined;
}
