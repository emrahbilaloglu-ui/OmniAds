/**
 * S1-S9 — Shopify install grant safety, against a real PostgreSQL.
 *
 * A Shopify install context is a bearer credential: one row holding a shop's
 * access token, waiting for a finalize to turn it into a connected integration.
 * Everything that can go wrong with it is a concurrency or authority question,
 * and every previous proof was a mock of a DELETE — which can only ever
 * demonstrate that the mock behaves as written.
 *
 * This seam runs the real module against a real server, with separate `pg`
 * clients for the cases that are about two PROCESSES:
 *
 *   - N finalizers racing one token yield exactly one winner, one integration
 *     and one registration of each provider side effect;
 *   - a claim from a foreign session, a claim naming a foreign target business,
 *     and a claim of an expired context are each refused with the grant left
 *     intact for whoever it actually belongs to;
 *   - a transient failure during the credential write leaves an explicitly
 *     RETRYABLE state — the grant restored, no expiry extension, zero provider
 *     mutations — and the retry registers each side effect exactly once;
 *   - a terminal failure does NOT resurrect the grant, because a retry cannot
 *     succeed and a live shop credential must not sit in a claimable table;
 *   - a reconnect that lands mid-install refuses the remaining provider
 *     mutations instead of sending a superseded token to Shopify;
 *   - a second install of the same shop does not create a second
 *     customer-events pixel, which would double-count every order;
 *   - and the token is CIPHERTEXT in the column, converted in place for rows
 *     written before that was true, convertible again after an interrupted run,
 *     and refused outright when the key that protects it is absent.
 *
 * Nothing here prints a token or a decrypted secret. Every assertion is on a
 * prefix, a count, a boolean or an equality computed in-process — a proof that
 * credentials are encrypted at rest is not worth much if the proof itself
 * writes them to a CI log.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "pg";

import type { ShopifyInstallSideEffects } from "@/lib/shopify/install-context";

const FORBIDDEN_PORTS = new Set([5432, 15432]);
const DB = "shopify_install_seam";
const USER = "postgres";
const LABEL = "[shopify-install-seam]";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`shopify install seam FAILED: ${message}`);
}

function pgBinDir() {
  const need = ["initdb", "pg_ctl", "createdb"];
  const linux = fs.existsSync("/usr/lib/postgresql")
    ? fs
        .readdirSync("/usr/lib/postgresql", { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join("/usr/lib/postgresql", entry.name, "bin"))
    : [];
  const candidates = [
    process.env.EPHEMERAL_PG_BIN_DIR?.trim(),
    "/opt/homebrew/opt/postgresql@16/bin",
    "/opt/homebrew/bin",
    ...linux,
    ...(process.env.PATH ?? "").split(path.delimiter),
  ].filter(Boolean) as string[];
  const found = candidates.find((dir) =>
    need.every((bin) => fs.existsSync(path.join(dir, bin))),
  );
  if (!found) throw new Error("PostgreSQL binaries not found.");
  return found;
}

async function freePort() {
  for (let i = 0; i < 10; i += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() =>
          address && typeof address === "object"
            ? resolve(address.port)
            : reject(new Error("no port")),
        );
      });
    });
    if (!FORBIDDEN_PORTS.has(port)) return port;
  }
  throw new Error("no safe port");
}

function run(bin: string, args: string[], label: string) {
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed (${result.status}). ${result.stderr?.trim() ?? ""}`);
  }
}

/**
 * Provider registrations recorded rather than performed.
 *
 * Counting them is the whole point: "exactly one winner" is uninteresting if
 * seven losers still registered webhooks, and "retryable" is a lie if the failed
 * attempt already created a pixel the retry creates again.
 */
function recordingSideEffects() {
  const calls = { webhooks: [] as string[], pixel: [] as string[] };
  const sideEffects: ShopifyInstallSideEffects = {
    async registerWebhooks(input) {
      calls.webhooks.push(input.shopId);
      return { created: [] };
    },
    async registerPixel(input) {
      calls.pixel.push(input.shopId);
      return { pixelId: `px_${calls.pixel.length}` };
    },
  };
  return { calls, sideEffects };
}

/** The claim statement as the module issues it, for the cross-client race. */
const RAW_CLAIM_SQL = `
  DELETE FROM shopify_install_contexts
  WHERE token = $1
    AND expires_at > now()
    AND (session_id IS NULL OR session_id = $2::uuid)
    AND (user_id IS NULL OR user_id = $3::uuid)
    AND (preferred_business_id IS NULL OR preferred_business_id = $4::uuid)
  RETURNING id::text AS id
`;

