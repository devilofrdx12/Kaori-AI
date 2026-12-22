import "dotenv/config";
import { createClient } from "@tursodatabase/serverless/compat";
import {
  ALL_MIGRATIONS,
  getMigrationStatus,
  releaseMigrationLock,
  runMigrations,
} from "../src/app/api/lib/db/migrations";

function formatRedactedTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "<configured-url>";
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const statusOnly = args.has("--status");
  const dryRun = args.has("--dry-run");
  const unlockOnly = args.has("--unlock");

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

  console.log(`Target database: ${formatRedactedTarget(url)}`);
  console.log("Reminder: take a Turso backup/branch before applying migrations to production.");

  const db = createClient({ url, authToken });

  if (unlockOnly) {
    const result = await releaseMigrationLock(db);
    if (result.released) {
      console.log(
        `Released schema_migration_lock (previousOwner=${result.previousOwner}, lockedAt=${result.lockedAt}).`
      );
    } else {
      console.log("No active schema_migration_lock found.");
    }
    return;
  }

  if (statusOnly) {
    const status = await getMigrationStatus(db, ALL_MIGRATIONS);
    console.log(`Applied: ${status.applied.length}`);
    for (const row of status.applied) {
      console.log(`  [x] ${row.version}_${row.name} (applied_at=${row.applied_at})`);
    }
    console.log(`Pending: ${status.pending.length}`);
    for (const row of status.pending) {
      console.log(`  [ ] ${row.version}_${row.name}`);
    }
    if (status.checksumMismatches.length > 0) {
      console.error("CHECKSUM MISMATCHES DETECTED:");
      for (const mismatch of status.checksumMismatches) {
        console.error(
          `  ${mismatch.version}: applied=${mismatch.actual} expected=${mismatch.expected}`
        );
      }
      process.exit(1);
    }
    if (status.pending.length > 0) {
      process.exitCode = 2;
    }
    return;
  }

  const outcome = await runMigrations(db, ALL_MIGRATIONS, { dryRun });
  if (outcome.results.length === 0) {
    console.log(`Database is up to date (${outcome.skipped} migration(s) already applied).`);
    return;
  }

  for (const r of outcome.results) {
    console.log(`${dryRun ? "[DRY-RUN] " : ""}${r.action.toUpperCase()}: ${r.version}_${r.name}`);
  }
  console.log(
    `${dryRun ? "Dry-run complete" : "Migrations complete"}: ${outcome.results.length} processed, ${outcome.skipped} already applied.`
  );
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
