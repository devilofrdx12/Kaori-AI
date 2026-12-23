import {
  createClient,
  type Client,
  type InArgs,
  type ResultSet,
} from "@tursodatabase/serverless/compat";
import { logger } from "../logger";
import { isQueryTraceEnabled, wrapClientForQueryTrace } from "./query-trace";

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
  return isQueryTraceEnabled() ? wrapClientForQueryTrace(_db) : _db;
}

export function resetDbClient(): void {
  _db = null;
}

const TRANSIENT_READ_PATTERN =
  /http error!\s*status:\s*(?:404|502|503|504)|fetch failed|econnreset|etimedout|socket hang up|network/i;

const WRITE_SQL_KEYWORD_PATTERN =
  /\b(?:insert|update|delete|replace|alter|drop|create|vacuum|attach|detach|pragma|reindex)\b/i;

/**
 * Returns true only for single-statement read-only SELECT queries (including
 * pure WITH ... SELECT CTEs). Strips leading SQL comments and string literals
 * before inspecting so writes such as INSERT/UPDATE/DELETE ... RETURNING or
 * data-modifying CTEs are NEVER retried regardless of helper name.
 */
export function isReadOnlySelectSql(sql: string): boolean {
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ")
    .trim();
  if (!withoutComments) return false;

  // Reject multi-statement strings (allow only an optional single trailing semicolon).
  const withoutStrings = withoutComments.replace(/'(?:''|[^'])*'/g, "''");
  const normalized = withoutStrings.replace(/;\s*$/, "").trim();
  if (normalized.includes(";")) return false;

  if (/^select\b/i.test(normalized)) {
    return !/\breturning\b/i.test(normalized);
  }
  if (/^with\b/i.test(normalized)) {
    return /\bselect\b/i.test(normalized) && !WRITE_SQL_KEYWORD_PATTERN.test(normalized);
  }
  return false;
}

export function isTransientDbReadError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const record = error as { message?: unknown; cause?: unknown };
  const msg = typeof record.message === "string" ? record.message : "";
  if (TRANSIENT_READ_PATTERN.test(msg)) return true;
  return record.cause ? isTransientDbReadError(record.cause, depth + 1) : false;
}

function isStaleHttpStreamError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const record = error as { message?: unknown; cause?: unknown };
  const msg = typeof record.message === "string" ? record.message : "";
  if (/http error!\s*status:\s*(?:404|502|503|504)/i.test(msg)) return true;
  return record.cause ? isStaleHttpStreamError(record.cause, depth + 1) : false;
}

export async function executeReadWithRetry(
  sql: string,
  args?: InArgs,
  deps?: {
    getClient?: () => Promise<Pick<Client, "execute">>;
    resetClient?: () => void;
    retryDelayMs?: number;
  }
): Promise<ResultSet> {
  const getClient = deps?.getClient ?? getDb;
  const resetClient = deps?.resetClient ?? resetDbClient;
  const retryDelayMs = deps?.retryDelayMs ?? 150;
  const canRetry = isReadOnlySelectSql(sql);

  try {
    const db = await getClient();
    return await db.execute({ sql, args });
  } catch (err) {
    if (!canRetry || !isTransientDbReadError(err)) {
      throw err;
    }
    const staleStream = isStaleHttpStreamError(err);
    if (staleStream) {
      resetClient();
    }
    logger.warn(
      { err, staleStream },
      "Transient Turso read error; retrying SELECT once"
    );
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    const freshDb = await getClient();
    return await freshDb.execute({ sql, args });
  }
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
  const result = await executeReadWithRetry(sql, args);
  const rows = mapRows<T>(result);
  return rows[0];
}

export async function getAll<T>(sql: string, args?: InArgs): Promise<T[]> {
  const result = await executeReadWithRetry(sql, args);
  return mapRows<T>(result);
}

export async function run(sql: string, args?: InArgs): Promise<void> {
  const db = await getDb();
  await db.execute({ sql, args });
}
