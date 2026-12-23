import assert from "node:assert/strict";
import test from "node:test";
import type { Client, InArgs, InStatement, ResultSet } from "@tursodatabase/serverless/compat";
import {
  encodeCellValue,
  exportDatabase,
  renderExportSql,
  toSqlLiteral,
  verifyExportCounts,
} from "./export";

function makeResult(columns: string[], rows: unknown[][]): ResultSet {
  return {
    columns,
    columnTypes: columns.map(() => ""),
    rows,
    rowsAffected: 0,
    lastInsertRowid: undefined,
    toJSON: () => ({}),
  } as unknown as ResultSet;
}

test("exportDatabase executes SELECT-only SQL, paginates rowid tables across pages, and falls back to OFFSET for WITHOUT ROWID", async () => {
  const executedSql: string[] = [];

  const rowidData = [
    { rowid: 1, id: "a", payload: "line1\nline2 'quoted'", big: BigInt("9007199254740993"), blob: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) },
    { rowid: 2, id: "b", payload: "second", big: BigInt(42), blob: null },
    { rowid: 5, id: "c", payload: "gap-after-delete", big: BigInt(7), blob: new Uint8Array([1, 2]) },
    { rowid: 9, id: "d", payload: "fourth", big: BigInt(8), blob: null },
    { rowid: 12, id: "e", payload: "fifth", big: BigInt(9), blob: null },
  ];

  const kvData = [
    { k: "k1", v: "v1" },
    { k: "k2", v: "v2" },
    { k: "k3", v: "v3" },
  ];

  const fakeClient: Pick<Client, "execute"> = {
    async execute(stmt: InStatement, _args?: InArgs): Promise<ResultSet> {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      const args = (typeof stmt === "string" ? _args : stmt.args) ?? [];
      executedSql.push(sql);

      assert.match(sql, /^\s*select\b/i, `Non-SELECT SQL forbidden: ${sql}`);
      assert.equal(/\b(insert|update|delete|drop|alter|create|pragma)\b/i.test(sql), false, `Write/DDL/PRAGMA keyword in SQL: ${sql}`);

      if (sql.includes("FROM sqlite_master")) {
        return makeResult(
          ["type", "name", "tbl_name", "sql"],
          [
            ["table", "items", "items", "CREATE TABLE items (id TEXT PRIMARY KEY, payload TEXT, big INTEGER, blob BLOB)"],
            ["table", "kv_no_rowid", "kv_no_rowid", "CREATE TABLE kv_no_rowid (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID"],
            ["index", "idx_items_payload", "items", "CREATE INDEX idx_items_payload ON items(payload)"],
          ]
        );
      }

      if (sql.includes('COUNT(*) AS cnt FROM "items"')) {
        return makeResult(["cnt"], [[rowidData.length]]);
      }
      if (sql.includes('COUNT(*) AS cnt FROM "kv_no_rowid"')) {
        return makeResult(["cnt"], [[kvData.length]]);
      }

      if (sql.includes('FROM "items" AS t')) {
        const hasWhere = sql.includes("WHERE rowid > ?");
        const arr = args as Array<number | bigint>;
        const after = hasWhere ? BigInt(arr[0]) : BigInt(-1);
        const limit = Number(hasWhere ? arr[1] : arr[0]);
        const slice = rowidData.filter((r) => BigInt(r.rowid) > after).slice(0, limit);
        return makeResult(
          ["__kaori_export_rowid", "id", "payload", "big", "blob"],
          slice.map((r) => [r.rowid, r.id, r.payload, r.big, r.blob])
        );
      }

      if (sql.includes('FROM "kv_no_rowid" AS t')) {
        throw new Error("SQLite error: no such column: rowid");
      }

      if (sql.includes('FROM "kv_no_rowid" LIMIT ? OFFSET ?')) {
        const arr = args as number[];
        const limit = Number(arr[0]);
        const offset = Number(arr[1]);
        const slice = kvData.slice(offset, offset + limit);
        return makeResult(["k", "v"], slice.map((r) => [r.k, r.v]));
      }

      throw new Error(`Unexpected SQL in fake client: ${sql}`);
    },
  };

  const snapshot = await exportDatabase(fakeClient, {
    hostname: "kaori-test.example.turso.io",
    pageSize: 2,
    exportedAt: "2026-12-23T06:00:00.000Z",
  });

  assert.equal(snapshot.tables.items.pagination, "rowid");
  assert.equal(snapshot.tables.items.rowCount, 5);
  assert.deepEqual(
    snapshot.tables.items.rows.map((r) => r.id),
    ["a", "b", "c", "d", "e"]
  );
  assert.deepEqual(snapshot.tables.items.rows[0].big, {
    __type: "bigint",
    value: "9007199254740993",
  });
  assert.deepEqual(snapshot.tables.items.rows[0].blob, {
    __type: "blob",
    base64: Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString("base64"),
  });

  assert.equal(snapshot.tables.kv_no_rowid.pagination, "offset");
  assert.equal(snapshot.tables.kv_no_rowid.rowCount, 3);
  assert.deepEqual(
    snapshot.tables.kv_no_rowid.rows.map((r) => r.k),
    ["k1", "k2", "k3"]
  );
  assert.equal(snapshot.schemaObjects.length, 1);
  assert.ok(executedSql.length >= 8);

  const sql = renderExportSql(snapshot);
  assert.ok(sql.includes("X'DEADBEEF'"));
  assert.ok(sql.includes("9007199254740993"));
  assert.ok(sql.includes("'line1' || char(10) || 'line2 ''quoted'''"));
  assert.ok(sql.includes("CREATE INDEX idx_items_payload ON items(payload);"));

  const okCounts = verifyExportCounts({ items: 5, kv_no_rowid: 3 }, snapshot, sql);
  assert.equal(okCounts.every((c) => c.ok), true);

  const badCounts = verifyExportCounts({ items: 6, kv_no_rowid: 3 }, snapshot, sql);
  assert.equal(badCounts.find((c) => c.table === "items")?.ok, false);
  assert.equal(badCounts.find((c) => c.table === "kv_no_rowid")?.ok, true);
});

test("toSqlLiteral handles quotes, CR/LF, NUL, blobs, bigints, and null safely", () => {
  assert.equal(toSqlLiteral(encodeCellValue(null)), "NULL");
  assert.equal(toSqlLiteral(encodeCellValue(true)), "1");
  assert.equal(toSqlLiteral(encodeCellValue(BigInt("12345678901234567890"))), "12345678901234567890");
  assert.equal(toSqlLiteral(encodeCellValue("a\0b")), "CAST(X'610062' AS TEXT)");
  assert.equal(toSqlLiteral(encodeCellValue("x\r\n'y")), "'x' || char(13) || '' || char(10) || '''y'");
});
