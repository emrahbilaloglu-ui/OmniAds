import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/request-language", () => ({
  resolveRequestLanguage: vi.fn().mockResolvedValue("en"),
}));

vi.mock("@/lib/shopify/oauth-hmac", () => ({
  verifyShopifyQueryHmac: vi.fn(),
}));

vi.mock("@/lib/oauth/shopify-config", () => ({
  SHOPIFY_CONFIG: {
    appUrl: "https://adsecute.com",
    validatedAppUrl: "https://adsecute.com/",
    clientId: "client_id",
    clientSecret: "secret",
    tokenUrl: () => "https://shopify.test/admin/oauth/access_token",
    shopInfoUrl: () => "https://shopify.test/admin/api/2024-10/shop.json",
  },
}));

vi.mock("@/lib/shopify/connection-bookkeeping", () => ({ completeShopifyConnectionBookkeeping: vi.fn(async () => undefined) }));
vi.mock("@/lib/shopify/credential-lifecycle", () => ({
  assertShopifyShopAvailableForIssue: vi.fn().mockResolvedValue(undefined),
  assertShopifyLegacyIssueSafe: vi.fn().mockResolvedValue(undefined),
  withShopifyCredentialTransaction: vi.fn(async (_shop, fn) => fn()),
}));

const SHOPIFY_GRANTED_SCOPES =
  "read_all_orders,read_analytics,read_customer_events,read_customers,read_discounts,read_fulfillments,read_inventory,read_locations,read_marketing_events,read_markets,read_online_store_pages,read_orders,read_price_rules,read_product_listings,read_products,read_reports,read_returns,write_pixels";

vi.mock("@/lib/auth", () => ({
  getSessionFromRequest: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/access", () => ({
  requireBusinessAccess: vi.fn(),
}));

vi.mock("@/lib/integrations", () => ({
  upsertIntegration: vi.fn(),
}));

vi.mock("@/lib/account-store", () => ({
  updateBusinessCurrency: vi.fn(),
}));

vi.mock("@/lib/shopify/install-context", () => ({
  createShopifyInstallContext: vi.fn(),
  findResumableShopifyInstallContext: vi.fn().mockResolvedValue(null),
}));

const hmac = await import("@/lib/shopify/oauth-hmac");
const access = await import("@/lib/access");
const integrations = await import("@/lib/integrations");
const installContext = await import("@/lib/shopify/install-context");
const oauthState = await import("@/lib/shopify/oauth-state");
const lifecycle = await import("@/lib/shopify/credential-lifecycle");
const { GET } = await import("@/app/api/oauth/shopify/callback/route");

