import { NextRequest, NextResponse } from "next/server";
import { upsertOAuthToken } from "../../../lib/db";
import { encrypt } from "../../../lib/crypto";
import { buildTrustedAppUrl } from "../../../lib/app-origin";
import { v4 as uuid } from "uuid";
import {
  getOAuthStateCookieName,
  getSessionUser,
  verifyOAuthState,
} from "../../../lib/auth-utils";
import { logger } from "../../../lib/logger";

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  const stateCookie = getOAuthStateCookieName("spotify");

  if (error) {
    const response = NextResponse.redirect(buildTrustedAppUrl("/?error=spotify_auth_failed", req));
    response.cookies.delete(stateCookie);
    return response;
  }

  if (!code || !state) {
    return NextResponse.json({ error: "Missing code or state" }, { status: 400 });
  }

  const stateUserId = verifyOAuthState("spotify", state, req.cookies.get(stateCookie)?.value);
  if (!stateUserId) {
    const response = NextResponse.redirect(buildTrustedAppUrl("/?error=spotify_state_invalid", req));
    response.cookies.delete(stateCookie);
    return response;
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  const redirectUri = process.env.SPOTIFY_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    return NextResponse.json({ error: "Spotify OAuth not configured" }, { status: 500 });
  }

  try {
    const user = await getSessionUser();
    if (!user || user.id !== stateUserId) {
      const response = NextResponse.redirect(buildTrustedAppUrl("/?error=spotify_state_invalid", req));
      response.cookies.delete(stateCookie);
      return response;
    }

    const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Authorization": `Basic ${authHeader}`
      },
      body: new URLSearchParams({
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const data = await tokenRes.json();

    if (!tokenRes.ok) {
      logger.error({ status: tokenRes.status }, "Spotify OAuth token exchange failed");
      const response = NextResponse.redirect(buildTrustedAppUrl("/?error=spotify_token_failed", req));
      response.cookies.delete(stateCookie);
      return response;
    }

    await upsertOAuthToken({
      id: uuid(),
      user_id: user.id,
      provider: "spotify",
      access_token_enc: encrypt(data.access_token),
      refresh_token_enc: data.refresh_token ? encrypt(data.refresh_token) : null,
      expires_at: data.expires_in ? Math.floor(Date.now() / 1000) + data.expires_in : null,
      scope: data.scope || null,
    });

    const response = NextResponse.redirect(buildTrustedAppUrl("/?success=spotify_connected", req));
    response.cookies.delete(stateCookie);
    return response;
  } catch (err) {
    logger.error({ err }, "Spotify token exchange failed");
    const response = NextResponse.redirect(buildTrustedAppUrl("/?error=spotify_internal_error", req));
    response.cookies.delete(stateCookie);
    return response;
  }
}
