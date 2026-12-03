import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireBusinessAccess } from "@/lib/access";
import { upsertIntegration } from "@/lib/integrations";
import { GET } from "./route";

vi.mock("@/lib/access", () => ({ requireBusinessAccess: vi.fn() }));
vi.mock("@/lib/integrations", () => ({ upsertIntegration: vi.fn() }));
vi.mock("@/lib/request-language", () => ({
  resolveRequestLanguage: async () => "en",
}));
vi.mock("@/lib/runtime-logging", () => ({ logRuntimeDebug: vi.fn() }));

const analyticsScope = "https://www.googleapis.com/auth/analytics.readonly";
const emailScope = "https://www.googleapis.com/auth/userinfo.email";
const tokens = {
  access_token: "fresh-access",
  refresh_token: "fresh-refresh",
  expires_in: 3600,
  scope: `${emailScope} ${analyticsScope}`,
};
const profile = { id: "google-subject", email: "viewer@example.test" };

function callbackRequest() {
  const state = Buffer.from(JSON.stringify({
    businessId: "existing-business",
    returnTo: "/app/integrations",
    nonce: "test-nonce",
  })).toString("base64url");
  const url = new URL("https://app.example.test/api/oauth/google-analytics/callback");
  url.searchParams.set("code", "test-authorization-code");
  url.searchParams.set("state", state);
  const request = new NextRequest(url);
  request.cookies.set("ga4_oauth_state", state);
  return request;
}

function callbackParams(response: Response) {
  return new URL(response.headers.get("location") ?? "").searchParams;
}

describe("GA4 OAuth callback", () => {
  const fetchGoogle = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("GOOGLE_ADS_CLIENT_ID", "test-client-id");
    vi.stubEnv("GOOGLE_ADS_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv("GOOGLE_ANALYTICS_SCOPES", analyticsScope);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
    vi.stubGlobal("fetch", fetchGoogle);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(requireBusinessAccess).mockResolvedValue({ session: {}, membership: {} } as never);
    vi.mocked(upsertIntegration).mockResolvedValue({ id: "ga4-connection" } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stores the granted scopes and verified Google subject", async () => {
    fetchGoogle
      .mockResolvedValueOnce(Response.json(tokens))
      .mockResolvedValueOnce(Response.json(profile));

    const response = await GET(callbackRequest());

    expect(callbackParams(response).get("status")).toBe("success");
    expect(callbackParams(response).get("returnTo")).toBe("/app/integrations");
    expect(response.headers.get("set-cookie")).toContain("ga4_oauth_state=;");
    expect(vi.mocked(upsertIntegration)).toHaveBeenCalledExactlyOnceWith({
      businessId: "existing-business",
      provider: "ga4",
      status: "connected",
      providerAccountId: "google-subject",
      providerAccountName: "viewer@example.test",
      accessToken: "fresh-access",
      refreshToken: "fresh-refresh",
      tokenExpiresAt: expect.any(Date),
      scopes: `${emailScope} ${analyticsScope}`,
      metadata: { providerEmail: "viewer@example.test" },
    });
  });

  it.each([emailScope, undefined, `${analyticsScope}.other`])(
    "keeps the existing connection when Google omits read access (%s)",
    async (scope) => {
      fetchGoogle.mockResolvedValueOnce(Response.json({ ...tokens, scope }));

      const params = callbackParams(await GET(callbackRequest()));

      expect(params.get("status")).toBe("error");
      expect(params.get("error")).toContain("Google Analytics read access");
      expect(fetchGoogle).toHaveBeenCalledTimes(1);
      expect(upsertIntegration).not.toHaveBeenCalled();
    },
  );

  it("keeps the existing grant when offline access was not issued", async () => {
    fetchGoogle.mockResolvedValueOnce(Response.json({ ...tokens, refresh_token: undefined }));

    const params = callbackParams(await GET(callbackRequest()));

    expect(params.get("status")).toBe("error");
    expect(params.get("error")).toContain("refresh token");
    expect(fetchGoogle).toHaveBeenCalledTimes(1);
    expect(upsertIntegration).not.toHaveBeenCalled();
  });

  it.each([401, 200])("keeps the existing grant when Google identity is unverified (%i)", async (status) => {
    fetchGoogle
      .mockResolvedValueOnce(Response.json(tokens))
      .mockResolvedValueOnce(Response.json({ email: profile.email }, { status }));

    const params = callbackParams(await GET(callbackRequest()));

    expect(params.get("status")).toBe("error");
    expect(params.get("error")).toContain("verify the Google account");
    expect(upsertIntegration).not.toHaveBeenCalled();
  });

  it("keeps the existing grant when the access token has no expiry", async () => {
    fetchGoogle.mockResolvedValueOnce(Response.json({ ...tokens, expires_in: undefined }));

    expect(callbackParams(await GET(callbackRequest())).get("status")).toBe("error");
    expect(upsertIntegration).not.toHaveBeenCalled();
  });
});
