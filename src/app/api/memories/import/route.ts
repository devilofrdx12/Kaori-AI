import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../../lib/auth-utils";
import { importStructuredMemories } from "../../lib/memory/service";
import { readJsonBodyWithLimit, RequestBodyError } from "../../lib/request-body";
import { InputValidationError, validateMemoryInput } from "../../lib/validation";
import { logger } from "../../lib/logger";

export async function POST(req: NextRequest) {
  try {
    requireAjax(req);
    const user = await getSessionUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const body = await readJsonBodyWithLimit(req, 512 * 1024);
    const records = Array.isArray(body.memories) ? body.memories.slice(0, 200) : [];
    if (!records.length) return NextResponse.json({ error: "No memories to import" }, { status: 400 });

    const validatedRecords = records.map((record) => {
      const fields = validateMemoryInput(record);
      const category =
        record && typeof record === "object" && typeof (record as Record<string, unknown>).category === "string"
          ? ((record as Record<string, unknown>).category as string).slice(0, 40)
          : "fact";
      return {
        content: fields.content,
        tags: fields.tags,
        category,
      };
    });

    const { imported, skipped } = await importStructuredMemories(user.id, validatedRecords);
    return NextResponse.json({ success: true, imported, skipped });
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (
      error instanceof InputValidationError ||
      (error instanceof Error &&
        (error.message === "Secrets and credentials cannot be saved as memory" ||
          error.message === "Memory content is required"))
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    logger.warn({ error }, "Memory import failed");
    return NextResponse.json({ error: "Memory import failed. Check the file format and try again." }, { status: 400 });
  }
}
