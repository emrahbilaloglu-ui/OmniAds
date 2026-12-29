import { NextRequest, NextResponse } from "next/server";
import { verifyShopifyWebhook } from "@/lib/shopify/webhook-verification";
import { getDb } from "@/lib/db";
import { normalizeShopifyShopDomain } from "@/lib/shopify/shop-domain";
import { withShopifyCredentialTransaction } from "@/lib/shopify/credential-lifecycle";
import { logRuntimeDebug } from "@/lib/runtime-logging";

/**
 * POST /api/webhooks/shopify/shop-redact
 *
 * Shopify mandatory compliance webhook: shop/redact
 * Fired 48 hours after a store uninstalls the app, requesting deletion
 * of all data associated with that store.
 *
 * Deletes the Shopify integration record and any related subscription
 * records from the database.
 */
export async function POST(request: NextRequest) {
  const result = await verifyShopifyWebhook(request);
  if (!result.valid) return result.response;

  const payload = JSON.parse(result.body);
  const shopDomain = normalizeShopifyShopDomain(typeof payload.shop_domain === "string" ? payload.shop_domain : null);
  const shopId: string | undefined = payload.shop_id?.toString();

  logRuntimeDebug("shopify-webhook", "shop_redact_received", {
    shopDomain,
    shopId,
  });

  if (!shopDomain) {
    return NextResponse.json(
      { error: "Missing shop_domain in payload." },
      { status: 400 },
    );
  }

  const deleted = await withShopifyCredentialTransaction(shopDomain, async () => {
    const sql = getDb();
    // Pending grants contain the same live credential pair as a connected
    // installation. Erase only the authenticated redaction shop's exact key,
    // atomically with the existing connection/subscription removal.
    await sql`
      DELETE FROM shopify_install_contexts
      WHERE shop_domain = ${shopDomain}
    `;
    const connections = (await sql`
      DELETE FROM provider_connections
      WHERE provider = 'shopify'
        AND provider_account_id = ${shopDomain}
      RETURNING business_id
    `) as Record<string, unknown>[];
    await sql`
      DELETE FROM shopify_subscriptions
      WHERE shop_id = ${shopDomain}
    `;
    return connections;
  });

  logRuntimeDebug("shopify-webhook", "shop_redact_completed", {
    shopDomain,
    deletedIntegrations: deleted.length,
  });

  return NextResponse.json({ received: true }, { status: 200 });
}
