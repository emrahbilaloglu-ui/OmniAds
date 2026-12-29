import { getDb, hasActiveDbTransaction, runDbTransaction } from "@/lib/db";
import {
  decryptIntegrationSecret,
  encryptIntegrationSecret,
  isEncryptedIntegrationSecret,
} from "@/lib/integration-secrets";
import { resolveBusinessReferenceIds } from "@/lib/provider-account-reference-store";
import { recomputeBusinessDerivedTimezone } from "@/lib/business-timezone";

/**
 * A write computed under one connection generation, refused because the
 * connection has moved on.
 *
 * Its own class so callers can tell "the user reconnected while I was working"
 * from a provider error or a database failure. Recoverable: the caller re-reads
 * and retries under the new generation, or reports a reconnect to the user.
 */
export class ProviderConnectionGenerationConflictError extends Error {
  readonly businessId: string;
  readonly provider: string;
  readonly expected: string | null;
  readonly observed: string | null;
  constructor(input: {
    businessId: string;
    provider: string;
    expected: string | null;
    observed: string | null;
  }) {
    super(
      `Provider connection generation changed for ${input.provider}: expected ${
        input.expected ?? "none"
      }, observed ${input.observed ?? "none"}.`,
    );
    this.name = "ProviderConnectionGenerationConflictError";
    this.businessId = input.businessId;
    this.provider = input.provider;
    this.expected = input.expected;
    this.observed = input.observed;
  }
}

export type IntegrationProviderType =
  | "shopify"
  | "meta"
  | "google"
  | "search_console"
  | "tiktok"
  | "pinterest"
  | "snapchat"
  | "ga4"
  | "klaviyo";

/**
 * The provider whose connection generation authorises a Search Console
 * selection.
 *
 * Named once, here, because it is a fact about the product rather than a choice
 * each writer makes: the accessible-site listing that validates a selection and
 * every later Search Console sync run on the GOOGLE credential
 * (`resolveSearchConsoleContext` reads `getIntegration(businessId, "google")`
 * and uses its access token), while the selection itself is stored on the
 * `search_console` connection.
 */
export const SEARCH_CONSOLE_AUTHORITY_PROVIDER = "google" as const;

/**
 * A write refused because it would persist a provider selection without naming
 * the connection whose authority the selection derives from.
 *
 * Its own class, and thrown BEFORE any database work, so it can never be
 * mistaken for a race (`ProviderConnectionGenerationConflictError`) or a
 * provider failure. This one is not recoverable by retrying: the caller is
 * simply wrong, and the fix is to route the write through
 * `writeSearchConsoleSiteSelection` in `lib/search-console-selection-writer.ts`.
 */
export class DerivedAuthorityRequiredError extends Error {
  readonly businessId: string;
  readonly provider: IntegrationProviderType;
  readonly requiredAuthorityProvider: IntegrationProviderType;
  /** The selection the refused write was trying to persist. */
  readonly selection: string;
  constructor(input: {
    businessId: string;
    provider: IntegrationProviderType;
    requiredAuthorityProvider: IntegrationProviderType;
    selection: string;
    channel: string;
  }) {
    super(
      `Refusing to persist a ${input.provider} selection (${input.selection}, via ${input.channel}) ` +
        `without the ${input.requiredAuthorityProvider} connection generation it derives its authority from. ` +
        `Use writeSearchConsoleSiteSelection() in lib/search-console-selection-writer.ts.`,
    );
    this.name = "DerivedAuthorityRequiredError";
    this.businessId = input.businessId;
    this.provider = input.provider;
    this.requiredAuthorityProvider = input.requiredAuthorityProvider;
    this.selection = input.selection;
  }
}

/**
 * A SECOND connection whose generation must also be unchanged, for writes whose
 * authority is derived from a different provider than the one they write.
 *
 * Checked inside the write transaction, under the same row lock, so it is a real
 * compare-and-set rather than a check-then-act a reconnect can land between.
 */
export interface ProviderDerivedAuthority {
  provider: IntegrationProviderType;
  connectionGeneration: string;
}

/**
 * The derived authority a Search Console selection must carry: the `google`
 * connection specifically, never some other provider's generation.
 */
export interface SearchConsoleDerivedAuthority extends ProviderDerivedAuthority {
  provider: typeof SEARCH_CONSOLE_AUTHORITY_PROVIDER;
}

export interface IntegrationRow {
  id: string;
  business_id: string;
  provider: IntegrationProviderType;
  status: string;
  provider_account_id: string | null;
  provider_account_name: string | null;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: string | null;
  refresh_token_expires_at?: string | null;
  scopes: string | null;
  error_message: string | null;
  metadata: Record<string, unknown>;
  connected_at: string | null;
  disconnected_at: string | null;
  /**
   * Monotonic, nonsecret generation of this provider connection.
   *
   * A reconnect used to be invisible: `connected_at` is COALESCEd to the
   * ORIGINAL value, so disconnecting and reconnecting — even as a different
   * user — produced a connection that looked byte-identical to the previous
   * one. Anything binding evidence to "the connection it was captured under"
   * therefore kept validating across a reconnect. This increments on every
   * reconnect and every credential replacement, so a snapshot taken under the
   * old credential can be recognised as such without ever comparing secrets.
   *
   * Optional in the type because the column is additive and rows read from a
   * catalog that predates it have no value; the hydrator always populates it,
   * and every consumer reads it as `?? 1`, which is the correct meaning of "this
   * connection has never been re-established".
   */
  connection_generation?: number;
  created_at: string;
  updated_at: string;
}

export const INTEGRATION_REQUIRED_TABLES = [
  "provider_connections",
  "integration_credentials",
] as const;

export type IntegrationMetadataRow = Omit<IntegrationRow, "access_token" | "refresh_token"> & {
  access_token: null;
  refresh_token: null;
  has_refresh_token?: boolean;
};

function hydrateIntegrationRow(row: IntegrationRow): IntegrationRow {
  return {
    ...row,
    access_token: decryptIntegrationSecret(row.access_token),
    refresh_token: decryptIntegrationSecret(row.refresh_token),
  };
}

function hydrateIntegrationMetadataRow(
  row: Omit<IntegrationRow, "access_token" | "refresh_token"> & {
    has_refresh_token?: boolean;
  },
): IntegrationMetadataRow {
  return {
    ...row,
    access_token: null,
    refresh_token: null,
    has_refresh_token: row.has_refresh_token ?? false,
  };
}

