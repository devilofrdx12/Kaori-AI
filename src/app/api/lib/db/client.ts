import {
  createClient,
  type Client,
  type InArgs,
} from "@tursodatabase/serverless/compat";

let _db: Client | null = null;

function createTursoClient(): Client {
  const url = process.env.TURSO_DATABASE_URL?.trim();
  const authToken = process.env.TURSO_AUTH_TOKEN?.trim();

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

/**
 * Returns a lightweight singleton Turso client with zero filesystem reads or
 * DDL execution on the request path. Schema changes must be applied explicitly
 * via `npm run db:migrate`.
 */
export async function getDb(): Promise<Client> {
  if (!_db) {
    _db = createTursoClient();
  }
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

export async function getOne<T>(sql: string, args?: InArgs): Promise<T | undefined> {
  const db = await getDb();
  const result = await db.execute({ sql, args });
  const rows = mapRows<T>(result);
  return rows[0];
}

export async function getAll<T>(sql: string, args?: InArgs): Promise<T[]> {
  const db = await getDb();
  const result = await db.execute({ sql, args });
  return mapRows<T>(result);
}

export async function run(sql: string, args?: InArgs): Promise<void> {
  const db = await getDb();
  await db.execute({ sql, args });
}
