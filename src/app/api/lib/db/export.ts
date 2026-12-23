import type { Client, InArgs, ResultSet } from "@tursodatabase/serverless/compat";
import { isTransientDbReadError } from "./client";

export type SchemaObjectRecord = {
  type: string;
  name: string;
  tbl_name: string;
  sql: string;
};

export type EncodedCellValue =
  | null
  | string
  | number
  | boolean
  | { __type: "bigint"; value: string }
  | { __type: "blob"; base64: string };

export type TableExport = {
  name: string;
  sql: string;
  columns: string[];
  rowCount: number;
  expectedCount: number;
  pagination: "rowid" | "offset";
  rows: Array<Record<string, EncodedCellValue>>;
};

export type DatabaseExport = {
  format: "kaori-turso-export-v1";
  exportedAt: string;
  hostname: string;
  tables: Record<string, TableExport>;
  schemaObjects: SchemaObjectRecord[];
};

export type ExportCountComparison = {
  table: string;
  dbCount: number;
  jsonCount: number;
  sqlCount: number;
  ok: boolean;
};

const ROWID_ALIAS = "__kaori_export_rowid";
const DEFAULT_PAGE_SIZE = 250;

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function encodeCellValue(value: unknown): EncodedCellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return { __type: "bigint", value: value.toString() };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return { __type: "blob", base64: Buffer.from(value).toString("base64") };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      __type: "blob",
      base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64"),
    };
  }
  return String(value);
}

export function toSqlLiteral(value: EncodedCellValue): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "object") {
    if (value.__type === "bigint") return value.value;
    if (value.__type === "blob") {
      return `X'${Buffer.from(value.base64, "base64").toString("hex").toUpperCase()}'`;
    }
  }
  if (value.includes("\0")) {
    return `CAST(X'${Buffer.from(value, "utf8").toString("hex").toUpperCase()}' AS TEXT)`;
  }
  // Keep every INSERT on a single line while preserving exact LF/CR bytes in SQLite.
  const escaped = value
    .replace(/'/g, "''")
    .replace(/\r/g, "' || char(13) || '")
    .replace(/\n/g, "' || char(10) || '");
  return `'${escaped}'`;
}

function assertSelectOnlySql(sql: string): void {
  if (!/^\s*select\b/i.test(sql)) {
    throw new Error(`Refusing to execute non-SELECT statement during export: ${sql.slice(0, 80)}`);
  }
}

async function executeSelect(
  db: Pick<Client, "execute">,
  sql: string,
  args: InArgs = []
): Promise<ResultSet> {
  assertSelectOnlySql(sql);
  try {
    return await db.execute({ sql, args });
  } catch (err) {
    if (!isTransientDbReadError(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return await db.execute({ sql, args });
  }
}

function extractResultRows(result: ResultSet): {
  columns: string[];
  rows: unknown[][];
} {
  const columns = result.columns || [];
  const rawRows = (result.rows || []) as unknown[];
  const rows = rawRows.map((row) => {
    if (Array.isArray(row)) return row;
    const obj = row as Record<string, unknown>;
    return columns.map((col) => obj[col]);
  });
  return { columns, rows };
}

function isMissingRowidError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such column:\s*(?:_?rowid_?|rowid)/i.test(msg);
}

function isRowidLike(value: unknown): value is number | bigint {
  return (typeof value === "number" && Number.isFinite(value)) || typeof value === "bigint";
}

async function exportTableRows(
  db: Pick<Client, "execute">,
  tableName: string,
  pageSize: number
): Promise<{
  columns: string[];
  rows: Array<Record<string, EncodedCellValue>>;
  pagination: "rowid" | "offset";
}> {
  const quoted = quoteIdent(tableName);
  const rows: Array<Record<string, EncodedCellValue>> = [];
  let columns: string[] = [];

  // Prefer keyset pagination on rowid (O(N), handles concurrent inserts/deletes without skipping).
  try {
    let lastRowid: number | bigint | null = null;
    while (true) {
      const sql =
        lastRowid === null
          ? `SELECT rowid AS ${ROWID_ALIAS}, t.* FROM ${quoted} AS t ORDER BY rowid ASC LIMIT ?`
          : `SELECT rowid AS ${ROWID_ALIAS}, t.* FROM ${quoted} AS t WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`;
      const args: InArgs = lastRowid === null ? [pageSize] : [lastRowid, pageSize];
      const result = await executeSelect(db, sql, args);
      const extracted = extractResultRows(result);

      if (columns.length === 0 && extracted.columns.length > 0) {
        columns =
          extracted.columns[0] === ROWID_ALIAS
            ? extracted.columns.slice(1)
            : extracted.columns.filter((c) => c !== ROWID_ALIAS);
      }

      if (extracted.rows.length === 0) break;

      const rowidIdx = extracted.columns.indexOf(ROWID_ALIAS);
      const dataColIndexes = extracted.columns
        .map((c, idx) => ({ c, idx }))
        .filter((entry) => entry.idx !== rowidIdx);

      for (const rawRow of extracted.rows) {
        const record: Record<string, EncodedCellValue> = {};
        for (const { c, idx } of dataColIndexes) {
          record[c] = encodeCellValue(rawRow[idx]);
        }
        rows.push(record);
      }

      const tailRow = extracted.rows[extracted.rows.length - 1];
      const nextRowid = rowidIdx >= 0 ? tailRow[rowidIdx] : null;
      if (!isRowidLike(nextRowid) || extracted.rows.length < pageSize) break;
      lastRowid = nextRowid;
    }

    return { columns, rows, pagination: "rowid" };
  } catch (err) {
    if (!isMissingRowidError(err)) throw err;
  }

  // Fallback for WITHOUT ROWID tables using LIMIT/OFFSET pagination.
  let offset = 0;
  rows.length = 0;
  columns = [];
  while (true) {
    const result = await executeSelect(
      db,
      `SELECT * FROM ${quoted} LIMIT ? OFFSET ?`,
      [pageSize, offset]
    );
    const extracted = extractResultRows(result);
    if (columns.length === 0 && extracted.columns.length > 0) {
      columns = extracted.columns;
    }
    if (extracted.rows.length === 0) break;
    for (const rawRow of extracted.rows) {
      const record: Record<string, EncodedCellValue> = {};
      extracted.columns.forEach((col, idx) => {
        record[col] = encodeCellValue(rawRow[idx]);
      });
      rows.push(record);
    }
    offset += extracted.rows.length;
    if (extracted.rows.length < pageSize) break;
  }

  return { columns, rows, pagination: "offset" };
}

export async function exportDatabase(
  db: Pick<Client, "execute">,
  options: {
    hostname: string;
    pageSize?: number;
    exportedAt?: string;
  }
): Promise<DatabaseExport> {
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE);
  const exportedAt = options.exportedAt ?? new Date().toISOString();

  const masterResult = await executeSelect(
    db,
    `SELECT type, name, tbl_name, sql
     FROM sqlite_master
     WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
     ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name ASC`
  );
  const masterExtracted = extractResultRows(masterResult);
  const masterRows: SchemaObjectRecord[] = masterExtracted.rows.map((r) => {
    const idx = (col: string) => masterExtracted.columns.indexOf(col);
    return {
      type: String(r[idx("type")] ?? ""),
      name: String(r[idx("name")] ?? ""),
      tbl_name: String(r[idx("tbl_name")] ?? ""),
      sql: String(r[idx("sql")] ?? ""),
    };
  });

  const tableRecords = masterRows.filter((obj) => obj.type === "table");
  const schemaObjects = masterRows.filter((obj) => obj.type !== "table");

  const tables: Record<string, TableExport> = {};
  for (const table of tableRecords) {
    const countRes = await executeSelect(
      db,
      `SELECT COUNT(*) AS cnt FROM ${quoteIdent(table.name)}`
    );
    const countExtracted = extractResultRows(countRes);
    const expectedCount = Number(countExtracted.rows[0]?.[0] ?? 0);
    const { columns, rows, pagination } = await exportTableRows(db, table.name, pageSize);

    tables[table.name] = {
      name: table.name,
      sql: table.sql,
      columns,
      rowCount: rows.length,
      expectedCount,
      pagination,
      rows,
    };
  }

  return {
    format: "kaori-turso-export-v1",
    exportedAt,
    hostname: options.hostname,
    tables,
    schemaObjects,
  };
}

