import { SHOPIFY_CONFIG } from "@/lib/oauth/shopify-config";
import { normalizeShopifyShopDomain } from "@/lib/shopify/shop-domain";

export interface ShopifyExpiringOfflineGrant {
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: Date;
  refreshTokenExpiresAt: Date;
  scopes: string;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Shopify returned an incomplete offline credential.");
  }
  return value;
}

function expiry(value: unknown, receivedAt: number): Date {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Shopify returned an invalid offline credential lifetime.");
  }
  const result = new Date(receivedAt + value * 1000);
  if (!Number.isFinite(result.getTime())) {
    throw new Error("Shopify returned an invalid offline credential expiry.");
  }
  return result;
}

/** Fail closed on a partial response: never save only one half of an expiring pair. */
export function parseShopifyExpiringOfflineGrant(
  body: unknown,
  receivedAt = Date.now(),
): ShopifyExpiringOfflineGrant {
  if (typeof body !== "object" || body == null) {
    throw new Error("Shopify returned an invalid offline credential response.");
  }
  const response = body as Record<string, unknown>;
  if (response.error != null) throw new Error("Shopify offline credential request failed.");
  if (typeof response.scope !== "string") throw new Error("Shopify returned incomplete offline scope evidence.");
  return {
    accessToken: requiredString(response.access_token),
    refreshToken: requiredString(response.refresh_token),
    tokenExpiresAt: expiry(response.expires_in, receivedAt),
    refreshTokenExpiresAt: expiry(response.refresh_token_expires_in, receivedAt),
    scopes: response.scope,
  };
}

/** No automatic retry: a token request may have rotated a credential even if its response is lost. */
export async function refreshShopifyOfflineGrant(input: {
  shopDomain: string;
  refreshToken: string;
}): Promise<ShopifyExpiringOfflineGrant> {
  const shop = normalizeShopifyShopDomain(input.shopDomain);
  if (!shop || shop !== input.shopDomain.toLowerCase()) {
    throw new Error("Shopify credential has an invalid shop domain.");
  }
  const issuedNoEarlierThan = Date.now();
  const response = await fetch(SHOPIFY_CONFIG.tokenUrl(shop), {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: SHOPIFY_CONFIG.clientId,
      client_secret: SHOPIFY_CONFIG.clientSecret,
      grant_type: "refresh_token",
      refresh_token: requiredString(input.refreshToken),
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Shopify offline credential refresh failed (HTTP ${response.status}).`);
  }
  return parseShopifyExpiringOfflineGrant(await response.json(), issuedNoEarlierThan);
}

/** Explicit per-install migration only. Original token remains stored until the
 * returned pair commits, allowing Shopify's documented same-request recovery
 * for seven days if the response or database commit was lost. */
export async function exchangeLegacyShopifyOfflineGrant(input: {
  shopDomain: string;
  accessToken: string;
}): Promise<ShopifyExpiringOfflineGrant> {
  const shop = normalizeShopifyShopDomain(input.shopDomain);
  if (!shop || shop !== input.shopDomain.toLowerCase()) {
    throw new Error("Shopify credential has an invalid shop domain.");
  }
  const issuedNoEarlierThan = Date.now();
  const response = await fetch(SHOPIFY_CONFIG.tokenUrl(shop), {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: SHOPIFY_CONFIG.clientId,
      client_secret: SHOPIFY_CONFIG.clientSecret,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: requiredString(input.accessToken),
      subject_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
      requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
      expiring: "1",
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Shopify offline migration failed (HTTP ${response.status}).`);
  }
  return parseShopifyExpiringOfflineGrant(await response.json(), issuedNoEarlierThan);
}
