import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegrationRow } from "@/lib/integrations";

const mocks = vi.hoisted(() => ({
  getIntegration: vi.fn(),
  persist: vi.fn(),
  refresh: vi.fn(),
  migrate: vi.fn(),
  sql: vi.fn(),
  pinned: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock("@/lib/integrations", () => ({
  getIntegration: mocks.getIntegration,
  providerConnectionGenerationTokenFromIntegration: (row: IntegrationRow) => `${row.connection_generation}:${row.status}`,
  refreshIntegrationCredentialTokens: mocks.persist,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => mocks.sql,
  withPinnedDbClient: mocks.pinned,
  runPinnedDbTransaction: mocks.transaction,
}));
vi.mock("@/lib/shopify/offline-token", () => ({
  refreshShopifyOfflineGrant: mocks.refresh,
  exchangeLegacyShopifyOfflineGrant: mocks.migrate,
}));
const { migrateApprovedShopifyInstallation, resolveShopifyIntegration, resolveBoundShopifyAccessToken } =
  await import("./credential-lifecycle");

const shop = "fixture.myshopify.com";
let row: IntegrationRow;
let queued: Promise<void>;
const grant = {
  accessToken: "rotated-access", refreshToken: "rotated-refresh",
  tokenExpiresAt: new Date(Date.now() + 3_600_000),
  refreshTokenExpiresAt: new Date(Date.now() + 7_776_000_000),
  scopes: "read_orders",
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("INTEGRATION_TOKEN_ENCRYPTION_KEY", "synthetic-test-key");
  queued = Promise.resolve();
  row = {
    id: "connection", business_id: "biz", provider: "shopify", status: "connected",
    provider_account_id: shop, provider_account_name: "Fixture",
    access_token: "old-access", refresh_token: "old-refresh",
    token_expires_at: new Date(Date.now() - 60_000).toISOString(),
    refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    scopes: "read_orders", metadata: {}, connection_generation: 4,
    error_message: null, connected_at: null, disconnected_at: null, created_at: "", updated_at: "",
  };
  mocks.getIntegration.mockImplementation(async () => ({ ...row }));
  mocks.pinned.mockImplementation(async (fn) => fn({ query: vi.fn() }));
  // Simulates two distinct callers serialized by the transaction/row lock.
  mocks.transaction.mockImplementation(async ({ fn }) => {
    const prior = queued;
    let release!: () => void;
    queued = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    try { return await fn(); } finally { release(); }
  });
  mocks.sql.mockImplementation(async (sql: TemplateStringsArray) =>
    sql.join("?").includes("FOR UPDATE") ? [{ id: row.id }] : []);
  mocks.refresh.mockResolvedValue(grant);
  mocks.migrate.mockResolvedValue(grant);
  mocks.persist.mockImplementation(async (input) => {
    row = { ...row, access_token: input.accessToken, refresh_token: input.rotatedRefreshToken,
      token_expires_at: input.tokenExpiresAt.toISOString(),
      refresh_token_expires_at: input.refreshTokenExpiresAt.toISOString() };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("Shopify rotating offline credentials", () => {
  it("coalesces two concurrent renewals and writes expiry fields under the existing generation", async () => {
    const result = await Promise.all([resolveShopifyIntegration("biz"), resolveShopifyIntegration("biz")]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.persist).toHaveBeenCalledTimes(1);
    expect(mocks.persist).toHaveBeenCalledWith({
      businessId: "biz", provider: "shopify", accessToken: grant.accessToken,
      rotatedRefreshToken: grant.refreshToken, tokenExpiresAt: grant.tokenExpiresAt,
      refreshTokenExpiresAt: grant.refreshTokenExpiresAt, expectedConnectionGeneration: "4:connected",
    });
    expect(result.map((value) => value?.access_token)).toEqual([grant.accessToken, grant.accessToken]);
  });
  it("never auto-exchanges a permanent token", async () => {
    row = { ...row, token_expires_at: null, refresh_token: null, refresh_token_expires_at: null };
    expect((await resolveShopifyIntegration("biz"))?.access_token).toBe("old-access");
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.migrate).not.toHaveBeenCalled();
  });
  it("rejects a duplicate-shop rotation before a provider request", async () => {
    mocks.sql.mockResolvedValue([{ id: "other" }]);
    await expect(resolveShopifyIntegration("biz")).rejects.toThrow("multiple workspaces");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it("does not use a credential from a replaced grant in a long read", async () => {
    row = { ...row, connection_generation: 5, token_expires_at: new Date(Date.now() + 3_600_000).toISOString() };
    await expect(resolveBoundShopifyAccessToken({ businessId: "biz", shopDomain: shop, connectionGeneration: "4:connected", accessToken: "old-access" }))
      .rejects.toThrow("connection changed");
  });
  it("uses a same-generation rotated access token", async () => {
    expect(await resolveBoundShopifyAccessToken({ businessId: "biz", shopDomain: shop, connectionGeneration: "4:connected", accessToken: "old-access" })).toBe("rotated-access");
  });
  it("blocks migration by default and requires an exact generation", async () => {
    row = { ...row, token_expires_at: null, refresh_token: null, refresh_token_expires_at: null };
    const input = { businessId: "biz", shopDomain: shop, expectedGeneration: "4:connected" };
    await expect(migrateApprovedShopifyInstallation(input)).rejects.toThrow("not been enabled");
    vi.stubEnv("SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED", "true");
    await expect(migrateApprovedShopifyInstallation({ ...input, expectedGeneration: "3:connected" })).rejects.toThrow("generation changed");
    expect(mocks.migrate).not.toHaveBeenCalled();
  });
  it("retains the old credential on lost migration response and only retries the explicit same target", async () => {
    row = { ...row, token_expires_at: null, refresh_token: null, refresh_token_expires_at: null };
    vi.stubEnv("SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED", "true");
    const input = { businessId: "biz", shopDomain: shop, expectedGeneration: "4:connected" };
    mocks.migrate.mockRejectedValueOnce(new Error("network response lost"));
    await expect(migrateApprovedShopifyInstallation(input)).rejects.toThrow("network response lost");
    expect(row.access_token).toBe("old-access");
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(await migrateApprovedShopifyInstallation(input)).toMatchObject({ migrated: true });
    expect(mocks.migrate.mock.calls).toEqual([
      [{ shopDomain: shop, accessToken: "old-access" }],
      [{ shopDomain: shop, accessToken: "old-access" }],
    ]);
    expect(await migrateApprovedShopifyInstallation(input)).toMatchObject({ migrated: true });
    expect(mocks.migrate).toHaveBeenCalledTimes(2);
  });
});
