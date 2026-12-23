import type { InArgs, ResultSet } from "@tursodatabase/serverless/compat";

export interface MigrationDbClient {
  execute(stmt: string | { sql: string; args?: InArgs }): Promise<ResultSet>;
  executeMultiple(sql: string): Promise<void>;
}

export type Migration = {
  version: string;
  name: string;
  /** Deterministic identifier hashed into schema_migrations.checksum. */
  definition: string;
  up(db: MigrationDbClient): Promise<"applied" | "baselined">;
};

export type AppliedMigrationRow = {
  version: string;
  name: string;
  checksum: string;
  applied_at: number;
};

export type MigrationStatus = {
  applied: AppliedMigrationRow[];
  pending: Array<{ version: string; name: string; checksum: string }>;
  checksumMismatches: Array<{ version: string; expected: string; actual: string }>;
};