async function main() {
  const bin = pgBinDir();
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adsecute-shopify-install-"));
  const dataDir = path.join(tmp, "data");
  const logFile = path.join(tmp, "postgres.log");
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let started = false;
  let client: Client | null = null;
  let observer: Client | null = null;
  let locker: Client | null = null;
  let resetDbClientCache: (() => void) | null = null;

  try {
    run(
      path.join(bin, "initdb"),
      ["-D", dataDir, "-U", USER, "--auth=trust", "--no-locale"],
      "initdb",
    );
    run(
      path.join(bin, "pg_ctl"),
      [
        "-D",
        dataDir,
        "-l",
        logFile,
        "-w",
        "-o",
        `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off`,
        "start",
      ],
      "pg_ctl start",
    );
    started = true;
    run(
      path.join(bin, "createdb"),
      ["-h", "127.0.0.1", "-p", String(port), "-U", USER, DB],
      "createdb",
    );

    const connectionString = `postgresql://${USER}@127.0.0.1:${port}/${DB}`;
    process.env.DATABASE_URL = connectionString;
    process.env.DB_SSL_MODE = "disable";
    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY =
      process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY ??
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const db = await import("@/lib/db");
    resetDbClientCache = db.resetDbClientCache;
    db.resetDbClientCache();
    const {
      encryptShopifyInstallContextAccessTokens,
      resetMigrationLatchForSeams,
      runMigrations,
    } = await import("@/lib/migrations");
    await runMigrations({ force: true, reason: "shopify_install_seam" });

    const {
      consumeShopifyInstallContext,
      createShopifyInstallContext,
      finalizeShopifyInstall,
      getShopifyInstallContext,
      findResumableShopifyInstallContext,
      restoreShopifyInstallContext,
    } = await import("@/lib/shopify/install-context");
    const { getIntegration, upsertIntegration } = await import("@/lib/integrations");
    const { verifyMigrationSchemaContract } = await import(
      "@/lib/migration-verification"
    );

    client = new Client({ connectionString });
    await client.connect();
    observer = new Client({ connectionString });
    await observer.connect();
    locker = new Client({ connectionString });
    await locker.connect();

    const owner = await client.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash)
       VALUES ('Shopify install', 'shopify-install@example.invalid', 'unused')
       RETURNING id::text AS id`,
    );
    const ownerId = owner.rows[0]!.id;
    const stranger = await client.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash)
       VALUES ('Stranger', 'shopify-stranger@example.invalid', 'unused')
       RETURNING id::text AS id`,
    );
    const strangerId = stranger.rows[0]!.id;

    const makeBusiness = async (name: string) =>
      (
        await client!.query<{ id: string }>(
          `INSERT INTO businesses (name, owner_id) VALUES ($1, $2::uuid)
           RETURNING id::text AS id`,
          [name, ownerId],
        )
      ).rows[0]!.id;
    const makeSession = async (userId: string, label: string) =>
      (
        await client!.query<{ id: string }>(
          `INSERT INTO sessions (user_id, token_hash, expires_at)
           VALUES ($1::uuid, $2, now() + interval '1 day')
           RETURNING id::text AS id`,
          [userId, `hash-${label}`],
        )
      ).rows[0]!.id;

    const businessA = await makeBusiness("Install target A");
    const businessB = await makeBusiness("Install target B");
    const sessionId = await makeSession(ownerId, "owner");
    const strangerSessionId = await makeSession(strangerId, "stranger");

    const contextCount = async (token: string) =>
      Number(
        (
          await observer!.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count FROM shopify_install_contexts WHERE token = $1`,
            [token],
          )
        ).rows[0]!.count,
      );
    /**
     * The bytes actually on disk for one install token.
     *
     * Read through a raw client, deliberately: the module's own reader decrypts,
     * so asking it what is stored would only ever return the answer we want to
     * hear. Returned to the caller and never logged.
     */
    const rawStoredToken = async (token: string) =>
      (
        await observer!.query<{ access_token: string }>(
          `SELECT access_token FROM shopify_install_contexts WHERE token = $1`,
          [token],
        )
      ).rows[0]?.access_token ?? null;
    /** Rows anywhere in the table whose token is not `enc:v1` ciphertext. */
    const plaintextRowCount = async () =>
      Number(
        (
          await observer!.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count FROM shopify_install_contexts
             WHERE access_token IS NOT NULL AND access_token NOT LIKE 'enc:v1:%'`,
          )
        ).rows[0]!.count,
      );
    /**
     * Ciphertext at rest AND the original token back out.
     *
     * Both halves matter and neither implies the other: a column full of
     * `enc:v1:` blobs that decrypt to the wrong thing is an outage, and a
     * perfect round trip through a reader that never encrypted is the bug this
     * closes.
     */
    const assertEncryptedAtRest = async (
      label: string,
      token: string,
      plaintext: string,
    ) => {
      const stored = await rawStoredToken(token);
      assert(stored != null, `${label}: the context row is gone.`);
      assert(
        stored.startsWith("enc:v1:"),
        `${label}: the stored access token carries no enc:v1 prefix.`,
      );
      assert(
        !stored.includes(plaintext) && stored !== plaintext,
        `${label}: the plaintext token is present in the stored column value.`,
      );
      const readBack = await getShopifyInstallContext(token);
      assert(
        readBack?.access_token === plaintext,
        `${label}: the round trip did not return the original token.`,
      );
    };
    const connectionCount = async (businessId: string) =>
      Number(
        (
          await observer!.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count FROM provider_connections
             WHERE business_id = $1 AND provider = 'shopify' AND status = 'connected'`,
            [businessId],
          )
        ).rows[0]!.count,
      );

    // ── S1. N concurrent finalizers, one grant ──────────────────────────────
    const raceContext = await createShopifyInstallContext({
      shopDomain: "race.myshopify.com",
      shopName: "Race",
      accessToken: "shpat_race",
      scopes: "read_orders",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessA,
    });
    const raceRecorder = recordingSideEffects();
    const raceResults = await Promise.all(
      Array.from({ length: 8 }, () =>
        finalizeShopifyInstall({
          token: raceContext.token,
          businessId: businessA,
          sessionId,
          userId: ownerId,
          sideEffects: raceRecorder.sideEffects,
        }),
      ),
    );
    const raceWinners = raceResults.filter((result) => result.ok);
    assert(
      raceWinners.length === 1,
      `S1: ${raceWinners.length} of 8 concurrent finalizers won the same grant; a claim must be single-use.`,
    );
    assert(
      raceResults
        .filter((result) => !result.ok)
        .every(
          (result) => !result.ok && result.failure.code === "context_not_found",
        ),
      `S1: a loser reported something other than a spent context: ${JSON.stringify(
        raceResults.filter((result) => !result.ok),
      )}`,
    );
    assert(
      raceRecorder.calls.webhooks.length === 1 && raceRecorder.calls.pixel.length === 1,
      `S1: provider side effects ran ${raceRecorder.calls.webhooks.length} webhook and ${raceRecorder.calls.pixel.length} pixel times for one grant.`,
    );
    assert(
      (await contextCount(raceContext.token)) === 0 &&
        (await connectionCount(businessA)) === 1,
      "S1: the spent grant or the resulting connection is not what a single install should leave behind.",
    );
    console.log(
      `${LABEL} S1 PASS single winner: 8 concurrent finalizers on one token produced exactly 1 success, 7 spent-context refusals, 1 connection, 1 webhook registration and 1 pixel creation`,
    );

    // ── S2. The same exclusivity across SEPARATE clients ────────────────────
    //
    // S1 ran in one process against one pool. The failure this covers is two
    // PROCESSES — a web container and a retrying browser tab — so the claim is
    // raced from two independent backends and then against the module itself.
    const twoClientContext = await createShopifyInstallContext({
      shopDomain: "twoclient.myshopify.com",
      accessToken: "shpat_twoclient",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessB,
    });
    const rawArgs = [twoClientContext.token, sessionId, ownerId, businessB];
    const [rawFirst, rawSecond] = await Promise.all([
      client.query<{ id: string }>(RAW_CLAIM_SQL, rawArgs),
      observer.query<{ id: string }>(RAW_CLAIM_SQL, rawArgs),
    ]);
    assert(
      rawFirst.rows.length + rawSecond.rows.length === 1,
      `S2: two separate clients claimed the same token ${rawFirst.rows.length + rawSecond.rows.length} times.`,
    );

    const moduleVsClientContext = await createShopifyInstallContext({
      shopDomain: "crossclient.myshopify.com",
      accessToken: "shpat_crossclient",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessB,
    });
    const crossRecorder = recordingSideEffects();
    const [moduleResult, foreignClaim] = await Promise.all([
      finalizeShopifyInstall({
        token: moduleVsClientContext.token,
        businessId: businessB,
        sessionId,
        userId: ownerId,
        sideEffects: crossRecorder.sideEffects,
      }),
      client.query<{ id: string }>(RAW_CLAIM_SQL, [
        moduleVsClientContext.token,
        sessionId,
        ownerId,
        businessB,
      ]),
    ]);
    const crossWinners = (moduleResult.ok ? 1 : 0) + foreignClaim.rows.length;
    assert(
      crossWinners === 1,
      `S2: the module and a separate client both claimed the same grant (${crossWinners} winners).`,
    );
    if (!moduleResult.ok) {
      assert(
        moduleResult.failure.code === "context_not_found" &&
          crossRecorder.calls.webhooks.length === 0 &&
          crossRecorder.calls.pixel.length === 0 &&
          (await connectionCount(businessB)) === 0,
        `S2: the module lost the race but still acted: ${JSON.stringify(moduleResult.failure)} with ${crossRecorder.calls.pixel.length} pixel calls.`,
      );
    } else {
      assert(
        foreignClaim.rows.length === 0,
        "S2: the module won the race and a separate client claimed the row as well.",
      );
    }
    console.log(
      `${LABEL} S2 PASS cross-process exclusivity: two independent backends racing one claim produced exactly 1 winner, and the module racing a foreign client produced exactly 1 winner with the loser performing no provider work`,
    );

    // ── S3. A foreign session is refused, and the grant survives ────────────
    const foreignSessionContext = await createShopifyInstallContext({
      shopDomain: "foreign.myshopify.com",
      accessToken: "shpat_foreign",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessA,
    });
    // Captured BEFORE the refused claim, so "left byte-intact" is a comparison
    // against what was actually stored rather than against a literal.
    const foreignSessionCiphertext = await rawStoredToken(
      foreignSessionContext.token,
    );
    const strangerRecorder = recordingSideEffects();
    const strangerResult = await finalizeShopifyInstall({
      token: foreignSessionContext.token,
      businessId: businessA,
      sessionId: strangerSessionId,
      userId: strangerId,
      sideEffects: strangerRecorder.sideEffects,
    });
    assert(
      !strangerResult.ok && strangerResult.failure.code === "context_not_yours",
      `S3: a finalize from a different session was accepted: ${JSON.stringify(strangerResult)}`,
    );
    const survivingToken = await rawStoredToken(foreignSessionContext.token);
    assert(
      survivingToken === foreignSessionCiphertext &&
        strangerRecorder.calls.pixel.length === 0,
      "S3: a refused claim destroyed, rewrote or acted on a grant that belongs to someone else.",
    );
    await assertEncryptedAtRest(
      "S3",
      foreignSessionContext.token,
      "shpat_foreign",
    );
    const rightfulOwner = await finalizeShopifyInstall({
      token: foreignSessionContext.token,
      businessId: businessA,
      sessionId,
      userId: ownerId,
      sideEffects: recordingSideEffects().sideEffects,
    });
    assert(
      rightfulOwner.ok,
      `S3: the rightful owner could not finalize afterwards: ${JSON.stringify(rightfulOwner)}`,
    );
    console.log(
      `${LABEL} S3 PASS foreign session: a stranger's finalize is refused as not-yours with 0 provider calls, the grant is left byte-intact, and the session that started the install still completes it`,
    );

    // ── S4. A foreign TARGET BUSINESS is refused ────────────────────────────
    //
    // Same session, same user, same everything the previous binding checked —
    // and a different business. The user legitimately belongs to both, so only
    // the recorded target tells the two apart.
    const wrongBusinessContext = await createShopifyInstallContext({
      shopDomain: "target.myshopify.com",
      accessToken: "shpat_target",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessA,
    });
    const wrongBusinessRecorder = recordingSideEffects();
    const wrongBusinessResult = await finalizeShopifyInstall({
      token: wrongBusinessContext.token,
      businessId: businessB,
      sessionId,
      userId: ownerId,
      sideEffects: wrongBusinessRecorder.sideEffects,
    });
    assert(
      !wrongBusinessResult.ok &&
        wrongBusinessResult.failure.code === "context_wrong_business",
      `S4: an install started for one business was finalized into another: ${JSON.stringify(wrongBusinessResult)}`,
    );
    const businessBShop = await observer.query<{ provider_account_id: string | null }>(
      `SELECT provider_account_id FROM provider_connections
       WHERE business_id = $1 AND provider = 'shopify'`,
      [businessB],
    );
    assert(
      businessBShop.rows[0]?.provider_account_id !== "target.myshopify.com" &&
        wrongBusinessRecorder.calls.pixel.length === 0 &&
        (await contextCount(wrongBusinessContext.token)) === 1,
      `S4: the refused finalize still touched the wrong business: ${JSON.stringify(businessBShop.rows[0])}`,
    );
    const correctBusiness = await finalizeShopifyInstall({
      token: wrongBusinessContext.token,
      businessId: businessA,
      sessionId,
      userId: ownerId,
      sideEffects: recordingSideEffects().sideEffects,
    });
    assert(
      correctBusiness.ok,
      `S4: the business the install was started for could not finalize it: ${JSON.stringify(correctBusiness)}`,
    );
    console.log(
      `${LABEL} S4 PASS target business: a finalize naming a different business — same session, same user, both memberships real — is refused, the wrong business gains no shop and no provider call, and the intended business completes the install`,
    );

    // ── S5. An expired context is refused ──────────────────────────────────
    const expiredContext = await createShopifyInstallContext({
      shopDomain: "expired.myshopify.com",
      accessToken: "shpat_expired",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessB,
    });
    await client.query(
      `UPDATE shopify_install_contexts SET expires_at = now() - interval '1 minute'
       WHERE token = $1`,
      [expiredContext.token],
    );
    const expiredRecorder = recordingSideEffects();
    const expiredResult = await finalizeShopifyInstall({
      token: expiredContext.token,
      businessId: businessB,
      sessionId,
      userId: ownerId,
      sideEffects: expiredRecorder.sideEffects,
    });
    assert(
      !expiredResult.ok && expiredResult.failure.code === "context_not_found",
      `S5: an expired grant was accepted: ${JSON.stringify(expiredResult)}`,
    );
    assert(
      expiredRecorder.calls.webhooks.length === 0 &&
        expiredRecorder.calls.pixel.length === 0,
      "S5: an expired grant reached the provider.",
    );
    console.log(
      `${LABEL} S5 PASS expiry: a context past its expiry is refused as not-found with 0 provider calls, and cannot be claimed by anyone`,
    );

    // ── S6. A transient failure is explicitly RETRYABLE ────────────────────
    //
    // The credential write is made to fail the way contention makes it fail:
    // another session holds the connection row this write must take `FOR UPDATE`,
    // and a database-level `lock_timeout` cancels the wait. PostgreSQL rolls the
    // statement back itself, so the failure is genuinely a write that did not
    // land — and because it is a ROW lock, the recovery probe's plain read is
    // not blocked and can still answer whether the grant persisted.
    const businessC = await makeBusiness("Install target C");
    await upsertIntegration({
      businessId: businessC,
      provider: "shopify",
      status: "connected",
      providerAccountId: "retry.myshopify.com",
      providerAccountName: "Retry",
      accessToken: "shpat_retry_previous",
    });
    const retryContext = await createShopifyInstallContext({
      shopDomain: "retry.myshopify.com",
      accessToken: "shpat_retry_new",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessC,
    });
    const retryRecorder = recordingSideEffects();

    // Applied at the database level because the application sets only
    // `statement_timeout`, and a lock timeout is what turns "waiting forever" —
    // which no test can wait out — into a deterministic, rolled-back failure.
    await client.query(`ALTER DATABASE ${DB} SET lock_timeout = '400ms'`);
    db.resetDbClientCache();

    await locker.query("BEGIN");
    await locker.query(
      `SELECT id FROM provider_connections
       WHERE business_id = $1 AND provider = 'shopify' FOR UPDATE`,
      [businessC],
    );
    const retryFailure = await finalizeShopifyInstall({
      token: retryContext.token,
      businessId: businessC,
      sessionId,
      userId: ownerId,
      sideEffects: retryRecorder.sideEffects,
    });
    await locker.query("COMMIT");
    await client.query(`ALTER DATABASE ${DB} RESET lock_timeout`);
    db.resetDbClientCache();

    assert(
      !retryFailure.ok &&
        retryFailure.failure.code === "integration_save_failed" &&
        retryFailure.failure.retryable === true &&
        retryFailure.failure.grant === "restored",
      `S6: a transient credential-write failure did not report a retryable, restored grant: ${JSON.stringify(retryFailure)}`,
    );
    assert(
      retryRecorder.calls.webhooks.length === 0 &&
        retryRecorder.calls.pixel.length === 0,
      `S6: a failed install still performed ${retryRecorder.calls.webhooks.length} webhook and ${retryRecorder.calls.pixel.length} pixel registrations.`,
    );
    const restored = await observer.query<{
      expires_at: string;
      within_original: boolean;
    }>(
      `SELECT expires_at::text AS expires_at,
              expires_at <= $2::timestamptz AS within_original
       FROM shopify_install_contexts WHERE token = $1`,
      [retryContext.token, retryContext.expires_at],
    );
    // The restore writes the token again, from a value the claim decrypted. If
    // it wrote that value back verbatim the encryption would be undone for
    // exactly the rows a failed install leaves lying around.
    await assertEncryptedAtRest("S6", retryContext.token, "shpat_retry_new");
    assert(
      restored.rows[0]?.within_original === true,
      `S6: the restore EXTENDED the grant past the expiry the user consented to (${restored.rows[0]?.expires_at} > ${retryContext.expires_at}).`,
    );
    const preservedShop = await observer.query<{ provider_account_id: string | null }>(
      `SELECT provider_account_id FROM provider_connections
       WHERE business_id = $1 AND provider = 'shopify'`,
      [businessC],
    );
    assert(
      preservedShop.rows[0]?.provider_account_id === "retry.myshopify.com",
      "S6: the rolled-back write left the previous connection changed.",
    );

    const retrySucceeded = await finalizeShopifyInstall({
      token: retryContext.token,
      businessId: businessC,
      sessionId,
      userId: ownerId,
      sideEffects: retryRecorder.sideEffects,
    });
    assert(
      retrySucceeded.ok,
      `S6: the retry of a restored grant failed: ${JSON.stringify(retrySucceeded)}`,
    );
    const webhookCallsAcrossBothAttempts: number = retryRecorder.calls.webhooks.length;
    const pixelCallsAcrossBothAttempts: number = retryRecorder.calls.pixel.length;
    assert(
      webhookCallsAcrossBothAttempts === 1 && pixelCallsAcrossBothAttempts === 1,
      `S6: across the failed attempt and its retry the side effects ran ${webhookCallsAcrossBothAttempts} webhook and ${pixelCallsAcrossBothAttempts} pixel times; exactly one of each is the contract.`,
    );
    const retriedIntegration = await getIntegration(businessC, "shopify");
    assert(
      retriedIntegration?.access_token === "shpat_retry_new",
      `S6: the retry did not store the new credential: ${JSON.stringify(retriedIntegration?.provider_account_id)}`,
    );
    console.log(
      `${LABEL} S6 PASS retryable failure: a credential write cancelled by contention (${retryFailure.ok ? "" : retryFailure.failure.detail}) leaves an explicitly retryable state — the grant restored with its ORIGINAL expiry intact, the previous connection untouched, 0 provider mutations — and the retry completes with exactly 1 webhook registration and 1 pixel creation across both attempts`,
    );

    // ── S7. A terminal failure does NOT resurrect the grant ────────────────
    const businessD = await makeBusiness("Install target D");
    const terminalContext = await createShopifyInstallContext({
      shopDomain: "terminal.myshopify.com",
      accessToken: "shpat_terminal",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessD,
    });
    const terminalRecorder = recordingSideEffects();
    const encryptionKey = process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;
    delete process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;
    const terminalResult = await finalizeShopifyInstall({
      token: terminalContext.token,
      businessId: businessD,
      sessionId,
      userId: ownerId,
      sideEffects: terminalRecorder.sideEffects,
    });
    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY = encryptionKey;
    assert(
      !terminalResult.ok &&
        terminalResult.failure.code === "integration_save_failed_terminal" &&
        terminalResult.failure.retryable === false &&
        terminalResult.failure.grant === "discarded",
      `S7: a failure no retry can fix was reported as retryable: ${JSON.stringify(terminalResult)}`,
    );
    assert(
      (await contextCount(terminalContext.token)) === 0,
      "S7: a terminal failure put a live shop credential back into a claimable table.",
    );
    const terminalReclaim = await consumeShopifyInstallContext({
      token: terminalContext.token,
      sessionId,
      userId: ownerId,
      targetBusinessId: businessD,
    });
    assert(
      !terminalReclaim.ok && terminalReclaim.reason === "not_found",
      `S7: the discarded grant was still claimable: ${JSON.stringify(terminalReclaim)}`,
    );
    assert(
      (await connectionCount(businessD)) === 0 &&
        terminalRecorder.calls.pixel.length === 0,
      "S7: a terminal failure left a connection or reached the provider.",
    );
    // The same contract for a terminal failure of the credential WRITE, which
    // the missing key no longer reaches: the token is now decrypted at claim
    // time, so a keyless finalize fails before the write. A foreign-key
    // violation is terminal in exactly the same way — identical on every retry —
    // and this is the path that actually persists credentials.
    const businessG = await makeBusiness("Install target G");
    // A CHECK the write cannot satisfy: deterministic, rolled back by
    // PostgreSQL, and classified as terminal because 23514 is not in the
    // transient set. Dropped again immediately so nothing later inherits it.
    await client.query(
      `ALTER TABLE provider_connections
       ADD CONSTRAINT tmp_shopify_install_seam_terminal
       CHECK (provider_account_id IS DISTINCT FROM 'constraint.myshopify.com')`,
    );
    const constraintContext = await createShopifyInstallContext({
      shopDomain: "constraint.myshopify.com",
      accessToken: "shpat_constraint",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessG,
    });
    const constraintRecorder = recordingSideEffects();
    const constraintResult = await finalizeShopifyInstall({
      token: constraintContext.token,
      businessId: businessG,
      sessionId,
      userId: ownerId,
      sideEffects: constraintRecorder.sideEffects,
    });
    await client.query(
      `ALTER TABLE provider_connections
       DROP CONSTRAINT tmp_shopify_install_seam_terminal`,
    );
    assert(
      !constraintResult.ok &&
        constraintResult.failure.code === "integration_save_failed_terminal" &&
        constraintResult.failure.retryable === false &&
        constraintResult.failure.grant === "discarded",
      `S7: a credential write that fails identically on every retry was not reported as terminal: ${JSON.stringify(
        constraintResult.ok ? { ok: true } : constraintResult.failure.code,
      )}`,
    );
    assert(
      (await contextCount(constraintContext.token)) === 0 &&
        (await connectionCount(businessG)) === 0 &&
        constraintRecorder.calls.webhooks.length === 0 &&
        constraintRecorder.calls.pixel.length === 0,
      "S7: a terminal credential-write failure put the grant back or reached the provider.",
    );
    console.log(
      `${LABEL} S7 PASS terminal failure: an unreadable stored credential and a credential write that fails identically on every retry both report retryable=false, leave 0 claimable grants, 0 connections and 0 provider calls, and neither token can be claimed again`,
    );

    // ── S8. The restore itself cannot extend or resurrect ──────────────────
    const clampContext = await createShopifyInstallContext({
      shopDomain: "clamp.myshopify.com",
      accessToken: "shpat_clamp",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessB,
    });
    await client.query(
      `UPDATE shopify_install_contexts SET expires_at = now() + interval '20 seconds'
       WHERE token = $1`,
      [clampContext.token],
    );
    const shortLived = await consumeShopifyInstallContext({
      token: clampContext.token,
      sessionId,
      userId: ownerId,
      targetBusinessId: businessB,
    });
    assert(shortLived.ok, "S8: the short-lived grant could not be claimed.");
    assert(
      (await restoreShopifyInstallContext(shortLived.context)) === "restored",
      "S8: a live grant could not be restored.",
    );
    const clamped = await observer.query<{ within_original: boolean }>(
      `SELECT expires_at <= $2::timestamptz AS within_original
       FROM shopify_install_contexts WHERE token = $1`,
      [clampContext.token, shortLived.context.expires_at],
    );
    assert(
      clamped.rows[0]?.within_original === true,
      "S8: restoring a grant 20 seconds from expiry gave it a fresh 5-minute window.",
    );
    const expiredRestore = await restoreShopifyInstallContext({
      ...shortLived.context,
      token: `${shortLived.context.token}-expired`,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    assert(
      expiredRestore === "expired" &&
        (await contextCount(`${shortLived.context.token}-expired`)) === 0,
      `S8: an already-expired grant was resurrected: ${expiredRestore}`,
    );
    const duplicateRestore = await restoreShopifyInstallContext(shortLived.context);
    assert(
      duplicateRestore === "already_present",
      `S8: a restore over a token another process holds reported ${duplicateRestore} instead of naming the collision.`,
    );
    console.log(
      `${LABEL} S8 PASS restore bounds: a restore clamps to the ORIGINAL expiry, refuses an already-expired grant outright, and reports a token that is already present instead of claiming success`,
    );

    // ── S9. Provider generation binding, and the second pixel ──────────────
    //
    // The finalize holds a plaintext token for the whole of its registration
    // work. A reconnect that lands in that window must stop the remaining
    // provider calls, or they go out under a credential the business replaced.
    const businessE = await makeBusiness("Install target E");
    const generationContext = await createShopifyInstallContext({
      shopDomain: "generation.myshopify.com",
      accessToken: "shpat_generation",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessE,
    });
    const reconnectCalls = { webhooks: 0, pixel: 0 };
    const reconnectingSideEffects: ShopifyInstallSideEffects = {
      async registerWebhooks() {
        reconnectCalls.webhooks += 1;
        // The business is reconnected to a DIFFERENT shop while this call is in
        // flight; the token still in hand belongs to the previous grant.
        await upsertIntegration({
          businessId: businessE,
          provider: "shopify",
          status: "connected",
          providerAccountId: "reconnected.myshopify.com",
          providerAccountName: "Reconnected",
          accessToken: "shpat_reconnected",
        });
        return { created: [] };
      },
      async registerPixel() {
        reconnectCalls.pixel += 1;
        return { pixelId: "px_should_not_exist" };
      },
    };
    const generationResult = await finalizeShopifyInstall({
      token: generationContext.token,
      businessId: businessE,
      sessionId,
      userId: ownerId,
      sideEffects: reconnectingSideEffects,
    });
    assert(
      generationResult.ok &&
        generationResult.webhooks.status === "registered" &&
        generationResult.pixel.status === "refused" &&
        generationResult.pixel.code === "shopify_connection_changed",
      `S9: a provider mutation ran after the connection moved: ${JSON.stringify(generationResult)}`,
    );
    assert(
      reconnectCalls.pixel === 0,
      "S9: the pixel was created under a credential the business had already replaced.",
    );

    // The second install of the SAME shop must not create a second pixel:
    // `webPixelCreate` is a create, and two pixels means every order counted
    // twice.
    const businessF = await makeBusiness("Install target F");
    const pixelRecorder = recordingSideEffects();
    for (const attempt of [1, 2]) {
      const installContext = await createShopifyInstallContext({
        shopDomain: "pixel.myshopify.com",
        accessToken: `shpat_pixel_${attempt}`,
        sessionId,
        userId: ownerId,
        preferredBusinessId: businessF,
      });
      const outcome = await finalizeShopifyInstall({
        token: installContext.token,
        businessId: businessF,
        sessionId,
        userId: ownerId,
        sideEffects: pixelRecorder.sideEffects,
      });
      assert(outcome.ok, `S9: install attempt ${attempt} failed: ${JSON.stringify(outcome)}`);
      assert(
        attempt === 1
          ? outcome.pixel.status === "registered"
          : outcome.pixel.status === "already_registered",
        `S9: install attempt ${attempt} reported pixel status ${outcome.pixel.status}.`,
      );
    }
    assert(
      pixelRecorder.calls.pixel.length === 1 && pixelRecorder.calls.webhooks.length === 2,
      `S9: two installs of the same shop created ${pixelRecorder.calls.pixel.length} pixels; exactly one is the contract, while the idempotent webhook registration is expected to run each time (${pixelRecorder.calls.webhooks.length}).`,
    );
    const marker = await observer.query<{ shop_domain: string | null }>(
      `SELECT credential.metadata #>> '{shopifyCustomerEventsPixel,shopDomain}' AS shop_domain
       FROM provider_connections connection
       JOIN integration_credentials credential
         ON credential.provider_connection_id = connection.id
       WHERE connection.business_id = $1 AND connection.provider = 'shopify'`,
      [businessF],
    );
    assert(
      marker.rows[0]?.shop_domain === "pixel.myshopify.com",
      `S9: the completed pixel registration was not recorded durably: ${JSON.stringify(marker.rows[0])}`,
    );
    console.log(
      `${LABEL} S9 PASS generation binding: a reconnect landing mid-install refuses the remaining provider mutation with 0 calls under the superseded credential, and a second install of the same shop reuses the recorded registration so exactly 1 customer-events pixel is ever created`,
    );

    // ── S10. The stored token is CIPHERTEXT, and only ciphertext ───────────
    //
    // The table held a live Shopify Admin API token in the clear while the very
    // same secret was encrypted the moment it became an integration credential.
    // A dump, a backup, a replica or one SELECT was a working store credential.
    const AT_REST_SECRET = "shpat_at_rest_secret";
    const atRestContext = await createShopifyInstallContext({
      shopDomain: "atrest.myshopify.com",
      accessToken: AT_REST_SECRET,
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessB,
    });
    assert(
      atRestContext.access_token === AT_REST_SECRET,
      "S10: the writer did not hand its own caller back a usable token.",
    );
    await assertEncryptedAtRest("S10", atRestContext.token, AT_REST_SECRET);
    // Not just "this row": the token bytes must not appear in ANY row, which is
    // what a `pg_dump | grep` would find.
    const leakedRows = Number(
      (
        await observer.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM shopify_install_contexts
           WHERE access_token LIKE '%' || $1 || '%'`,
          [AT_REST_SECRET],
        )
      ).rows[0]!.count,
    );
    assert(
      leakedRows === 0,
      `S10: the plaintext token appears in ${leakedRows} stored column value(s).`,
    );
    const strayPlaintext = await plaintextRowCount();
    assert(
      strayPlaintext === 0,
      `S10: ${strayPlaintext} row(s) written by this seam's real installs hold an unencrypted token.`,
    );
    console.log(
      `${LABEL} S10 PASS encrypted at rest: a context created through the real writer stores an enc:v1 value that contains none of the token's bytes, the round trip returns the original, and 0 of the rows this seam's installs wrote hold plaintext`,
    );

    // ── S11. Rows written BEFORE this change are converted ─────────────────
    //
    // Every row already in production is plaintext. The change is worth nothing
    // if those rows keep their plaintext, so the migration converts them — and
    // the post-migration contract has to REFUSE the pre-conversion state, or it
    // is not proving anything about the conversion.
    const legacyGrants = [
      { token: "legacy-install-token-1", secret: "shpat_legacy_one" },
      { token: "legacy-install-token-2", secret: "shpat_legacy_two" },
      { token: "legacy-install-token-3", secret: "shpat_legacy_three" },
    ];
    for (const grant of legacyGrants) {
      await client.query(
        `INSERT INTO shopify_install_contexts (token, shop_domain, access_token, expires_at)
         VALUES ($1, $2, $3, now() + interval '30 minutes')`,
        [grant.token, "legacy.myshopify.com", grant.secret],
      );
    }
    assert(
      (await plaintextRowCount()) === legacyGrants.length,
      "S11: the legacy fixture did not land as plaintext, so the conversion would prove nothing.",
    );
    const refusedWithPlaintext = await verifyMigrationSchemaContract().then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    assert(
      refusedWithPlaintext != null &&
        refusedWithPlaintext.includes("shopify_install_contexts.access_token"),
      `S11: the post-migration contract ACCEPTED ${legacyGrants.length} plaintext shop credentials.`,
    );

    resetMigrationLatchForSeams();
    await runMigrations({ force: true, reason: "shopify_install_seam_legacy" });

    assert(
      (await plaintextRowCount()) === 0,
      "S11: the migration ran and left plaintext tokens behind.",
    );
    for (const grant of legacyGrants) {
      await assertEncryptedAtRest("S11", grant.token, grant.secret);
    }
    await verifyMigrationSchemaContract();
    console.log(
      `${LABEL} S11 PASS legacy conversion: ${legacyGrants.length} pre-existing plaintext grants make the schema contract refuse, the real migration converts every one in place, each still decrypts to the token it was written with, and the contract then verifies clean`,
    );

    // ── S12. Interrupted conversion, re-run, and idempotency ───────────────
    //
    // A conversion that only works when it runs to completion is a conversion
    // that leaves plaintext behind the first time the process is killed. The
    // interruption here is real work stopped part-way, not a simulated one: the
    // step is asked for one batch and no more.
    const sql = db.getDb();
    const interruptedGrants = Array.from({ length: 6 }, (_, index) => ({
      token: `interrupted-install-token-${index + 1}`,
      secret: `shpat_interrupted_${index + 1}`,
    }));
    for (const grant of interruptedGrants) {
      await client.query(
        `INSERT INTO shopify_install_contexts (token, shop_domain, access_token, expires_at)
         VALUES ($1, $2, $3, now() + interval '30 minutes')`,
        [grant.token, "interrupted.myshopify.com", grant.secret],
      );
    }
    assert(
      (await plaintextRowCount()) === interruptedGrants.length,
      "S12: the interrupted-conversion fixture did not land as plaintext.",
    );

    const firstPass = await encryptShopifyInstallContextAccessTokens(sql, {
      batchSize: 2,
      maxBatches: 1,
    });
    assert(
      firstPass.interrupted &&
        firstPass.converted === 2 &&
        firstPass.remaining === interruptedGrants.length - 2,
      `S12: the interrupted pass converted ${firstPass.converted} and left ${firstPass.remaining}; 2 and ${interruptedGrants.length - 2} is the contract.`,
    );

    // The half-converted table must be fully READABLE. During a real
    // interruption the application keeps serving out of exactly this state.
    let encryptedMidway = 0;
    for (const grant of interruptedGrants) {
      const stored = await rawStoredToken(grant.token);
      assert(stored != null, "S12: the interrupted conversion deleted a row.");
      if (stored.startsWith("enc:v1:")) {
        encryptedMidway += 1;
        assert(
          !stored.includes(grant.secret),
          "S12: a converted row still contains its plaintext token.",
        );
      } else {
        assert(
          stored === grant.secret,
          "S12: an unconverted row was rewritten into something that is neither its plaintext nor ciphertext.",
        );
      }
      const readBack = await getShopifyInstallContext(grant.token);
      assert(
        readBack?.access_token === grant.secret,
        "S12: a row became unreadable across the interrupted conversion.",
      );
    }
    assert(
      encryptedMidway === 2,
      `S12: ${encryptedMidway} rows are ciphertext after a one-batch pass; 2 is the contract.`,
    );

    const secondPass = await encryptShopifyInstallContextAccessTokens(sql, {
      batchSize: 2,
    });
    assert(
      !secondPass.interrupted &&
        secondPass.converted === interruptedGrants.length - 2 &&
        secondPass.remaining === 0,
      `S12: the re-run converted ${secondPass.converted} and left ${secondPass.remaining}; ${interruptedGrants.length - 2} and 0 is the contract.`,
    );

    // Byte-identity across a third run is what proves the step SKIPPED the
    // encrypted rows rather than re-encrypting them: a re-encryption produces a
    // fresh random IV, so the bytes would change even though it still decrypts.
    const settled = new Map<string, string>();
    for (const grant of interruptedGrants) {
      settled.set(grant.token, (await rawStoredToken(grant.token))!);
    }
    const thirdPass = await encryptShopifyInstallContextAccessTokens(sql);
    assert(
      thirdPass.converted === 0 && thirdPass.remaining === 0,
      `S12: re-running a finished conversion converted ${thirdPass.converted} row(s).`,
    );
    for (const grant of interruptedGrants) {
      assert(
        (await rawStoredToken(grant.token)) === settled.get(grant.token),
        "S12: re-running the conversion rewrote an already-encrypted value.",
      );
      await assertEncryptedAtRest("S12", grant.token, grant.secret);
    }
    console.log(
      `${LABEL} S12 PASS crash and retry: a conversion stopped after 1 of 3 batches leaves 2 encrypted and ${interruptedGrants.length - 2} plaintext with all ${interruptedGrants.length} still readable, the re-run finishes the remaining ${interruptedGrants.length - 2}, and a third run converts 0 while every stored value stays byte-identical and still decrypts to its original`,
    );

    // ── S13. No key: refuse, do not degrade ────────────────────────────────
    //
    // "Encrypt if we can" is how a plaintext credential gets written by code
    // that believes it encrypts. Every path refuses instead: the writer creates
    // no row, the reader raises rather than handing back a base64 blob that
    // would be sent to Shopify as a bearer token, and the conversion fails the
    // migration rather than silently skipping — a skip leaves the plaintext
    // there forever and reports success.
    const totalRowCount = async () =>
      Number(
        (
          await observer!.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count FROM shopify_install_contexts`,
          )
        ).rows[0]!.count,
      );
    await client.query(
      `INSERT INTO shopify_install_contexts (token, shop_domain, access_token, expires_at)
       VALUES ($1, $2, $3, now() + interval '30 minutes')`,
      ["no-key-install-token", "nokey.myshopify.com", "shpat_no_key_legacy"],
    );
    const rowsBeforeKeyless = await totalRowCount();
    const savedKey = process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;
    delete process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;

    const refusedCreate = await createShopifyInstallContext({
      shopDomain: "keyless.myshopify.com",
      accessToken: "shpat_keyless",
      sessionId,
      userId: ownerId,
      preferredBusinessId: businessB,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    assert(
      refusedCreate instanceof Error &&
        /INTEGRATION_TOKEN_ENCRYPTION_KEY/.test(refusedCreate.message),
      "S13: creating a context without an encryption key did not fail.",
    );
    assert(
      (await totalRowCount()) === rowsBeforeKeyless,
      "S13: the refused create still wrote a row.",
    );

    const refusedRead = await getShopifyInstallContext(
      interruptedGrants[0]!.token,
    ).then(
      (value) => value,
      (error: unknown) => error,
    );
    assert(
      refusedRead instanceof Error &&
        /INTEGRATION_TOKEN_ENCRYPTION_KEY/.test(refusedRead.message),
      "S13: reading an encrypted context without a key returned a value instead of raising.",
    );

    const refusedConversion = await encryptShopifyInstallContextAccessTokens(
      sql,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    assert(
      refusedConversion instanceof Error &&
        /INTEGRATION_TOKEN_ENCRYPTION_KEY/.test(refusedConversion.message),
      "S13: the conversion SKIPPED its work instead of failing when the key was absent.",
    );
    assert(
      (await plaintextRowCount()) === 1,
      "S13: the refused conversion changed rows on its way out.",
    );

    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY = savedKey;
    const recovered = await encryptShopifyInstallContextAccessTokens(sql);
    assert(
      recovered.converted === 1 && recovered.remaining === 0,
      `S13: with the key restored the conversion converted ${recovered.converted} row(s) and left ${recovered.remaining}.`,
    );
    await assertEncryptedAtRest(
      "S13",
      "no-key-install-token",
      "shpat_no_key_legacy",
    );
    assert(
      (await plaintextRowCount()) === 0,
      "S13: plaintext survived the whole seam.",
    );
    await verifyMigrationSchemaContract();
    console.log(
      `${LABEL} S13 PASS key absent: creating a context fails and writes 0 rows, reading an encrypted context raises instead of returning ciphertext, the conversion fails rather than skipping its 1 outstanding row, and restoring the key converts that row with 0 plaintext left in the table`,
    );

    // ── S14. Legacy plaintext in integration_credentials ────────────────────
    //
    // Production held two live Google OAuth REFRESH tokens here in plaintext,
    // three months old. `upsertIntegration` has encrypted on write for a while,
    // but a refresh token is only re-persisted when the principal reconnects, so
    // nothing had rewritten them — and the daily backup now dumps the whole
    // database, which puts them in every artifact from here on.
    {
      const { encryptLegacyIntegrationCredentials } = await import("@/lib/migrations");
      const { getDb: getAppDb } = await import("@/lib/db");
      const { decryptIntegrationSecret } = await import("@/lib/integration-secrets");

      const connection = await client.query<{ id: string }>(
        `INSERT INTO provider_connections (business_id, provider, status, connected_at)
         VALUES ($1, 'ga4', 'connected', now()) RETURNING id::text AS id`,
        [await makeBusiness("Legacy credential holder")],
      );
      const secrets = {
        access: "s14-plaintext-access-token",
        refresh: "s14-plaintext-refresh-token",
      };
      await client.query(
        `INSERT INTO integration_credentials (provider_connection_id, access_token, refresh_token, scopes)
         VALUES ($1::uuid, $2, $3, 'analytics.readonly')`,
        [connection.rows[0]!.id, secrets.access, secrets.refresh],
      );

      // The contract must REFUSE while the plaintext is there. It signals by
      // throwing, so accepting is the silent outcome to guard against.
      const before = await verifyMigrationSchemaContract().then(
        () => null,
        (error: unknown) => error as { failures?: Array<{ kind: string; object: string }> },
      );
      assert(
        before?.failures?.some(
          (f) =>
            f.kind === "secret_at_rest" &&
            f.object === "integration_credentials.refresh_token",
        ) === true,
        `S14: the schema contract accepted a plaintext refresh token at rest.`,
      );

      const first = await encryptLegacyIntegrationCredentials(getAppDb() as never);
      // Idempotent: a second pass has nothing left to do.
      const second = await encryptLegacyIntegrationCredentials(getAppDb() as never);
      assert(
        first.converted === 2 && first.remaining === 0 && second.converted === 0,
        `S14: conversion was not idempotent (first=${JSON.stringify(first)} second=${JSON.stringify(second)}).`,
      );

      const stored = await client.query<{ access_token: string; refresh_token: string }>(
        `SELECT access_token, refresh_token FROM integration_credentials
         WHERE provider_connection_id = $1::uuid`,
        [connection.rows[0]!.id],
      );
      const row = stored.rows[0]!;
      assert(
        row.access_token.startsWith("enc:v1:") && row.refresh_token.startsWith("enc:v1:"),
        `S14: a stored credential carries no enc:v1 prefix after conversion.`,
      );
      assert(
        !row.access_token.includes(secrets.access) && !row.refresh_token.includes(secrets.refresh),
        `S14: the ciphertext still contains the plaintext bytes.`,
      );
      assert(
        decryptIntegrationSecret(row.access_token) === secrets.access &&
          decryptIntegrationSecret(row.refresh_token) === secrets.refresh,
        `S14: a converted credential no longer decrypts to what it was written with.`,
      );

      // ...and now it must pass outright rather than throw.
      const after = await verifyMigrationSchemaContract().then(
        () => null,
        (error: unknown) => error,
      );
      assert(
        after === null,
        `S14: the contract still refuses after conversion: ${String(after)}`,
      );

      console.log(
        `${LABEL} S14 PASS legacy credentials: a plaintext access AND refresh token make the schema contract refuse, one pass converts both in place with the ciphertext containing none of the original bytes, both still decrypt to what they were written with, a second pass converts 0, and the contract then verifies clean`,
      );
    }

    // S15-S17 use the real database and actual lifecycle transports with a
    // strictly local simulated Shopify token endpoint. No provider credentials
    // or network calls leave this process.
    {
      const { resolveShopifyIntegration, resolveBoundShopifyAccessToken } = await import("@/lib/shopify/credential-lifecycle");
      const expiringBusiness = await makeBusiness("Expiring fixture");
      const shopDomain = "expiring-fixture.myshopify.com";
      const expiry = new Date(Date.now() + 3_600_000);
      const refreshExpiry = new Date(Date.now() + 7_776_000_000);
      const context = await createShopifyInstallContext({
        shopDomain, accessToken: "fixture-access", refreshToken: "fixture-refresh",
        tokenExpiresAt: expiry, refreshTokenExpiresAt: refreshExpiry,
        scopes: "read_orders", sessionId, preferredBusinessId: expiringBusiness,
      });
      const rawContext = await observer.query<{ access_token: string; refresh_token: string }>(
        "SELECT access_token, refresh_token FROM shopify_install_contexts WHERE token = $1", [context.token],
      );
      assert(rawContext.rows[0]?.access_token.startsWith("enc:v1:") &&
        rawContext.rows[0]?.refresh_token.startsWith("enc:v1:"), "S15: pending pair was not encrypted");
      // Force a database write failure *after* the destructive claim. The
      // entire transaction must roll back; the same onboarding can retry.
      await client.query(`CREATE FUNCTION fixture_reject_expiring_insert() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture credential insert refused'; END $$`);
      await client.query(`CREATE TRIGGER fixture_reject_expiring_insert BEFORE INSERT ON integration_credentials
        FOR EACH ROW EXECUTE FUNCTION fixture_reject_expiring_insert()`);
      const failed = await finalizeShopifyInstall({token:context.token,businessId:expiringBusiness,
        sessionId,sideEffects:recordingSideEffects().sideEffects}).then(result => !result.ok && result.failure.retryable && result.failure.grant==="restored", () => false);
      await client.query("DROP TRIGGER fixture_reject_expiring_insert ON integration_credentials");
      await client.query("DROP FUNCTION fixture_reject_expiring_insert()");
      assert(failed && await contextCount(context.token) === 1 && !await getIntegration(expiringBusiness,"shopify"),
        "S15: failed expiring claim was not rolled back");
      const recorder = recordingSideEffects();
      // Bookkeeping errors must occur after the credential commits, not poison
      // the enclosing transaction and falsely report a saved pair.
      await client.query(`CREATE FUNCTION fixture_reject_bookkeeping() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture optional bookkeeping refused'; END $$`);
      await client.query(`CREATE TRIGGER fixture_reject_bookkeeping BEFORE UPDATE ON businesses
        FOR EACH ROW EXECUTE FUNCTION fixture_reject_bookkeeping()`);
      const outcomes = await Promise.all([1,2].map(() => finalizeShopifyInstall({ token:context.token,
        businessId:expiringBusiness,sessionId,sideEffects:recorder.sideEffects })));
      await client.query("DROP TRIGGER fixture_reject_bookkeeping ON businesses");
      await client.query("DROP FUNCTION fixture_reject_bookkeeping()");
      assert(outcomes.filter(x=>x.ok).length === 1 && recorder.calls.webhooks.length === 1 &&
        recorder.calls.pixel.length === 1 && await contextCount(context.token) === 0,
        "S15: concurrent pending finalization did not converge");
      const connection = await getIntegration(expiringBusiness,"shopify");
      assert(connection?.refresh_token === "fixture-refresh" && connection.token_expires_at &&
        connection.refresh_token_expires_at, "S15: pair or independent expiry was lost");
      console.log(`${LABEL} S15 PASS expiring claim rollback, single winner, encrypted pair and both expiries`);

      // Expire the fixture access grant in the database, model a lost remote
      // response and real failed DB write, then verify the previously stored
      // refresh is replayed and concurrent reads converge into the same pair.
      await client.query("UPDATE integration_credentials SET token_expires_at = now() - interval '1 minute' WHERE provider_connection_id = $1",[connection.id]);
      const originalFetch = globalThis.fetch;
      const oldShopifyClientId=process.env.SHOPIFY_CLIENT_ID;
      const oldShopifySecret=process.env.SHOPIFY_CLIENT_SECRET;
      process.env.SHOPIFY_CLIENT_ID="synthetic-fixture-app";
      process.env.SHOPIFY_CLIENT_SECRET="synthetic-fixture-secret";
      const refreshCalls: string[] = [];
      let loseResponse = true;
      let scopesChanged = false;
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        assert(String(url).startsWith("https://"+shopDomain+"/admin/oauth/access_token"),
          "S16: unexpected simulated provider endpoint");
        const body = init?.body as URLSearchParams;
        assert(body.get("grant_type") === "refresh_token","S16: not refresh transport");
        refreshCalls.push(body.get("refresh_token") === "fixture-refresh" ? "original" :
          body.get("refresh_token") === "fixture-new-refresh" ? "current" : "unexpected");
        if(loseResponse) {loseResponse=false; throw new Error("fixture response lost");}
        return new Response(JSON.stringify({access_token:scopesChanged?"fixture-quarantined-access":"fixture-new-access",
          refresh_token:scopesChanged?"fixture-quarantined-refresh":"fixture-new-refresh",
          expires_in:3600,refresh_token_expires_in:7776000,scope:scopesChanged?"read_orders,read_products":"read_orders"}),{status:200});
      }) as typeof fetch;
      try {
        const lost = await resolveShopifyIntegration(expiringBusiness).then(()=>false,()=>true);
        assert(lost && (await getIntegration(expiringBusiness,"shopify"))?.refresh_token==="fixture-refresh",
          "S16: lost refresh response changed the durable grant");
        await client.query(`CREATE FUNCTION fixture_reject_expiring_update() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture credential update refused'; END $$`);
        await client.query(`CREATE TRIGGER fixture_reject_expiring_update BEFORE UPDATE ON integration_credentials
          FOR EACH ROW EXECUTE FUNCTION fixture_reject_expiring_update()`);
        const rejected = await resolveShopifyIntegration(expiringBusiness).then(()=>false,()=>true);
        await client.query("DROP TRIGGER fixture_reject_expiring_update ON integration_credentials");
        await client.query("DROP FUNCTION fixture_reject_expiring_update()");
        assert(rejected && (await getIntegration(expiringBusiness,"shopify"))?.refresh_token==="fixture-refresh",
          "S16: failed durable update changed the grant");
        const renewed = await Promise.all([1,2,3].map(()=>resolveShopifyIntegration(expiringBusiness)));
        assert(renewed.every(row=>row?.access_token==="fixture-new-access" && row.refresh_token==="fixture-new-refresh" &&
          row.connection_generation===connection.connection_generation) &&
          refreshCalls.length===3 && refreshCalls.every(call=>call==="original"), "S16: refresh lock/replay failed");
        const stored = await observer.query<{ access_token:string; refresh_token:string }>(
          "SELECT access_token,refresh_token FROM integration_credentials WHERE provider_connection_id=$1",[connection.id]);
        assert(stored.rows[0]?.access_token.startsWith("enc:v1:") && stored.rows[0]?.refresh_token.startsWith("enc:v1:"),
          "S16: rotated provider pair is not encrypted");
        console.log(`${LABEL} S16 PASS lost response, DB write rollback, three concurrent resolvers, one persisted generation-fenced rotation`);

        await client.query("UPDATE integration_credentials SET token_expires_at = now() - interval '1 minute' WHERE provider_connection_id = $1",[connection.id]);
        await db.runDbTransaction(async () => {
          await db.getDb()`SELECT id FROM provider_connections WHERE id = ${connection.id} FOR UPDATE`;
          const denied = await resolveShopifyIntegration(expiringBusiness).then(()=>false,error=>
            error instanceof Error && error.message.includes("outside a caller database transaction"));
          assert(denied && refreshCalls.length===3,"S17: caller holding authority lock entered remote exchange");
        });
        console.log(`${LABEL} S17 PASS caller-held row lock refuses nested credential exchange before network`);
        // A real second client holds the same per-shop advisory lock; verify
        // pg_stat_activity sees the worker waiting before committing a same-
        // shop reconnect. The worker must then refuse before provider refresh.
        await locker.query("BEGIN");
        await locker.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["shopify-offline:"+shopDomain]);
        try {
          const stale = resolveBoundShopifyAccessToken({businessId:expiringBusiness,shopDomain,
            connectionGeneration:`${connection.connection_generation}:connected`,accessToken:"fixture-new-access"})
            .then(()=>false,error=>error instanceof Error && error.message.includes("changed before rotation"));
          let blocked=false;
          for(let attempt=0;attempt<100;attempt++){
            const waiting=await observer.query<{waiting:boolean}>(
              "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock%' AND pid<>pg_backend_pid()) AS waiting");
            if(waiting.rows[0]?.waiting){blocked=true;break;}
            await new Promise(resolve=>setTimeout(resolve,25));
          }
          assert(blocked,"S18: resolver never reached the real advisory lock");
          await client.query("UPDATE provider_connections SET connection_generation=connection_generation+1 WHERE id=$1",[connection.id]);
          await locker.query("COMMIT");
          assert(await stale && refreshCalls.length===3,"S18: stale bound page rotated the replacement grant");
          console.log(`${LABEL} S18 PASS real concurrent reconnect while waiting on the advisory lock refused before network refresh`);
        } finally {
          await locker.query("ROLLBACK").catch(()=>undefined);
        }

        scopesChanged=true;
        const quarantined = await resolveShopifyIntegration(expiringBusiness).then(()=>false,error=>
          error instanceof Error && error.message.includes("reauthorization is required"));
        const errorGrant = await getIntegration(expiringBusiness,"shopify");
        assert(quarantined && errorGrant?.status==="error" && errorGrant.error_message==="shopify_scope_review_required" &&
          errorGrant.access_token==="fixture-quarantined-access" && errorGrant.refresh_token==="fixture-quarantined-refresh" &&
          errorGrant.scopes==="read_orders,read_products" && Number(errorGrant.connection_generation)===Number(connection.connection_generation)+2 &&
          await resolveShopifyIntegration(expiringBusiness).then(()=>false,e=>e instanceof Error && e.message.includes("reauthorization is required")) && Number(refreshCalls.length)===4 && String(refreshCalls[3])==="current",
          "S19: changed scope response was not durably quarantined");
        await upsertIntegration({businessId:expiringBusiness,provider:"shopify",status:"connected",providerAccountId:shopDomain,
          accessToken:"fixture-deliberate-reconnect",refreshToken:"fixture-deliberate-refresh",scopes:"read_orders",
          tokenExpiresAt:new Date(Date.now()+3_600_000),refreshTokenExpiresAt:new Date(Date.now()+7_776_000_000)});
        const reconnected=await resolveShopifyIntegration(expiringBusiness);
        assert(reconnected?.status==="connected" && reconnected.access_token==="fixture-deliberate-reconnect" &&
          Number(reconnected.connection_generation)===Number(errorGrant.connection_generation)+1 && Number(refreshCalls.length)===4,
          "S19: deliberate reauthorization did not restore the intended grant");
        console.log(`${LABEL} S19 PASS changed scopes preserved and quarantined rotated pair; only deliberate reconnect restores use`);

        const redactShop="redact-fixture.myshopify.com", foreignShop="foreign-fixture.myshopify.com";
        const pendingA=await createShopifyInstallContext({shopDomain:redactShop,accessToken:"fixture-delete-access",refreshToken:"fixture-delete-refresh",
          tokenExpiresAt:expiry,refreshTokenExpiresAt:refreshExpiry,sessionId});
        const pendingB=await createShopifyInstallContext({shopDomain:foreignShop,accessToken:"fixture-keep-access",refreshToken:"fixture-keep-refresh",
          tokenExpiresAt:expiry,refreshTokenExpiresAt:refreshExpiry,sessionId});
        const {NextRequest}=await import("next/server");
        const {createHmac}=await import("node:crypto");
        const {POST}=await import("@/app/api/webhooks/shopify/shop-redact/route");
        const redactBody=JSON.stringify({shop_domain:redactShop,shop_id:123});
        const unsigned=await POST(new NextRequest("https://fixture.invalid/api/webhooks/shopify/shop-redact",
          {method:"POST",body:redactBody}));
        assert(unsigned.status===401 && await contextCount(pendingA.token)===1 && await contextCount(pendingB.token)===1,
          "S20: unsigned redaction touched pending grant");
        const signed=await POST(new NextRequest("https://fixture.invalid/api/webhooks/shopify/shop-redact",
          {method:"POST",body:redactBody,headers:{"x-shopify-hmac-sha256":createHmac("sha256","synthetic-fixture-secret").update(redactBody).digest("base64")}}));
        assert(signed.status===200 && await contextCount(pendingA.token)===0 && await contextCount(pendingB.token)===1 &&
          (await getIntegration(expiringBusiness,"shopify"))?.status==="connected",
          "S20: authenticated redaction failed exact-shop pending token isolation");
        console.log(`${LABEL} S20 PASS authenticated exact-shop pending credential redaction leaves foreign shop and connection untouched`);
        const sameActor=await findResumableShopifyInstallContext({shopDomain:foreignShop,sessionId,userId:ownerId});
        const otherActor=await findResumableShopifyInstallContext({shopDomain:foreignShop,sessionId:strangerSessionId,userId:strangerId});
        const actorlessShop="proof-fixture.myshopify.com";
        const actorless=await createShopifyInstallContext({shopDomain:actorlessShop,accessToken:"fixture-proof-access",
          refreshToken:"fixture-proof-refresh",tokenExpiresAt:expiry,refreshTokenExpiresAt:refreshExpiry});
        const {buildShopifyInstallProof}=await import("@/lib/shopify/install-context-access");
        const proved=await findResumableShopifyInstallContext({shopDomain:actorlessShop,installProof:buildShopifyInstallProof(actorless.token)});
        const wrongProof=await findResumableShopifyInstallContext({shopDomain:actorlessShop,installProof:"wrong-proof"});
        assert(sameActor?.token===pendingB.token && !otherActor && proved?.token===actorless.token && !wrongProof,
          "S21: pending resume lacked exact actor or browser proof isolation");
        console.log(`${LABEL} S21 PASS pending resume permits exact actor/original proof only, never rotates credential`);
      } finally {
        globalThis.fetch=originalFetch;
        if(oldShopifyClientId==null) delete process.env.SHOPIFY_CLIENT_ID; else process.env.SHOPIFY_CLIENT_ID=oldShopifyClientId;
        if(oldShopifySecret==null) delete process.env.SHOPIFY_CLIENT_SECRET; else process.env.SHOPIFY_CLIENT_SECRET=oldShopifySecret;
      }
    }

    console.log(`${LABEL} PASS`);
  } catch (error) {
    if (fs.existsSync(logFile)) {
      console.error(
        `${LABEL} log tail:\n${fs
          .readFileSync(logFile, "utf8")
          .split(/\r?\n/)
          .slice(-30)
          .join("\n")}`,
      );
    }
    throw error;
  } finally {
    await locker?.query("ROLLBACK").catch(() => undefined);
    await client?.end().catch(() => undefined);
    await observer?.end().catch(() => undefined);
    await locker?.end().catch(() => undefined);
    resetDbClientCache?.();
    if (started) {
      spawnSync(path.join(bin, "pg_ctl"), ["-D", dataDir, "-m", "immediate", "stop"], {
        encoding: "utf8",
      });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    if (previousDatabaseUrl == null) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
