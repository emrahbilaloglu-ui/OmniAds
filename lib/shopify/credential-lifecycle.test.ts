import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegrationRow } from "@/lib/integrations";

const mocks = vi.hoisted(() => ({
  getIntegration: vi.fn(),
  persist: vi.fn(),
  quarantine: vi.fn(),
  refresh: vi.fn(),
  migrate: vi.fn(),
  sql: vi.fn(),
  pinned: vi.fn(),
  transaction: vi.fn(),
  activeTransaction: vi.fn(),
}));
vi.mock("@/lib/integrations", () => ({
  getIntegration: mocks.getIntegration,
  providerConnectionGenerationTokenFromIntegration: (row: IntegrationRow) => `${row.connection_generation}:${row.status}`,
  refreshIntegrationCredentialTokens: mocks.persist,
  quarantineShopifyCredentialScopeChange: mocks.quarantine,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => mocks.sql,
  hasActiveDbTransaction: mocks.activeTransaction,
  withPinnedDbClient: mocks.pinned,
  runPinnedDbTransaction: mocks.transaction,
}));
vi.mock("@/lib/shopify/offline-token", () => ({
  refreshShopifyOfflineGrant: mocks.refresh,
  exchangeLegacyShopifyOfflineGrant: mocks.migrate,
}));
const { migrateApprovedShopifyInstallation, resolveShopifyIntegration, resolveBoundShopifyAccessToken, assertShopifyLegacyIssueSafe } =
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
  mocks.activeTransaction.mockReturnValue(false);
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
  Object.assign(mocks.sql, { query: vi.fn().mockResolvedValue([]) });
  mocks.sql.mockImplementation(async (sql: TemplateStringsArray) =>
    sql.join("?").includes("FOR UPDATE") ? [{ id: row.id }] : []);
  mocks.refresh.mockResolvedValue(grant);
  mocks.migrate.mockResolvedValue(grant);
  mocks.quarantine.mockImplementation(async (input) => {
    row = {...row, status:"error", scopes:input.scopes, error_message:"shopify_scope_review_required", connection_generation:Number(row.connection_generation)+1};
    return {...row};
  });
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
  it("refuses renewal in a caller transaction before acquiring another connection or sending a provider request", async () => {
    mocks.activeTransaction.mockReturnValue(true);
    await expect(resolveShopifyIntegration("biz")).rejects.toThrow("outside a caller database transaction");
    expect(mocks.pinned).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it("fails closed on a missing long-read generation", async () => {
    await expect(resolveBoundShopifyAccessToken({ businessId: "biz", shopDomain: shop, connectionGeneration: null, accessToken: "old-access" }))
      .rejects.toThrow("generation is unavailable");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it("retains and retries the old refresh token after loss of a refresh response or persistence failure", async () => {
    mocks.refresh.mockRejectedValueOnce(new Error("response lost"));
    await expect(resolveShopifyIntegration("biz")).rejects.toThrow("response lost");
    expect(row.refresh_token).toBe("old-refresh");
    mocks.persist.mockRejectedValueOnce(new Error("commit failed"));
    await expect(resolveShopifyIntegration("biz")).rejects.toThrow("commit failed");
    expect(row.refresh_token).toBe("old-refresh");
    expect((await resolveShopifyIntegration("biz"))?.refresh_token).toBe("rotated-refresh");
    expect(mocks.refresh.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ shopDomain: shop, refreshToken: "old-refresh" }]));
    expect((await resolveShopifyIntegration("biz"))?.access_token).toBe("rotated-access");
    expect(mocks.refresh).toHaveBeenCalledTimes(3);
  });
  it("persists a rotated pair before quarantining unexpected scope changes, never returning it to an API caller", async () => {
    mocks.refresh.mockResolvedValueOnce({ ...grant, scopes: "read_orders,read_products" });
    await expect(resolveShopifyIntegration("biz")).rejects.toThrow("reauthorization is required");
    expect(row.access_token).toBe("rotated-access");
    expect(row.refresh_token).toBe("rotated-refresh");
    expect(row.status).toBe("error");
    expect(row.connection_generation).toBe(5);
    expect(row.error_message).toBe("shopify_scope_review_required");
    expect(mocks.quarantine).toHaveBeenCalledWith(expect.objectContaining({ expectedConnectionGeneration:"4:connected", scopes:"read_orders,read_products" }));
    await expect(resolveShopifyIntegration("biz")).rejects.toThrow("reauthorization is required");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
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
    row = { ...row, connection_generation: 5 };
    await expect(resolveBoundShopifyAccessToken({ businessId: "biz", shopDomain: shop, connectionGeneration: "4:connected", accessToken: "old-access" }))
      .rejects.toThrow("connection changed");
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.pinned).not.toHaveBeenCalled();
  });
  it("rechecks generation after acquiring the lock before refreshing a replacement with the same shop", async () => {
    // Initial binding is current, but a concurrent reconnect commits while
    // this caller is acquiring its pinned lock. A stale worker must send zero
    // network requests, even though the replacement token also needs renewal.
    mocks.getIntegration.mockResolvedValueOnce({...row});
    row = { ...row, connection_generation: 5 };
    await expect(resolveBoundShopifyAccessToken({businessId:"biz",shopDomain:shop,connectionGeneration:"4:connected",accessToken:"old-access"}))
      .rejects.toThrow("changed before rotation");
    expect(mocks.pinned).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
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
  it("refuses legacy issuance when an expiring pair already exists", async () => {
    mocks.sql.mockResolvedValueOnce([{ id: "existing" }]).mockResolvedValueOnce([]);
    await expect(assertShopifyLegacyIssueSafe(shop)).rejects.toThrow("refusing legacy issuance");
  });
  it("refuses migration when an active pending install could be invalidated", async () => {
    row = { ...row, token_expires_at: null, refresh_token: null, refresh_token_expires_at: null };
    mocks.sql.mockImplementation(async (sql: TemplateStringsArray) => {
      const text = sql.join("?");
      return text.includes("FOR UPDATE") ? [{ id: row.id }] : text.includes("shopify_install_contexts") ? [{ id: "pending" }] : [];
    });
    vi.stubEnv("SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED", "true");
    await expect(migrateApprovedShopifyInstallation({ businessId:"biz",shopDomain:shop,expectedGeneration:"4:connected" }))
      .rejects.toThrow("active onboarding context");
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
