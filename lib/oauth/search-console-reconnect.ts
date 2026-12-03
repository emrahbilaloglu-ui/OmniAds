import { getDb, runDbTransaction } from "@/lib/db";
import {
  getIntegration,
  providerConnectionGenerationTokenFromIntegration,
  upsertIntegration,
} from "@/lib/integrations";
import { GOOGLE_CONFIG } from "@/lib/oauth/google-config";
import { SEARCH_CONSOLE_REQUIRED_GOOGLE_SCOPE } from "@/lib/provider-read-capability";

const GOOGLE_EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email";

export const SEARCH_CONSOLE_RECONNECT_SCOPES = [
  SEARCH_CONSOLE_REQUIRED_GOOGLE_SCOPE,
  GOOGLE_EMAIL_SCOPE,
] as const;

const acceptedScopes = new Set<string>([...SEARCH_CONSOLE_RECONNECT_SCOPES, "openid", "email"]);
const sitePermissions = new Set(["siteOwner", "siteFullUser", "siteRestrictedUser"]);
const checkTimeoutMs = 8_000;

export interface SearchConsoleReconnectState {
  googleGeneration: string;
  searchConsoleGeneration: string;
}

interface ReconnectContext {
  state: SearchConsoleReconnectState;
  siteUrl: string;
  subject: string;
  googleName: string | undefined;
  searchConsoleIntegrationId: string;
}

type ReconnectFailure = "ineligible" | "changed" | "missing_grant" | "wrong_account" | "site_unavailable";

export class SearchConsoleReconnectError extends Error {
  constructor(readonly code: ReconnectFailure) {
    super(code);
    this.name = "SearchConsoleReconnectError";
  }
}

export function isSearchConsoleReconnectState(input: unknown): input is SearchConsoleReconnectState {
  if (!input || typeof input !== "object") return false;
  const state = input as Partial<SearchConsoleReconnectState>;
  return (
    typeof state.googleGeneration === "string" &&
    /^\d+:disconnected$/.test(state.googleGeneration) &&
    typeof state.searchConsoleGeneration === "string" &&
    /^\d+:connected$/.test(state.searchConsoleGeneration)
  );
}

export async function readSearchConsoleReconnectContext(
  businessId: string,
): Promise<ReconnectContext | null> {
  const [searchConsole, google] = await Promise.all([
    getIntegration(businessId, "search_console"),
    getIntegration(businessId, "google"),
  ]);
  const metadataSite = searchConsole?.metadata?.siteUrl;
  const siteUrl = (typeof metadataSite === "string" && metadataSite.trim()) ||
    searchConsole?.provider_account_id?.trim();

  if (searchConsole?.status !== "connected" || !siteUrl || google?.status !== "disconnected") {
    return null;
  }

  const state = {
    googleGeneration: providerConnectionGenerationTokenFromIntegration(google),
    searchConsoleGeneration: providerConnectionGenerationTokenFromIntegration(searchConsole),
  };
  const subject = google.provider_account_id?.trim();
  if (
    !isSearchConsoleReconnectState(state) ||
    !subject ||
    !/^(?:sc-domain:|https?:\/\/)/.test(siteUrl) ||
    google.access_token ||
    google.refresh_token
  ) {
    throw new SearchConsoleReconnectError("ineligible");
  }

  const sql = getDb();
  const [assignment] = await sql`
    SELECT EXISTS (
      SELECT 1 FROM business_provider_accounts
      WHERE business_id = ${businessId} AND provider = 'google' AND is_selected
    ) AS ads_selected
  ` as Array<{ ads_selected: boolean }>;
  if (assignment?.ads_selected !== false) throw new SearchConsoleReconnectError("ineligible");

  return {
    state,
    siteUrl,
    subject,
    googleName: google.provider_account_name ?? undefined,
    searchConsoleIntegrationId: searchConsole.id,
  };
}

