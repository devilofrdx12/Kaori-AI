import { run } from "../client";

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
