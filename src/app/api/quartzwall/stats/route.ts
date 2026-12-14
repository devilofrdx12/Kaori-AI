import { NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../../lib/auth-utils";
import { logger } from "../../lib/logger";
import { getQuartzwallStats } from "../../lib/quartzwall";

export async function GET(req: Request) {
  try {
    try {
      requireAjax(req);
    } catch (err) {
      if (err instanceof Response) return err;
      throw err;
    }

    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const stats = await getQuartzwallStats(user.id);
    return NextResponse.json({ stats });
  } catch (err) {
    if (err instanceof Response) return err;
    logger.error({ err }, "Failed to fetch QUARTZWALL stats");
    return NextResponse.json({ error: "Unable to load QUARTZWALL stats right now." }, { status: 500 });
  }
}
