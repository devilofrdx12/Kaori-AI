import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../../lib/auth-utils";
import { logger } from "../../lib/logger";
import { listQuartzwallEvents } from "../../lib/quartzwall";

export async function GET(req: NextRequest) {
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

    const limitParam = req.nextUrl.searchParams.get("limit");
    const limit = limitParam ? Number(limitParam) : 50;
    const events = await listQuartzwallEvents(user.id, Number.isFinite(limit) ? limit : 50);

    return NextResponse.json({ events });
  } catch (err) {
    if (err instanceof Response) return err;
    logger.error({ err }, "Failed to fetch QUARTZWALL events");
    return NextResponse.json({ error: "Unable to load QUARTZWALL events right now." }, { status: 500 });
  }
}
