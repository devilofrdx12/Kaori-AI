import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requireAjax } from "../../lib/auth-utils";
import {
  findConversation,
  getConversationDetailBatch,
  updateConversationTitle,
  toggleConversationStar,
  deleteConversation,
} from "../../lib/db";
import { decryptContent } from "../../lib/crypto";
import { validateConversationTitle } from "../../lib/validation";
import { logger } from "../../lib/logger";
import { readJsonBodyWithLimit, RequestBodyError } from "../../lib/request-body";
import {
  extractThinkingAndContent,
  parseStoredMessageContent,
  pickSafeToolDisplayInput,
} from "../../lib/chat-helpers";

type Params = { params: Promise<{ id: string }> };

async function findConversationWithReplicaRetry(id: string, userId: string) {
  let conversation = await findConversation(id, userId);
  for (const delayMs of [100, 250]) {
    if (conversation) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    conversation = await findConversation(id, userId);
  }
  return conversation;
}

async function getConversationDetailWithReplicaRetry(id: string, userId: string) {
  let detail = await getConversationDetailBatch(id, userId);
  for (const delayMs of [100, 250]) {
    if (detail) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    detail = await getConversationDetailBatch(id, userId);
  }
  return detail;
}

export async function GET(_req: NextRequest, { params }: Params) {
  try {
    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;

    const detail = await getConversationDetailWithReplicaRetry(id, user.id);

    // IDOR: return 404 if not owner or not found
    if (!detail || detail.conversation.user_id !== user.id) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    const { conversation: conv, messages: storedMessages, attachments } = detail;

    const attachmentsByMessage = new Map<string, typeof attachments>();
    for (const attachment of attachments) {
      const existing = attachmentsByMessage.get(attachment.message_id) ?? [];
      existing.push(attachment);
      attachmentsByMessage.set(attachment.message_id, existing);
    }

    const rawMessages = storedMessages.map((m) => ({
      ...m,
      content: decryptContent(m.content),
    }));

    const parsedMessages: any[] = [];

    for (let i = 0; i < rawMessages.length; i++) {
      const m = rawMessages[i];
      let content = m.content;
      let thinking: string | undefined = undefined;
      let toolResults: Array<{ toolName: string; result: unknown; input?: Record<string, unknown> }> | undefined;
      let skip = false;

      const parsedResult = parseStoredMessageContent(m.role, m.content, m.tool_use_id);
      if (parsedResult.isStructuredBlocks) {
        if (m.role === "assistant") {
          const blocks = parsedResult.blocks;
          content = blocks
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text as string)
            .join("\n");

          const thinkingParts = blocks
            .filter((b) => b.type === "thinking" && typeof b.text === "string")
            .map((b) => (b.text as string).trim())
            .filter(Boolean);
          if (thinkingParts.length > 0) {
            thinking = thinkingParts.join("\n\n");
          }

          const toolUseBlocks = blocks.filter((b) => b.type === "tool_use");
          const toolMap = new Map(
            toolUseBlocks.map((b) => [
              String(b.id || ""),
              {
                name: String(b.name || "tool"),
                input: pickSafeToolDisplayInput(String(b.name || "tool"), b.input),
              },
            ])
          );

          if (i + 1 < rawMessages.length && rawMessages[i + 1].role === "user") {
            const nextMsg = rawMessages[i + 1];
            const nextParsed = parseStoredMessageContent("user", nextMsg.content, nextMsg.tool_use_id);
            if (nextParsed.isStructuredBlocks) {
              const resultBlocks = nextParsed.blocks.filter((b) => b.type === "tool_result");
              if (resultBlocks.length > 0) {
                toolResults = resultBlocks.map((r) => {
                  const meta = toolMap.get(String(r.tool_use_id || ""));
                  return {
                    toolName: meta?.name || "tool",
                    result: r.content,
                    ...(meta?.input ? { input: meta.input } : {}),
                  };
                });
              }
            }
          }
        } else if (m.role === "user") {
          const hasToolResult = parsedResult.blocks.some((b) => b.type === "tool_result");
          const textParts = parsedResult.blocks
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text as string);

          if (hasToolResult && textParts.length === 0) {
            skip = true;
          } else if (textParts.length > 0) {
            content = textParts.join("\n");
          }
        }
      }

      if (m.role === "assistant" && typeof content === "string") {
        const extracted = extractThinkingAndContent(content, thinking);
        content = extracted.content;
        thinking = extracted.thinking;
      }

      if (!skip) {
        const files = (attachmentsByMessage.get(m.id) ?? []).map((attachment) => {
          const dataUrl = `data:${attachment.mime_type};base64,${attachment.encrypted_data}`;
          return {
            url: dataUrl,
            data: dataUrl,
            name: attachment.filename,
            type: attachment.mime_type,
            size: attachment.byte_size,
            detail: attachment.detail,
          };
        });

        const previous = parsedMessages[parsedMessages.length - 1];
        if (m.role === "assistant" && previous?.role === "assistant" && previous.toolResults?.length) {
          previous.id = m.id;
          previous.content = [previous.content, content].filter(Boolean).join("\n\n").trim();
          if (thinking) {
            previous.thinking = [previous.thinking, thinking].filter(Boolean).join("\n\n").trim();
          }
          if (toolResults?.length) {
            previous.toolResults = [...previous.toolResults, ...toolResults];
          }
          previous.timestamp = new Date(m.created_at * 1000).toISOString();
        } else {
          parsedMessages.push({
            id: m.id,
            role: m.role,
            content,
            thinking,
            toolResults,
            files: files.length > 0 ? files : undefined,
            timestamp: new Date(m.created_at * 1000).toISOString(),
          });
        }
      }
    }

    return NextResponse.json({
      id: conv.id,
      userId: conv.user_id,
      title: conv.title,
      isStarred: conv.is_starred === 1,
      messages: parsedMessages,
      createdAt: new Date(conv.created_at * 1000).toISOString(),
      updatedAt: new Date(conv.updated_at * 1000).toISOString(),
    });
  } catch (err: any) {
    logger.error({ err, route: "GET /api/chats/[id]" }, "Chat load failed");
    return NextResponse.json({ error: "Unable to load this chat right now." }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    requireAjax(req);

    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const body = await readJsonBodyWithLimit(req, 16 * 1024);
    
    const conv = await findConversationWithReplicaRetry(id, user.id);

    if (!conv || conv.user_id !== user.id) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    if (body.title !== undefined) {
      if (typeof body.title !== "string") {
        return NextResponse.json({ error: "Title must be a string" }, { status: 400 });
      }
      await updateConversationTitle(id, user.id, validateConversationTitle(body.title));
    }
    if (body.is_starred !== undefined) {
      if (typeof body.is_starred !== "boolean") {
        return NextResponse.json({ error: "is_starred must be a boolean" }, { status: 400 });
      }
      await toggleConversationStar(id, user.id, body.is_starred ? 1 : 0);
    }

    const updated = await findConversationWithReplicaRetry(id, user.id);
    if (!updated || updated.user_id !== user.id) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }
    return NextResponse.json({
      id: updated.id,
      title: updated.title,
      isStarred: updated.is_starred === 1,
      createdAt: new Date(updated.created_at * 1000).toISOString(),
      updatedAt: new Date(updated.updated_at * 1000).toISOString(),
    });
  } catch (error: unknown) {
    if (error instanceof Response) return error;
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logger.error({ error, route: "PATCH /api/chats/[id]" }, "Chat update failed");
    return NextResponse.json({ error: "Unable to update this chat right now." }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: Params) {
  try {
    requireAjax(req);

    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const conv = await findConversation(id, user.id);

    if (!conv || conv.user_id !== user.id) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    await deleteConversation(id, user.id);
    return NextResponse.json({ ok: true });
  } catch (err: unknown) {
    if (err instanceof Response) return err;
    logger.error({ err, route: "DELETE /api/chats/[id]" }, "Chat deletion failed");
    return NextResponse.json({ error: "Unable to delete this chat right now." }, { status: 500 });
  }
}
