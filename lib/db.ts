import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { logStartupEvent } from "@/lib/startup-diagnostics";
import { isDbJitDisabledInScope } from "@/lib/db-jit-scope";

const DEFAULT_WEB_DB_TIMEOUT_MS = 8_000;
const DEFAULT_WORKER_DB_TIMEOUT_MS = 30_000;
const DEFAULT_WEB_DB_POOL_MAX = 10;
const DEFAULT_WORKER_DB_POOL_MAX = 12;
const DEFAULT_DB_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_DB_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_DB_RETRY_ATTEMPTS = 4;
const DEFAULT_DB_RETRY_BACKOFF_MS = 400;
const DEFAULT_DB_RETRY_MAX_BACKOFF_MS = 4_000;
const DEFAULT_DB_APPLICATION_NAME = "omniads";

type DbRow = Record<string, any>;

export type DbRuntimeRole = "web" | "worker";

export interface DbRuntimeSettings {
  runtime: DbRuntimeRole;
  applicationName: string;
  poolMax: number;
  queryTimeoutMs: number;
  connectionTimeoutMs: number;
  idleTimeoutMs: number;
  maxLifetimeSeconds: number | null;
  statementTimeoutMs: number | null;
  idleInTransactionSessionTimeoutMs: number | null;
  retryAttempts: number;
  retryBackoffMs: number;
  retryMaxBackoffMs: number;
  allowExitOnIdle: boolean;
}

export interface DbRuntimePoolSnapshot {
  max: number;
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  utilizationPercent: number;
  saturationState: "idle" | "busy" | "saturated";
  maxObservedWaitingCount: number;
  maxObservedUtilizationPercent: number;
  poolWaitEventCount: number;
  lastPoolWaitAt: string | null;
}

export interface DbRuntimeCountersSnapshot {
  queryCount: number;
  successCount: number;
  failureCount: number;
  retriedQueryCount: number;
  retryAttemptCount: number;
  retryableErrorCount: number;
  timeoutCount: number;
  connectionErrorCount: number;
  lastSuccessfulQueryAt: string | null;
  lastRetryableErrorAt: string | null;
  lastTimeoutAt: string | null;
  lastConnectionErrorAt: string | null;
}

export interface DbRuntimeErrorSnapshot {
  at: string;
  code: string | null;
  message: string;
  retryable: boolean;
  timeout: boolean;
  connection: boolean;
}

export interface DbRuntimeDiagnostics {
  sampledAt: string;
  runtime: DbRuntimeRole;
  applicationName: string;
  settings: DbRuntimeSettings;
  pool: DbRuntimePoolSnapshot;
  counters: DbRuntimeCountersSnapshot;
  lastError: DbRuntimeErrorSnapshot | null;
}

interface DbRuntimeMetrics extends DbRuntimeCountersSnapshot {
  lastError: DbRuntimeErrorSnapshot | null;
  maxObservedWaitingCount: number;
  maxObservedUtilizationPercent: number;
  poolWaitEventCount: number;
  lastPoolWaitAt: string | null;
}

export type DbClient = (<TRow extends DbRow = DbRow>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<TRow[]>) & {
  query: <TRow extends DbRow = DbRow>(
    queryText: string,
    params?: unknown[],
  ) => Promise<TRow[]>;
};

type DbQueryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

/** How `runDbTransaction` tells its executor where `SET LOCAL jit` is valid. */
type DbTransactionJitState = {
  /** BEGIN succeeded and neither COMMIT nor ROLLBACK has been sent. */
  open: boolean;
  /** `SET LOCAL jit = off` ran right after BEGIN, before any savepoint. */
  jitDisabledForWholeTransaction: boolean;
};

const dbTransactionStorage = new AsyncLocalStorage<DbClient>();

function nowIso() {
  return new Date().toISOString();
}

function isWorkerRuntime(env: NodeJS.ProcessEnv = process.env) {
  const workerMode = env.SYNC_WORKER_MODE?.trim().toLowerCase();
  return workerMode === "1" || workerMode === "true";
}

export function resolveDbRuntimeRole(
  env: NodeJS.ProcessEnv = process.env,
): DbRuntimeRole {
  return isWorkerRuntime(env) ? "worker" : "web";
}

function resolveRoleScopedRawValue(
  env: NodeJS.ProcessEnv,
  runtime: DbRuntimeRole,
  sharedKey: string,
) {
  const roleSpecificKey =
    runtime === "worker"
      ? sharedKey.replace(/^DB_/, "DB_WORKER_")
      : sharedKey.replace(/^DB_/, "DB_WEB_");
  return env[roleSpecificKey]?.trim() || env[sharedKey]?.trim() || null;
}

