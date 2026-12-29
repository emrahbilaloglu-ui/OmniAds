import { getDb } from "@/lib/db";
import { migrateApprovedShopifyInstallation } from "@/lib/shopify/credential-lifecycle";

const args = process.argv.slice(2);
const value = (key: string) => args.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);
const businessId = value("--business-id");
const shop = value("--shop");
const expectedGeneration = value("--expected-generation");
const apply = args.includes("--apply");
const confirmation = value("--confirm-invalidation");
// No bulk path. A no-argument invocation performs no operation.
if (!businessId || !shop || args.some((arg) => !arg.startsWith("--business-id=") &&
    !arg.startsWith("--shop=") && !arg.startsWith("--expected-generation=") &&
    !arg.startsWith("--confirm-invalidation=") && arg !== "--apply")) {
  console.error("Specify one --business-id=<id> and --shop=<domain>. Default is read-only preflight.");
  process.exit(2);
}

async function main() {
  if (!apply) {
    const sql = getDb();
    const records = await sql`
      SELECT pc.status, pc.connection_generation::text AS generation,
             (ic.access_token IS NOT NULL) AS has_access,
             (ic.refresh_token IS NOT NULL) AS has_refresh,
             ic.token_expires_at, ic.refresh_token_expires_at,
             (SELECT count(*)::int FROM provider_connections peer
              WHERE peer.provider = 'shopify' AND peer.status = 'connected'
                AND lower(peer.provider_account_id) = lower(pc.provider_account_id)) AS connections,
             (SELECT count(*)::int FROM shopify_install_contexts pending
              WHERE lower(pending.shop_domain) = lower(pc.provider_account_id)
                AND pending.expires_at > now()) AS pending_installs
      FROM provider_connections pc
      JOIN integration_credentials ic ON ic.provider_connection_id = pc.id
      WHERE pc.business_id = ${businessId} AND pc.provider = 'shopify'
        AND pc.provider_account_id = ${shop}
    `;
    console.log(JSON.stringify({ preflight: true, records }));
    return;
  }
  if (!expectedGeneration || confirmation !== shop) {
    throw new Error("Apply requires the exact preflight generation and --confirm-invalidation=<same shop>. The old token is permanently invalidated.");
  }
  const result = await migrateApprovedShopifyInstallation({
    businessId: businessId!,
    shopDomain: shop!,
    expectedGeneration,
  });
  console.log(JSON.stringify(result)); // Only booleans and timestamps; never credential material.
  if (!result.migrated) process.exitCode = 1;
}

main().catch(() => {
  // The outcome can be uncertain if Shopify accepted an exchange before a lost
  // response. Do not print provider bodies, stack traces or credential values.
  console.error("Shopify installation migration did not complete. Verify the same target and recover the identical request only as documented.");
  process.exitCode = 1;
}).finally(() => process.exit(process.exitCode ?? 0));
