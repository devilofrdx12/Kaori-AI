import { NextResponse } from "next/server";
import { getSessionUser } from "../../lib/auth-utils";
import { handleApiError } from "../../lib/http";

export async function GET() {
  try {
    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    return NextResponse.json(user);
  } catch (err) {
    return handleApiError(err, {
      route: "GET /api/auth/me",
      fallbackError: "Unable to verify session right now.",
    });
  }
}