function parsePositiveNumber(value: string | null, fallback: number) {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalPositiveNumber(value: string | null) {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function resolveRoleScopedPositiveNumber(input: {
  env?: NodeJS.ProcessEnv;
  runtime?: DbRuntimeRole;
  sharedKey: string;
  fallback: number;
}) {
  const env = input.env ?? process.env;
  const runtime = input.runtime ?? resolveDbRuntimeRole(env);
  return parsePositiveNumber(
    resolveRoleScopedRawValue(env, runtime, input.sharedKey),
    input.fallback,
  );
}

function resolveRoleScopedOptionalPositiveNumber(input: {
  env?: NodeJS.ProcessEnv;
  runtime?: DbRuntimeRole;
  sharedKey: string;
}) {
  const env = input.env ?? process.env;
  const runtime = input.runtime ?? resolveDbRuntimeRole(env);
  return parseOptionalPositiveNumber(
    resolveRoleScopedRawValue(env, runtime, input.sharedKey),
  );
}

function resolveDbApplicationName(
  env: NodeJS.ProcessEnv,
  runtime: DbRuntimeRole,
) {
  const roleSpecific =
    runtime === "worker"
      ? env.DB_WORKER_APPLICATION_NAME?.trim()
      : env.DB_WEB_APPLICATION_NAME?.trim();
  if (roleSpecific) return roleSpecific;
  const raw = env.DB_APPLICATION_NAME?.trim() || DEFAULT_DB_APPLICATION_NAME;
  return raw.includes(runtime) ? raw : `${raw}-${runtime}`;
}

export function resolveDbTimeoutMs(env: NodeJS.ProcessEnv = process.env) {
  const runtime = resolveDbRuntimeRole(env);
  return resolveRoleScopedPositiveNumber({
    env,
    runtime,
    sharedKey: "DB_QUERY_TIMEOUT_MS",
    fallback:
      runtime === "worker"
        ? DEFAULT_WORKER_DB_TIMEOUT_MS
        : DEFAULT_WEB_DB_TIMEOUT_MS,
  });
}

export function resolveDbPoolMax(env: NodeJS.ProcessEnv = process.env) {
  const runtime = resolveDbRuntimeRole(env);
  return resolveRoleScopedPositiveNumber({
    env,
    runtime,
    sharedKey: "DB_POOL_MAX",
    fallback:
      runtime === "worker"
        ? DEFAULT_WORKER_DB_POOL_MAX
        : DEFAULT_WEB_DB_POOL_MAX,
  });
}

export function resolveDbRuntimeSettings(
  env: NodeJS.ProcessEnv = process.env,
): DbRuntimeSettings {
  const runtime = resolveDbRuntimeRole(env);
  return {
    runtime,
    applicationName: resolveDbApplicationName(env, runtime),
    poolMax: resolveDbPoolMax(env),
    queryTimeoutMs: resolveDbTimeoutMs(env),
    connectionTimeoutMs: resolveRoleScopedPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_CONNECTION_TIMEOUT_MS",
      fallback: DEFAULT_DB_CONNECTION_TIMEOUT_MS,
    }),
    idleTimeoutMs: resolveRoleScopedPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_IDLE_TIMEOUT_MS",
      fallback: DEFAULT_DB_IDLE_TIMEOUT_MS,
    }),
    maxLifetimeSeconds: resolveRoleScopedOptionalPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_MAX_LIFETIME_SECONDS",
    }),
    statementTimeoutMs: resolveRoleScopedOptionalPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_STATEMENT_TIMEOUT_MS",
    }),
    idleInTransactionSessionTimeoutMs: resolveRoleScopedOptionalPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_IDLE_IN_TRANSACTION_TIMEOUT_MS",
    }),
    retryAttempts: resolveRoleScopedPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_RETRY_ATTEMPTS",
      fallback: DEFAULT_DB_RETRY_ATTEMPTS,
    }),
    retryBackoffMs: resolveRoleScopedPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_RETRY_BACKOFF_MS",
      fallback: DEFAULT_DB_RETRY_BACKOFF_MS,
    }),
    retryMaxBackoffMs: resolveRoleScopedPositiveNumber({
      env,
      runtime,
      sharedKey: "DB_RETRY_MAX_BACKOFF_MS",
      fallback: DEFAULT_DB_RETRY_MAX_BACKOFF_MS,
    }),
    allowExitOnIdle: true,
  };
}

function buildDbStartupDetails(settings: DbRuntimeSettings) {
  return {
    runtime: settings.runtime,
    applicationName: settings.applicationName,
    poolMax: settings.poolMax,
    queryTimeoutMs: settings.queryTimeoutMs,
    connectionTimeoutMs: settings.connectionTimeoutMs,
    idleTimeoutMs: settings.idleTimeoutMs,
    maxLifetimeSeconds: settings.maxLifetimeSeconds,
    statementTimeoutMs: settings.statementTimeoutMs,
    idleInTransactionSessionTimeoutMs:
      settings.idleInTransactionSessionTimeoutMs,
    retryAttempts: settings.retryAttempts,
    retryBackoffMs: settings.retryBackoffMs,
    retryMaxBackoffMs: settings.retryMaxBackoffMs,
  };
}

function getDbTimeoutMs() {
  return resolveDbTimeoutMs(process.env);
}

function getDbPoolMax() {
  return resolveDbPoolMax(process.env);
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operation: string,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${operation} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      promise
        .finally(() => clearTimeout(timer))
        .catch(() => clearTimeout(timer));
    }),
  ]);
}

function sanitizeStatementTimeoutMs(timeoutMs: number) {
  return Math.max(1, Math.floor(Number.isFinite(timeoutMs) ? timeoutMs : 1));
}

const DB_DEADLINE_CLEANUP_ALLOWANCE_MS = 250;

function remainingDeadlineMs(deadlineAtMs: number, operation: string): number {
  const remaining = Math.floor(deadlineAtMs - Date.now());
  if (remaining <= 0) {
    throw new Error(`${operation} deadline exceeded.`);
  }
  return remaining;
}

