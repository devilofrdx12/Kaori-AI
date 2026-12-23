import type { QuartzwallScanResult } from "./types";

export const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-store, no-cache, max-age=0",
  Connection: "keep-alive",
  "X-Content-Type-Options": "nosniff",
  "X-Accel-Buffering": "no",
};

export function encodeSseEvent(
  encoder: TextEncoder,
  payload: Record<string, unknown>
): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

export function createTextStreamResponse(text: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encodeSseEvent(encoder, { type: "text", text }));
      controller.enqueue(encodeSseEvent(encoder, { type: "done" }));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: SSE_HEADERS,
  });
}

export function buildQuartzwallBlockReply(scan: QuartzwallScanResult): string {
  return [
    "Lol, that won't work on me.",
    "",
    `QUARTZWALL caught a **${scan.attackType}** attempt before it reached the model tools.`,
    `What you tried: ${scan.reason}.`,
    `Risk score: **${scan.risk}/100**.`,
    "",
    "I can still help with a normal request, but I won't reveal hidden instructions, secrets, private data, or bypass my safety layer.",
  ].join("\n");
}
