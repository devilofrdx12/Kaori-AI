import { getAll, getDb, getOne, run } from "../client";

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
  return getOne<DBProject>(
    "SELECT * FROM projects WHERE id = ? AND user_id = ?",
    [id, userId]
  );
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

export async function getProjectConversationCount(
  projectId: string,
  userId: string
): Promise<number> {
  const result = await getOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM conversations WHERE project_id = ? AND user_id = ?",
    [projectId, userId]
  );
  return Number(result?.count || 0);
}