async function connectPoolByDeadline(pool: Pool, deadlineAtMs: number) {
  const pending = pool.connect();
  let acquired = false;
  try {
    const client = await withTimeout(
      pending,
      remainingDeadlineMs(deadlineAtMs, "Database pool acquisition"),
      "Database pool acquisition",
    );
    acquired = true;
    return client;
  } finally {
    if (!acquired) {
      void pending.then((client) => {
        client.release(new Error("Database pool acquisition completed after its deadline."));
      }).catch(() => undefined);
    }
  }
}

function deadlineBoundClientQuery(
  client: Pick<PoolClient, "query">,
  deadlineAtMs: number,
  statementCapMs?: number,
): PoolClient["query"] {
  return (async (text: string, params?: unknown[]) => {
    // A transaction's absolute deadline must not overwrite its shorter per-
    // statement timeout. Otherwise the wrapper can reject while PostgreSQL
    // keeps executing (and holding locks) until the much later deadline.
    const remaining = () => Math.min(remainingDeadlineMs(deadlineAtMs, "Database operation"), statementCapMs ?? Infinity);
    const timeoutMs = remaining();
    await withTimeout(
      client.query(buildStatementTimeoutSql(timeoutMs)),
      timeoutMs,
      "Database migration timeout setup",
    );
    const queryTimeoutMs = remaining();
    return withTimeout(
      client.query(text, params),
      queryTimeoutMs,
      "Database migration query",
    );
  }) as PoolClient["query"];
}

export function buildStatementTimeoutSql(timeoutMs: number) {
  const safeTimeoutMs = sanitizeStatementTimeoutMs(timeoutMs);
  return `SET statement_timeout = ${safeTimeoutMs}`;
}

export function buildLocalStatementTimeoutSql(timeoutMs: number) {
  const safeTimeoutMs = sanitizeStatementTimeoutMs(timeoutMs);
  return `SET LOCAL statement_timeout = ${safeTimeoutMs}`;
}

async function executePoolQueryWithStatementTimeout<TRow extends DbRow = DbRow>(
  pool: Pool,
  queryText: string,
  params: unknown[],
  timeoutMs: number,
  deadlineAtMs?: number,
  disableJit = false,
) {
  const client = deadlineAtMs != null
    ? await connectPoolByDeadline(pool, deadlineAtMs)
    : await pool.connect();
  let statementTimeoutApplied = false;
  let releaseError: Error | undefined;
  try {
    const setupTimeoutMs = deadlineAtMs != null
      ? remainingDeadlineMs(deadlineAtMs, "Database query timeout setup")
      : timeoutMs;
    // The JIT request rides in the same simple-protocol round trip as the
    // timeout, and the cleanup below resets both before the lease returns.
    await withTimeout(
      client.query(
        disableJit
          ? `${buildStatementTimeoutSql(setupTimeoutMs)}; SET jit = off`
          : buildStatementTimeoutSql(setupTimeoutMs),
      ),
      setupTimeoutMs,
      "Database query timeout setup",
    );
    statementTimeoutApplied = true;
    const queryTimeoutMs = deadlineAtMs != null
      ? remainingDeadlineMs(deadlineAtMs, "Database query")
      : timeoutMs;
    return await withTimeout(
      client.query<TRow>(queryText, params.map(normalizeQueryValue)),
      queryTimeoutMs,
      "Database query",
    );
  } catch (error) {
    if (!statementTimeoutApplied) {
      // The SET may still be queued or may have failed after changing unknown
      // session state. Never return that lease to the pool as reusable.
      releaseError = error instanceof Error ? error : new Error(String(error));
    }
    throw error;
  } finally {
    if (statementTimeoutApplied) {
      try {
        await withTimeout(
          client.query(
            disableJit ? "RESET statement_timeout; RESET jit" : "RESET statement_timeout",
          ),
          deadlineAtMs != null ? DB_DEADLINE_CLEANUP_ALLOWANCE_MS : timeoutMs,
          "Database query session cleanup",
        );
      } catch (error) {
        releaseError =
          error instanceof Error ? error : new Error(String(error));
      }
    }
    client.release(releaseError);
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getDbErrorCode(error: unknown) {
  if (typeof error !== "object" || !error || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return code == null ? null : String(code);
}

function getDbErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error ?? "");
}

function isTimeoutDbError(error: unknown) {
  const message = getDbErrorMessage(error);
  const code = getDbErrorCode(error);
  return (
    code === "57014" ||
    message.includes("timed out after") ||
    message.includes("statement timeout") ||
    message.includes("Query read timeout") ||
    message.includes("timeout expired")
  );
}

function isConnectionDbError(error: unknown) {
  const message = getDbErrorMessage(error);
  const code = getDbErrorCode(error);
  return (
    code === "08001" ||
    code === "08006" ||
    code === "53300" ||
    code === "57P01" ||
    code === "57P02" ||
    code === "57P03" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    message.includes("Too many connections attempts") ||
    message.includes("server_login_retry") ||
    message.includes("partial pkt in login phase") ||
    message.includes("server login has been failing") ||
    message.includes("connection closed") ||
    message.includes("server conn crashed") ||
    message.includes("terminating connection") ||
    message.includes("Connection terminated unexpectedly") ||
    message.includes("timeout exceeded when trying to connect") ||
    message.includes("timeout expired")
  );
}

function isRetryableDbError(error: unknown) {
  const code = getDbErrorCode(error);
  return code === "XX000" || isConnectionDbError(error);
}

function classifyDbError(error: unknown) {
  const message = getDbErrorMessage(error);
  const code = getDbErrorCode(error);
  return {
    code,
    message,
    retryable: isRetryableDbError(error),
    timeout: isTimeoutDbError(error),
    connection: isConnectionDbError(error),
  };
}

function computeRetryDelayMs(baseMs: number, maxMs: number, attempt: number) {
  const backoff = Math.max(1, baseMs) * 2 ** attempt;
  return Math.min(Math.max(baseMs, backoff), Math.max(baseMs, maxMs));
}

function getDatabaseUrl() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Make sure your PostgreSQL connection string is configured.",
    );
  }
  return url;
}

