import { requireIntegrationSecretKey } from "@/lib/integration-secrets";
import { getDb, hasActiveDbTransaction, runPinnedDbTransaction, withPinnedDbClient } from "@/lib/db";
import {
  getIntegration,
  providerConnectionGenerationTokenFromIntegration,
  refreshIntegrationCredentialTokens,
  type IntegrationRow,
} from "@/lib/integrations";
import { exchangeLegacyShopifyOfflineGrant, refreshShopifyOfflineGrant } from "@/lib/shopify/offline-token";

const RENEW_BEFORE_MS = 5 * 60 * 1000;
const LOCK_TIMEOUT_MS = 20_000;
const TRANSACTION_TIMEOUT_MS = 30_000;

function connected(integration: IntegrationRow | null): integration is IntegrationRow & {
  access_token: string;
  provider_account_id: string;
} {
  return Boolean(integration?.status === "connected" && integration.access_token && integration.provider_account_id);
}

function needsRefresh(integration: IntegrationRow): boolean {
  if (integration.token_expires_at == null && !integration.refresh_token && !integration.refresh_token_expires_at) return false;
  const expiresAt = integration.token_expires_at == null ? NaN : new Date(integration.token_expires_at).getTime();
  if (!integration.refresh_token || !Number.isFinite(expiresAt) || !integration.refresh_token_expires_at ||
      !Number.isFinite(new Date(integration.refresh_token_expires_at).getTime())) {
    throw new Error("Shopify offline credential is incomplete. Reauthorization is required.");
  }
  return expiresAt <= Date.now() + RENEW_BEFORE_MS;
}

function scopeSet(scopes: string | null): string {
  return [...new Set((scopes ?? "").split(/[,\s]+/).filter(Boolean))].sort().join(",");
}

/**
 * A rotating Shopify refresh must be serialized before sending it, not merely
 * fenced at writeback. The dedicated transaction commits independently of the
 * caller's report transaction. Renewing never changes connection generation.
 * Legacy tokens remain readable until an explicitly approved migration.
 */
export async function resolveShopifyIntegration(businessId: string): Promise<IntegrationRow | null> {
  const initial = await getIntegration(businessId, "shopify");
  if (!connected(initial)) return null;
  if (!needsRefresh(initial)) return initial;

  return rotateUnderLock(businessId, initial.provider_account_id);
}

/** All token-altering operations acquire one shop-level lock before any
 * connection lock. This also serializes the pending-context handoff against a
 * new authorization exchange. Locks release at commit/rollback. */
