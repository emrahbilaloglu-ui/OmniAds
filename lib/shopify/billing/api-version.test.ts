import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sql = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ getDb: () => sql }));
vi.mock("@/lib/db-schema-readiness", () => ({
  assertDbSchemaReady: vi.fn(),
  getDbSchemaReadiness: vi.fn(async () => ({ ready: true })),
}));

const input = { shopId: "fixture.myshopify.com", accessToken: "fixture" };
const storedRecord = {
  id:"fixture", shop_id:input.shopId, plan_id:"pro", status:"active",
  billing_cycle:"monthly", created_at:"2026-12-29",
};
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("SHOPIFY_BILLING_API_VERSION", undefined);
  sql.mockReset().mockResolvedValue([storedRecord]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Shopify supported billing surface", () => {
  it("requests the valid recurring pricing union and recognizes a recurring paid subscription", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({data:{
      currentAppInstallation:{activeSubscriptions:[{
        id:"gid://shopify/AppSubscription/1", name:"Custom subscription",
        status:"ACTIVE", test:true, lineItems:[{plan:{pricingDetails:{
          __typename:"AppRecurringPricing", interval:"EVERY_30_DAYS",
          price:{ amount:"99.00", currencyCode:"USD" },
        }}}],
      }]},
    }}));
    vi.stubGlobal("fetch",fetchMock);
    const { checkSubscription } = await import("@/lib/shopify/billing/checkSubscription");
    expect(await checkSubscription(input)).toEqual({planId:"pro",status:"active",source:"shopify"});
    expect(fetchMock).toHaveBeenCalledWith(
      "https://fixture.myshopify.com/admin/api/2026-04/graphql.json",
      expect.objectContaining({method:"POST"}),
    );
    const {query} = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(query).toMatch(/plan\s*\{\s*pricingDetails\s*\{\s*__typename\s*\.\.\. on AppRecurringPricing\s*\{/);
    expect(query).not.toContain("AppRecurringPricingDetails");
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "2026-07"])("uses the default or explicit billing override %s for subscription creation", async (version) => {
    vi.stubEnv("SHOPIFY_BILLING_API_VERSION", version);
    const fetchMock = vi.fn().mockResolvedValue(Response.json({data:{
      appSubscriptionCreate:{confirmationUrl:"https://example.test/confirm",userErrors:[]},
    }}));
    vi.stubGlobal("fetch",fetchMock);
    const { createSubscription } = await import("@/lib/shopify/billing/createSubscription");
    expect(await createSubscription({...input,planId:"pro",returnUrl:"https://example.test/return",test:true}))
      .toEqual({planId:"pro",status:"pending",confirmationUrl:"https://example.test/confirm"});
    expect(fetchMock).toHaveBeenCalledWith(
      `https://fixture.myshopify.com/admin/api/${version ?? "2026-04"}/graphql.json`,
      expect.objectContaining({method:"POST"}),
    );
    const {query, variables} = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(query).toContain("appSubscriptionCreate");
    expect(variables).toMatchObject({price:99,currencyCode:"USD",test:true,trialDays:7});
  });
});