export function renderExportSql(snapshot: DatabaseExport): string {
  const lines: string[] = [
    `-- Kaori AI read-only Turso export`,
    `-- Exported at: ${snapshot.exportedAt}`,
    `-- Source host: ${snapshot.hostname}`,
    `BEGIN;`,
  ];

  const tableNames = Object.keys(snapshot.tables).sort();
  for (const tableName of tableNames) {
    const table = snapshot.tables[tableName];
    const ddl = table.sql.trim().replace(/;+\s*$/, "");
    lines.push(`${ddl};`);
  }

  for (const tableName of tableNames) {
    const table = snapshot.tables[tableName];
    const quotedTable = quoteIdent(tableName);
    for (const row of table.rows) {
      const cols = table.columns.length > 0 ? table.columns : Object.keys(row);
      const colList = cols.map(quoteIdent).join(", ");
      const values = cols.map((col) => toSqlLiteral(row[col] ?? null)).join(", ");
      lines.push(`INSERT INTO ${quotedTable} (${colList}) VALUES (${values});`);
    }
  }

  for (const obj of snapshot.schemaObjects) {
    const ddl = obj.sql.trim().replace(/;+\s*$/, "");
    lines.push(`${ddl};`);
  }

  lines.push("COMMIT;");
  lines.push("");
  return lines.join("\n");
}

export function countSqlInsertsByTable(sqlText: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of sqlText.split(/\r?\n/)) {
    if (!line.startsWith('INSERT INTO "')) continue;
    const match = line.match(/^INSERT INTO "((?:[^"]|"")*)" \(/);
    if (!match) continue;
    const tableName = match[1].replace(/""/g, '"');
    counts[tableName] = (counts[tableName] ?? 0) + 1;
  }
  return counts;
}

export function verifyExportCounts(
  expectedCounts: Record<string, number>,
  parsedJson: DatabaseExport,
  sqlText: string
): ExportCountComparison[] {
  const sqlCounts = countSqlInsertsByTable(sqlText);
  const allTables = [
    ...new Set([
      ...Object.keys(expectedCounts),
      ...Object.keys(parsedJson.tables ?? {}),
      ...Object.keys(sqlCounts),
    ]),
  ].sort();

  const comparisons: ExportCountComparison[] = [];
  for (const table of allTables) {
    const dbCount = expectedCounts[table] ?? -1;
    const jsonCount = parsedJson.tables?.[table]?.rows?.length ?? -1;
    const sqlCount = sqlCounts[table] ?? 0;
    const jsonMetaCount = parsedJson.tables?.[table]?.rowCount ?? -1;
    const ok =
      dbCount >= 0 &&
      jsonCount === dbCount &&
      jsonMetaCount === dbCount &&
      sqlCount === dbCount;
    comparisons.push({ table, dbCount, jsonCount, sqlCount, ok });
  }

  return comparisons;
}
