import { afterEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_CONFIG } from "@/lib/oauth/google-config";
import { META_CONFIG } from "@/lib/oauth/meta-config";
import { SHOPIFY_CONFIG } from "@/lib/oauth/shopify-config";
import { fetchGoogleAdsAccounts } from "@/lib/google-ads-accounts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("supported provider API versions", () => {
  it("uses a consistent supported Meta OAuth version for login, token exchange and profile", () => {
    expect(META_CONFIG.authUrl).toBe("https://www.facebook.com/v25.0/dialog/oauth");
    expect(META_CONFIG.tokenUrl).toBe("https://graph.facebook.com/v25.0/oauth/access_token");
    expect(META_CONFIG.meUrl).toBe("https://graph.facebook.com/v25.0/me");
  });

  it("requests Shopify metadata from the supported shared Admin version", () => {
    expect(SHOPIFY_CONFIG.shopInfoUrl("fixture.myshopify.com")).toBe(
      "https://fixture.myshopify.com/admin/api/2026-04/shop.json",
    );
  });

  it("keeps explicit Google version overrides for staged rollback", () => {
    vi.stubEnv("GOOGLE_ADS_API_VERSION", undefined);
    expect(GOOGLE_CONFIG.adsApiBase).toBe("https://googleads.googleapis.com/v26");
    vi.stubEnv("GOOGLE_ADS_API_VERSION", "24");
    expect(GOOGLE_CONFIG.adsApiBase).toBe("https://googleads.googleapis.com/v24");
    vi.stubEnv("GOOGLE_ADS_API_VERSION", "https://googleads.googleapis.com/v25/");
    expect(GOOGLE_CONFIG.adsApiBase).toBe("https://googleads.googleapis.com/v25");
  });

  it("loads accessible accounts from v26 using the supported GET and customer response", async () => {
    vi.stubEnv("GOOGLE_ADS_API_VERSION", undefined);
    vi.stubEnv("GOOGLE_ADS_DEVELOPER_TOKEN", "fixture");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ resourceNames: ["customers/1234567890"] }))
      .mockResolvedValueOnce(Response.json({
        id: "1234567890", descriptiveName: "Fixture shop",
        currencyCode: "USD", timeZone: "America/New_York", manager: false,
      }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchGoogleAdsAccounts("fixture");
    expect(result).toEqual({ok: true, customers: [{
      id: "123-456-7890", rawId: "1234567890", name: "Fixture shop",
      currency: "USD", timezone: "America/New_York", isManager: false,
    }]});
    expect(fetchMock).toHaveBeenNthCalledWith(1,
      "https://googleads.googleapis.com/v26/customers:listAccessibleCustomers",
      expect.objectContaining({ method: "GET" }));
    expect(fetchMock).toHaveBeenNthCalledWith(2,
      "https://googleads.googleapis.com/v26/customers/1234567890",
      expect.objectContaining({ method: "GET" }));
  });

  it("keeps manager-header customer lookup on the same v26 base", async () => {
    vi.stubEnv("GOOGLE_ADS_API_VERSION", undefined);
    vi.stubEnv("GOOGLE_ADS_DEVELOPER_TOKEN", "fixture");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const detail = {
      id: "1234567890", descriptiveName: "Child", currencyCode: "TRY",
      timeZone: "Europe/Istanbul", manager: false,
    };
    const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith("listAccessibleCustomers")) return Response.json({
        resourceNames: ["customers/1234567890", "customers/9876543210"],
      });
      if (url.endsWith("/9876543210")) return Response.json({
        id: "9876543210", descriptiveName: "Manager", manager: true,
      });
      if (url.endsWith("/1234567890") || !(options.headers as Record<string,string>)["login-customer-id"]) {
        return Response.json({error:{message:"Manager login needed"}}, {status:403});
      }
      return Response.json({results:[{customer:detail}]});
    });
    vi.stubGlobal("fetch",fetchMock);
    const result = await fetchGoogleAdsAccounts("fixture");
    expect(result).toMatchObject({ok:true, customers:[
      {rawId:"1234567890", currency:"TRY", timezone:"Europe/Istanbul", isManager:false},
      {rawId:"9876543210", isManager:true},
    ]});
    expect(fetchMock).toHaveBeenCalledWith(
      "https://googleads.googleapis.com/v26/customers/1234567890/googleAds:search",
      expect.objectContaining({method:"POST", headers:expect.objectContaining({
        "login-customer-id":"9876543210",
      })}),
    );
    expect(fetchMock.mock.calls.every(([url])=>url.startsWith("https://googleads.googleapis.com/v26/"))).toBe(true);
  });

  it("does not silently retry on retired versions after a configured endpoint returns HTML 404", async () => {
    vi.stubEnv("GOOGLE_ADS_API_VERSION", "v25");
    vi.stubEnv("GOOGLE_ADS_DEVELOPER_TOKEN", "fixture");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue(new Response("<html>Not Found</html>", {
      status: 404, headers: { "content-type": "text/html" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchGoogleAdsAccounts("fixture")).toMatchObject({ok:false, customers:[]});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://googleads.googleapis.com/v25/customers:listAccessibleCustomers",
      expect.anything(),
    );
  });
});
