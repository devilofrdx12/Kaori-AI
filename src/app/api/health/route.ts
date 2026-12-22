import { getDb } from "../lib/db";
import { MIGRATION_MANIFEST } from "../lib/db/migrations/manifest";
import { getPendingMigrationSummary } from "../lib/db/migrations/runner";
import { logger } from "../lib/logger";

// Health check endpoint — UptimeRobot / Vercel pings this
export async function GET() {
  try {
    const db = await getDb();
    await db.execute("SELECT 1");

    let migrations: { appliedCount: number; pendingCount: number; upToDate: boolean } | null = null;
    try {
      migrations = await getPendingMigrationSummary(db, MIGRATION_MANIFEST);
      if (!migrations.upToDate) {
        logger.warn({ pendingCount: migrations.pendingCount }, "Database has pending migrations");
      }
    } catch (migErr) {
      logger.warn({ err: migErr }, "Pending migration check failed during health probe");
    }

    return Response.json({
      status: "ok",
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      ...(migrations ? { migrations } : {}),
    });
  } catch (error) {
    logger.error({ error }, "Health check failed");
    return Response.json({ status: "down" }, { status: 503 });
  }
}