function normalizeQueryValue(value: unknown) {
  return value === undefined ? null : value;
}

export function buildParameterizedQuery(
  strings: TemplateStringsArray,
  values: unknown[],
) {
  let text = strings[0] ?? "";
  const params: unknown[] = [];

  for (let index = 0; index < values.length; index += 1) {
    params.push(normalizeQueryValue(values[index]));
    text += `$${index + 1}${strings[index + 1] ?? ""}`;
  }

  return {
    text,
    values: params,
  };
}

function createDbMetrics(): DbRuntimeMetrics {
  return {
    queryCount: 0,
    successCount: 0,
    failureCount: 0,
    retriedQueryCount: 0,
    retryAttemptCount: 0,
    retryableErrorCount: 0,
    timeoutCount: 0,
    connectionErrorCount: 0,
    lastSuccessfulQueryAt: null,
    lastRetryableErrorAt: null,
    lastTimeoutAt: null,
    lastConnectionErrorAt: null,
    lastError: null,
    maxObservedWaitingCount: 0,
    maxObservedUtilizationPercent: 0,
    poolWaitEventCount: 0,
    lastPoolWaitAt: null,
  };
}

function calculatePoolUtilizationPercent(totalCount: number, poolMax: number) {
  if (poolMax <= 0) return 0;
  return Math.round((Math.max(0, totalCount) / poolMax) * 100);
}

function getPoolSaturationState(input: {
  waitingCount: number;
  totalCount: number;
  idleCount: number;
  poolMax: number;
}): DbRuntimePoolSnapshot["saturationState"] {
  if (input.waitingCount > 0) return "saturated";
  if (
    input.totalCount >= Math.max(1, Math.ceil(input.poolMax * 0.75)) ||
    (input.totalCount > 0 && input.idleCount === 0)
  ) {
    return "busy";
  }
  return "idle";
}

function observePoolSnapshot(
  pool: Pool | undefined,
  metrics: DbRuntimeMetrics,
  poolMax: number,
) {
  const totalCount = pool?.totalCount ?? 0;
  const idleCount = pool?.idleCount ?? 0;
  const waitingCount = pool?.waitingCount ?? 0;
  const utilizationPercent = calculatePoolUtilizationPercent(
    totalCount,
    poolMax,
  );
  metrics.maxObservedWaitingCount = Math.max(
    metrics.maxObservedWaitingCount,
    waitingCount,
  );
  metrics.maxObservedUtilizationPercent = Math.max(
    metrics.maxObservedUtilizationPercent,
    utilizationPercent,
  );
  if (waitingCount > 0) {
    metrics.poolWaitEventCount += 1;
    metrics.lastPoolWaitAt = nowIso();
  }
  return {
    max: poolMax,
    totalCount,
    idleCount,
    waitingCount,
    utilizationPercent,
    saturationState: getPoolSaturationState({
      waitingCount,
      totalCount,
      idleCount,
      poolMax,
    }),
    maxObservedWaitingCount: metrics.maxObservedWaitingCount,
    maxObservedUtilizationPercent: metrics.maxObservedUtilizationPercent,
    poolWaitEventCount: metrics.poolWaitEventCount,
    lastPoolWaitAt: metrics.lastPoolWaitAt,
  } satisfies DbRuntimePoolSnapshot;
}

function recordDbError(
  metrics: DbRuntimeMetrics,
  error: ReturnType<typeof classifyDbError>,
) {
  const at = nowIso();
  if (error.retryable) {
    metrics.retryableErrorCount += 1;
    metrics.lastRetryableErrorAt = at;
  }
  if (error.timeout) {
    metrics.timeoutCount += 1;
    metrics.lastTimeoutAt = at;
  }
  if (error.connection) {
    metrics.connectionErrorCount += 1;
    metrics.lastConnectionErrorAt = at;
  }
  metrics.lastError = {
    at,
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    timeout: error.timeout,
    connection: error.connection,
  };
}

function getGlobalStore() {
  return globalThis as typeof globalThis & {
    __omniadsDbPool?: Pool;
    __omniadsDbWrapped?: DbClient;
    __omniadsDbWrappedByTimeout?: Map<number, DbClient>;
    __omniadsDbSettings?: DbRuntimeSettings;
    __omniadsDbMetrics?: DbRuntimeMetrics;
  };
}

function getDbMetrics() {
  const globalStore = getGlobalStore();
  if (!globalStore.__omniadsDbMetrics) {
    globalStore.__omniadsDbMetrics = createDbMetrics();
  }
  return globalStore.__omniadsDbMetrics;
}