export async function withShopifyCredentialTransaction<T>(shopDomain: string, fn: () => Promise<T>): Promise<T> {
  if (hasActiveDbTransaction()) {
    throw new Error("Shopify credential exchange must start outside a caller database transaction.");
  }
  return withPinnedDbClient((client) => runPinnedDbTransaction({
    client,
    timeoutMs: TRANSACTION_TIMEOUT_MS,
    lockTimeoutMs: LOCK_TIMEOUT_MS,
    fn: async () => {
      const sql = getDb();
      // The provider fetch is bounded independently. A stalled process cannot
      // hold this idle transaction indefinitely.
      await sql.query("SET LOCAL idle_in_transaction_session_timeout = 35000");
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`shopify-offline:${shopDomain.toLowerCase()}`}, 0))`;
      return fn();
    },
  }), { timeoutMs: TRANSACTION_TIMEOUT_MS });
}

/** Do not permit issuing a pair for a shop bound to another workspace or an
 * outstanding onboarding context. A second expiring pair can retire the first. */
export async function assertShopifyShopAvailableForIssue(shopDomain: string, allowedBusinessId: string | null) {
  const sql = getDb();
  const conflicts = await sql`
    SELECT id FROM provider_connections
      WHERE provider = 'shopify' AND status = 'connected'
      AND lower(provider_account_id) = lower(${shopDomain})
      AND (${allowedBusinessId}::text IS NULL OR business_id <> ${allowedBusinessId}::text)
    LIMIT 1
  `;
  const pending = await sql`
    SELECT id FROM shopify_install_contexts
    WHERE lower(shop_domain) = lower(${shopDomain}) AND expires_at > now()
    LIMIT 1
  `;
  if (conflicts[0] || pending[0]) {
    throw new Error("A Shopify connection or pending install already exists. Complete it or reconnect from the intended workspace.");
  }
}

/** A stale rollout flag must never mint a legacy token for a shop already
 * using an expiring pair. Check before provider issuance under the shop lock. */
export async function assertShopifyLegacyIssueSafe(shopDomain: string): Promise<void> {
  const sql = getDb();
  const connected = await sql`
    SELECT pc.id FROM provider_connections pc JOIN integration_credentials ic
      ON ic.provider_connection_id = pc.id
    WHERE pc.provider = 'shopify' AND pc.status = 'connected'
      AND lower(pc.provider_account_id) = lower(${shopDomain})
      AND (ic.refresh_token IS NOT NULL OR ic.token_expires_at IS NOT NULL OR ic.refresh_token_expires_at IS NOT NULL)
    LIMIT 1
  `;
  const pending = await sql`
    SELECT id FROM shopify_install_contexts
    WHERE lower(shop_domain) = lower(${shopDomain}) AND expires_at > now()
      AND (refresh_token IS NOT NULL OR token_expires_at IS NOT NULL OR refresh_token_expires_at IS NOT NULL)
    LIMIT 1
  `;
  if (connected[0] || pending[0]) throw new Error("Shopify expiring credentials are already present; refusing legacy issuance.");
}

async function rotateUnderLock(businessId: string, shopDomain: string, migration?: { shopDomain: string; expectedGeneration: string }): Promise<IntegrationRow | null> {
  return withShopifyCredentialTransaction(shopDomain, async () => {
      const sql = getDb();
      // PostgreSQL connection-row lock coordinates all processes with the
      // established reconnect/disconnect and token-refresh writers.
      const rows = await sql`
        SELECT id FROM provider_connections
        WHERE business_id = ${businessId} AND provider = 'shopify'
        FOR UPDATE
      `;
      if (!rows[0]) return null;
      const current = await getIntegration(businessId, "shopify");
      if (!connected(current)) return null;
      if (current.provider_account_id !== shopDomain) throw new Error("Shopify connection changed before rotation.");
      if (migration) {
        if (current.provider_account_id !== migration.shopDomain ||
            providerConnectionGenerationTokenFromIntegration(current) !== migration.expectedGeneration) {
          throw new Error("Shopify migration target or generation changed; no token request was made.");
        }
        // Idempotent completion on an already persisted pair.
        if (current.refresh_token && current.token_expires_at && current.refresh_token_expires_at) return current;
        if (current.refresh_token || current.token_expires_at || current.refresh_token_expires_at) {
          throw new Error("Shopify credential is incomplete; refusing legacy migration.");
        }
      } else if (!needsRefresh(current)) return current;

      // Shopify issues a rotating pair per app/shop. Multiple workspaces using
      // independently persisted tokens need explicit canonicalization first.
      const duplicates = await sql`
        SELECT id FROM provider_connections
        WHERE provider = 'shopify' AND status = 'connected'
          AND lower(provider_account_id) = lower(${current.provider_account_id})
          AND id <> ${current.id}
        LIMIT 1
      `;
      if (duplicates[0]) {
        throw new Error("Shopify shop is connected to multiple workspaces; refusing credential rotation until ownership is reconciled.");
      }
      if (migration) {
        const pending = await sql`
          SELECT id FROM shopify_install_contexts
          WHERE lower(shop_domain) = lower(${current.provider_account_id}) AND expires_at > now()
          LIMIT 1
        `;
        if (pending[0]) throw new Error("Shopify shop has an active onboarding context; refusing legacy migration.");
      }
      const generation = providerConnectionGenerationTokenFromIntegration(current);
      if (!generation || (!migration && !current.refresh_token)) {
        throw new Error("Shopify credential authority is unavailable.");
      }
      if (!migration && Date.parse(current.refresh_token_expires_at ?? "") <= Date.now()) {
        throw new Error("Shopify offline refresh credential expired. Reauthorization is required.");
      }
      requireIntegrationSecretKey();
      const grant = migration
        ? await exchangeLegacyShopifyOfflineGrant({
            shopDomain: current.provider_account_id,
            accessToken: current.access_token,
          })
        : await refreshShopifyOfflineGrant({
            shopDomain: current.provider_account_id,
            refreshToken: current.refresh_token!,
          });
      if (scopeSet(grant.scopes) !== scopeSet(current.scopes)) {
        throw new Error("Shopify refresh returned changed scopes; reauthorization is required.");
      }
      await refreshIntegrationCredentialTokens({
        businessId,
        provider: "shopify",
        accessToken: grant.accessToken,
        rotatedRefreshToken: grant.refreshToken,
        tokenExpiresAt: grant.tokenExpiresAt,
        refreshTokenExpiresAt: grant.refreshTokenExpiresAt,
        expectedConnectionGeneration: generation,
      });
      return {
        ...current,
        access_token: grant.accessToken,
        refresh_token: grant.refreshToken,
        token_expires_at: grant.tokenExpiresAt.toISOString(),
        refresh_token_expires_at: grant.refreshTokenExpiresAt.toISOString(),
      };
  });
}

/**
 * Destructive provider-side exchange; no application path calls this automatically.
 * Only an operator who has separately approved the specific installation may invoke it.
 * Pass the generation recorded in a read-only preflight, not a guessed/default value.
 */
export async function migrateApprovedShopifyInstallation(input: {
  businessId: string;
  shopDomain: string;
  expectedGeneration: string;
}): Promise<{ migrated: boolean; tokenExpiresAt: string | null; refreshTokenExpiresAt: string | null }> {
  if (process.env.SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED !== "true") {
    throw new Error("Shopify expiring offline issuance has not been enabled.");
  }
  if (!input.expectedGeneration.trim()) throw new Error("Shopify migration requires an expected generation.");
  const result = await rotateUnderLock(input.businessId, input.shopDomain, input);
  return {
    migrated: Boolean(result?.refresh_token && result.token_expires_at && result.refresh_token_expires_at),
    tokenExpiresAt: result?.token_expires_at ?? null,
    refreshTokenExpiresAt: result?.refresh_token_expires_at ?? null,
  };
}

/** Re-resolve a page in a long read without changing the intended shop/grant. */
export async function resolveBoundShopifyAccessToken(input: {
  businessId: string;
  shopDomain: string;
  connectionGeneration: string | null | undefined;
  accessToken: string;
}): Promise<string> {
  // Production integration hydration always supplies the generation from the
  // same joined connection/credential row. A missing generation cannot prove
  // the long read still belongs to the same merchant grant.
  if (!input.connectionGeneration) throw new Error("Shopify connection generation is unavailable.");
  const current = await resolveShopifyIntegration(input.businessId);
  if (!connected(current) ||
      current.provider_account_id !== input.shopDomain ||
      providerConnectionGenerationTokenFromIntegration(current) !== input.connectionGeneration) {
    throw new Error("Shopify connection changed during the request.");
  }
  if (current.access_token !== input.accessToken &&
      !(current.refresh_token && current.token_expires_at && current.refresh_token_expires_at)) {
    throw new Error("Shopify credential changed without a verifiable expiring grant.");
  }
  return current.access_token;
}
