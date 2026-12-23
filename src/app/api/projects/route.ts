import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../lib/auth-utils";
import { createProject, getProjectConversationCount, getUserProjects } from "../lib/db";
import { readJsonBodyWithLimit, RequestBodyError } from "../lib/request-body";
import { InputValidationError, validateProjectInput } from "../lib/validation";
import { handleApiError } from "../lib/http";

function projectDto(project: Awaited<ReturnType<typeof createProject>>, chatCount: number) {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    instructions: project.instructions,
    chatCount,
    createdAt: new Date(project.created_at * 1000).toISOString(),
    updatedAt: new Date(project.updated_at * 1000).toISOString(),
  };
}

export async function GET() {
  try {
    const user = await getSessionUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const projects = await getUserProjects(user.id);
    return NextResponse.json(await Promise.all(projects.map(async (project) =>
      projectDto(project, await getProjectConversationCount(project.id, user.id))
    )));
  } catch (error) {
    return handleApiError(error, {
      route: "GET /api/projects",
      fallbackError: "Unable to load projects right now.",
    });
  }
}

export async function POST(req: NextRequest) {
  try {
    requireAjax(req);
    const user = await getSessionUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const fields = validateProjectInput(await readJsonBodyWithLimit(req, 64 * 1024));
    const project = await createProject({ id: randomUUID(), user_id: user.id, ...fields });
    return NextResponse.json(projectDto(project, 0), { status: 201 });
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof InputValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: "Unable to create project" }, { status: 500 });
  }
}