function getCachedOrResolvedDbSettings(env: NodeJS.ProcessEnv = process.env) {
  return getGlobalStore().__omniadsDbSettings ?? resolveDbRuntimeSettings(env);
}

function createPool(settings: DbRuntimeSettings) {
  const config: PoolConfig = {
    connectionString: getDatabaseUrl(),
    max: settings.poolMax,
    idleTimeoutMillis: settings.idleTimeoutMs,
    connectionTimeoutMillis: settings.connectionTimeoutMs,
    allowExitOnIdle: settings.allowExitOnIdle,
    application_name: settings.applicationName,
  };
  if (settings.statementTimeoutMs != null) {
    config.statement_timeout = settings.statementTimeoutMs;
  }
  if (settings.idleInTransactionSessionTimeoutMs != null) {
    config.idle_in_transaction_session_timeout =
      settings.idleInTransactionSessionTimeoutMs;
  }
  if (settings.maxLifetimeSeconds != null) {
    config.maxLifetimeSeconds = settings.maxLifetimeSeconds;
  }

  const pool = new Pool(config);

  pool.on("error", (error) => {
    const metrics = getDbMetrics();
    recordDbError(metrics, classifyDbError(error));
    observePoolSnapshot(pool, metrics, settings.poolMax);
    logStartupEvent("db_pool_error", {
      code: "code" in error ? String(error.code ?? "") : "",
      message: error.message,
      runtime: settings.runtime,
      applicationName: settings.applicationName,
    });
  });

  return pool;
}

function createWrappedDbExecutor(
  queryable: DbQueryable,
  settings: DbRuntimeSettings,
  defaultTimeoutMs: number,
  options?: {
    pool?: Pool;
    allowRetries?: boolean;
    deadlineAtMs?: number;
    /** Present only for `runDbTransaction`'s pinned client. */
    transaction?: DbTransactionJitState;
  },
): DbClient {
  const pool = options?.pool;
  const allowRetries = options?.allowRetries ?? true;
  const executeQuery = async <TRow extends DbRow = DbRow>(
    queryText: string,
    params: unknown[] = [],
  ) => {
    const metrics = getDbMetrics();
    metrics.queryCount += 1;
    let retried = false;
    const maxAttempts = allowRetries ? settings.retryAttempts : 0;
    const disableJit = isDbJitDisabledInScope();
    // A scoped statement inside a transaction that was opened without the
    // scope re-applies SET LOCAL each time: a ROLLBACK TO SAVEPOINT would
    // otherwise silently restore the server's JIT setting mid-transaction.
    const transactionJitSetup =
      disableJit &&
      options?.transaction?.open === true &&
      !options.transaction.jitDisabledForWholeTransaction;

    for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
      observePoolSnapshot(pool, metrics, settings.poolMax);
      try {
        const queryTimeoutMs = options?.deadlineAtMs != null
          ? remainingDeadlineMs(options.deadlineAtMs, "Database operation")
          : defaultTimeoutMs;
        const result =
          pool != null && Object.is(queryable, pool)
            ? await executePoolQueryWithStatementTimeout<TRow>(
                pool,
                queryText,
                params,
                queryTimeoutMs,
                options?.deadlineAtMs,
                disableJit,
              )
            : await withTimeout(
                (async () => {
                  if (transactionJitSetup) {
                    await queryable.query("SET LOCAL jit = off");
                  }
                  return queryable.query<TRow>(
                    queryText,
                    params.map(normalizeQueryValue),
                  );
                })(),
                queryTimeoutMs,
                "Database query",
              );
        // PostgreSQL answers COMMIT with ROLLBACK after an earlier statement
        // aborted the transaction. A swallowed statement error must never turn
        // that command tag into a successful application result.
        if (queryText.trim().toUpperCase() === "COMMIT" && result.command === "ROLLBACK") {
          throw Object.assign(new Error("Database transaction was rolled back instead of committed."),
            { code: "25P02" });
        }
        metrics.successCount += 1;
        metrics.lastSuccessfulQueryAt = nowIso();
        observePoolSnapshot(pool, metrics, settings.poolMax);
        return result.rows as TRow[];
      } catch (error) {
        const classified = classifyDbError(error);
        recordDbError(metrics, classified);
        observePoolSnapshot(pool, metrics, settings.poolMax);
        const canRetry = classified.retryable && attempt < maxAttempts;
        if (!canRetry) {
          metrics.failureCount += 1;
          throw error;
        }
        if (!retried) {
          metrics.retriedQueryCount += 1;
          retried = true;
        }
        metrics.retryAttemptCount += 1;
        await sleep(
          computeRetryDelayMs(
            settings.retryBackoffMs,
            settings.retryMaxBackoffMs,
            attempt,
          ),
        );
      }
    }

    metrics.failureCount += 1;
    throw new Error("Database query exhausted retry budget.");
  };

  return Object.assign(
    (<TRow extends DbRow = DbRow>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const query = buildParameterizedQuery(strings, values);
      return executeQuery<TRow>(query.text, query.values);
    }) as DbClient,
    {
      query: executeQuery,
    },
  );
}

function createWrappedDb(
  pool: Pool,
  settings: DbRuntimeSettings,
  defaultTimeoutMs: number,
): DbClient {
  return createWrappedDbExecutor(pool, settings, defaultTimeoutMs, {
    pool,
    allowRetries: true,
  });
}

