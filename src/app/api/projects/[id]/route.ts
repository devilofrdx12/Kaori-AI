import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../../lib/auth-utils";
import { deleteProject, findProject, getProjectConversationCount, updateProject } from "../../lib/db";
import { requireProjectOwner } from "../../lib/ownership";
import { readJsonBodyWithLimit, RequestBodyError } from "../../lib/request-body";
import { InputValidationError, validateProjectInput } from "../../lib/validation";
import { handleApiError } from "../../lib/http";

type Context = { params: Promise<{ id: string }> };

async function authorize(id: string) {
  const user = await getSessionUser();
  if (!user) return { response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const ownership = await requireProjectOwner(id, user.id);
  if (!ownership.ok) {
    return { response: NextResponse.json({ error: ownership.error }, { status: ownership.status }) };
  }
  return { user };
}

function dto(project: NonNullable<Awaited<ReturnType<typeof findProject>>>, chatCount: number) {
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

export async function GET(_req: NextRequest, context: Context) {
  try {
    const { id } = await context.params;
    const auth = await authorize(id);
    if (auth.response) return auth.response;
    const project = await findProject(id, auth.user.id);
    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    return NextResponse.json(dto(project, await getProjectConversationCount(id, auth.user.id)));
  } catch (error) {
    return handleApiError(error, {
      route: "GET /api/projects/[id]",
      fallbackError: "Unable to load project right now.",
    });
  }
}

export async function PATCH(req: NextRequest, context: Context) {
  try {
    requireAjax(req);
    const { id } = await context.params;
    const auth = await authorize(id);
    if (auth.response) return auth.response;
    const fields = validateProjectInput(await readJsonBodyWithLimit(req, 64 * 1024));
    const project = await updateProject(id, auth.user.id, fields);
    return NextResponse.json(dto(project, await getProjectConversationCount(id, auth.user.id)));
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof InputValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: "Unable to update project" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, context: Context) {
  try {
    requireAjax(req);
    const { id } = await context.params;
    const auth = await authorize(id);
    if (auth.response) return auth.response;
    await deleteProject(id, auth.user.id);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Response) return error;
    return NextResponse.json({ error: "Unable to delete project" }, { status: 500 });
  }
}
