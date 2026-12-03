import { getDb, runDbTransaction } from "@/lib/db";

type ShopifyWebhookOwner = { business_id: string; provider_account_id: string };

export async function withShopifyWebhookOwner<T>(
  shopDomain: string | null,
  write: (owner: ShopifyWebhookOwner) => Promise<T>,
  options: { expectedBusinessId?: string; allowPassiveRestoreWindow?: boolean } = {},
): Promise<{ owner: ShopifyWebhookOwner; value: T } | null> {
  if (!shopDomain) return null;
  return runDbTransaction(async () => {
    const sql = getDb();
    const [owner] = await sql`
      SELECT c.business_id, c.provider_account_id
      FROM provider_connections c
      JOIN businesses b ON b.id::text = c.business_id
      WHERE c.provider = 'shopify'
        AND c.status = 'connected'
        AND c.provider_account_id = ${shopDomain}
        AND (${options.expectedBusinessId ?? null}::text IS NULL OR c.business_id = ${options.expectedBusinessId ?? null})
        AND (
          ${options.allowPassiveRestoreWindow === true}::boolean OR NOT EXISTS (
            SELECT 1 FROM business_deletion_jobs j
            WHERE j.business_ref_id = b.id AND j.hidden_at IS NOT NULL
          )
        )
      LIMIT 1
      FOR KEY SHARE OF b
    ` as ShopifyWebhookOwner[];
    if (!owner) return null;

    if (options.allowPassiveRestoreWindow) {
      const [job] = await sql`
        SELECT hidden_at IS NOT NULL AS hidden
        FROM business_deletion_jobs
        WHERE business_ref_id = ${owner.business_id}::uuid
        FOR SHARE
      ` as Array<{ hidden: boolean }>;
      if (job?.hidden) {
        // Use the same pristine state as restore. Check the DB clock after
        // locking the job so the archive/erasure claim cannot pass this event.
        const [window] = await sql`
          SELECT EXISTS (
            SELECT 1 FROM business_deletion_jobs j
            WHERE j.business_ref_id = ${owner.business_id}::uuid
              AND j.restore_until_at > clock_timestamp()
              AND j.status = 'queued' AND j.attempts = 0 AND j.archive_attempts = 0
              AND j.started_at IS NULL AND j.erasure_started_at IS NULL AND j.archive_state IS NULL
          ) AS open
        ` as Array<{ open: boolean }>;
        if (window?.open !== true) return null;
      }
    }

    // Hold the root until this database-only operation commits. A completed
    // purge cannot be followed by a write based on a stale shop binding.
    return { owner, value: await write(owner) };
  });
}