export function matchesSearchConsoleReconnectState(
  context: ReconnectContext | null,
  state: SearchConsoleReconnectState,
): context is ReconnectContext {
  return context?.state.googleGeneration === state.googleGeneration &&
    context.state.searchConsoleGeneration === state.searchConsoleGeneration;
}

interface VerifiedGrant {
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: Date;
  scopes: string;
}

export async function verifySearchConsoleReconnectGrant(
  context: ReconnectContext,
  tokenResponseOk: boolean,
  response: unknown,
): Promise<VerifiedGrant> {
  const data = response as {
    access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; scope?: unknown;
  } | null;
  const accessToken = data?.access_token;
  const refreshToken = data?.refresh_token;
  const expiresIn = data?.expires_in;
  const scopes = typeof data?.scope === "string" ? data.scope.trim().split(/\s+/) : [];
  const tokenExpiresAt = new Date(
    typeof expiresIn === "number" && expiresIn > 0 ? Date.now() + expiresIn * 1_000 : NaN,
  );
  if (
    !tokenResponseOk ||
    typeof accessToken !== "string" || !accessToken.trim() ||
    typeof refreshToken !== "string" || !refreshToken.trim() ||
    !Number.isFinite(tokenExpiresAt.getTime()) ||
    !scopes.includes(SEARCH_CONSOLE_REQUIRED_GOOGLE_SCOPE) ||
    !scopes.every((scope) => acceptedScopes.has(scope))
  ) {
    throw new SearchConsoleReconnectError("missing_grant");
  }

  const options = {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
    signal: AbortSignal.timeout(checkTimeoutMs),
  } as const;
  const profile = await fetch(GOOGLE_CONFIG.userinfoUrl, options);
  const identity: { id?: unknown } | null = await profile.json().catch(() => null);
  if (!profile.ok || identity?.id !== context.subject) {
    throw new SearchConsoleReconnectError("wrong_account");
  }

  const siteResponse = await fetch(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(context.siteUrl)}`,
    { ...options, signal: AbortSignal.timeout(checkTimeoutMs) },
  );
  const site: { siteUrl?: unknown; permissionLevel?: unknown } | null =
    await siteResponse.json().catch(() => null);
  if (
    !siteResponse.ok ||
    typeof site?.siteUrl !== "string" ||
    site.siteUrl.trim().toLowerCase() !== context.siteUrl.toLowerCase() ||
    typeof site.permissionLevel !== "string" ||
    !sitePermissions.has(site.permissionLevel)
  ) {
    throw new SearchConsoleReconnectError("site_unavailable");
  }
  return { accessToken, refreshToken, tokenExpiresAt, scopes: scopes.join(" ") };
}

export async function persistSearchConsoleReconnect(
  businessId: string,
  context: ReconnectContext,
  grant: VerifiedGrant,
): Promise<void> {
  await runDbTransaction(async () => {
    const sql = getDb();
    // Search Console selection locks its connection before Google authority.
    // Use the same order and re-read both after acquiring those locks.
    await sql`
      SELECT id FROM provider_connections
      WHERE business_id = ${businessId} AND provider IN ('search_console', 'google')
      ORDER BY CASE WHEN provider = 'search_console' THEN 0 ELSE 1 END
      FOR UPDATE
    `;
    const current = await readSearchConsoleReconnectContext(businessId);
    if (
      !matchesSearchConsoleReconnectState(current, context.state) ||
      current.siteUrl !== context.siteUrl ||
      current.subject !== context.subject ||
      current.searchConsoleIntegrationId !== context.searchConsoleIntegrationId
    ) {
      throw new SearchConsoleReconnectError("changed");
    }
    await upsertIntegration({
      businessId,
      provider: "google",
      status: "connected",
      providerAccountId: current.subject,
      providerAccountName: current.googleName,
      expectedConnectionGeneration: context.state.googleGeneration,
      ...grant,
    });
  });
}