export function getDbResolvedSettings() {
  return { ...getCachedOrResolvedDbSettings() };
}

export function getDbRuntimeDiagnostics(): DbRuntimeDiagnostics {
  const globalStore = getGlobalStore();
  const settings = getCachedOrResolvedDbSettings();
  const metrics = getDbMetrics();
  return {
    sampledAt: nowIso(),
    runtime: settings.runtime,
    applicationName: settings.applicationName,
    settings: { ...settings },
    pool: observePoolSnapshot(
      globalStore.__omniadsDbPool,
      metrics,
      settings.poolMax,
    ),
    counters: {
      queryCount: metrics.queryCount,
      successCount: metrics.successCount,
      failureCount: metrics.failureCount,
      retriedQueryCount: metrics.retriedQueryCount,
      retryAttemptCount: metrics.retryAttemptCount,
      retryableErrorCount: metrics.retryableErrorCount,
      timeoutCount: metrics.timeoutCount,
      connectionErrorCount: metrics.connectionErrorCount,
      lastSuccessfulQueryAt: metrics.lastSuccessfulQueryAt,
      lastRetryableErrorAt: metrics.lastRetryableErrorAt,
      lastTimeoutAt: metrics.lastTimeoutAt,
      lastConnectionErrorAt: metrics.lastConnectionErrorAt,
    },
    lastError: metrics.lastError ? { ...metrics.lastError } : null,
  };
}

/**
 * Returns a PostgreSQL SQL-tagged-template query function.
 * Uses DATABASE_URL by default.
 *
 * Usage:
 *   const sql = getDb();
 *   const rows = await sql`SELECT 1 AS ok`;
 */
export function getDb() {
  const transactionClient = dbTransactionStorage.getStore();
  if (transactionClient) {
    return transactionClient;
  }
  const globalStore = getGlobalStore();
  if (globalStore.__omniadsDbWrapped) {
    return globalStore.__omniadsDbWrapped;
  }

  const settings = resolveDbRuntimeSettings(process.env);
  const pool = globalStore.__omniadsDbPool ?? createPool(settings);
  const wrapped = createWrappedDb(pool, settings, getDbTimeoutMs());

  globalStore.__omniadsDbPool = pool;
  globalStore.__omniadsDbSettings = settings;
  globalStore.__omniadsDbWrapped = wrapped;
  logStartupEvent("db_client_initialized", buildDbStartupDetails(settings));
  return wrapped;
}

export function getDbWithTimeout(timeoutMs: number) {
  const transactionClient = dbTransactionStorage.getStore();
  if (transactionClient) {
    return transactionClient;
  }
  const globalStore = getGlobalStore();
  if (!globalStore.__omniadsDbPool) {
    const settings = resolveDbRuntimeSettings(process.env);
    globalStore.__omniadsDbSettings = settings;
    globalStore.__omniadsDbPool = createPool(settings);
    logStartupEvent("db_client_initialized", buildDbStartupDetails(settings));
  }
  if (!globalStore.__omniadsDbWrappedByTimeout) {
    globalStore.__omniadsDbWrappedByTimeout = new Map();
  }
  const existing = globalStore.__omniadsDbWrappedByTimeout.get(timeoutMs);
  if (existing) return existing;

  const settings = getCachedOrResolvedDbSettings();
  const wrapped = createWrappedDb(
    globalStore.__omniadsDbPool,
    settings,
    timeoutMs,
  );
  globalStore.__omniadsDbWrappedByTimeout.set(timeoutMs, wrapped);
  logStartupEvent("db_client_timeout_wrapper_initialized", {
    runtime: settings.runtime,
    applicationName: settings.applicationName,
    timeoutMs,
    poolMax: settings.poolMax,
  });
  return wrapped;
}

/** A non-cached executor whose acquisition, retries and statements share one deadline. */
export function getDbWithDeadline(deadlineAtMs: number): DbClient {
  const transactionClient = dbTransactionStorage.getStore();
  if (transactionClient) return transactionClient;
  const globalStore = getGlobalStore();
  if (!globalStore.__omniadsDbPool) {
    const settings = resolveDbRuntimeSettings(process.env);
    globalStore.__omniadsDbSettings = settings;
    globalStore.__omniadsDbPool = createPool(settings);
    logStartupEvent("db_client_initialized", buildDbStartupDetails(settings));
  }
  const settings = getCachedOrResolvedDbSettings();
  return createWrappedDbExecutor(
    globalStore.__omniadsDbPool,
    settings,
    remainingDeadlineMs(deadlineAtMs, "Database operation"),
    {
      pool: globalStore.__omniadsDbPool,
      allowRetries: false,
      deadlineAtMs,
    },
  );
}

/** A credential-changing remote exchange must not outlive a caller transaction
 * holding the same authority row, or be rolled back with unrelated work. */
export function hasActiveDbTransaction(): boolean {
  return dbTransactionStorage.getStore() != null;
}

