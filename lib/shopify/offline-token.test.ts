import { describe, expect, it } from "vitest";
import { parseShopifyExpiringOfflineGrant } from "./offline-token";

const now = 1_800_000_000_000;
const valid = {
  access_token: "synthetic-access",
  refresh_token: "synthetic-refresh",
  expires_in: 3600,
  refresh_token_expires_in: 7776000,
  scope: "read_orders",
};

describe("Shopify offline grant response", () => {
  it("retains both secrets and provider-supplied expiry times", () => {
    expect(parseShopifyExpiringOfflineGrant(valid, now)).toEqual({
      accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
      tokenExpiresAt: new Date(now + 3_600_000),
      refreshTokenExpiresAt: new Date(now + 7_776_000_000),
      scopes: "read_orders",
    });
  });
  it.each([
    { ...valid, refresh_token: undefined },
    { ...valid, access_token: "" },
    { ...valid, expires_in: 0 },
    { ...valid, expires_in: "3600" },
    { ...valid, refresh_token_expires_in: -1 },
    { ...valid, error: "invalid_grant" },
  ])("refuses partial or invalid credential responses", (response) => {
    expect(() => parseShopifyExpiringOfflineGrant(response, now)).toThrow();
  });
});
