import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireBusinessAccess } from "@/lib/access";
import { getDb, runDbTransaction } from "@/lib/db";
import { getIntegration, upsertIntegration } from "@/lib/integrations";
import { scheduleAfterProviderConnect } from "@/lib/oauth/post-connect-schedule";
import { GET as start } from "./start/route";
import { GET as callback } from "./callback/route";

vi.mock("@/lib/access", () => ({ requireBusinessAccess: vi.fn() }));
vi.mock("@/lib/db", () => ({ getDb: vi.fn(), runDbTransaction: vi.fn(async (fn) => fn()) }));
vi.mock("@/lib/integrations", () => ({
  getIntegration: vi.fn(),
  providerConnectionGenerationTokenFromIntegration: vi.fn((row) => `${row.connection_generation}:${row.status}`),
  upsertIntegration: vi.fn(),
}));
vi.mock("@/lib/request-language", () => ({ resolveRequestLanguage: async () => "en" }));
vi.mock("@/lib/runtime-logging", () => ({ logRuntimeDebug: vi.fn() }));
vi.mock("@/lib/oauth/post-connect-schedule", () => ({ scheduleAfterProviderConnect: vi.fn() }));
vi.mock("@/lib/google-ads-accounts", () => ({ fetchGoogleAdsAccounts: vi.fn() }));
vi.mock("@/lib/sync/google-ads-sync", () => ({ enqueueGoogleAdsScheduledWork: vi.fn() }));

const searchScope = "https://www.googleapis.com/auth/webmasters.readonly";
const identityScope = "https://www.googleapis.com/auth/userinfo.email";
const adsScope = "https://www.googleapis.com/auth/adwords";
const returnTo = "/app/manage/integrations";
const siteUrl = "sc-domain:example.test";
const subject = "original-google-subject";
const oauthState = { googleGeneration: "4:disconnected", searchConsoleGeneration: "2:connected" };
const originalGoogle = {
  provider: "google",
  status: "disconnected",
  provider_account_id: subject,
  provider_account_name: "Original Google Account",
  access_token: null,
  refresh_token: null,
  scopes: adsScope,
  connection_generation: 4,
};
const selectedSearchConsole = {
  id: "search-console-integration",
  provider: "search_console",
  status: "connected",
  provider_account_id: siteUrl,
  metadata: { siteUrl },
  connection_generation: 2,
};
const tokens = {
  access_token: "search-access",
  refresh_token: "search-refresh",
  expires_in: 3600,
  scope: `openid ${searchScope} ${identityScope}`,
};

function startRequest(provider: "google" | "search_console", reconnect = false) {
  const url = new URL("https://app.example.test/api/oauth/google/start");
  url.searchParams.set("businessId", "business");
  url.searchParams.set("provider", provider);
  url.searchParams.set("returnTo", returnTo);
  if (reconnect) url.searchParams.set("reconnect", "1");
  return new NextRequest(url);
}

function callbackRequest() {
  const state = Buffer.from(JSON.stringify({
    businessId: "business",
    provider: "search_console",
    returnTo,
    searchConsoleReconnect: oauthState,
  })).toString("base64url");
  const url = new URL("https://app.example.test/api/oauth/google/callback");
  url.searchParams.set("code", "test-code");
  url.searchParams.set("state", state);
  const request = new NextRequest(url);
  request.cookies.set("google_oauth_state", state);
  return request;
}

function redirect(response: Response) {
  return new URL(response.headers.get("location") ?? "");
}

