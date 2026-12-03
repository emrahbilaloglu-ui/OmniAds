import { NextRequest, NextResponse } from "next/server";
import { GA_CONFIG, GOOGLE_ANALYTICS_READ_SCOPE } from "@/lib/oauth/google-analytics-config";
import { upsertIntegration } from "@/lib/integrations";
import { requireBusinessAccess } from "@/lib/access";
import { sanitizeNextPath } from "@/lib/auth-routing";
import { resolveRequestLanguage } from "@/lib/request-language";
import { logRuntimeDebug } from "@/lib/runtime-logging";

/**
 * GET /api/oauth/google-analytics/callback?code=...&state=...
 *
 * Handles the OAuth redirect from Google for Analytics:
 *   1. Validates the state parameter against the cookie
 *   2. Exchanges the authorization code for access + refresh tokens
 *   3. Fetches the user's Google identity
 *   4. Upserts the GA4 integration record in the DB
 *   5. Redirects to the frontend callback page with status
 */
export async function GET(request: NextRequest) {
  const language = await resolveRequestLanguage(request);
  const tr = (english: string, turkish: string) => (language === "tr" ? turkish : english);
  const { searchParams } = request.nextUrl;
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const error = searchParams.get("error");
  const errorDescription = searchParams.get("error_description");

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

  // ── User denied or Google returned an error ────────────────
  if (error) {
    const msg = encodeURIComponent(errorDescription || error);
    return NextResponse.redirect(
      `${baseUrl}/integrations/callback/ga4?status=error&error=${msg}`,
    );
  }

  // ── Validate required params ───────────────────────────────
  if (!code || !state) {
    return NextResponse.redirect(
      `${baseUrl}/integrations/callback/ga4?status=error&error=${encodeURIComponent(
        tr("Missing code or state parameter.", "Code veya state parametresi eksik."),
      )}`,
    );
  }

  // ── Validate state against cookie ──────────────────────────
  const cookieState = request.cookies.get("ga4_oauth_state")?.value;
  if (!cookieState || cookieState !== state) {
    return NextResponse.redirect(
      `${baseUrl}/integrations/callback/ga4?status=error&error=${encodeURIComponent(
        tr("Invalid OAuth state. Please try again.", "OAuth state geçersiz. Lütfen tekrar deneyin."),
      )}`,
    );
  }

  // Decode businessId from state
  let businessId: string;
  // Re-sanitized on return: the state round-tripped through the provider, so it
  // is not trusted just because we wrote it.
  let stateReturnTo: string | null = null;
  try {
    const payload = JSON.parse(Buffer.from(state, "base64url").toString());
    businessId = payload.businessId;
    stateReturnTo = sanitizeNextPath(payload.returnTo);
    if (!businessId) throw new Error("No businessId in state payload");
  } catch {
    return NextResponse.redirect(
      `${baseUrl}/integrations/callback/ga4?status=error&error=${encodeURIComponent(
        tr("Malformed OAuth state.", "OAuth state bozuk."),
      )}`,
    );
  }

  const access = await requireBusinessAccess({
    request,
    businessId,
    minRole: "collaborator",
  });
  if ("error" in access) {
    return NextResponse.redirect(
      `${baseUrl}/integrations/callback/ga4?status=error&businessId=${businessId}&error=${encodeURIComponent(
        tr("You do not have permission to connect integrations for this business.", "Bu business için integration bağlama yetkiniz yok."),
      )}`,
    );
  }

  try {
    // ── Exchange code for tokens ───────────────────────────────
    const tokenRes = await fetch(GA_CONFIG.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: GA_CONFIG.clientId,
        client_secret: GA_CONFIG.clientSecret,
        redirect_uri: GA_CONFIG.redirectUri,
        grant_type: "authorization_code",
        code,
      }),
    });

    const tokenData: {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      scope?: unknown;
      error?: unknown;
    } | null = await tokenRes.json().catch(() => null);
    const accessToken = tokenData?.access_token;
    const expiresIn = tokenData?.expires_in;

    if (
      !tokenRes.ok ||
      tokenData?.error ||
      typeof accessToken !== "string" ||
      !accessToken.trim() ||
      typeof expiresIn !== "number" ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0
    ) {
      throw new Error(
        tr("Failed to exchange authorization code.", "Yetkilendirme kodu değişimi başarısız oldu."),
      );
    }

    const grantedScopes = typeof tokenData?.scope === "string"
      ? tokenData.scope.trim().split(/\s+/)
      : [];
    if (!grantedScopes.includes(GOOGLE_ANALYTICS_READ_SCOPE)) {
      throw new Error(tr(
        "Google Analytics read access was not granted. Reconnect and allow Analytics access.",
        "Google Analytics okuma izni verilmedi. Yeniden bağlanıp Analytics erişimine izin verin.",
      ));
    }

    // The existing refresh token may belong to a different grant, even for the same user.
    const refreshToken = tokenData?.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken.trim()) {
      throw new Error(tr(
        "Google did not issue a refresh token for GA4. Reconnect to enable automatic sync.",
        "Google, GA4 için yenileme anahtarı göndermedi. Otomatik senkronizasyon için yeniden bağlanın.",
      ));
    }

    // ── Verify the Google account before replacing the grant ─────
    const userinfoRes = await fetch(GA_CONFIG.userinfoUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const userinfoData: {
      id?: unknown;
      name?: string;
      email?: string;
      error?: unknown;
    } | null = await userinfoRes.json().catch(() => null);
    const providerAccountId = userinfoData?.id;
    if (
      !userinfoRes.ok ||
      userinfoData?.error ||
      typeof providerAccountId !== "string" ||
      !providerAccountId.trim()
    ) {
      throw new Error(tr(
        "Could not verify the Google account for GA4. Reconnect and allow Google profile access.",
        "GA4 için Google hesabı doğrulanamadı. Yeniden bağlanıp Google profil erişimine izin verin.",
      ));
    }
    const providerAccountName = userinfoData?.name ?? userinfoData?.email ?? "Google User";
    const providerEmail = userinfoData?.email ?? "";

    // ── Save to DB ──────────────────────────────────────────────
    const integration = await upsertIntegration({
      businessId,
      provider: "ga4",
      status: "connected",
      providerAccountId,
      providerAccountName,
      accessToken,
      refreshToken,
      tokenExpiresAt: new Date(Date.now() + expiresIn * 1000),
      scopes: grantedScopes.join(" "),
      metadata: {
        providerEmail,
      },
    });

    logRuntimeDebug("ga4-oauth-callback", "integration_upserted", {
      businessId,
      integrationId: integration.id,
      providerAccountId,
      providerAccountName,
      providerEmail,
      hasRefreshToken: Boolean(refreshToken),
    });

    // ── Redirect to frontend callback with success ──────────────
    const redirectUrl = new URL("/integrations/callback/ga4", baseUrl);
    redirectUrl.searchParams.set("status", "success");
    if (stateReturnTo) redirectUrl.searchParams.set("returnTo", stateReturnTo);
    redirectUrl.searchParams.set("businessId", businessId);
    redirectUrl.searchParams.set("integrationId", integration.id);

    const response = NextResponse.redirect(redirectUrl.toString());
    // Clear the state cookie
    response.cookies.set("ga4_oauth_state", "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 0,
      path: "/",
    });
    return response;
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "Unknown error during Google Analytics OAuth.";
    console.error("[ga4-oauth-callback] error", { businessId, message });

    return NextResponse.redirect(
      `${baseUrl}/integrations/callback/ga4?status=error&businessId=${businessId}&error=${encodeURIComponent(
        message,
      )}`,
    );
  }
}
