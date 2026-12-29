import { providerConnectionGenerationTokenFromIntegration } from "@/lib/integrations";
import { resolveShopifyIntegration } from "@/lib/shopify/credential-lifecycle";

export const SHOPIFY_ADMIN_API_VERSION = process.env.SHOPIFY_ADMIN_API_VERSION ?? "2026-04";

export interface ShopifyAdminCredentials {
  businessId: string;
  shopId: string;
  accessToken: string;
  connectionGeneration?: string | null;
  scopes: string | null;
  metadata: Record<string, unknown>;
}

export function hasShopifyScope(scopes: string | null | undefined, scope: string) {
  return (scopes ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .includes(scope);
}

export async function resolveShopifyAdminCredentials(
  businessId: string
): Promise<ShopifyAdminCredentials | null> {
  const integration = await resolveShopifyIntegration(businessId);
  if (
    !integration ||
    integration.status !== "connected" ||
    !integration.provider_account_id ||
    !integration.access_token
  ) {
    return null;
  }

  return {
    businessId,
    shopId: integration.provider_account_id,
    accessToken: integration.access_token,
    connectionGeneration: integration.connection_generation != null ? providerConnectionGenerationTokenFromIntegration(integration) : null,
    scopes: integration.scopes,
    metadata: integration.metadata ?? {},
  };
}

export async function shopifyAdminGraphql<T>(input: {
  shopId: string;
  accessToken: string;
  query: string;
  variables?: Record<string, unknown>;
}) {
  const response = await fetch(
    `https://${input.shopId}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": input.accessToken,
        Accept: "application/json",
      },
      body: JSON.stringify({
        query: input.query,
        variables: input.variables ?? {},
      }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }
  );

  if (process.env.SHOPIFY_ADMIN_REQUEST_DIAGNOSTICS === "true") {
    console.info("[shopify-admin] request", {
      operation: /(?:query|mutation)\s+([A-Za-z_][A-Za-z_0-9]*)/.exec(input.query)?.[1] ?? "anonymous",
      requestVersion: SHOPIFY_ADMIN_API_VERSION,
      actualVersion: response.headers?.get("X-Shopify-API-Version") ?? null,
      requestId: response.headers?.get("X-Request-ID") ?? null,
      status: response.status,
    });
  }
  const payload = (await response.json().catch(() => null)) as
    | { data?: T; errors?: Array<{ message?: string }> }
    | null;

  if (!response.ok) {
    throw new Error(
      payload?.errors?.[0]?.message ?? `Shopify GraphQL query failed (${response.status}).`
    );
  }

  if (payload?.errors?.length) {
    throw new Error(payload.errors[0]?.message ?? "Shopify GraphQL query failed.");
  }

  if (!payload?.data) {
    throw new Error("Shopify GraphQL response missing data.");
  }

  return payload.data;
}

export async function validateShopifyAdminCredentials(input: {
  shopId: string;
  accessToken: string;
}) {
  try {
    await shopifyAdminGraphql<{
      shop: {
        id: string;
        name: string;
      } | null;
    }>({
      shopId: input.shopId,
      accessToken: input.accessToken,
      query: `query ValidateShopifyToken { shop { id name } }`,
    });
    return { valid: true as const, error: null };
  } catch (error) {
    return {
      valid: false as const,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
