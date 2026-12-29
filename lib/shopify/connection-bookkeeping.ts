import { getDb, runDbTransaction } from "@/lib/db";
import { recomputeBusinessDerivedTimezone } from "@/lib/business-timezone";
import { updateBusinessCurrency } from "@/lib/account-store";

/** Optional bookkeeping follows the credential commit and holds only a short
 * connection-row lock (no provider network). An unrelated DB failure cannot
 * roll back the already persisted remote grant or enrich a replacement grant. */
export async function completeShopifyConnectionBookkeeping(input: {
  businessId: string;
  shopDomain: string;
  generation: string;
  currency?: string | null;
}): Promise<void> {
  try {
    await runDbTransaction(async () => {
      const sql = getDb();
      const rows = await sql`
        SELECT id FROM provider_connections
        WHERE business_id = ${input.businessId} AND provider = 'shopify'
          AND provider_account_id = ${input.shopDomain} AND status = 'connected'
          AND connection_generation::text || ':' || status = ${input.generation}
        FOR UPDATE
      `;
      if (!rows[0]) return;
      await recomputeBusinessDerivedTimezone(input.businessId);
      if (input.currency) await updateBusinessCurrency(input.businessId, input.currency);
    });
  } catch {
    console.warn("[shopify] Optional connection bookkeeping failed after credential commit.");
  }
}
