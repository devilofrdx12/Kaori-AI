import { getDb } from "../lib/db";
import { MIGRATION_MANIFEST } from "../lib/db/migrations/manifest";
import { getPendingMigrationSummary } from "../lib/db/migrations/runner";
import { logger } from "../lib/logger";

const MIGRATION_CHECK_CACHE_MS = 60_000;

let cachedMigrationCheck: { upToDate: boolean; expiresAt: number } | null = null;

async function checkMigrationsUpToDate(
  db: Awaited<ReturnType<typeof getDb>>
): Promise<boolean> {
  const now = Date.now();
  if (cachedMigrationCheck && cachedMigrationCheck.expiresAt > now) {
    return cachedMigrationCheck.upToDate;
  }

  const summary = await getPendingMigrationSummary(db, MIGRATION_MANIFEST);
  cachedMigrationCheck = {
    upToDate: summary.upToDate,
    expiresAt: now + MIGRATION_CHECK_CACHE_MS,
  };
  return summary.upToDate;
}

// Health check endpoint — UptimeRobot / Vercel pings this
export async function GET() {
  try {
    const db = await getDb();
    await db.execute("SELECT 1");

    let upToDate = false;
    try {
      upToDate = await checkMigrationsUpToDate(db);
    } catch (migErr) {
      logger.error({ err: migErr }, "Pending migration check failed during health probe");
      return Response.json(
        {
          status: "degraded",
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
          migrations: { upToDate: false },
        },
        { status: 503 }
      );
    }

    if (!upToDate) {
      logger.error("Database has pending migrations; reporting health not-ok");
      return Response.json(
        {
          status: "migrations_pending",
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
          migrations: { upToDate: false },
        },
        { status: 503 }
      );
    }

    return Response.json({
      status: "ok",
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      migrations: { upToDate: true },
    });
  } catch (error) {
    logger.error({ error }, "Health check failed");
    return Response.json({ status: "down" }, { status: 503 });
  }
}