describe("Search Console selected-site reconnect", () => {
  const fetchGoogle = vi.fn<typeof fetch>();
  const sql = vi.fn<(parts: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>>();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("GOOGLE_ADS_CLIENT_ID", "test-client-id");
    vi.stubEnv("GOOGLE_ADS_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
    vi.stubGlobal("fetch", fetchGoogle);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(requireBusinessAccess).mockResolvedValue({ session: {}, membership: {} } as never);
    vi.mocked(getIntegration).mockImplementation(async (_businessId, provider) =>
      (provider === "google" ? originalGoogle : selectedSearchConsole) as never);
    sql.mockImplementation(async (parts) => parts.join("").includes("ads_selected")
      ? [{ ads_selected: false }]
      : [{ id: "search-console-integration" }, { id: "google-integration" }]);
    vi.mocked(getDb).mockReturnValue(sql as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not fall back to a broad grant for an ineligible Manage reconnect", async () => {
    vi.mocked(getIntegration).mockImplementation(async (_businessId, provider) =>
      (provider === "google" ? { ...originalGoogle, status: "connected" } : selectedSearchConsole) as never);
    const response = await start(startRequest("search_console", true));
    expect(response.status).toBe(409);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.json()).toEqual({ error: "search_console_reconnect_unavailable" });
  });

  it("uses the registered Google redirect and asks only for the read-only site and identity grant", async () => {
    const response = await start(startRequest("search_console", true));
    const authorization = redirect(response);
    const state = JSON.parse(Buffer.from(authorization.searchParams.get("state")!, "base64url").toString());

    expect(authorization.searchParams.get("redirect_uri"))
      .toBe("https://app.example.test/api/oauth/google/callback");
    expect(authorization.searchParams.get("scope")).toBe(`${searchScope} ${identityScope}`);
    expect(authorization.searchParams.get("include_granted_scopes")).toBe("false");
    expect(authorization.searchParams.get("access_type")).toBe("offline");
    expect(state.searchConsoleReconnect).toEqual(oauthState);
    expect(state).not.toHaveProperty("siteUrl");
    expect(response.headers.get("set-cookie")).toContain("google_oauth_state=");
  });

  it("keeps the full Google consent for its normal route and for ordinary Search Console onboarding", async () => {
    expect(redirect(await start(startRequest("google"))).searchParams.get("scope")).toContain(adsScope);
    expect(getIntegration).not.toHaveBeenCalled();

    vi.mocked(getIntegration).mockImplementation(async (_businessId, provider) =>
      (provider === "google" ? originalGoogle : null) as never);
    const consent = redirect(await start(startRequest("search_console")));
    expect(consent.searchParams.get("scope")).toContain(adsScope);
    const state = JSON.parse(Buffer.from(consent.searchParams.get("state")!, "base64url").toString());
    expect(state).not.toHaveProperty("searchConsoleReconnect");
  });

  it("refuses the scoped start for a workspace with selected Google Ads accounts", async () => {
    sql.mockResolvedValueOnce([{ ads_selected: true }]);
    const response = await start(startRequest("search_console"));
    expect(response.status).toBe(409);
    expect(response.headers.has("location")).toBe(false);
  });

  it("persists only the verified narrow grant after locking both connection rows", async () => {
    fetchGoogle
      .mockResolvedValueOnce(Response.json(tokens))
      .mockResolvedValueOnce(Response.json({ id: subject }))
      .mockResolvedValueOnce(Response.json({ siteUrl, permissionLevel: "siteOwner" }));
    const response = await callback(callbackRequest());

    expect(redirect(response).pathname).toBe("/integrations/callback/search_console");
    expect(redirect(response).searchParams.get("status")).toBe("success");
    expect(redirect(response).searchParams.get("integrationId")).toBe(selectedSearchConsole.id);
    expect(redirect(response).searchParams.get("returnTo")).toBe(returnTo);
    expect(response.headers.get("set-cookie")).toContain("google_oauth_state=;");
    expect(fetchGoogle).toHaveBeenLastCalledWith(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}`,
      expect.objectContaining({ headers: { Authorization: "Bearer search-access" } }),
    );
    expect(runDbTransaction).toHaveBeenCalledOnce();
    expect(sql.mock.calls[1]?.[0].join("")).toMatch(/ORDER BY CASE WHEN provider = 'search_console'[\s\S]+FOR UPDATE/);
    expect(upsertIntegration).toHaveBeenCalledExactlyOnceWith({
      businessId: "business",
      provider: "google",
      status: "connected",
      providerAccountId: subject,
      providerAccountName: originalGoogle.provider_account_name,
      expectedConnectionGeneration: oauthState.googleGeneration,
      accessToken: "search-access",
      refreshToken: "search-refresh",
      tokenExpiresAt: expect.any(Date),
      scopes: tokens.scope,
    });
    expect(scheduleAfterProviderConnect).not.toHaveBeenCalled();
  });

  it.each([
    { ...tokens, scope: identityScope },
    { ...tokens, scope: `${tokens.scope} ${adsScope}` },
    { ...tokens, refresh_token: undefined },
    { ...tokens, expires_in: undefined },
  ])("refuses an incomplete or expanded grant without fetching the account", async (response) => {
    fetchGoogle.mockResolvedValueOnce(Response.json(response));

    expect(redirect(await callback(callbackRequest())).searchParams.get("status")).toBe("error");
    expect(fetchGoogle).toHaveBeenCalledTimes(1);
    expect(upsertIntegration).not.toHaveBeenCalled();
  });

  it("refuses a different Google account before inspecting the saved site", async () => {
    fetchGoogle
      .mockResolvedValueOnce(Response.json(tokens))
      .mockResolvedValueOnce(Response.json({ id: "another-account" }));
    expect(redirect(await callback(callbackRequest())).searchParams.get("error")).toContain("previously connected");
    expect(fetchGoogle).toHaveBeenCalledTimes(2);
    expect(upsertIntegration).not.toHaveBeenCalled();
  });

  it.each([
    { siteUrl: "https://example.test/", permissionLevel: "siteOwner" },
    { siteUrl, permissionLevel: "siteUnverifiedUser" },
  ])("requires access to the exact previously selected site", async (property) => {
    fetchGoogle
      .mockResolvedValueOnce(Response.json(tokens))
      .mockResolvedValueOnce(Response.json({ id: subject }))
      .mockResolvedValueOnce(Response.json(property));
    expect(redirect(await callback(callbackRequest())).searchParams.get("error")).toContain("previously selected");
    expect(upsertIntegration).not.toHaveBeenCalled();
  });

  it("refuses a concurrent site generation change after provider verification", async () => {
    vi.mocked(getIntegration)
      .mockResolvedValueOnce(selectedSearchConsole as never)
      .mockResolvedValueOnce(originalGoogle as never)
      .mockResolvedValueOnce({ ...selectedSearchConsole, connection_generation: 3 } as never)
      .mockResolvedValueOnce(originalGoogle as never);
    fetchGoogle
      .mockResolvedValueOnce(Response.json(tokens))
      .mockResolvedValueOnce(Response.json({ id: subject }))
      .mockResolvedValueOnce(Response.json({ siteUrl, permissionLevel: "siteOwner" }));

    expect(redirect(await callback(callbackRequest())).searchParams.get("error")).toContain("changed");
    expect(runDbTransaction).toHaveBeenCalledOnce();
    expect(upsertIntegration).not.toHaveBeenCalled();
  });

  it("refuses a scoped callback if a shared Google grant is now active", async () => {
    vi.mocked(getIntegration).mockImplementation(async (_businessId, provider) =>
      (provider === "google" ? { ...originalGoogle, status: "connected" } : selectedSearchConsole) as never);
    expect(redirect(await callback(callbackRequest())).searchParams.get("error")).toContain("changed");
    expect(fetchGoogle).not.toHaveBeenCalled();
    expect(upsertIntegration).not.toHaveBeenCalled();
  });
});
