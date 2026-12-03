import { NextRequest, NextResponse } from "next/server";
import { GOOGLE_CONFIG } from "@/lib/oauth/google-config";
import crypto from "crypto";
import { requireBusinessAccess } from "@/lib/access";
import { sanitizeNextPath } from "@/lib/auth-routing";
import {
  readSearchConsoleReconnectContext,
  SEARCH_CONSOLE_RECONNECT_SCOPES,
} from "@/lib/oauth/search-console-reconnect";

/**
 * GET /api/oauth/google/start?businessId=...
 *
 * Redirects the user to Google's OAuth consent screen.
 * Generates a cryptographic state parameter to prevent CSRF.
 * Requests offline access so we receive a refresh_token.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const businessId = searchParams.get("businessId");
  const providerParam = searchParams.get("provider");
  const returnTo = sanitizeNextPath(searchParams.get("returnTo"));
  const oauthProvider =
    providerParam === "search_console" ? "search_console" : "google";

  if (!businessId) {
    return NextResponse.json(
      { error: "businessId query parameter is required." },
      { status: 400 },
    );
  }

  const access = await requireBusinessAccess({
    request,
    businessId,
    minRole: "collaborator",
  });
  if ("error" in access) return access.error;

  let searchConsoleReconnect;
  try {
    searchConsoleReconnect = oauthProvider === "search_console"
      ? await readSearchConsoleReconnectContext(businessId)
      : null;
  } catch {
    return NextResponse.json({ error: "search_console_reconnect_unavailable" }, { status: 409 });
  }

  // Manage requests must preserve the selected site; the broad initial
  // Connect flow does not carry the proof required to do that.
  if (oauthProvider === "search_console" && searchParams.get("reconnect") === "1" && !searchConsoleReconnect) {
    return NextResponse.json({ error: "search_console_reconnect_unavailable" }, { status: 409 });
  }

  // Generate a random state that encodes the businessId
  const statePayload = JSON.stringify({
    businessId,
    provider: oauthProvider,
    returnTo,
    nonce: crypto.randomBytes(16).toString("hex"),
    ...(searchConsoleReconnect ? { searchConsoleReconnect: searchConsoleReconnect.state } : {}),
  });
  const state = Buffer.from(statePayload).toString("base64url");

  const params = new URLSearchParams({
    client_id: GOOGLE_CONFIG.clientId,
    redirect_uri: GOOGLE_CONFIG.redirectUri,
    scope: (searchConsoleReconnect ? SEARCH_CONSOLE_RECONNECT_SCOPES : GOOGLE_CONFIG.scopes).join(" "),
    response_type: "code",
    access_type: "offline",
    prompt: searchConsoleReconnect ? "select_account consent" : "consent",
    state,
  });
  if (searchConsoleReconnect) params.set("include_granted_scopes", "false");

  const authorizationUrl = `${GOOGLE_CONFIG.authUrl}?${params.toString()}`;

  // Set state in a short-lived httpOnly cookie for validation in callback
  const response = NextResponse.redirect(authorizationUrl);
  response.cookies.set("google_oauth_state", state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 600, // 10 minutes
    path: "/",
  });

  return response;
}
