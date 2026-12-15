import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { v4 as uuid } from "uuid";
import { findUserByEmail, createUser, insertRefreshToken } from "../../lib/db";
import {
  issueAccessToken,
  issueRefreshToken,
  setAuthCookies,
  requireAjax,
  getClientIp,
  REFRESH_TTL,
} from "../../lib/auth-utils";
import { checkAuthRateLimit } from "../../lib/rate-limit";
import {
  validateUsername,
  validateEmail,
  validatePassword,
} from "../../lib/validation";
import { logger } from "../../lib/logger";
import { readJsonBodyWithLimit, RequestBodyError } from "../../lib/request-body";

function isUniqueConstraintError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const record = err as { code?: unknown; message?: unknown; cause?: unknown };
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : "";
  if (
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    code === "SQLITE_CONSTRAINT" ||
    /unique constraint failed|sqlite_constraint_unique/i.test(message)
  ) {
    return true;
  }
  return record.cause ? isUniqueConstraintError(record.cause, depth + 1) : false;
}


export async function POST(req: NextRequest) {
  try {
    // CSRF check
    requireAjax(req);

    const body = await readJsonBodyWithLimit(req, 16 * 1024);

    // Rate limit by IP
    const ip = getClientIp(req);
    const rateCheck = await checkAuthRateLimit(`signup:ip:${ip}`);
    if (!rateCheck.allowed) {
      logger.warn({ ip }, "Auth rate limit hit on signup");
      return NextResponse.json(
        {
          error: "Too many attempts. Try again later.",
          retryAfterMs: rateCheck.retryAfterMs,
        },
        { status: 429 }
      );
    }

    let name: string;
    let email: string;
    let password: string;
    try {
      name = validateUsername(typeof body.name === "string" ? body.name : "");
      email = validateEmail(typeof body.email === "string" ? body.email : "");
      password = validatePassword(typeof body.password === "string" ? body.password : "");
    } catch (validationError) {
      return NextResponse.json(
        { error: validationError instanceof Error ? validationError.message : "Invalid signup details" },
        { status: 400 }
      );
    }

    // Always hash first so the response time is the same whether the email
    // is already registered or not (prevents timing-based enumeration).
    const passwordHash = await bcrypt.hash(password, 12);

    const existing = await findUserByEmail(email);
    if (existing) {
      return NextResponse.json(
        { error: "An account with this email already exists. Please log in instead." },
        { status: 409 }
      );
    }

    let user;
    try {
      user = await createUser({
        id: uuid(),
        name,
        email,
        password_hash: passwordHash,
      });
    } catch (createErr) {
      if (isUniqueConstraintError(createErr)) {
        return NextResponse.json(
          { error: "An account with this email already exists. Please log in instead." },
          { status: 409 }
        );
      }
      throw createErr;
    }

    // Issue tokens
    const sessionId = crypto.randomUUID();
    const accessToken = issueAccessToken(
      user.id,
      user.email,
      sessionId,
      user.token_version ?? 0
    );
    const { raw: refreshRaw, hash: refreshHash } = issueRefreshToken();

    await insertRefreshToken({
      id: sessionId,
      user_id: user.id,
      token_hash: refreshHash,
      expires_at: Math.floor(Date.now() / 1000) + REFRESH_TTL,
      user_agent: req.headers.get("user-agent") || undefined,
      ip,
    });

    await setAuthCookies(accessToken, refreshRaw);

    logger.info({ userId: user.id }, "Signup successful");

    return NextResponse.json({
      id: user.id,
      name: user.name,
      email: user.email,
    });
  } catch (err) {
    if (err instanceof Response) return err;
    if (err instanceof RequestBodyError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    logger.error({ err }, "Signup error");
    return NextResponse.json(
      { error: "Unable to create the account right now." },
      { status: 500 }
    );
  }
}
