import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { createClient } from "@tursodatabase/serverless/compat";
import {
  exportDatabase,
  quoteIdent,
  renderExportSql,
  verifyExportCounts,
  type DatabaseExport,
} from "../src/app/api/lib/db/export";

function parseTargetInfo(url: string): { hostname: string; dbName: string } {
  try {
    const parsed = new URL(url);
    const hostname = parsed.host || parsed.pathname || "<unknown-host>";
    const firstLabel = parsed.hostname ? parsed.hostname.split(".")[0] : "";
    const dbName = firstLabel || parsed.pathname.replace(/^\/+/, "") || hostname;
    return { hostname, dbName };
  } catch {
    return { hostname: "<configured-url>", dbName: "confirm" };
  }
}

async function confirmTargetDatabase(dbName: string): Promise<void> {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = (
      await rl.question(`Type "${dbName}" to confirm read-only export: `)
    ).trim();
    if (answer !== dbName) {
      console.error(`Confirmation mismatch (got "${answer}", expected "${dbName}"). Aborting.`);
      process.exit(1);
    }
  } finally {
    rl.close();
  }
}

function formatCountTable(
  rows: Array<{ table: string; dbCount: number; jsonCount: number; sqlCount: number; ok: boolean }>
): string {
  const tableWidth = Math.max(5, ...rows.map((r) => r.table.length));
  const header = `${"Table".padEnd(tableWidth)} | DB Count | JSON Count | SQL Count | Status`;
  const sep = `${"-".repeat(tableWidth)}-+-${"-".repeat(8)}-+-${"-".repeat(10)}-+-${"-".repeat(9)}-+-------`;
  const body = rows.map(
    (r) =>
      `${r.table.padEnd(tableWidth)} | ${String(r.dbCount).padStart(8)} | ${String(r.jsonCount).padStart(10)} | ${String(r.sqlCount).padStart(9)} | ${r.ok ? "OK" : "MISMATCH"}`
  );
  return [header, sep, ...body].join("\n");
}

async function main() {
  const url = process.env.TURSO_DATABASE_URL?.trim();
  const authToken = process.env.TURSO_AUTH_TOKEN?.trim();

  if (!url) {
    console.error("ERROR: TURSO_DATABASE_URL is required.");
    process.exit(1);
  }
  if (url.startsWith("libsql://") && !authToken) {
    console.error("ERROR: TURSO_AUTH_TOKEN is required for remote Turso databases.");
    process.exit(1);
  }

  const target = parseTargetInfo(url);
  console.log(`Target database hostname: ${target.hostname}`);
  console.log("Mode: READ-ONLY (SELECT statements only; no writes, DDL, or PRAGMAs).");
  await confirmTargetDatabase(target.dbName);

  const db = createClient({ url, authToken });
  const exportedAt = new Date().toISOString();
  const stamp = exportedAt.replace(/[:.]/g, "-").replace(/Z$/, "Z");
  const backupDir = path.resolve(process.cwd(), "backups");
  await fs.mkdir(backupDir, { recursive: true });

  const jsonPath = path.join(backupDir, `kaori-export-${stamp}.json`);
  const sqlPath = path.join(backupDir, `kaori-export-${stamp}.sql`);

  const snapshot = await exportDatabase(db, {
    hostname: target.hostname,
    exportedAt,
  });
  const sqlContent = renderExportSql(snapshot);

  await fs.writeFile(jsonPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  await fs.writeFile(sqlPath, sqlContent, "utf8");

  // Re-read both written files from disk and verify against fresh SELECT COUNT(*) queries.
  const rereadJson = JSON.parse(await fs.readFile(jsonPath, "utf8")) as DatabaseExport;
  const rereadSql = await fs.readFile(sqlPath, "utf8");

  const expectedCounts: Record<string, number> = {};
  for (const tableName of Object.keys(snapshot.tables).sort()) {
    const countRes = await db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM ${quoteIdent(tableName)}`,
    });
    const row = countRes.rows[0] as unknown as Record<string, unknown> | unknown[] | undefined;
    const val = Array.isArray(row) ? row[0] : row ? Object.values(row)[0] : 0;
    expectedCounts[tableName] = Number(val ?? 0);
  }

  const comparisons = verifyExportCounts(expectedCounts, rereadJson, rereadSql);
  console.log("\n" + formatCountTable(comparisons));
  console.log(`\nJSON export: ${jsonPath}`);
  console.log(`SQL export:  ${sqlPath}`);

  const mismatches = comparisons.filter((c) => !c.ok);
  if (mismatches.length > 0) {
    console.error(
      `\nERROR: Export verification failed for ${mismatches.length} table(s): ${mismatches.map((m) => m.table).join(", ")}`
    );
    process.exit(1);
  }
  console.log(`\nVerified ${comparisons.length} table(s): all JSON and SQL counts match DB.`);
}

main().catch((err) => {
  console.error("EXPORT FAILED:", err);
  process.exit(1);
});
