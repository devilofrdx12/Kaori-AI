import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireAjax } from "../auth-utils";
import { logger } from "../logger";
import { RequestBodyError } from "../request-body";
import { InputValidationError } from "../validation";

export const REQUEST_ID_HEADER = "x-request-id";
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly headers?: Record<string, string>;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; headers?: Record<string, string> }
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = options?.code;
    this.headers = options?.headers;
  }
}

export function getOrCreateRequestId(req?: Request): string {
  const incoming = req?.headers.get(REQUEST_ID_HEADER)?.trim();
  if (incoming && SAFE_REQUEST_ID_RE.test(incoming)) {
    return incoming;
  }
  return crypto.randomUUID();
}

export function combineAbortSignals(
  clientSignal: AbortSignal | null | undefined,
  timeoutMs: number
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!clientSignal) return timeoutSignal;
  return AbortSignal.any([clientSignal, timeoutSignal]);
}

export function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

export function jsonError(
  message: string,
  status: number,
  options?: {
    code?: string;
    requestId?: string;
    headers?: Record<string, string>;
  }
): NextResponse {
  const headers = new Headers(options?.headers);
  if (options?.requestId) {
    headers.set(REQUEST_ID_HEADER, options.requestId);
  }
  const payload: { error: string; code?: string } = { error: message };
  if (options?.code) payload.code = options.code;
  return NextResponse.json(payload, { status, headers });
}

export type ErrorHandlerContext = {
  route: string;
  requestId?: string;
  fallbackError?: string;
  userId?: string;
};

export function handleApiError(
  error: unknown,
  context: ErrorHandlerContext
): Response {
  const requestId = context.requestId;

  if (error instanceof Response) {
    return error;
  }
  if (error instanceof ApiError) {
    return jsonError(error.message, error.status, {
      code: error.code,
      requestId,
      headers: error.headers,
    });
  }
  if (error instanceof RequestBodyError) {
    return jsonError(error.message, error.status, { requestId });
  }
  if (error instanceof InputValidationError) {
    return jsonError(error.message, 400, { requestId });
  }
  if (isTimeoutError(error)) {
    logger.warn(
      { err: error, route: context.route, requestId, userId: context.userId },
      "Upstream request timed out"
    );
    return jsonError("Upstream request timed out. Please try again.", 504, {
      code: "UPSTREAM_TIMEOUT",
      requestId,
    });
  }

  logger.error(
    { err: error, route: context.route, requestId, userId: context.userId },
    "Unhandled API error"
  );
  return jsonError(context.fallbackError ?? "Internal server error", 500, {
    requestId,
  });
}

export type ApiHandlerOptions = {
  route: string;
  fallbackError?: string;
  requireAjax?: boolean;
};

export function withApiHandler<TArgs extends unknown[]>(
  handler: (
    req: NextRequest,
    context: { requestId: string },
    ...args: TArgs
  ) => Promise<Response>,
  options: ApiHandlerOptions
): (req: NextRequest, ...args: TArgs) => Promise<Response> {
  return async (req: NextRequest, ...args: TArgs): Promise<Response> => {
    const requestId = getOrCreateRequestId(req);
    try {
      if (options.requireAjax) {
        requireAjax(req);
      }
      const response = await handler(req, { requestId }, ...args);
      if (!response.headers.has(REQUEST_ID_HEADER)) {
        try {
          response.headers.set(REQUEST_ID_HEADER, requestId);
        } catch {
          // Immutable headers (e.g., redirected/proxied responses) can be returned unchanged.
        }
      }
      return response;
    } catch (error) {
      return handleApiError(error, {
        route: options.route,
        requestId,
        fallbackError: options.fallbackError,
      });
    }
  };
}
