import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/sync/global-kill-switch", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/sync/global-kill-switch")>();
  return {
    ...actual,
    // Lanes default to OFF. The refusal path has its own suite; these cases are
    // about what the route does once admitted.
    evaluateLaneAdmission: vi.fn(() => ({
      lane: "shopify_sync" as const,
      enabled: true,
      reason: "enabled" as const,
    })),
  };
});

vi.mock("@/lib/sync/db-growth-fence", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/sync/db-growth-fence")>();
  return {
    ...actual,
    assertSyncGrowthBoundary: vi.fn(async () => ({
      allowed: true as const,
      reason: "ready" as const,
      warning: false,
      databaseBytes: 1,
      databaseBudgetBytes: 2,
      tableBytes: {},
      offender: null,
      evaluatedAt: "2026-07-26T00:00:00.000Z",
      errorMessage: null,
      overridden: false,
    })),
  };
});
vi.mock("@/lib/db", () => ({
  getDb: vi.fn(),
  runDbTransaction: async (run: () => Promise<unknown>) => run(),
}));

vi.mock("@/lib/db-schema-readiness", () => ({
  getDbSchemaReadiness: vi.fn(),
}));

vi.mock("@/lib/migrations", () => ({
  runMigrations: vi.fn(),
}));

vi.mock("@/lib/shopify/warehouse", () => ({
  upsertShopifyCustomerEvents: vi.fn(),
}));

const db = await import("@/lib/db");
const schemaReadiness = await import("@/lib/db-schema-readiness");
const migrations = await import("@/lib/migrations");
const warehouse = await import("@/lib/shopify/warehouse");
const { POST } = await import("@/app/api/webhooks/shopify/customer-events/route");