interface NormalizedIntegrationConnectionRow {
  id: string;
  business_id: string;
  provider: IntegrationProviderType;
  status: string;
  provider_account_ref_id: string | null;
  provider_account_id: string | null;
  provider_account_name: string | null;
  connected_at: string | null;
  disconnected_at: string | null;
  connection_generation: number | string | null;
  created_at: string;
  updated_at: string;
}

interface NormalizedIntegrationCredentialRow {
  provider_connection_id: string;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: string | null;
  refresh_token_expires_at?: string | null;
  scopes: string | null;
  error_message: string | null;
  metadata: Record<string, unknown> | null;
}

function hydrateIntegrationRowFromNormalized(input: {
  connection: NormalizedIntegrationConnectionRow;
  credentials: NormalizedIntegrationCredentialRow | null;
}): IntegrationRow {
  return hydrateIntegrationRow({
    id: input.connection.id,
    business_id: input.connection.business_id,
    provider: input.connection.provider,
    status: input.connection.status,
    provider_account_id: input.connection.provider_account_id,
    provider_account_name: input.connection.provider_account_name,
    access_token: input.credentials?.access_token ?? null,
    refresh_token: input.credentials?.refresh_token ?? null,
    token_expires_at: input.credentials?.token_expires_at ?? null,
    refresh_token_expires_at: input.credentials?.refresh_token_expires_at ?? null,
    scopes: input.credentials?.scopes ?? null,
    error_message: input.credentials?.error_message ?? null,
    metadata: input.credentials?.metadata ?? {},
    connected_at: input.connection.connected_at,
    disconnected_at: input.connection.disconnected_at,
    connection_generation: Number(input.connection.connection_generation ?? 1),
    created_at: input.connection.created_at,
    updated_at: input.connection.updated_at,
  });
}

async function readIntegrationRowsByBusiness(
  businessId: string,
  provider?: IntegrationProviderType,
): Promise<IntegrationRow[]> {
  const sql = getDb();
  const normalizedRows = provider
    ? ((await sql`
        SELECT
          pc.id,
          pc.business_id,
          pc.provider,
          pc.status,
          pc.provider_account_id,
          pc.provider_account_name,
          pc.connected_at,
          pc.disconnected_at,
          pc.connection_generation,
          pc.created_at,
          pc.updated_at,
          ic.access_token,
          ic.refresh_token,
          ic.token_expires_at,
          ic.refresh_token_expires_at,
          ic.scopes,
          ic.error_message,
          COALESCE(ic.metadata, '{}'::jsonb) AS metadata
        FROM provider_connections pc
        LEFT JOIN integration_credentials ic
          ON ic.provider_connection_id = pc.id
        WHERE pc.business_id = ${businessId}
          AND pc.provider = ${provider}
        ORDER BY pc.provider
      `) as Array<NormalizedIntegrationConnectionRow & NormalizedIntegrationCredentialRow>)
    : ((await sql`
        SELECT
          pc.id,
          pc.business_id,
          pc.provider,
          pc.status,
          pc.provider_account_id,
          pc.provider_account_name,
          pc.connected_at,
          pc.disconnected_at,
          pc.connection_generation,
          pc.created_at,
          pc.updated_at,
          ic.access_token,
          ic.refresh_token,
          ic.token_expires_at,
          ic.refresh_token_expires_at,
          ic.scopes,
          ic.error_message,
          COALESCE(ic.metadata, '{}'::jsonb) AS metadata
        FROM provider_connections pc
        LEFT JOIN integration_credentials ic
          ON ic.provider_connection_id = pc.id
        WHERE pc.business_id = ${businessId}
        ORDER BY pc.provider
      `) as Array<NormalizedIntegrationConnectionRow & NormalizedIntegrationCredentialRow>);

  return normalizedRows.map((row) =>
    hydrateIntegrationRowFromNormalized({
      connection: row,
      credentials: {
        provider_connection_id: row.id,
        access_token: row.access_token,
        refresh_token: row.refresh_token,
        token_expires_at: row.token_expires_at,
        refresh_token_expires_at: row.refresh_token_expires_at,
        scopes: row.scopes,
        error_message: row.error_message,
        metadata: row.metadata,
      },
    }),
  );
}

async function readIntegrationByBusiness(
  businessId: string,
  provider: IntegrationProviderType,
): Promise<IntegrationRow | null> {
  const rows = await readIntegrationRowsByBusiness(businessId, provider);
  return rows[0] ?? null;
}

// ── Queries ────────────────────────────────────────────────────────

/**
 * The connection-generation token for an integration record ALREADY IN HAND.
 *
 * ── ROUND 23, ITEM 1 ────────────────────────────────────────────────────────
 * `readProviderConnectionGenerationToken` issues its own query, so a caller
 * that reads the access token and then reads the generation has two reads with
 * a window between them -- a reconnect landing in that window produces a token
 * from generation A labelled generation B, which is the exact confusion the
 * token exists to prevent.
 *
 * `readIntegrationRowsByBusiness` already selects `pc.connection_generation`
 * and `pc.status` in the SAME statement as the credential, so the record the
 * caller is holding can answer the question with no second read and no window.
 * The format is identical to `readProviderConnectionGeneration`'s, and
 * `provider-account-snapshots.test.ts` pins the two against each other.
 */
export function providerConnectionGenerationTokenFromIntegration(
  integration: Pick<IntegrationRow, "connection_generation" | "status"> | null,
): string | null {
  if (!integration) return null;
  const generation = integration.connection_generation;
  if (generation == null || String(generation).trim().length === 0) return null;
  return `${generation}:${integration.status}`;
}

/** Get all integrations for a business */
export async function getIntegrationsByBusiness(
  businessId: string,
): Promise<IntegrationRow[]> {
  return readIntegrationRowsByBusiness(businessId);
}

/** Get a specific integration by business + provider */
export async function getIntegration(
  businessId: string,
  provider: IntegrationProviderType,
): Promise<IntegrationRow | null> {
  return readIntegrationByBusiness(businessId, provider);
}

export async function getIntegrationsMetadataByBusiness(
  businessId: string,
): Promise<IntegrationMetadataRow[]> {
  return (await readIntegrationRowsByBusiness(businessId)).map((row) =>
    hydrateIntegrationMetadataRow({
      id: row.id,
      business_id: row.business_id,
      provider: row.provider,
      status: row.status,
      provider_account_id: row.provider_account_id,
      provider_account_name: row.provider_account_name,
      has_refresh_token: Boolean(row.refresh_token),
      token_expires_at: row.token_expires_at,
      scopes: row.scopes,
      error_message: row.error_message,
      metadata: row.metadata,
      connected_at: row.connected_at,
      disconnected_at: row.disconnected_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }),
  );
}

