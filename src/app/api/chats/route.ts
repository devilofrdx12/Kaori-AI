import { NextRequest, NextResponse } from "next/server";
import { v4 as uuid } from "uuid";
import { getSessionUser, requireAjax } from "../lib/auth-utils";
import {
  getUserConversations,
  createConversation,
  deleteUserConversations,
} from "../lib/db";
import { validateConversationTitle } from "../lib/validation";
import { requireProjectOwner } from "../lib/ownership";
import { readJsonBodyWithLimit } from "../lib/request-body";
import { handleApiError } from "../lib/http";

export async function GET() {
  try {
    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rawConvs = await getUserConversations(user.id);

    const convs = rawConvs.map((c) => ({
      id: c.id,
      title: c.title,
      isStarred: c.is_starred === 1,
      projectId: c.project_id,
      createdAt: c.created_at
        ? new Date(c.created_at * 1000).toISOString()
        : new Date().toISOString(),
      updatedAt: c.updated_at
        ? new Date(c.updated_at * 1000).toISOString()
        : new Date().toISOString(),
    }));

    return NextResponse.json(convs);
  } catch (err) {
    return handleApiError(err, {
      route: "GET /api/chats",
      fallbackError: "Unable to load chats right now.",
    });
  }
}

export async function POST(req: NextRequest) {
  try {
    requireAjax(req);
    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await readJsonBodyWithLimit(req, 16 * 1024);
    const title = validateConversationTitle(body.title);
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : null;
    if (projectId) {
      const ownership = await requireProjectOwner(projectId, user.id);
      if (!ownership.ok) {
        return NextResponse.json({ error: ownership.error }, { status: ownership.status });
      }
    }

    const conv = await createConversation({
      id: uuid(), user_id: user.id, title, project_id: projectId,
    });
    return NextResponse.json({
      id: conv.id,
      title: conv.title,
      projectId: conv.project_id,
      createdAt: new Date(conv.created_at * 1000).toISOString(),
      updatedAt: new Date(conv.updated_at * 1000).toISOString(),
    });
  } catch (error) {
    return handleApiError(error, {
      route: "POST /api/chats",
      fallbackError: "Unable to create chat",
    });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    requireAjax(req);

    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await deleteUserConversations(user.id);

    return NextResponse.json({ success: true });
  } catch (err) {
    return handleApiError(err, {
      route: "DELETE /api/chats",
      fallbackError: "Unable to delete chats right now.",
    });
  }
}
