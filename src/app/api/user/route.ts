import { NextRequest, NextResponse } from "next/server";
import { clearAuthCookies, getSessionUser, requireAjax } from "../lib/auth-utils";
import { deleteUserAccount } from "../lib/db";
import { logger } from "../lib/logger";
import { handleApiError } from "../lib/http";

/**
 * DELETE /api/user — Permanently delete the authenticated user's account and all associated data.
 */
export async function DELETE(req: NextRequest) {
  try {
    requireAjax(req);

    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await deleteUserAccount(user.id);
    await clearAuthCookies();
    logger.info({ userId: user.id }, "User account permanently deleted");
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err, {
      route: "DELETE /api/user",
      fallbackError: "Unable to delete account right now.",
    });
  }
}