export async function getIntegrationMetadata(
  businessId: string,
  provider: IntegrationProviderType,
): Promise<IntegrationMetadataRow | null> {
  const row = await readIntegrationByBusiness(businessId, provider);
  if (!row) return null;
  return hydrateIntegrationMetadataRow({
    id: row.id,
    business_id: row.business_id,
    provider: row.provider,
    status: row.status,
    provider_account_id: row.provider_account_id,
    provider_account_name: row.provider_account_name,
    has_refresh_token: Boolean(row.refresh_token),
    token_expires_at: row.token_expires_at,
    scopes: row.scopes,
    error_message: row.error_message,
    metadata: row.metadata,
    connected_at: row.connected_at,
    disconnected_at: row.disconnected_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

interface UpsertIntegrationCommonParams {
  businessId: string;
  status: string;
  providerAccountName?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: Date;
  refreshTokenExpiresAt?: Date;
  /** The caller owns an enclosing transaction and will run optional derived
   * timezone bookkeeping only after its credential commit. */
  deferDerivedTimezoneRecompute?: boolean;
  scopes?: string;
  errorMessage?: string;
  metadata?: Record<string, unknown>;
  /**
   * The `connection_generation:status` token the caller read its inputs under,
   * from `readProviderConnectionGenerationToken`.
   *
   * Supplied by anything that computed its write from a previous read — a token
   * refresh in particular, which reads a refresh token, calls Google, and then
   * writes back. Without the CAS, an OAuth reconnect that lands during that call
   * is overwritten by the older refresh's result.
   */
  expectedConnectionGeneration?: string | null;
  /**
   * Positive declaration that this write is a credential refresh for the SAME
   * provider principal.
   *
   * Only a caller that just refreshed an existing token can know this. It exists
   * because absence of an account id is not evidence of sameness, and treating
   * it as such preserved one principal's refresh token and metadata under
   * another's grant.
   */
  samePrincipal?: boolean;
}

/**
 * What `upsertIntegration` accepts, as three mutually exclusive shapes rather
 * than one shape with an optional safety parameter.
 *
 * `expectedDerivedAuthority` used to be optional for every provider, which made
 * binding a Search Console selection to the Google connection a courtesy the
 * next writer could simply forget — and forgetting it silently restored the
 * unbounded behaviour. Optional safety is not safety, so the shape that can
 * express a Search Console selection is the shape that REQUIRES the binding, and
 * there is no shape that expresses one without it.
 *
 * The discriminant is not the provider alone but "does this write name a Search
 * Console property". That is what makes the rule enforceable without also
 * breaking the connect-time writers, which legitimately create the
 * `search_console` connection while naming no site at all
 * (`app/api/oauth/search_console/callback` and `app/api/oauth/google/callback`),
 * and without breaking `resolveGoogleAccessTokenWithGeneration`, which passes a
 * non-literal provider and names no account.
 */
export type UpsertIntegrationParams =
  /**
   * A Search Console SELECTION: it names the property every later sync will read.
   * The Google generation the selection was validated under is mandatory and
   * non-nullable. An unbound selection writer does not type-check.
   */
  | (UpsertIntegrationCommonParams & {
      provider: "search_console";
      providerAccountId: string;
      expectedDerivedAuthority: SearchConsoleDerivedAuthority;
    })
  /**
   * Any other provider. Its selection is stored on the same connection that
   * holds the credential it was validated with, so its own
   * `expectedConnectionGeneration` already sees a principal change and nothing
   * further is required of it.
   */
  | (UpsertIntegrationCommonParams & {
      provider: Exclude<IntegrationProviderType, "search_console">;
      providerAccountId?: string;
      expectedDerivedAuthority?: ProviderDerivedAuthority | null;
    })
  /**
   * Any provider, naming NO account: a connect-time write, a status change, or a
   * token refresh. It cannot express a Search Console selection through
   * `providerAccountId`, so there is nothing for a derived authority to bind.
   *
   * It can still smuggle one through `metadata.siteUrl`, which
   * `resolveSearchConsoleContext` reads in preference to `provider_account_id` —
   * a channel no type can police because metadata is `Record<string, unknown>`.
   * That is exactly what the runtime refusal below is for, and why the type
   * alone is not the whole guard.
   */
  | (UpsertIntegrationCommonParams & {
      provider: IntegrationProviderType;
      providerAccountId?: undefined;
      expectedDerivedAuthority?: ProviderDerivedAuthority | null;
    });

/**
 * The Search Console property this write would make current, through either
 * channel `resolveSearchConsoleContext` reads it back from — `metadata.siteUrl`
 * first, then `provider_account_id`. Returns `null` when the write names no
 * property, which is what a connect-time write looks like.
 */
function readPersistedSearchConsoleSelection(
  params: UpsertIntegrationParams,
): { site: string; channel: string } | null {
  if (params.provider !== "search_console") return null;
  const metadataSite = params.metadata?.siteUrl;
  if (typeof metadataSite === "string" && metadataSite.trim()) {
    return { site: metadataSite.trim(), channel: "metadata.siteUrl" };
  }
  const account =
    typeof params.providerAccountId === "string" ? params.providerAccountId.trim() : "";
  if (account) return { site: account, channel: "providerAccountId" };
  return null;
}

/**
 * The runtime half of the guard.
 *
 * The type stops a writer that is compiled against this signature; this stops
 * one that casts, one that reaches `upsertIntegration` through a `Record`-typed
 * indirection, and one that hides the property in `metadata` where no type can
 * see it. Production paths hit this check, not the type.
 */
function assertDerivedAuthorityPresent(params: UpsertIntegrationParams): void {
  const selection = readPersistedSearchConsoleSelection(params);
  if (!selection) return;
  const derived = params.expectedDerivedAuthority;
  if (
    !derived ||
    derived.provider !== SEARCH_CONSOLE_AUTHORITY_PROVIDER ||
    typeof derived.connectionGeneration !== "string" ||
    derived.connectionGeneration.trim() === ""
  ) {
    throw new DerivedAuthorityRequiredError({
      businessId: params.businessId,
      provider: params.provider,
      requiredAuthorityProvider: SEARCH_CONSOLE_AUTHORITY_PROVIDER,
      selection: selection.site,
      channel: selection.channel,
    });
  }
}

/** Upsert an integration record after successful OAuth */
export async function upsertIntegration(
  params: UpsertIntegrationParams,
): Promise<IntegrationRow> {
  // Before any database work: a write that cannot name its authority must not
  // reach a transaction, let alone a row lock.
  assertDerivedAuthorityPresent(params);

  if (params.provider === "shopify" && params.accessToken &&
      (Boolean(params.refreshToken) !== Boolean(params.tokenExpiresAt) ||
       Boolean(params.refreshToken) !== Boolean(params.refreshTokenExpiresAt))) {
    throw new Error("Refusing to persist an incomplete Shopify expiring offline credential.");
  }

  const now = new Date().toISOString();
  const metadataJson = JSON.stringify(params.metadata ?? {});
  const accessToken = encryptIntegrationSecret(params.accessToken ?? null);
  const suppliedRefreshToken = encryptIntegrationSecret(params.refreshToken ?? null);
  // A supplied credential is a replacement, and a replacement is a new
  // generation whether or not the bytes changed — an OAuth re-grant frequently
  // returns the same token.
  const replacesCredential = params.accessToken != null || params.refreshToken != null;

  // ONE transaction for identity, connection and credential.
  //
  // These were three separate statements, so a reader between the second and
  // third saw the NEW provider account with the OLD token — account B under
  // credential A — and a credential write that failed left the connection
  // already pointing at the new account with no way back. Committing them
  // together makes a mixed generation unobservable and makes a failed credential
  // write roll the connection change back with it.
  const integration = await runDbTransaction(async () => {
  const sql = getDb();

  // The row this write is REPLACING, locked so nothing changes underneath the
  // decisions below. Everything about principal identity, generation and which
  // stale state to clear depends on knowing the previous row exactly.
  const currentRows = (await sql`
    SELECT connection.id,
           connection.status,
           connection.provider_account_id,
           connection.connection_generation::text AS connection_generation,
           credential.refresh_token,
           credential.scopes
    FROM provider_connections connection
    LEFT JOIN integration_credentials credential
      ON credential.provider_connection_id = connection.id
    WHERE connection.business_id = ${params.businessId}
      AND connection.provider = ${params.provider}
    FOR UPDATE OF connection
  `) as Array<{
    id: string;
    status: string;
    provider_account_id: string | null;
    connection_generation: string;
    refresh_token: string | null;
    scopes: string | null;
  }>;
  const current = currentRows[0] ?? null;
  if (params.provider === "shopify" && params.accessToken && current?.refresh_token &&
      !params.refreshToken) {
    throw new Error("Refusing to downgrade an expiring Shopify connection to a legacy credential.");
  }

  // Generation CAS. The caller read its inputs under a specific generation; if
  // the connection has moved since, this write is describing a credential that
  // is no longer current and must not land.
  if (params.expectedConnectionGeneration != null) {
    const observed = current
      ? `${current.connection_generation}:${current.status}`
      : null;
    if (observed !== params.expectedConnectionGeneration) {
      throw new ProviderConnectionGenerationConflictError({
        businessId: params.businessId,
        provider: params.provider,
        expected: params.expectedConnectionGeneration,
        observed,
      });
    }
  }

  // The DERIVED authority CAS, in the same transaction and under the same lock.
  //
  // A separate pre-write read of the Google connection is a check-then-act: the
  // reconnect commits between the check and this write and the selection lands
  // anyway, storing a property only the previous principal can see.
  if (params.expectedDerivedAuthority) {
    const derivedRows = (await sql`
      SELECT connection.status,
             connection.connection_generation::text AS connection_generation
      FROM provider_connections connection
      WHERE connection.business_id = ${params.businessId}
        AND connection.provider = ${params.expectedDerivedAuthority.provider}
      FOR UPDATE OF connection
    `) as Array<{ status: string; connection_generation: string }>;
    const derived = derivedRows[0] ?? null;
    const observedDerived = derived
      ? `${derived.connection_generation}:${derived.status}`
      : null;
    if (observedDerived !== params.expectedDerivedAuthority.connectionGeneration) {
      throw new ProviderConnectionGenerationConflictError({
        businessId: params.businessId,
        provider: params.expectedDerivedAuthority.provider,
        expected: params.expectedDerivedAuthority.connectionGeneration,
        observed: observedDerived,
      });
    }
  }

  // Whose account is this, before and after.
  //
  // `COALESCE(EXCLUDED.refresh_token, existing.refresh_token)` combined
  // principal B's freshly-granted access token with principal A's refresh token
  // whenever the provider declined to return a new one — which Google does
  // routinely on re-consent. The connection then held two halves of two
  // different grants, and the next silent refresh minted an access token for A
  // while everything downstream believed it was talking to B.
  //
  // A refresh token is preserved ONLY when the provider principal is provably
  // unchanged: either the caller named the same account, or it named none at
  // all (a pure token refresh for this same connection). Otherwise it is
  // cleared, and the connection must be re-granted to obtain a new one.
  // Sameness must be PROVEN, not assumed from absence.
  //
  // `providerAccountId == null` was treated as "same principal", and the GSC and
  // GA4 callbacks legitimately supply no account id at all — so a reconnect as a
  // different Google user preserved the previous principal's refresh token,
  // property and site metadata under the new grant. Absence proves nothing; the
  // only positive evidence of sameness is an account id that MATCHES, or a
  // caller that explicitly declares this a same-principal credential refresh.
  const principalUnchanged =
    params.samePrincipal === true ||
    (params.providerAccountId != null &&
      current?.provider_account_id != null &&
      params.providerAccountId === current.provider_account_id) ||
    // Nothing to preserve: a connection with no recorded principal and no
    // credential cannot be leaking one.
    (current == null);
  const refreshToken =
    suppliedRefreshToken ?? (principalUnchanged ? (current?.refresh_token ?? null) : null);
  const clearedForeignRefreshToken =
    suppliedRefreshToken == null && !principalUnchanged && current?.refresh_token != null;
  // Metadata is provider-principal evidence too — a GA4 property id, a Search
  // Console site URL. Merging it across an unproven principal change carries
  // principal A's property into principal B's connection, and every consumer
  // reads it as B's.
  const mergeMetadata = principalUnchanged;

  // Every authority or identity change is a new generation, not just a
  // credential replacement: changing which provider account a connection points
  // at, or which scopes it holds, changes what it is allowed to do.
  const authorityChanged =
    replacesCredential ||
    clearedForeignRefreshToken ||
    (current != null && params.status !== current.status) ||
    (params.providerAccountId != null &&
      params.providerAccountId !== current?.provider_account_id) ||
    (params.scopes != null && params.scopes !== current?.scopes);

  // A reconnect CLEARS stale failure state. `COALESCE(EXCLUDED.error_message,
  // existing)` meant a connection that had failed kept reporting the old error
  // after a successful reconnect, and `disconnected_at` was never cleared, so
  // the row read as connected-and-also-disconnected.
  const isReconnect = params.status === "connected" && authorityChanged;

  let providerAccountRefId: string | null = null;
  if (params.providerAccountId) {
    const providerAccounts = (await sql`
      INSERT INTO provider_accounts (
        provider,
        external_account_id,
        account_name,
        metadata,
        created_at,
        updated_at
      ) VALUES (
        ${params.provider},
        ${params.providerAccountId},
        ${params.providerAccountName ?? null},
        ${metadataJson}::jsonb,
        ${now},
        ${now}
      )
      ON CONFLICT (provider, external_account_id) DO UPDATE SET
        account_name = COALESCE(EXCLUDED.account_name, provider_accounts.account_name),
        metadata = CASE
          WHEN EXCLUDED.metadata = '{}'::jsonb THEN provider_accounts.metadata
          ELSE provider_accounts.metadata || EXCLUDED.metadata
        END,
        updated_at = EXCLUDED.updated_at
      RETURNING id
    `) as Array<{ id: string }>;
    providerAccountRefId = providerAccounts[0]?.id ?? null;
  }

  const businessRefIds = await resolveBusinessReferenceIds([params.businessId]);
  const connections = (await sql`
    INSERT INTO provider_connections (
      business_id,
      business_ref_id,
      provider,
      status,
      provider_account_ref_id,
      provider_account_id,
      provider_account_name,
      connected_at,
      disconnected_at,
      created_at,
      updated_at
    ) VALUES (
      ${params.businessId},
      ${businessRefIds.get(params.businessId) ?? null},
      ${params.provider},
      ${params.status},
      ${providerAccountRefId},
      ${params.providerAccountId ?? null},
      ${params.providerAccountName ?? null},
      ${params.status === "connected" ? now : null},
      ${params.status === "disconnected" ? now : null},
      ${now},
      ${now}
    )
    ON CONFLICT (business_id, provider) DO UPDATE SET
      business_ref_id = COALESCE(provider_connections.business_ref_id, EXCLUDED.business_ref_id),
      status = EXCLUDED.status,
      provider_account_ref_id = COALESCE(EXCLUDED.provider_account_ref_id, provider_connections.provider_account_ref_id),
      -- The recorded principal is CLEARED when a credential arrives that does
      -- not prove it belongs to the same principal, for the same reason the
      -- refresh token is.
      --
      -- COALESCE kept the previous account id whenever a caller named none, and
      -- the Search Console and GA4 callbacks legitimately name none. So a
      -- reconnect as a different Google user replaced the metadata, clearing
      -- metadata.siteUrl, and left the OLD principal's site sitting in
      -- provider_account_id, which resolveSearchConsoleContext falls back to.
      -- Every later sync then ran against the previous principal's property
      -- under the new principal's token.
      --
      -- Only credential-replacing writes clear it: a metadata-only or
      -- status-only write is not evidence about identity either way, and a
      -- genuine same-principal token refresh declares samePrincipal.
      provider_account_id = CASE
        WHEN ${replacesCredential} AND NOT ${principalUnchanged}
          THEN EXCLUDED.provider_account_id
        ELSE COALESCE(EXCLUDED.provider_account_id, provider_connections.provider_account_id)
      END,
      provider_account_name = CASE
        WHEN ${replacesCredential} AND NOT ${principalUnchanged}
          THEN EXCLUDED.provider_account_name
        ELSE COALESCE(EXCLUDED.provider_account_name, provider_connections.provider_account_name)
      END,
      connected_at = COALESCE(provider_connections.connected_at, EXCLUDED.connected_at),
      disconnected_at = CASE
        WHEN EXCLUDED.status = 'disconnected'
          THEN COALESCE(EXCLUDED.disconnected_at, provider_connections.disconnected_at, now())
        -- A reconnect clears it. Leaving it set made the row read as connected
        -- and disconnected at the same time, and every consumer picked one.
        WHEN ${isReconnect} THEN NULL
        ELSE provider_connections.disconnected_at
      END,
      -- A reconnect, a credential replacement, an account change or a scope
      -- change is a NEW generation. Without this the row is byte-identical to
      -- the previous connection — connected_at is COALESCEd to the original —
      -- so evidence bound to "the connection it was captured under" kept
      -- validating across a disconnect, a reconnect by a different user, and a
      -- rotation.
      connection_generation = provider_connections.connection_generation +
        CASE WHEN ${authorityChanged} THEN 1 ELSE 0 END,
      updated_at = EXCLUDED.updated_at
    RETURNING *
  `) as NormalizedIntegrationConnectionRow[];
  const connection = connections[0];
  if (!connection) {
    throw new Error("Failed to upsert provider connection.");
  }

  const credentials = (await sql`
    INSERT INTO integration_credentials (
      provider_connection_id,
      access_token,
      refresh_token,
      token_expires_at,
      scopes,
      error_message,
      metadata,
      created_at,
      updated_at,
      refresh_token_expires_at
    ) VALUES (
      ${connection.id},
      ${accessToken},
      ${refreshToken},
      ${params.tokenExpiresAt?.toISOString() ?? null},
      ${params.scopes ?? null},
      ${params.errorMessage ?? null},
      ${metadataJson}::jsonb,
      ${now},
      ${now},
      ${params.refreshTokenExpiresAt?.toISOString() ?? null}
    )
    ON CONFLICT (provider_connection_id) DO UPDATE SET
      access_token = COALESCE(EXCLUDED.access_token, integration_credentials.access_token),
      -- Written EXPLICITLY, never COALESCEd against whatever was there. The
      -- value was already decided above from the previous row and the principal
      -- identity, so a cleared foreign refresh token stays cleared.
      refresh_token = EXCLUDED.refresh_token,
      refresh_token_expires_at = CASE
        WHEN EXCLUDED.refresh_token IS NULL THEN NULL
        WHEN ${params.refreshToken != null} THEN EXCLUDED.refresh_token_expires_at
        ELSE integration_credentials.refresh_token_expires_at
      END,
      -- A new access token brings its own expiry. COALESCE kept the OLD expiry
      -- when a provider returned a token without one, so a fresh token looked
      -- expired (or an expired one looked fresh) depending on which way the
      -- previous value pointed.
      token_expires_at = CASE
        WHEN ${params.accessToken != null} THEN EXCLUDED.token_expires_at
        ELSE COALESCE(EXCLUDED.token_expires_at, integration_credentials.token_expires_at)
      END,
      scopes = COALESCE(EXCLUDED.scopes, integration_credentials.scopes),
      error_message = CASE
        -- A successful reconnect clears the failure that preceded it.
        WHEN ${isReconnect} THEN EXCLUDED.error_message
        ELSE COALESCE(EXCLUDED.error_message, integration_credentials.error_message)
      END,
      metadata = CASE
        WHEN NOT ${mergeMetadata} THEN EXCLUDED.metadata
        WHEN EXCLUDED.metadata = '{}'::jsonb THEN integration_credentials.metadata
        ELSE integration_credentials.metadata || EXCLUDED.metadata
      END,
      updated_at = EXCLUDED.updated_at
    RETURNING *
  `) as Array<NormalizedIntegrationCredentialRow>;

  return hydrateIntegrationRowFromNormalized({
    connection,
    credentials: credentials[0] ?? null,
  });
  });

  // Outside the transaction: a derived-timezone recompute is bookkeeping, and
  // failing it must not roll back a completed connection change.
  if (!params.deferDerivedTimezoneRecompute && (params.provider === "shopify" || params.provider === "ga4")) {
    await recomputeBusinessDerivedTimezone(params.businessId).catch((error: unknown) => {
      console.warn("[integrations] business_timezone_recompute_failed", {
        businessId: params.businessId,
        provider: params.provider,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
  return integration;
}

/**
 * What a credential refresh reports back: the generation the write COMMITTED
 * under, and the credential facts the caller would otherwise re-read (and, in
 * re-reading, reopen the window this whole design exists to close).
 */
export interface IntegrationCredentialRefreshResult {
  /** `generation:status`, observed under the row lock this write committed with. */
  connectionGeneration: string;
  scopes: string | null;
  tokenExpiresAt: string | null;
  /** True only when the provider handed back a NEW refresh token. */
  refreshTokenRotated: boolean;
}

/**
 * Persist a refreshed ACCESS TOKEN, and nothing else.
 *
 * `upsertIntegration` is a connect/reconnect writer. Routing an ordinary token
 * refresh through it made every refresh indistinguishable from a reconnect:
 * supplying an access token sets `replacesCredential`, which sets
 * `authorityChanged`, which with `status: "connected"` sets `isReconnect`. One
 * authenticated GET therefore rewrote `provider_connections.status`,
 * `.provider_account_id`, `.updated_at` and `.connection_generation`, cleared
 * `.disconnected_at`, cleared `error_message`, and re-encrypted the UNCHANGED
 * refresh token under a fresh IV so even its ciphertext moved. Google access
 * tokens live about an hour and `executeGaqlQuery` calls the refresh on every
 * invocation, so this fired on a page view.
 *
 * A refresh is not a reconnect. It is the same grant, the same principal and the
 * same authority, with a newer bearer token — so this writes exactly the columns
 * that changed:
 *
 *   integration_credentials.access_token      always (that IS the refresh)
 *   integration_credentials.token_expires_at  always (a new token brings its own)
 *   integration_credentials.refresh_token     ONLY when the provider rotated it
 *   integration_credentials.updated_at        the row genuinely changed
 *
 * and NOTHING in `provider_connections`, `business_provider_accounts` or
 * `provider_account_assignments`. `SELECT ... FOR UPDATE OF connection` takes
 * the same row lock `upsertIntegration` takes — which is what serialises this
 * against a concurrent reconnect — without writing to the locked row.
 *
 * There is deliberately no `providerAccountId`, no `metadata` and no `status`
 * parameter. This path cannot express a principal change, a Search Console
 * selection or a status transition, so it cannot be mistaken for one and cannot
 * be quietly grown into one. Anything that genuinely changes authority — an
 * explicit reconnect, a different provider account, a scope change, a status
 * change — still goes through `upsertIntegration` and still bumps
 * `connection_generation`.
 */
export async function refreshIntegrationCredentialTokens(params: {
  businessId: string;
  provider: IntegrationProviderType;
  /** The freshly minted access token. */
  accessToken: string;
  /**
   * Supply ONLY when the provider returned a different refresh token. Omitting
   * it leaves the stored ciphertext byte-identical; re-encrypting the same
   * plaintext would move the at-rest value for no reason and make a routine
   * refresh look like a credential replacement to anything hashing the row.
   */
  rotatedRefreshToken?: string | null;
  tokenExpiresAt: Date;
  refreshTokenExpiresAt?: Date;
  /**
   * The `generation:status` token the caller read the refresh token under, from
   * `readProviderConnectionGenerationToken`. Mandatory: a refresh computed from
   * a credential the user has since replaced must not land.
   */
  expectedConnectionGeneration: string;
}): Promise<IntegrationCredentialRefreshResult> {
  // Before any database work. A blank expectation compares against nothing, and
  // surfacing it as a generation CONFLICT would be worse than useless — callers
  // treat a conflict as "someone reconnected" and fall back to the stored token,
  // so a caller that simply forgot to pass one would be silently tolerated.
  if (
    typeof params.expectedConnectionGeneration !== "string" ||
    params.expectedConnectionGeneration.trim() === ""
  ) {
    throw new Error(
      `Refusing to persist a ${params.provider} credential refresh without the connection generation it was computed under.`,
    );
  }

  const now = new Date().toISOString();
  const accessToken = encryptIntegrationSecret(params.accessToken);
  const rotatedRefreshToken = encryptIntegrationSecret(
    typeof params.rotatedRefreshToken === "string" && params.rotatedRefreshToken.trim() !== ""
      ? params.rotatedRefreshToken
      : null,
  );

  return runDbTransaction(async () => {
    const sql = getDb();

    // The connection row is LOCKED but never written. The lock is what makes the
    // check below a compare-and-set rather than a check-then-act: a reconnect
    // running `upsertIntegration` takes the same lock, so it either commits
    // before this read (and the generation no longer matches) or waits until
    // after this commit (and overwrites the token with its own, which is
    // correct — the newer grant wins).
    const currentRows = (await sql`
      SELECT connection.id,
             connection.status,
             connection.connection_generation::text AS connection_generation,
             credential.scopes
      FROM provider_connections connection
      LEFT JOIN integration_credentials credential
        ON credential.provider_connection_id = connection.id
      WHERE connection.business_id = ${params.businessId}
        AND connection.provider = ${params.provider}
      FOR UPDATE OF connection
    `) as Array<{
      id: string;
      status: string;
      connection_generation: string;
      scopes: string | null;
    }>;
    const current = currentRows[0] ?? null;
    const observed = current
      ? `${current.connection_generation}:${current.status}`
      : null;
    if (observed == null || observed !== params.expectedConnectionGeneration) {
      throw new ProviderConnectionGenerationConflictError({
        businessId: params.businessId,
        provider: params.provider,
        expected: params.expectedConnectionGeneration,
        observed,
      });
    }

    // UPDATE, never INSERT ... ON CONFLICT. An upsert here would CREATE a
    // credential row for a connection that has none — a connection whose
    // credential was cleared by `disconnectIntegration` — resurrecting a live
    // token behind a row the user was told is disconnected. No row to update
    // means there is no credential to refresh, and that is an error.
    const updatedRows = (await sql`
      UPDATE integration_credentials SET
        access_token     = ${accessToken},
        refresh_token    = COALESCE(${rotatedRefreshToken}, integration_credentials.refresh_token),
        token_expires_at = ${params.tokenExpiresAt.toISOString()},
        updated_at       = ${now},
        refresh_token_expires_at = COALESCE(${params.refreshTokenExpiresAt?.toISOString() ?? null}::timestamptz, integration_credentials.refresh_token_expires_at)
      WHERE provider_connection_id = ${current.id}
      RETURNING token_expires_at, scopes
    `) as Array<{ token_expires_at: string | null; scopes: string | null }>;
    const updated = updatedRows[0] ?? null;
    if (!updated) {
      throw new Error(
        `No ${params.provider} credential row to refresh for this connection. Please reconnect.`,
      );
    }

    return {
      // The generation this write committed under, read under the lock it
      // committed with — not from a later read, which a reconnect could land in
      // front of and pair this token with the generation that replaced it.
      connectionGeneration: observed,
      scopes: updated.scopes ?? current.scopes ?? null,
      tokenExpiresAt: updated.token_expires_at ?? null,
      refreshTokenRotated: rotatedRefreshToken != null,
    };
  });
}

/** Mark an integration as disconnected */
export async function disconnectIntegration(
  businessId: string,
  provider: IntegrationProviderType,
): Promise<void> {
  // ONE transaction, mirroring upsertIntegration. These used to be three
  // statements that each committed on their own, so a failure between them left
  // a live access_token behind a row that already read 'disconnected' —
  // permanently, because the route has no retry and the UI shows it as done.
  await runDbTransaction(async () => {
    const sql = getDb();
    const connectionRows = (await sql`
      SELECT id
      FROM provider_connections
      WHERE business_id = ${businessId} AND provider = ${provider}
      FOR UPDATE
    `) as Array<{ id: string }>;
    const connectionId = connectionRows[0]?.id ?? null;
    if (!connectionId) return;

    // Credentials first, so no ordering can ever leave a live token under a
    // 'disconnected' label if this is refactored out of a transaction.
    await sql`
      UPDATE integration_credentials SET
        access_token     = NULL,
        refresh_token    = NULL,
        refresh_token_expires_at = NULL,
        token_expires_at = NULL,
        scopes           = NULL,
        error_message    = NULL,
        metadata         = '{}'::jsonb,
        updated_at       = now()
      WHERE provider_connection_id = ${connectionId}
    `;

    // Bump the generation. Today a reader would still observe a change, because
    // status is part of the `generation:status` token — but that makes the whole
    // reconnect guard depend on nothing ever restoring 'connected' without
    // going through upsertIntegration. The counter states the invariant
    // directly instead of inferring it.
    await sql`
      UPDATE provider_connections SET
        status               = 'disconnected',
        connection_generation = connection_generation + 1,
        disconnected_at      = now(),
        updated_at           = now()
      WHERE id = ${connectionId}
    `;

    // A selection that outlives its credential is authority with no grant
    // behind it: reconnecting as a different principal silently inherits the
    // previous principal's still-selected account ids.
    await sql`
      UPDATE business_provider_accounts SET
        is_selected = FALSE,
        updated_at  = now()
      WHERE business_id = ${businessId} AND provider = ${provider} AND is_selected
    `;

    // Quiescence. A running cycle holds a renewable lease that disconnect could
    // not previously shorten, so it kept ingesting rows for this provider after
    // the user was told the integration was disconnected. Failing the lock row
    // in the same commit stops the renewal.
    await sql`
      UPDATE provider_sync_jobs SET
        status           = 'failed',
        completed_at     = now(),
        lock_expires_at  = now(),
        error_message    = COALESCE(error_message, 'integration disconnected')
      WHERE business_id = ${businessId} AND provider = ${provider}
        AND status = 'running'
    `;
  });
  if (provider === "shopify" || provider === "ga4") {
    await recomputeBusinessDerivedTimezone(businessId).catch((error: unknown) => {
      console.warn("[integrations] business_timezone_recompute_failed", {
        businessId,
        provider,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

export async function disconnectAllIntegrationsForProvider(
  provider: IntegrationProviderType
): Promise<void> {
  const sql = getDb();
  const impactedBusinessIds = new Set<string>();
  const impactedRows = (await sql`
    SELECT DISTINCT business_id
    FROM provider_connections
    WHERE provider = ${provider}
  `) as Array<{ business_id: string }>;
  for (const row of impactedRows) {
    if (row.business_id) impactedBusinessIds.add(row.business_id);
  }
  // Same shape as disconnectIntegration, at global scale. Splitting these
  // committed a window in which EVERY connection for the provider read
  // disconnected while EVERY token was still live.
  await runDbTransaction(async () => {
    const tx = getDb();
    await tx`
      UPDATE integration_credentials ic
      SET
        access_token     = NULL,
        refresh_token    = NULL,
        refresh_token_expires_at = NULL,
        token_expires_at = NULL,
        scopes           = NULL,
        error_message    = NULL,
        metadata         = '{}'::jsonb,
        updated_at       = now()
      FROM provider_connections pc
      WHERE pc.id = ic.provider_connection_id
        AND pc.provider = ${provider}
    `;
    await tx`
      UPDATE provider_connections SET
        status               = 'disconnected',
        connection_generation = connection_generation + 1,
        disconnected_at      = now(),
        updated_at           = now()
      WHERE provider = ${provider}
    `;
    await tx`
      UPDATE business_provider_accounts SET
        is_selected = FALSE,
        updated_at  = now()
      WHERE provider = ${provider} AND is_selected
    `;
    await tx`
      UPDATE provider_sync_jobs SET
        status          = 'failed',
        completed_at    = now(),
        lock_expires_at = now(),
        error_message   = COALESCE(error_message, 'integration disconnected')
      WHERE provider = ${provider} AND status = 'running'
    `;
  });
  if (provider === "shopify" || provider === "ga4") {
    await Promise.all(
      [...impactedBusinessIds].map((businessId) =>
        recomputeBusinessDerivedTimezone(businessId).catch((error: unknown) => {
          console.warn("[integrations] business_timezone_recompute_failed", {
            businessId,
            provider,
            message: error instanceof Error ? error.message : String(error),
          });
        }),
      ),
    );
  }
}

/** A Shopify provider-issued replacement cannot be discarded on changed
 * scopes, but the new grant must never silently authorize a read. This writer
 * cannot reconnect, insert, alter the shop, or change any other provider.
 * Call after saving the replacement pair inside the same credential transaction. */
export async function quarantineShopifyCredentialScopeChange(input: {
  businessId: string;
  expectedConnectionGeneration: string;
  scopes: string;
}): Promise<IntegrationRow> {
  if (!hasActiveDbTransaction()) throw new Error("Shopify scope quarantine requires the credential transaction.");
  return runDbTransaction(async () => {
    const sql = getDb();
    const rows = await sql`
      UPDATE provider_connections SET status = 'error',
        connection_generation = connection_generation + 1, updated_at = now()
      WHERE business_id = ${input.businessId} AND provider = 'shopify'
        AND status = 'connected'
        AND connection_generation::text || ':' || status = ${input.expectedConnectionGeneration}
      RETURNING id
    ` as Array<{id:string}>;
    if (!rows[0]) throw new Error("Shopify scope quarantine authority moved.");
    const updated = await sql`
      UPDATE integration_credentials SET scopes = ${input.scopes},
        error_message = 'shopify_scope_review_required', updated_at = now()
      WHERE provider_connection_id = ${rows[0].id}
      RETURNING id
    `;
    if (!updated[0]) throw new Error("Shopify scope quarantine credential missing.");
    const result = await getIntegration(input.businessId, "shopify");
    if (!result || result.status !== "error") throw new Error("Shopify scope quarantine verification failed.");
    return result;
  });
}

/** Mark an integration as error */
export async function setIntegrationError(
  businessId: string,
  provider: IntegrationProviderType,
  errorMessage: string,
): Promise<void> {
  const sql = getDb();
  const connectionRows = (await sql`
    SELECT id
    FROM provider_connections
    WHERE business_id = ${businessId} AND provider = ${provider}
    LIMIT 1
  `) as Array<{ id: string }>;
  const connectionId = connectionRows[0]?.id ?? null;
  if (connectionId) {
    await sql`
      UPDATE provider_connections SET
        status     = 'error',
        updated_at = now()
      WHERE id = ${connectionId}
    `;
    await sql`
      UPDATE integration_credentials SET
        error_message = ${errorMessage},
        updated_at    = now()
      WHERE provider_connection_id = ${connectionId}
    `;
  }
}

export async function mergeIntegrationMetadata(params: {
  businessId: string;
  provider: IntegrationProviderType;
  metadata: Record<string, unknown>;
}): Promise<void> {
  // The other door into the same field. `resolveSearchConsoleContext` reads
  // `metadata.siteUrl` in preference to `provider_account_id`, so a blind merge
  // here changes the selected property with no compare-and-set of any kind —
  // not against Search Console, not against Google. There is no generation to
  // check in this function's contract, so the only correct answer is to refuse
  // and send the caller to the selection writer.
  const mergedSite = params.metadata?.siteUrl;
  if (
    params.provider === "search_console" &&
    typeof mergedSite === "string" &&
    mergedSite.trim() !== ""
  ) {
    throw new DerivedAuthorityRequiredError({
      businessId: params.businessId,
      provider: params.provider,
      requiredAuthorityProvider: SEARCH_CONSOLE_AUTHORITY_PROVIDER,
      selection: mergedSite.trim(),
      channel: "mergeIntegrationMetadata(metadata.siteUrl)",
    });
  }
  const sql = getDb();
  const metadataJson = JSON.stringify(params.metadata ?? {});
  const connectionRows = (await sql`
    SELECT id
    FROM provider_connections
    WHERE business_id = ${params.businessId}
      AND provider = ${params.provider}
    LIMIT 1
  `) as Array<{ id: string }>;
  const connectionId = connectionRows[0]?.id ?? null;
  if (connectionId) {
    await sql`
      UPDATE integration_credentials
      SET metadata = COALESCE(metadata, '{}'::jsonb) || ${metadataJson}::jsonb,
          updated_at = now()
      WHERE provider_connection_id = ${connectionId}
    `;
  }
}

export async function backfillIntegrationSecretsEncryption(input?: {
  batchSize?: number;
}): Promise<{ scanned: number; updated: number }> {
  const sql = getDb();
  const batchSize = Math.max(1, Math.min(input?.batchSize ?? 100, 1000));
  let scanned = 0;
  let updated = 0;

  while (true) {
    const rows = (await sql`
      SELECT
        ic.id,
        pc.business_id,
        pc.provider,
        ic.access_token,
        ic.refresh_token
      FROM integration_credentials ic
      JOIN provider_connections pc
        ON pc.id = ic.provider_connection_id
      WHERE
        (ic.access_token IS NOT NULL AND ic.access_token NOT LIKE 'enc:v1:%')
        OR
        (ic.refresh_token IS NOT NULL AND ic.refresh_token NOT LIKE 'enc:v1:%')
      ORDER BY ic.id ASC
      LIMIT ${batchSize}
    `) as Array<{
      id: string;
      business_id: string;
      provider: string;
      access_token: string | null;
      refresh_token: string | null;
    }>;

    if (rows.length === 0) break;
    scanned += rows.length;

    for (const row of rows) {
      const nextAccessToken =
        row.access_token && !isEncryptedIntegrationSecret(row.access_token)
          ? encryptIntegrationSecret(row.access_token)
          : row.access_token;
      const nextRefreshToken =
        row.refresh_token && !isEncryptedIntegrationSecret(row.refresh_token)
          ? encryptIntegrationSecret(row.refresh_token)
          : row.refresh_token;

      if (
        nextAccessToken === row.access_token &&
        nextRefreshToken === row.refresh_token
      ) {
        continue;
      }

      await sql`
        UPDATE integration_credentials
        SET
          access_token = ${nextAccessToken},
          refresh_token = ${nextRefreshToken},
          updated_at = now()
        WHERE id = ${row.id}
      `;
      updated += 1;
    }

    if (rows.length < batchSize) break;
  }

  return { scanned, updated };
}