describe("GET /api/oauth/shopify/callback", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", vi.fn());
    vi.stubEnv("SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED", "false");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("rejects invalid HMAC callback requests", async () => {
    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(false);

    const response = await GET(
      new NextRequest(
        "https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=opaque&hmac=bad&timestamp=1711939200",
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "https://adsecute.com/integrations/callback/shopify?status=error",
    );
  });

  it("creates a pending install context when no verified business is available", async () => {
    const state = oauthState.createShopifyOAuthState({
      returnTo: "/integrations",
    });

    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(true);
    vi.mocked(installContext.createShopifyInstallContext).mockResolvedValue({
      id: "ctx_1",
      token: "ctx_token",
      shop_domain: "test-shop.myshopify.com",
      shop_name: "Test Shop",
      access_token: "permanent_token",
      scopes: SHOPIFY_GRANTED_SCOPES,
      metadata: {
        currency: "USD",
        iana_timezone: "America/New_York",
        timezone: "(GMT-05:00) Eastern Time",
        shopifyProductionServingMode: "auto",
      },
      return_to: "/integrations",
      session_id: null,
      user_id: null,
      preferred_business_id: null,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    } as never);
    const fetchMock = vi.mocked(global.fetch);
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: "permanent_token",
          scope: SHOPIFY_GRANTED_SCOPES,
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          shop: {
            name: "Test Shop",
            currency: "USD",
            iana_timezone: "America/New_York",
            timezone: "(GMT-05:00) Eastern Time",
          },
        }),
      } as Response);

    const response = await GET(
      new NextRequest(
        `https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=${state}&hmac=ok&timestamp=1711939200`,
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://adsecute.com/shopify/connect?context=ctx_token&returnTo=%2Fintegrations",
    );
    expect(installContext.createShopifyInstallContext).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          currency: "USD",
          iana_timezone: "America/New_York",
          timezone: "(GMT-05:00) Eastern Time",
          shopifyProductionServingMode: "auto",
        },
      }),
    );
  });

  it("directly upserts the integration when state and business access are verified", async () => {
    const state = Buffer.from(
      oauthState.createShopifyOAuthState({
        businessId: "biz_1",
        returnTo: "/integrations",
      }),
    ).toString();

    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(true);
    vi.mocked(access.requireBusinessAccess).mockResolvedValue({
      session: {} as never,
      membership: {} as never,
    });
    vi.mocked(integrations.upsertIntegration).mockResolvedValue({
      id: "int_1",
      provider: "shopify",
      provider_account_id: "test-shop.myshopify.com",
      provider_account_name: "Test Shop",
      connected_at: null,
    } as never);
    const fetchMock = vi.mocked(global.fetch);
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: "permanent_token",
          scope: SHOPIFY_GRANTED_SCOPES,
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          shop: {
            name: "Test Shop",
            currency: "USD",
            iana_timezone: "America/New_York",
            timezone: "(GMT-05:00) Eastern Time",
          },
        }),
      } as Response);

    const request = new NextRequest(
      `https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=${state}&hmac=ok&timestamp=1711939200`,
      {
        headers: {
          cookie: `shopify_oauth_state=${state}`,
        },
      },
    );

    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "https://adsecute.com/integrations/callback/shopify?status=success&businessId=biz_1&integrationId=int_1",
    );
    expect(integrations.upsertIntegration).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          currency: "USD",
          iana_timezone: "America/New_York",
          timezone: "(GMT-05:00) Eastern Time",
          shopifyProductionServingMode: "auto",
        },
      }),
    );
  });

  it("resumes an authorized pending expiring context without exchanging a new token", async () => {
    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(true);
    vi.mocked(installContext.findResumableShopifyInstallContext).mockResolvedValueOnce({token:"existing-context",return_to:"/integrations"});
    const state = oauthState.createShopifyOAuthState({ returnTo:"/integrations" });
    const response = await GET(new NextRequest(`https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=${state}&hmac=ok&timestamp=1711939200`));
    expect(response.headers.get("location")).toContain("/shopify/connect?context=existing-context");
    expect(fetch).not.toHaveBeenCalled();
    expect(installContext.createShopifyInstallContext).not.toHaveBeenCalled();
  });

  it("requests expiring credentials only under the opt-in and preserves a complete pending grant", async () => {
    vi.stubEnv("SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED", "true");
    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(true);
    vi.mocked(installContext.createShopifyInstallContext).mockResolvedValue({
      id: "ctx_expiring", token: "ctx_expiring", shop_domain: "test-shop.myshopify.com",
    } as never);
    const fetchMock = vi.mocked(global.fetch);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({
      access_token: "synthetic-access", refresh_token: "synthetic-refresh",
      expires_in: 3600, refresh_token_expires_in: 7776000, scope: SHOPIFY_GRANTED_SCOPES,
    }) } as Response).mockResolvedValueOnce({ ok: false } as Response);
    const state = oauthState.createShopifyOAuthState({ returnTo: "/integrations" });
    const response = await GET(new NextRequest(
      `https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=${state}&hmac=ok&timestamp=1711939200`,
    ));
    expect(response.headers.get("location")).toContain("/shopify/connect?context=ctx_expiring");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ expiring: 1 });
    expect(installContext.createShopifyInstallContext).toHaveBeenCalledWith(expect.objectContaining({
      accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
      tokenExpiresAt: expect.any(Date), refreshTokenExpiresAt: expect.any(Date),
    }));
  });

  it("does not issue a permanent token if a previous expiring grant exists", async () => {
    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(true);
    vi.mocked(lifecycle.assertShopifyLegacyIssueSafe).mockRejectedValueOnce(new Error("expiring grant already exists"));
    const state = oauthState.createShopifyOAuthState({ returnTo: "/integrations" });
    const response = await GET(new NextRequest(
      `https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=${state}&hmac=ok&timestamp=1711939200`,
    ));
    expect(response.headers.get("location")).toContain("status=error");
    expect(fetch).not.toHaveBeenCalled();
    expect(installContext.createShopifyInstallContext).not.toHaveBeenCalled();
  });

  it("does not persist a partial pair when the opt-in is on", async () => {
    vi.stubEnv("SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED", "true");
    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(true);
    vi.mocked(global.fetch).mockResolvedValueOnce({ ok: true, json: async () => ({
      access_token: "synthetic-access", scope: SHOPIFY_GRANTED_SCOPES,
    }) } as Response);
    const state = oauthState.createShopifyOAuthState({ returnTo: "/integrations" });
    const response = await GET(new NextRequest(
      `https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=${state}&hmac=ok&timestamp=1711939200`,
    ));
    expect(response.headers.get("location")).toContain("status=error");
    expect(installContext.createShopifyInstallContext).not.toHaveBeenCalled();
    expect(integrations.upsertIntegration).not.toHaveBeenCalled();
  });

  it("fails closed on malformed callback state", async () => {
    vi.mocked(hmac.verifyShopifyQueryHmac).mockReturnValue(true);

    const response = await GET(
      new NextRequest(
        "https://adsecute.com/api/oauth/shopify/callback?code=abc&shop=test-shop.myshopify.com&state=not-base64&hmac=ok&timestamp=1711939200",
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "https://adsecute.com/integrations/callback/shopify?status=error",
    );
    expect(integrations.upsertIntegration).not.toHaveBeenCalled();
  });
});
