import type { Migration, MigrationDbClient } from "./types";

const CREATE_ROTATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS refresh_token_rotations (
  old_token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  new_session_id TEXT NOT NULL,
  rotated_at INTEGER NOT NULL,
  grace_expires_at INTEGER NOT NULL
)`;

const CREATE_ROTATIONS_EXPIRY_INDEX = `
CREATE INDEX IF NOT EXISTS idx_refresh_rotations_expiry
  ON refresh_token_rotations(grace_expires_at)`;

const CREATE_ROTATIONS_USER_INDEX = `
CREATE INDEX IF NOT EXISTS idx_refresh_rotations_user
  ON refresh_token_rotations(user_id)`;

export const refreshGraceWindowMigration: Migration = {
  version: "002",
  name: "refresh_grace_window",
  definition: [
    CREATE_ROTATIONS_TABLE.trim(),
    CREATE_ROTATIONS_EXPIRY_INDEX.trim(),
    CREATE_ROTATIONS_USER_INDEX.trim(),
  ].join("\n"),
  async up(db: MigrationDbClient): Promise<"applied"> {
    await db.execute(CREATE_ROTATIONS_TABLE);
    await db.execute(CREATE_ROTATIONS_EXPIRY_INDEX);
    await db.execute(CREATE_ROTATIONS_USER_INDEX);
    return "applied";
  },
};
