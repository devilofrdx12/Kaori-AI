import { handleRefreshRequest } from "../../lib/refresh-handler";

/**
 * POST /api/auth/refresh
 * Reads kaori_refresh cookie → validates against DB → atomically rotates tokens
 * with a 30s grace-window ledger (see src/app/api/lib/refresh-handler.ts).
 */
export async function POST(req: Request) {
  return handleRefreshRequest(req);
}
