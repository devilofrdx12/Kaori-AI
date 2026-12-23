import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest, NextResponse } from "next/server";
import { RequestBodyError } from "../request-body";
import { InputValidationError } from "../validation";
import {
  ApiError,
  REQUEST_ID_HEADER,
  combineAbortSignals,
  getOrCreateRequestId,
  handleApiError,
  withApiHandler,
} from "./index";

test("getOrCreateRequestId propagates safe incoming IDs and replaces unsafe ones", () => {
  const validReq = new Request("http://localhost/api/test", {
    headers: { [REQUEST_ID_HEADER]: "req_abc-123.45" },
  });
  assert.equal(getOrCreateRequestId(validReq), "req_abc-123.45");

  const unsafeReq = new Request("http://localhost/api/test", {
    headers: { [REQUEST_ID_HEADER]: "bad id with spaces" },
  });
  const generated = getOrCreateRequestId(unsafeReq);
  assert.match(generated, /^[0-9a-f-]{36}$/i);
});

test("handleApiError maps known error classes to expected HTTP statuses without leaking internals", async () => {
  const csrf = new Response(JSON.stringify({ error: "CSRF check failed" }), { status: 403 });
  assert.equal(handleApiError(csrf, { route: "TEST" }), csrf);

  const apiErr = handleApiError(
    new ApiError("Too many requests", 429, {
      code: "RATE_LIMITED",
      headers: { "Retry-After": "12" },
    }),
    { route: "TEST", requestId: "req-1" }
  );
  assert.equal(apiErr.status, 429);
  assert.equal(apiErr.headers.get("Retry-After"), "12");
  assert.equal(apiErr.headers.get(REQUEST_ID_HEADER), "req-1");
  assert.deepEqual(await apiErr.json(), {
    error: "Too many requests",
    code: "RATE_LIMITED",
  });

  const bodyErr = handleApiError(new RequestBodyError("Request body is too large", 413), {
    route: "TEST",
  });
  assert.equal(bodyErr.status, 413);

  const valErr = handleApiError(new InputValidationError("Project name is required"), {
    route: "TEST",
  });
  assert.equal(valErr.status, 400);
  assert.deepEqual(await valErr.json(), { error: "Project name is required" });

  const timeoutErr = handleApiError(new DOMException("timed out", "TimeoutError"), {
    route: "TEST",
  });
  assert.equal(timeoutErr.status, 504);

  const unknownErr = handleApiError(new Error("SQLITE_SECRET_TOKEN=supersecret"), {
    route: "TEST",
    fallbackError: "Unable to process request.",
  });
  assert.equal(unknownErr.status, 500);
  const unknownBody = (await unknownErr.json()) as { error: string };
  assert.equal(unknownBody.error, "Unable to process request.");
  assert.equal(JSON.stringify(unknownBody).includes("supersecret"), false);
});

test("combineAbortSignals honors both client cancellation and server timeout", async () => {
  const controller = new AbortController();
  const combined = combineAbortSignals(controller.signal, 5_000);
  assert.equal(combined.aborted, false);
  controller.abort();
  assert.equal(combined.aborted, true);

  const timedOut = combineAbortSignals(undefined, 20);
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(timedOut.aborted, true);
});

test("withApiHandler sets x-request-id and enforces requireAjax when opted in", async () => {
  const wrapped = withApiHandler(
    async (_req, { requestId }) => NextResponse.json({ ok: true, requestId }),
    { route: "GET /api/test", requireAjax: true }
  );

  const rejected = await wrapped(new NextRequest("http://localhost/api/test"));
  assert.equal(rejected.status, 403);

  const ok = await wrapped(
    new NextRequest("http://localhost/api/test", {
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        [REQUEST_ID_HEADER]: "trace-99",
      },
    })
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get(REQUEST_ID_HEADER), "trace-99");
  assert.deepEqual(await ok.json(), { ok: true, requestId: "trace-99" });
});