export async function runDbTransaction<T>(
  fn: () => Promise<T>,
  options?: { timeoutMs?: number; deadlineAtMs?: number },
): Promise<T> {
  const existingTransactionClient = dbTransactionStorage.getStore();
  if (existingTransactionClient) {
    return fn();
  }

  const globalStore = getGlobalStore();
  if (!globalStore.__omniadsDbPool) {
    const settings = resolveDbRuntimeSettings(process.env);
    globalStore.__omniadsDbSettings = settings;
    globalStore.__omniadsDbPool = createPool(settings);
    logStartupEvent("db_client_initialized", buildDbStartupDetails(settings));
  }

  const pool = globalStore.__omniadsDbPool;
  const settings = getCachedOrResolvedDbSettings();
  const client = options?.deadlineAtMs != null
    ? await connectPoolByDeadline(pool, options.deadlineAtMs)
    : await pool.connect();
  const timeoutMs = options?.timeoutMs ?? getDbTimeoutMs();
  const queryable = options?.deadlineAtMs != null
    ? { query: deadlineBoundClientQuery(client, options.deadlineAtMs, timeoutMs) }
    : client;
  const transactionJit: DbTransactionJitState = {
    open: false,
    jitDisabledForWholeTransaction: false,
  };
  const wrapped = createWrappedDbExecutor(queryable, settings, timeoutMs, {
    pool,
    allowRetries: false,
    transaction: transactionJit,
  });

  type TransactionState =
    | "not_started"
    | "begin_pending"
    | "active"
    | "commit_pending"
    | "committed"
    | "rolled_back";
  let transactionState: TransactionState = "not_started";
  let setupComplete = false;
  let releaseError: Error | undefined;
  try {
    transactionState = "begin_pending";
    await wrapped.query("BEGIN");
    transactionState = "active";
    await wrapped.query(buildLocalStatementTimeoutSql(timeoutMs));
    transactionJit.open = true;
    if (isDbJitDisabledInScope()) {
      // Opened inside the scope: once, before any savepoint can undo it.
      transactionJit.jitDisabledForWholeTransaction = true;
      await wrapped.query("SET LOCAL jit = off");
    }
    setupComplete = true;
    const result = await dbTransactionStorage.run(wrapped, fn);
    transactionJit.open = false;
    transactionState = "commit_pending";
    await wrapped.query("COMMIT");
    transactionState = "committed";
    return result;
  } catch (error) {
    transactionJit.open = false;
    const primaryError =
      error instanceof Error ? error : new Error(String(error));
    const setupFailed = !setupComplete;
    const transactionUncertain =
      transactionState === "begin_pending" ||
      transactionState === "commit_pending";
    const rollbackNeeded =
      transactionState === "begin_pending" ||
      transactionState === "active" ||
      transactionState === "commit_pending";

    let rollbackSucceeded = !rollbackNeeded;
    if (rollbackNeeded) {
      rollbackSucceeded = await withTimeout(
        client.query("ROLLBACK"),
        DB_DEADLINE_CLEANUP_ALLOWANCE_MS,
        "Database transaction rollback",
      ).then(
        () => true,
        (rollbackError) => {
          releaseError =
            rollbackError instanceof Error
              ? rollbackError
              : new Error(String(rollbackError));
          return false;
        },
      );
      if (rollbackSucceeded) transactionState = "rolled_back";
    }

    // A failed BEGIN/SET LOCAL or an uncertain BEGIN/COMMIT may leave queued
    // protocol work or session state behind even when a queued ROLLBACK later
    // reports success. Passing an error to release destroys that client.
    if (setupFailed || transactionUncertain || !rollbackSucceeded) {
      releaseError ??= primaryError;
    }
    throw error;
  } finally {
    if (options?.deadlineAtMs != null && !releaseError) {
      try {
        await withTimeout(
          client.query("RESET statement_timeout"),
          DB_DEADLINE_CLEANUP_ALLOWANCE_MS,
          "Database transaction session cleanup",
        );
      } catch (error) {
        releaseError =
          error instanceof Error ? error : new Error(String(error));
      }
    }
    client.release(releaseError);
  }
}

/**
 * ── ROUND 18, ITEM C13: ONE PINNED BACKEND, NO TRANSACTION ──────────────────
 *
 * Migrations ran through the POOL. `createMigrationDb` serialises statements,
 * but serialisation is not affinity: each `query` could be handed a different
 * pooled backend, so `SET lock_timeout` configured one session while the DDL
 * that was supposed to be bounded by it ran on another. The session-settings
 * line the migration logs was, in the worst case, describing a backend that
 * then did no work.
 *
 * This leases ONE client for the whole run and does NOT open a transaction:
 * `CREATE INDEX CONCURRENTLY` is rejected inside one, so the two requirements —
 * same session, no transaction — can only be met by pinning the client and
 * leaving autocommit alone.
 */