describe("POST /api/webhooks/shopify/customer-events", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // The endpoint is public in proxy.ts, so the shared secret is its ONLY gate.
    // These tests used to delete it, which made the check vanish rather than
    // weaken — they were asserting the behaviour of an unauthenticated webhook.
    process.env.SHOPIFY_CUSTOMER_EVENTS_SECRET = "test-webhook-secret";
    vi.mocked(schemaReadiness.getDbSchemaReadiness).mockResolvedValue({
      ready: true,
      missingTables: [],
      checkedAt: "2026-04-09T00:00:00.000Z",
    });
  });

  it("fails closed when schema is not ready", async () => {
    vi.mocked(schemaReadiness.getDbSchemaReadiness).mockResolvedValue({
      ready: false,
      missingTables: ["shopify_customer_events"],
      checkedAt: "2026-04-09T00:00:00.000Z",
    });

    const request = new NextRequest("http://localhost:3000/api/webhooks/shopify/customer-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-shop-domain": "test-shop.myshopify.com",
        "x-shopify-customer-events-secret": "test-webhook-secret",
      },
      body: JSON.stringify({
        eventId: "evt_schema",
        eventType: "page_viewed",
      }),
    });

    const response = await POST(request as never);
    const payload = await response.json();

    expect(response.status).toBe(503);
    expect(payload).toEqual({
      error: "schema_not_ready",
      received: false,
      missingTables: ["shopify_customer_events"],
      checkedAt: "2026-04-09T00:00:00.000Z",
    });
    expect(warehouse.upsertShopifyCustomerEvents).not.toHaveBeenCalled();
    expect(migrations.runMigrations).not.toHaveBeenCalled();
  });

  it("does not recreate customer events for an absent owner", async () => {
    const select = vi.fn().mockResolvedValue([]);
    vi.mocked(db.getDb).mockReturnValue(select as never);
    const response = await POST(new NextRequest("http://localhost:3000/api/webhooks/shopify/customer-events", {
      method: "POST",
      headers: { "x-shopify-shop-domain": "test-shop.myshopify.com", "x-shopify-customer-events-secret": "test-webhook-secret" },
      body: JSON.stringify({ eventId: "evt_hidden" }),
    }));
    expect(await response.json()).toEqual({ received: true, ignored: true });
    const statement = select.mock.calls[0][0].join(" ");
    expect(statement).toContain("JOIN businesses b");
    expect(statement).toContain("j.hidden_at IS NOT NULL");
    expect(statement).toContain("FOR KEY SHARE OF b");
    expect(warehouse.upsertShopifyCustomerEvents).not.toHaveBeenCalled();
  });

  it("keeps only passive pixel data for a pristine restore window and stops when due", async () => {
    const owner = [{ business_id: "biz_1", provider_account_id: "test-shop.myshopify.com" }];
    const select = vi.fn()
      .mockResolvedValueOnce(owner)
      .mockResolvedValueOnce([{ hidden: true }])
      .mockResolvedValueOnce([{ open: true }])
      .mockResolvedValueOnce(owner)
      .mockResolvedValueOnce([{ hidden: true }])
      .mockResolvedValueOnce([{ open: false }]);
    vi.mocked(db.getDb).mockReturnValue(select as never);
    vi.mocked(warehouse.upsertShopifyCustomerEvents).mockResolvedValue(1);
    const request = () => new NextRequest("http://localhost:3000/api/webhooks/shopify/customer-events", {
      method: "POST",
      headers: { "x-shopify-shop-domain": "test-shop.myshopify.com", "x-shopify-customer-events-secret": "test-webhook-secret" },
      body: JSON.stringify({ eventId: "evt_1", eventType: "page_viewed", occurredAt: "2026-04-02T10:00:00.000Z" }),
    });

    expect(await (await POST(request())).json()).toEqual({ received: true, written: 1 });
    expect(await (await POST(request())).json()).toEqual({ received: true, ignored: true });
    expect(warehouse.upsertShopifyCustomerEvents).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[1][0].join(" ")).toContain("FOR SHARE");
    const window = select.mock.calls[2][0].join(" ");
    expect(window).toContain("j.restore_until_at > clock_timestamp()");
    expect(window).toContain("j.archive_attempts = 0");
    expect(window).toContain("j.erasure_started_at IS NULL");
  });

  it("stores Shopify customer events for a connected shop", async () => {
    vi.mocked(db.getDb).mockReturnValue(
      vi.fn().mockResolvedValue([
        {
          business_id: "biz_1",
          provider_account_id: "test-shop.myshopify.com",
        },
      ]) as never
    );
    vi.mocked(warehouse.upsertShopifyCustomerEvents).mockResolvedValue(1);

    const request = new NextRequest("http://localhost:3000/api/webhooks/shopify/customer-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-shop-domain": "test-shop.myshopify.com",
        "x-shopify-customer-events-secret": "test-webhook-secret",
      },
      body: JSON.stringify({
        eventId: "evt_1",
        eventType: "page_viewed",
        occurredAt: "2026-04-02T10:00:00.000Z",
        sessionId: "sess_1",
        pageUrl: "https://store.example/products/1",
      }),
    });

    const response = await POST(request as never);
    const payload = await response.json();

    expect(response.status).toBe(202);
    expect(payload.received).toBe(true);
    expect(payload.written).toBe(1);
    expect(warehouse.upsertShopifyCustomerEvents).toHaveBeenCalled();
    expect(migrations.runMigrations).not.toHaveBeenCalled();
  });

  /**
   * The guard used to read `if (configuredSecret && provided !== configured)`,
   * so an unset SHOPIFY_CUSTOMER_EVENTS_SECRET did not weaken the check — it
   * deleted it. The variable is in no env template, and /api/webhooks/shopify
   * is allow-listed as public in proxy.ts, so anyone on the internet could
   * write rows into shopify_customer_events for any shop domain they named.
   */
  function eventRequest(headers: Record<string, string>) {
    return new NextRequest("http://localhost:3000/api/webhooks/shopify/customer-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-shop-domain": "test-shop.myshopify.com",
        ...headers,
      },
      body: JSON.stringify({ eventId: "evt_authz", eventType: "page_viewed" }),
    });
  }

  it("refuses every caller when no secret is configured, rather than admitting all of them", async () => {
    delete process.env.SHOPIFY_CUSTOMER_EVENTS_SECRET;

    const response = await POST(eventRequest({}) as never);

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "webhook_secret_not_configured" });
    expect(warehouse.upsertShopifyCustomerEvents).not.toHaveBeenCalled();
  });

  it("refuses a caller presenting no secret", async () => {
    const response = await POST(eventRequest({}) as never);

    expect(response.status).toBe(403);
    expect(warehouse.upsertShopifyCustomerEvents).not.toHaveBeenCalled();
  });

  it("refuses a caller presenting the wrong secret", async () => {
    const response = await POST(
      eventRequest({ "x-shopify-customer-events-secret": "not-the-secret" }) as never,
    );

    expect(response.status).toBe(403);
    expect(warehouse.upsertShopifyCustomerEvents).not.toHaveBeenCalled();
  });
});