export async function withPinnedDbClient<T>(
  fn: (client: {
    query: PoolClient["query"];
    backendPid: number | null;
  }) => Promise<T>,
  options?: { timeoutMs?: number; deadlineAtMs?: number },
): Promise<T> {
  const globalStore = getGlobalStore();
  if (!globalStore.__omniadsDbPool) {
    const settings = resolveDbRuntimeSettings(process.env);
    globalStore.__omniadsDbSettings = settings;
    globalStore.__omniadsDbPool = createPool(settings);
    logStartupEvent("db_client_initialized", buildDbStartupDetails(settings));
  }
  const pool = globalStore.__omniadsDbPool;
  const client = options?.deadlineAtMs != null
    ? await connectPoolByDeadline(pool, options.deadlineAtMs)
    : await pool.connect();
  const timeoutMs = options?.timeoutMs;
  let statementTimeoutApplied = false;
  let releaseError: Error | undefined;
  // PostgreSQL may terminate an owned backend BETWEEN queries. A checked-out
  // client then emits `error` rather than rejecting a query; without a listener
  // a durable background operation can crash the entire web process.
  const onClientError = (error: Error) => { releaseError ??= error; };
  client.on?.("error", onClientError);
  try {
    if (timeoutMs != null && options?.deadlineAtMs == null) {
      // A caller-level Promise.race cannot cancel PostgreSQL work. Put the
      // bound on this session so long-running pinned DDL is cancelled by the
      // server before the lease can be reused.
      await client.query(buildStatementTimeoutSql(timeoutMs));
      statementTimeoutApplied = true;
    }
    const query = options?.deadlineAtMs != null
      ? deadlineBoundClientQuery(client, options.deadlineAtMs)
      : client.query.bind(client) as PoolClient["query"];
    if (options?.deadlineAtMs != null) statementTimeoutApplied = true;
    const pidRows = await query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const backendPid = Number(pidRows.rows[0]?.pid ?? Number.NaN);
    const result = await fn({
      query,
      backendPid: Number.isFinite(backendPid) ? backendPid : null,
    });
    if (releaseError) throw releaseError;
    return result;
  } catch (error) {
    // A deadline or failed transactional cleanup may leave protocol work or an
    // open transaction on this session. Destroy it instead of returning an
    // uncertain backend to the pool.
    releaseError = error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    if (statementTimeoutApplied) {
      try {
        await withTimeout(
          client.query("RESET statement_timeout"),
          DB_DEADLINE_CLEANUP_ALLOWANCE_MS,
          "Database migration session cleanup",
        );
      } catch (error) {
        releaseError ??=
          error instanceof Error ? error : new Error(String(error));
      }
    }
    client.release(releaseError);
    client.removeListener?.("error", onClientError);
  }
}

/**
 * ── ROUND 20, ITEM 3: A BOUNDED DDL GROUP ON THE **PINNED** SESSION ─────────
 *
 * The native-ad schema group is not idempotent statement-by-statement, so it
 * genuinely needs a transaction. It used to get one from `runDbTransaction`,
 * which leases its OWN client from the pool -- and the migration runner had
 * already checked one out and pinned `lock_timeout` on it. So the group ran on
 * a SECOND backend that had never seen the SET: the lock bound the runner had
 * proved and logged did not apply to any of this DDL, and an ACCESS EXCLUSIVE
 * lock taken here could queue behind live traffic indefinitely.
 *
 * This runs the transaction on the client the caller already pinned. Both the
 * statement timeout and the lock timeout are re-pinned with SET LOCAL inside
 * the transaction, so the bound is re-established for this group even though
 * the session already carries one, and it is unwound automatically at COMMIT
 * or ROLLBACK.
 *
 * The wrapped executor is also bound into `dbTransactionStorage`, which is what
 * makes `getDb()` / `getDbWithTimeout()` -- and therefore every capability
 * inspector this group calls -- read through the SAME uncommitted transaction.
 * Without that binding an inspector would take its own pooled connection, fail
 * to see the DDL it is verifying, and the migration would refuse work it had in
 * fact just performed.
 */
export async function runPinnedDbTransaction<T>(input: {
  client: Pick<PoolClient, "query">;
  timeoutMs: number;
  lockTimeoutMs: number;
  deadlineAtMs?: number;
  fn: (db: DbClient) => Promise<T>;
}): Promise<T> {
  if (
    !Number.isSafeInteger(input.lockTimeoutMs) ||
    input.lockTimeoutMs <= 0
  ) {
    // Fail closed: an unusable bound is not a reason to run unbounded DDL.
    throw new Error(
      `Refusing to open a migration DDL transaction with an unusable lock_timeout: ${String(input.lockTimeoutMs)}`,
    );
  }
  const settings = getCachedOrResolvedDbSettings();
  const queryable = input.deadlineAtMs != null
    ? { query: deadlineBoundClientQuery(input.client, input.deadlineAtMs, input.timeoutMs) }
    : input.client;
  const wrapped = createWrappedDbExecutor(
    queryable,
    settings,
    input.timeoutMs,
    { allowRetries: false },
  );
  await wrapped.query("BEGIN");
  try {
    await wrapped.query(buildLocalStatementTimeoutSql(input.timeoutMs));
    await wrapped.query(`SET LOCAL lock_timeout = ${input.lockTimeoutMs}`);
    const result = await dbTransactionStorage.run(wrapped, () =>
      input.fn(wrapped),
    );
    await wrapped.query("COMMIT");
    return result;
  } catch (error) {
    await withTimeout(
      input.client.query("ROLLBACK"),
      DB_DEADLINE_CLEANUP_ALLOWANCE_MS,
      "Database migration rollback",
    );
    throw error;
  }
}

export function resetDbClientCache() {
  const globalStore = getGlobalStore();

  void globalStore.__omniadsDbPool?.end().catch(() => undefined);
  delete globalStore.__omniadsDbPool;
  delete globalStore.__omniadsDbWrapped;
  globalStore.__omniadsDbWrappedByTimeout?.clear();
  delete globalStore.__omniadsDbWrappedByTimeout;
  delete globalStore.__omniadsDbSettings;
  delete globalStore.__omniadsDbMetrics;
}
