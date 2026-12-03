import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { NativeAdShadowBusinessResult } from "@/lib/creative-decision-engine/jobs/native-ad-scheduled";

vi.mock("@/lib/creative-decision-engine/jobs/abandoned-native-runs", () => ({
  reapAbandonedNativeDecisionRuns: vi.fn(async () => ({ examined: 0, owned: 0, closed: [] })),
}));

vi.mock("@/lib/sync/active-businesses", () => ({
  getActiveBusinesses: vi.fn(),
  readActiveBusinesses: vi.fn(),
  isBusinessAvailableForAutomaticWork: vi.fn(async () => true),
}));

vi.mock("@/lib/sync/meta-sync", () => ({
  enqueueMetaScheduledWork: vi.fn(),
}));

vi.mock("@/lib/sync/google-ads-sync", () => ({
  enqueueGoogleAdsScheduledWork: vi.fn(),
}));

vi.mock("@/lib/meta/scheduled", () => ({
  runMetaSnapshotJobIfDue: vi.fn(),
}));

vi.mock("@/lib/meta/budget-automation-scheduled", () => ({
  runMetaBudgetAutomationSweepIfDue: vi.fn(),
}));

vi.mock("@/lib/meta/decision-responses", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/meta/decision-responses")>();
  return {
    ...actual,
    runMetaDecisionIgnoredMarkerIfDue: vi.fn(),
  };
});

vi.mock("@/lib/meta/outcome-accrual", () => ({
  runMetaOutcomeAccrualIfDue: vi.fn(),
}));

vi.mock("@/lib/meta/duplicate-ad-reconciliation", () => ({
  runMetaAdDuplicateReconciliationSweep: vi.fn(),
}));

vi.mock("@/lib/creative-decision-engine", () => ({
  runAdDecisionOutcomesJobForActiveBusinessesIfDue: vi.fn(),
  runDecisionOutcomesJobForActiveBusinessesIfDue: vi.fn(),
  runEngineV3ProducerChainForActiveBusinessesIfDue: vi.fn(),
  runNativeAdShadowChainForActiveBusinessesIfDue: vi.fn(),
}));

vi.mock("@/lib/sync/ga4-sync", () => ({
  syncGA4Reports: vi.fn(),
}));

vi.mock("@/lib/sync/search-console-sync", () => ({
  syncSearchConsoleReports: vi.fn(),
}));

vi.mock("@/lib/klaviyo/sync", () => ({
  syncKlaviyoFlowMetrics: vi.fn(),
}));

vi.mock("@/lib/sync/shopify-sync", () => ({
  syncShopifyCommerceReports: vi.fn(),
}));

vi.mock("@/lib/sync/soak-gate", () => ({
  runSyncSoakGate: vi.fn(),
}));

vi.mock("@/lib/sync/release-gates", () => ({
  evaluateAndPersistSyncGates: vi.fn(),
  shouldEnforceSyncGateFailure: vi.fn((records: Array<{ verdict?: string } | null | undefined>) =>
    records.some((record) => record?.verdict === "blocked" || record?.verdict === "misconfigured"),
  ),
}));

vi.mock("@/lib/sync/repair-planner", () => ({
  evaluateAndPersistSyncRepairPlan: vi.fn(),
}));

vi.mock("@/lib/sync/repair-executor", () => ({
  executeAutoSyncRepairPlan: vi.fn(),
}));

vi.mock("@/lib/google-ads/control-plane-runtime", () => ({
  evaluateAndPersistGoogleAdsControlPlane: vi.fn(),
}));

const cronFreshness = vi.hoisted(() => ({ readGoogleAdsFreshness: vi.fn() }));
vi.mock("@/lib/google-ads/freshness-read", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, readGoogleAdsFreshness: cronFreshness.readGoogleAdsFreshness };
});

const activeBusinesses = await import("@/lib/sync/active-businesses");
const metaSync = await import("@/lib/sync/meta-sync");
const googleSync = await import("@/lib/sync/google-ads-sync");
const metaScheduled = await import("@/lib/meta/scheduled");
const budgetScheduled = await import("@/lib/meta/budget-automation-scheduled");
const decisionResponses = await import("@/lib/meta/decision-responses");
const outcomeAccrual = await import("@/lib/meta/outcome-accrual");
vi.mock("@/lib/sync/db-growth-fence", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, assertSyncGrowthBoundary: vi.fn() };
});

const duplicateReconciliation = await import(
  "@/lib/meta/duplicate-ad-reconciliation"
);
const creativeDecisionEngine = await import("@/lib/creative-decision-engine");
const ga4Sync = await import("@/lib/sync/ga4-sync");
const searchConsoleSync = await import("@/lib/sync/search-console-sync");
const klaviyoSync = await import("@/lib/klaviyo/sync");
const shopifySync = await import("@/lib/sync/shopify-sync");
const soakGate = await import("@/lib/sync/soak-gate");
const releaseGates = await import("@/lib/sync/release-gates");
const repairPlanner = await import("@/lib/sync/repair-planner");
const repairExecutor = await import("@/lib/sync/repair-executor");
const googleControlPlane = await import("@/lib/google-ads/control-plane-runtime");
const dbGrowthFence = await import("@/lib/sync/db-growth-fence");
const completionSemantics = await import("@/lib/google-ads/completion-semantics");
const { POST } = await import("@/app/api/sync/cron/route");

/**
 * The cron receipt is what an operator and every downstream alert read to
 * decide whether a tick left anything outstanding. It was built entirely from
 * enqueue outcomes, so `ok: true, synced: 13` was a truthful statement about
 * calls returning and a silent one about whether any day had been re-read since
 * it closed.
 *
 * Only the evidence READ is faked below; the verdict is computed by the real
 * `resolveGoogleAdsCompletion`, so a scheduler that went back to counting rows
 * fails these.
 */
const CRON_FRESHNESS_SCOPES = [
  "campaign_daily",
  "search_term_daily",
  "product_daily",
  "asset_daily",
] as const;

function buildCronSnapshot(input: {
  businessId: string;
  totalDays: number;
  coveredDays: number;
  postCloseObservedDays: number;
  lookbackExhaustedDays: number;
  includesOpenDay?: boolean;
}) {
  const includesOpenDay = input.includesOpenDay ?? false;
  const verdict = completionSemantics.resolveGoogleAdsCompletion({
    totalDays: input.totalDays,
    coveredDays: input.coveredDays,
    postCloseObservedDays: input.postCloseObservedDays,
    lookbackExhaustedDays: input.lookbackExhaustedDays,
    includesOpenDay,
  });
  return {
    businessId: input.businessId,
    startDate: "2026-07-13",
    endDate: "2026-07-26",
    totalDays: input.totalDays,
    providerAccountIds: ["123"],
    timeZoneSource: "account" as const,
    includesOpenDay,
    evidenceAvailable: true,
    unavailableReason: null,
    scopes: Object.fromEntries(
      CRON_FRESHNESS_SCOPES.map((scope) => [
        scope,
        {
          scope,
          coveredDays: input.coveredDays,
          postCloseObservedDays: input.postCloseObservedDays,
          lookbackExhaustedDays: input.lookbackExhaustedDays,
          dueNowDays: input.totalDays - input.postCloseObservedDays,
          oldestObservationAt: null,
          latestObservationAt: null,
          verdict,
        },
      ]),
    ),
    overall: verdict,
  };
}

function buildCronUnavailableSnapshot(businessId: string, reason: string) {
  const verdict = completionSemantics.unknownGoogleAdsCompletion(reason);
  return {
    businessId,
    startDate: "2026-07-13",
    endDate: "2026-07-26",
    totalDays: 14,
    providerAccountIds: [],
    timeZoneSource: "default" as const,
    includesOpenDay: true,
    evidenceAvailable: false,
    unavailableReason: reason,
    scopes: Object.fromEntries(
      CRON_FRESHNESS_SCOPES.map((scope) => [
        scope,
        {
          scope,
          coveredDays: 0,
          postCloseObservedDays: 0,
          lookbackExhaustedDays: 0,
          dueNowDays: 0,
          oldestObservationAt: null,
          latestObservationAt: null,
          verdict,
        },
      ]),
    ),
    overall: verdict,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const emptyDuplicateSweepResult = {
  scanned: 0,
  attempted: 0,
  reconciled: 0,
  deadlineExhausted: false,
  results: [],
};

function nativeBusinessResult(
  businessId: string,
  overrides: Partial<NativeAdShadowBusinessResult> = {},
): NativeAdShadowBusinessResult {
  const step = {
    status: "success" as const,
    source: "ran" as const,
    result: null,
    reason: null,
    errorMessage: null,
  };
  return {
    businessId, businessName: null,
    calibration: { ...step }, decisions: { ...step },
    operatorResponse: { ...step }, proposalProjection: { ...step },
    ...overrides,
  };
}

describe("POST /api/sync/cron", () => {
  const savedCronEnv = { ...process.env };
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.CRON_SECRET = "secret";
    // The cron admits ONCE, before any work. These cases exercise what the pass
    // does once admitted; the refusal itself is asserted separately below.
    process.env.ADSECUTE_SYNC_GLOBAL_ENABLED = "enabled";
    process.env.ADSECUTE_SYNC_LANE_CRON_ENQUEUE_ENABLED = "enabled";
    vi.mocked(dbGrowthFence.assertSyncGrowthBoundary).mockResolvedValue({
      allowed: true,
      reason: "ready",
    } as never);
    delete process.env.SYNC_CRON_ENFORCE_SOAK_GATE;
    delete process.env.SHOPIFY_SYNC_ENABLED;
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValue({
      ok: true,
      businesses: [{ id: "biz_1", name: "Biz 1" }],
    } as never);
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockResolvedValue(emptyDuplicateSweepResult as never);
    vi.mocked(metaSync.enqueueMetaScheduledWork).mockResolvedValue({ queued: 1 } as never);
    vi.mocked(googleSync.enqueueGoogleAdsScheduledWork).mockResolvedValue({ queued: 1 } as never);
    vi.mocked(metaScheduled.runMetaSnapshotJobIfDue).mockResolvedValue({
      skipped: true,
      reason: "outside_slot",
      snapshotDate: "2026-04-15",
    });
    vi.mocked(budgetScheduled.runMetaBudgetAutomationSweepIfDue).mockResolvedValue({
      skipped: true, reason: "release_gate_closed",
    });
    vi.mocked(decisionResponses.runMetaDecisionIgnoredMarkerIfDue).mockResolvedValue({
      skipped: true,
      reason: "not_due",
      snapshotDate: "2026-04-15",
    });
    vi.mocked(outcomeAccrual.runMetaOutcomeAccrualIfDue).mockResolvedValue({
      skipped: true,
      reason: "not_due",
      runDate: "2026-04-15",
    });
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockResolvedValue(emptyDuplicateSweepResult);
    vi.mocked(
      creativeDecisionEngine.runDecisionOutcomesJobForActiveBusinessesIfDue,
    ).mockResolvedValue({
      skipped: true,
      reason: "outside_slot",
      asOf: "2026-04-15",
    });
    vi.mocked(
      creativeDecisionEngine.runEngineV3ProducerChainForActiveBusinessesIfDue,
    ).mockResolvedValue({
      skipped: true,
      reason: "outside_slot",
      asOf: "2026-04-15",
    });
    vi.mocked(
      creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue,
    ).mockResolvedValue({
      skipped: true,
      reason: "outside_slot",
      asOf: "2026-04-15",
      engineVersion: "v3-ad-test",
    } as never);
    vi.mocked(
      creativeDecisionEngine.runAdDecisionOutcomesJobForActiveBusinessesIfDue,
    ).mockResolvedValue({
      skipped: true,
      reason: "outside_slot",
      asOf: "2026-04-15",
    });
    vi.mocked(ga4Sync.syncGA4Reports).mockResolvedValue({ synced: true } as never);
    vi.mocked(searchConsoleSync.syncSearchConsoleReports).mockResolvedValue({ synced: true } as never);
    vi.mocked(klaviyoSync.syncKlaviyoFlowMetrics).mockResolvedValue({
      businessId: "biz_1",
      skipped: true,
      skipReason: "not_connected",
      flowsSeen: 0,
      rowsWritten: 0,
      revenueUnavailable: false,
      windowStart: "2026-07-20",
      windowEnd: "2026-08-17",
    } as never);
    vi.mocked(shopifySync.syncShopifyCommerceReports).mockResolvedValue({
      success: true,
      returns: 2,
    } as never);
    vi.mocked(releaseGates.evaluateAndPersistSyncGates).mockResolvedValue({
      checkedAt: "2026-04-15T00:00:00.000Z",
      deployGate: {
        gateKind: "deploy_gate",
        gateScope: "service_liveness",
        buildId: "sha",
        environment: "test",
        mode: "measure_only",
        baseResult: "pass",
        verdict: "pass",
        blockerClass: null,
        summary: "ok",
        breakGlass: false,
        overrideReason: null,
        evidence: {},
        emittedAt: "2026-04-15T00:00:00.000Z",
      },
      releaseGate: {
        gateKind: "release_gate",
        gateScope: "release_readiness",
        buildId: "sha",
        environment: "test",
        mode: "measure_only",
        baseResult: "pass",
        verdict: "pass",
        blockerClass: null,
        summary: "ok",
        breakGlass: false,
        overrideReason: null,
        evidence: {},
        emittedAt: "2026-04-15T00:00:00.000Z",
      },
    } as never);
    vi.mocked(repairPlanner.evaluateAndPersistSyncRepairPlan).mockResolvedValue({
      buildId: "sha",
      environment: "test",
      providerScope: "meta",
      planMode: "dry_run",
      eligible: true,
      blockedReason: null,
      breakGlass: false,
      summary: "no-op",
      recommendations: [],
      emittedAt: "2026-04-15T00:00:00.000Z",
    } as never);
    vi.mocked(repairExecutor.executeAutoSyncRepairPlan).mockResolvedValue({
      releaseGate: null,
      repairPlan: {
        buildId: "sha",
        environment: "test",
        providerScope: "meta",
        planMode: "auto_execute",
        eligible: true,
        blockedReason: null,
        breakGlass: false,
        summary: "no-op",
        recommendations: [],
        emittedAt: "2026-04-15T00:00:00.000Z",
      },
      results: [],
    } as never);
    vi.mocked(googleControlPlane.evaluateAndPersistGoogleAdsControlPlane).mockResolvedValue({
      identity: {
        buildId: "sha",
        environment: "test",
        providerScope: "google_ads",
      },
      checkedAt: "2026-04-15T00:00:00.000Z",
      deployGate: {
        gateKind: "deploy_gate",
        gateScope: "service_liveness",
        buildId: "sha",
        environment: "test",
        mode: "measure_only",
        baseResult: "pass",
        verdict: "pass",
        blockerClass: null,
        summary: "ok",
        breakGlass: false,
        overrideReason: null,
        evidence: {},
        emittedAt: "2026-04-15T00:00:00.000Z",
      },
      releaseGate: {
        gateKind: "release_gate",
        gateScope: "release_readiness",
        buildId: "sha",
        environment: "test",
        mode: "measure_only",
        baseResult: "pass",
        verdict: "pass",
        blockerClass: null,
        summary: "ok",
        breakGlass: false,
        overrideReason: null,
        evidence: {
          providerScope: "google_ads",
        },
        emittedAt: "2026-04-15T00:00:00.000Z",
      },
    } as never);
  });

  it("returns 503 when soak enforcement is enabled and the gate fails", async () => {
    process.env.SYNC_CRON_ENFORCE_SOAK_GATE = "true";
    vi.mocked(soakGate.runSyncSoakGate).mockResolvedValue({
      health: {} as never,
      result: {
        outcome: "fail",
        checkedAt: "2026-04-01T00:00:00.000Z",
        thresholds: {
          maxStaleRuns24h: 0,
          maxLeaseConflicts24h: 0,
          maxSkippedActiveLeaseRecoveries24h: 5,
          maxQueueDepth: 25,
          maxDeadLetters: 0,
          maxCriticalIssues: 0,
        },
        checks: [],
        blockingChecks: [{ key: "critical_issue_count", ok: false, actual: 1, threshold: 0 }],
        issueCount: 1,
        criticalIssueCount: 1,
        unresolvedRunbookKeys: [],
        topIssue: "critical",
        releaseReadiness: "blocked",
        summary: "Sync soak gate failed: critical_issue_count",
      },
    } as never);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(503);
    expect(payload.ok).toBe(true);
    expect(payload.soakGate.outcome).toBe("fail");
  });

  it("returns 200 without a soak payload when soak enforcement is disabled", async () => {
    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.soakGate).toBeUndefined();
    expect(payload.gateVerdicts).toBeDefined();
    expect(payload.repairPlan).toBeDefined();
    expect(payload.duplicateAdReconciliation).toEqual(
      emptyDuplicateSweepResult,
    );
    expect(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).toHaveBeenCalledTimes(1);
    expect(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).toHaveBeenCalledWith({ limit: 3 });
    expect(soakGate.runSyncSoakGate).not.toHaveBeenCalled();
    expect(payload.results[0].shopify).toEqual({ skipped: true, reason: "disabled" });
    expect(payload.metaSnapshotJob).toEqual({
      skipped: true,
      reason: "outside_slot",
      snapshotDate: "2026-04-15",
    });
    expect(payload.metaIgnoredMarkerJob).toEqual({
      skipped: true,
      reason: "not_due",
      snapshotDate: "2026-04-15",
    });
    expect(payload.metaOutcomeAccrualJob).toEqual({
      skipped: true,
      reason: "not_due",
      runDate: "2026-04-15",
    });
    expect(payload.decisionOutcomesJob).toEqual({
      skipped: true,
      reason: "outside_slot",
      asOf: "2026-04-15",
    });
    expect(payload.decisionProducerJob).toEqual({
      skipped: true,
      reason: "outside_slot",
      asOf: "2026-04-15",
    });
    expect(payload.nativeAdShadowJob).toEqual(
      expect.objectContaining({
        skipped: true,
        reason: "outside_slot",
        asOf: "2026-04-15",
      }),
    );
    expect(payload.nativeAdOutcomesJob).toEqual({
      skipped: true,
      reason: "outside_slot",
      asOf: "2026-04-15",
    });
    expect(
      creativeDecisionEngine.runEngineV3ProducerChainForActiveBusinessesIfDue,
    ).toHaveBeenCalledWith(expect.any(Date));
    expect(
      creativeDecisionEngine.runDecisionOutcomesJobForActiveBusinessesIfDue,
    ).toHaveBeenCalledWith(expect.any(Date), [
      { id: "biz_1", name: "Biz 1" },
    ]);
    expect(
      creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue,
    ).toHaveBeenCalledWith(expect.any(Date), [
      { id: "biz_1", name: "Biz 1" },
    ]);
    expect(
      creativeDecisionEngine.runAdDecisionOutcomesJobForActiveBusinessesIfDue,
    ).toHaveBeenCalledWith(expect.any(Date), [
      { id: "biz_1", name: "Biz 1" },
    ]);
    expect(
      vi.mocked(
        creativeDecisionEngine.runEngineV3ProducerChainForActiveBusinessesIfDue,
      ).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(
        creativeDecisionEngine.runDecisionOutcomesJobForActiveBusinessesIfDue,
      ).mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
  });

  it("starts the bounded duplicate sweep alongside scheduler work but awaits it before responding", async () => {
    const sweep = deferred<typeof emptyDuplicateSweepResult>();
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockReturnValueOnce(sweep.promise);

    let responseSettled = false;
    const responsePromise = POST(
      new NextRequest("http://localhost/api/sync/cron", {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      }),
    ).then((response) => {
      responseSettled = true;
      return response;
    });

    await vi.waitFor(() => {
      expect(
        duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
      ).toHaveBeenCalledWith({ limit: 3 });
      expect(metaSync.enqueueMetaScheduledWork).toHaveBeenCalledWith("biz_1");
    });
    expect(responseSettled).toBe(false);

    sweep.resolve(emptyDuplicateSweepResult);
    const response = await responsePromise;
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.duplicateAdReconciliation).toEqual(
      emptyDuplicateSweepResult,
    );
  });

  it("isolates duplicate sweep rejection and still returns the other cron results", async () => {
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockRejectedValueOnce(new Error("duplicate sweep failed"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await POST(
      new NextRequest("http://localhost/api/sync/cron", {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      }),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.duplicateAdReconciliation).toEqual({
      scanned: 0,
      reconciled: 0,
      results: [],
      error: "duplicate sweep failed",
    });
    expect(metaSync.enqueueMetaScheduledWork).toHaveBeenCalledWith("biz_1");
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] duplicate_ad_reconciliation_failed",
      expect.any(Error),
    );
    spy.mockRestore();
  });

  it("does not start provider work for a workspace hidden after discovery", async () => {
    vi.mocked(activeBusinesses.isBusinessAvailableForAutomaticWork).mockResolvedValueOnce(false);
    const response = await POST(new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    }));
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload.attempted).toBe(0);
    expect(metaSync.enqueueMetaScheduledWork).not.toHaveBeenCalled();
    expect(googleSync.enqueueGoogleAdsScheduledWork).not.toHaveBeenCalled();
  });

  it("awaits duplicate reconciliation before the no-active-business response", async () => {
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValueOnce({
      ok: true,
      businesses: [],
    } as never);
    const sweep = deferred<typeof emptyDuplicateSweepResult>();
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockReturnValueOnce(sweep.promise);

    let responseSettled = false;
    const responsePromise = POST(
      new NextRequest("http://localhost/api/sync/cron", {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      }),
    ).then((response) => {
      responseSettled = true;
      return response;
    });

    await vi.waitFor(() => {
      expect(
        duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
      ).toHaveBeenCalledWith({ limit: 3 });
    });
    expect(responseSettled).toBe(false);

    sweep.resolve(emptyDuplicateSweepResult);
    const response = await responsePromise;
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      ok: true,
      synced: 0,
      message: "No active businesses.",
      duplicateAdReconciliation: emptyDuplicateSweepResult,
    });
    expect(metaSync.enqueueMetaScheduledWork).not.toHaveBeenCalled();
  });

  it("awaits duplicate reconciliation before a soak-gate execution-error response", async () => {
    process.env.SYNC_CRON_ENFORCE_SOAK_GATE = "true";
    const soakStarted = deferred<void>();
    vi.mocked(soakGate.runSyncSoakGate).mockImplementationOnce(async () => {
      soakStarted.resolve();
      throw new Error("soak execution failed");
    });
    const sweep = deferred<typeof emptyDuplicateSweepResult>();
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockReturnValueOnce(sweep.promise);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    let responseSettled = false;
    const responsePromise = POST(
      new NextRequest("http://localhost/api/sync/cron", {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      }),
    ).then((response) => {
      responseSettled = true;
      return response;
    });

    await soakStarted.promise;
    expect(soakGate.runSyncSoakGate).toHaveBeenCalledTimes(1);
    expect(responseSettled).toBe(false);

    sweep.resolve(emptyDuplicateSweepResult);
    const response = await responsePromise;
    const payload = await response.json();

    expect(response.status).toBe(500);
    expect(payload).toMatchObject({
      ok: false,
      soakGate: {
        outcome: "fail",
        releaseReadiness: "blocked",
        summary: "Sync soak gate execution failed.",
      },
    });
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] soak_gate_error",
      expect.any(Error),
    );
    spy.mockRestore();
  });

  it("does not fail cron when the Meta snapshot job fails", async () => {
    vi.mocked(metaScheduled.runMetaSnapshotJobIfDue).mockRejectedValue(new Error("snapshot failed"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.metaSnapshotJob.skipped).toBe(true);
    expect(payload.metaSnapshotJob.reason).toBe("failed");
    expect(spy).toHaveBeenCalledWith("[sync-cron] meta_snapshot_job_failed", expect.any(Error));

    spy.mockRestore();
  });

  it("does not fail cron when the Meta ignored marker job fails", async () => {
    vi.mocked(decisionResponses.runMetaDecisionIgnoredMarkerIfDue).mockRejectedValue(
      new Error("ignored marker failed"),
    );
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.metaIgnoredMarkerJob.skipped).toBe(true);
    expect(payload.metaIgnoredMarkerJob.reason).toBe("failed");
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] meta_decision_ignored_marker_failed",
      expect.any(Error),
    );

    spy.mockRestore();
  });

  it("does not fail cron when the Meta outcome accrual job fails", async () => {
    vi.mocked(outcomeAccrual.runMetaOutcomeAccrualIfDue).mockRejectedValue(
      new Error("outcome accrual failed"),
    );
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.metaOutcomeAccrualJob.skipped).toBe(true);
    expect(payload.metaOutcomeAccrualJob.reason).toBe("failed");
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] meta_outcome_accrual_failed",
      expect.any(Error),
    );

    spy.mockRestore();
  });

  it("does not fail cron when the Creative decision outcomes job fails", async () => {
    vi.mocked(
      creativeDecisionEngine.runDecisionOutcomesJobForActiveBusinessesIfDue,
    ).mockRejectedValue(new Error("outcomes failed"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.decisionOutcomesJob.skipped).toBe(true);
    expect(payload.decisionOutcomesJob.reason).toBe("failed");
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] decision_outcomes_job_failed",
      expect.any(Error),
    );

    spy.mockRestore();
  });

  it("does not fail cron when the Creative decision producer job fails", async () => {
    vi.mocked(
      creativeDecisionEngine.runEngineV3ProducerChainForActiveBusinessesIfDue,
    ).mockRejectedValue(new Error("producer failed"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.decisionProducerJob.skipped).toBe(true);
    expect(payload.decisionProducerJob.reason).toBe("failed");
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] decision_producer_job_failed",
      expect.any(Error),
    );

    spy.mockRestore();
  });

  it("waits for native decision and proposal refresh before the automation sweep", async () => {
    const started = deferred<void>();
    const refresh = deferred<Awaited<ReturnType<typeof creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue>>>();
    vi.mocked(creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue)
      .mockImplementation(async () => {
        started.resolve();
        return refresh.promise;
      });

    const responsePromise = POST(new NextRequest("http://localhost/api/sync/cron", {
      method: "POST", headers: { authorization: "Bearer secret" },
    }));
    await started.promise;
    const sweepStartedBeforeRefresh = vi.mocked(budgetScheduled.runMetaBudgetAutomationSweepIfDue)
      .mock.calls.length > 0;
    refresh.resolve({
      skipped: false, asOf: "2026-04-15", engineVersion: "v3-ad-test",
      results: [nativeBusinessResult("biz_1")],
    } as never);
    expect((await responsePromise).status).toBe(200);
    expect(sweepStartedBeforeRefresh).toBe(false);
    expect(budgetScheduled.runMetaBudgetAutomationSweepIfDue).toHaveBeenCalledWith(
      expect.any(Date), { blockedNativeAdBusinessIds: [], blockAllNativeAdProposals: false },
    );
  });

  it.each([
    ["decisions", "failed"],
    ["decisions", "dependency_blocked"],
    ["proposalProjection", "failed"],
    ["proposalProjection", "skipped"],
  ] as const)("limits a %s %s refresh hold to that business's native proposals", async (job, status) => {
    const broken = nativeBusinessResult("biz_1");
    if (job === "decisions") {
      broken.decisions = { ...broken.decisions, status, reason: "refresh unavailable" };
    } else {
      broken.proposalProjection = { ...broken.proposalProjection, status, reason: "refresh unavailable" };
    }
    vi.mocked(creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue)
      .mockResolvedValue({
        skipped: false, asOf: "2026-04-15", engineVersion: "v3-ad-test",
        results: [broken, nativeBusinessResult("biz_2")],
      } as never);
    const response = await POST(new NextRequest("http://localhost/api/sync/cron", {
      method: "POST", headers: { authorization: "Bearer secret" },
    }));
    expect(response.status).toBe(200);
    expect(budgetScheduled.runMetaBudgetAutomationSweepIfDue).toHaveBeenCalledWith(
      expect.any(Date), { blockedNativeAdBusinessIds: ["biz_1"], blockAllNativeAdProposals: false },
    );
  });

  it("holds native proposals while another tick owns that business chain", async () => {
    const blocked = {
      status: "dependency_blocked" as const,
      source: "dependency_blocked" as const,
      result: null,
      reason: "business_chain_in_progress",
      errorMessage: "business_chain_in_progress",
    };
    vi.mocked(
      creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue,
    ).mockResolvedValue({
      skipped: false,
      asOf: "2026-04-15",
      engineVersion: "v3-ad-test",
      concurrentBusinessIds: ["biz_1"],
      results: [
        nativeBusinessResult("biz_1", {
          calibration: { ...blocked },
          decisions: { ...blocked },
          operatorResponse: { ...blocked },
          proposalProjection: { ...blocked },
        }),
      ],
    } as never);

    const response = await POST(
      new NextRequest("http://localhost/api/sync/cron", {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      }),
    );

    expect(response.status).toBe(200);
    expect(
      budgetScheduled.runMetaBudgetAutomationSweepIfDue,
    ).toHaveBeenCalledWith(expect.any(Date), {
      blockedNativeAdBusinessIds: ["biz_1"],
      blockAllNativeAdProposals: false,
    });
  });

  it("reports capacity deferral without withholding proposals for a completed business", async () => {
    vi.mocked(creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue)
      .mockResolvedValue({
        skipped: false,
        asOf: "2026-04-15",
        engineVersion: "v3-ad-test",
        reason: "capacity_deferred",
        results: [
          nativeBusinessResult("biz_1", {
            proposalProjection: {
              status: "dependency_blocked",
              source: "dependency_blocked",
              result: null,
              reason: "capacity_deferred",
              errorMessage: "capacity_deferred",
            },
          }),
          nativeBusinessResult("biz_2"),
        ],
      } as never);

    const response = await POST(new NextRequest("http://localhost/api/sync/cron", {
      method: "POST", headers: { authorization: "Bearer secret" },
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      nativeAdShadowJob: { reason: "capacity_deferred" },
    });
    expect(budgetScheduled.runMetaBudgetAutomationSweepIfDue).toHaveBeenCalledWith(
      expect.any(Date), { blockedNativeAdBusinessIds: ["biz_1"], blockAllNativeAdProposals: false },
    );
  });

  it("keeps refreshed proposals usable when only operator response recording fails", async () => {
    const result = nativeBusinessResult("biz_1");
    result.decisions.status = "previous_success";
    result.proposalProjection = { ...result.proposalProjection, status: "previous_success" };
    result.operatorResponse = { ...result.operatorResponse, status: "failed" };
    vi.mocked(creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue)
      .mockResolvedValue({
        skipped: false, asOf: "2026-04-15", engineVersion: "v3-ad-test", results: [result],
      } as never);
    await POST(new NextRequest("http://localhost/api/sync/cron", {
      method: "POST", headers: { authorization: "Bearer secret" },
    }));
    expect(budgetScheduled.runMetaBudgetAutomationSweepIfDue).toHaveBeenCalledWith(
      expect.any(Date), { blockedNativeAdBusinessIds: [], blockAllNativeAdProposals: false },
    );
  });

  it.each([
    ["already_ran", false],
    ["outside_slot", false],
    ["no_enabled_businesses", false],
    ["no_meta_businesses", false],
    ["schema_not_ready", true],
    ["jobs_disabled", true],
  ] as const)("scopes the %s scheduler result to a native-only hold of %s", async (reason, blockAllNativeAdProposals) => {
    vi.mocked(creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue)
      .mockResolvedValue({
        skipped: true, reason, asOf: "2026-04-15", engineVersion: "v3-ad-test",
      } as never);
    const response = await POST(new NextRequest("http://localhost/api/sync/cron", {
      method: "POST", headers: { authorization: "Bearer secret" },
    }));
    expect(response.status).toBe(200);
    expect(budgetScheduled.runMetaBudgetAutomationSweepIfDue).toHaveBeenCalledWith(
      expect.any(Date), { blockedNativeAdBusinessIds: [], blockAllNativeAdProposals },
    );
  });

  it("does not fail cron when the native ad shadow chain fails", async () => {
    vi.mocked(
      creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue,
    ).mockRejectedValue(new Error("native shadow failed"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.nativeAdShadowJob).toMatchObject({
      skipped: true,
      reason: "failed",
    });
    expect(budgetScheduled.runMetaBudgetAutomationSweepIfDue).toHaveBeenCalledWith(
      expect.any(Date), { blockedNativeAdBusinessIds: [], blockAllNativeAdProposals: true },
    );
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] native_ad_shadow_job_failed",
      expect.any(Error),
    );
    spy.mockRestore();
  });

  it("does not fail cron when native ad outcomes fail", async () => {
    vi.mocked(
      creativeDecisionEngine.runAdDecisionOutcomesJobForActiveBusinessesIfDue,
    ).mockRejectedValue(new Error("native outcomes failed"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.nativeAdOutcomesJob).toMatchObject({
      skipped: true,
      reason: "failed",
    });
    expect(spy).toHaveBeenCalledWith(
      "[sync-cron] native_ad_outcomes_job_failed",
      expect.any(Error),
    );
    spy.mockRestore();
  });

  it("runs Shopify sync when enabled", async () => {
    process.env.SHOPIFY_SYNC_ENABLED = "true";

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(shopifySync.syncShopifyCommerceReports).toHaveBeenCalledWith("biz_1");
    expect(payload.results[0].shopify).toEqual(expect.objectContaining({ success: true, returns: 2 }));
  });

  it("runs the Klaviyo lane for every active business and reports its skip honestly", async () => {
    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(klaviyoSync.syncKlaviyoFlowMetrics).toHaveBeenCalledWith("biz_1");
    // A business that never connected Klaviyo skips; that is not a lane
    // failure and must not fail the tick.
    expect(payload.results[0].klaviyo).toEqual(
      expect.objectContaining({ skipped: true, skipReason: "not_connected" }),
    );
    expect(payload.failed).toBe(0);
  });

  it("does not fail the tick when the Klaviyo lane refuses itself", async () => {
    const refusal = new Error("Sync lane 'source_ingest' is disabled (lane_switch_unset).");
    refusal.name = "SyncLaneDisabledError";
    vi.mocked(klaviyoSync.syncKlaviyoFlowMetrics).mockRejectedValue(refusal);

    const request = new NextRequest("http://localhost/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(payload.results[0].klaviyo).toEqual(
      expect.objectContaining({ error: expect.stringContaining("source_ingest") }),
    );
  });

  it("persists current-build control-plane state without scheduling work", async () => {
    const request = new NextRequest(
      "http://localhost/api/sync/cron?controlPlaneOnly=1&buildId=build-123&enforceDeployGate=1",
      {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      },
    );

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.controlPlaneOnly).toBe(true);
    expect(payload.providerScope).toBe("meta");
    expect(activeBusinesses.readActiveBusinesses).not.toHaveBeenCalled();
    expect(metaSync.enqueueMetaScheduledWork).not.toHaveBeenCalled();
    expect(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).not.toHaveBeenCalled();
    expect(releaseGates.evaluateAndPersistSyncGates).toHaveBeenCalledWith({
      buildId: "build-123",
      breakGlass: false,
      overrideReason: null,
    });
    expect(repairPlanner.evaluateAndPersistSyncRepairPlan).toHaveBeenCalledWith({
      buildId: "build-123",
      providerScope: "meta",
      releaseGate: expect.objectContaining({
        gateKind: "release_gate",
      }),
      planMode: "auto_execute",
    });
  });

  it("supports provider-scoped control-plane repair plans", async () => {
    const request = new NextRequest(
      "http://localhost/api/sync/cron?controlPlaneOnly=1&buildId=build-123&providerScope=google_ads&enforceDeployGate=1",
      {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      },
    );

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.controlPlaneOnly).toBe(true);
    expect(payload.providerScope).toBe("google_ads");
    expect(googleControlPlane.evaluateAndPersistGoogleAdsControlPlane).toHaveBeenCalledWith({
      buildId: "build-123",
      breakGlass: false,
      overrideReason: null,
    });
    expect(releaseGates.evaluateAndPersistSyncGates).not.toHaveBeenCalled();
    expect(repairPlanner.evaluateAndPersistSyncRepairPlan).toHaveBeenCalledWith({
      buildId: "build-123",
      providerScope: "google_ads",
      releaseGate: expect.objectContaining({
        gateKind: "release_gate",
        evidence: expect.objectContaining({
          providerScope: "google_ads",
        }),
      }),
      planMode: "auto_execute",
    });
  });

  it("rejects unsupported provider scopes in control-plane-only mode", async () => {
    const request = new NextRequest(
      "http://localhost/api/sync/cron?controlPlaneOnly=1&providerScope=shopify",
      {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      },
    );

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe("unsupported_provider_scope");
    expect(releaseGates.evaluateAndPersistSyncGates).not.toHaveBeenCalled();
    expect(googleControlPlane.evaluateAndPersistGoogleAdsControlPlane).not.toHaveBeenCalled();
  });

  it("returns 503 for control-plane-only mode when deploy gate enforcement fails", async () => {
    vi.mocked(releaseGates.evaluateAndPersistSyncGates).mockResolvedValueOnce({
      checkedAt: "2026-04-15T00:00:00.000Z",
      deployGate: {
        gateKind: "deploy_gate",
        gateScope: "service_liveness",
        buildId: "build-123",
        environment: "test",
        mode: "block",
        baseResult: "fail",
        verdict: "blocked",
        blockerClass: "heartbeat_missing",
        summary: "missing heartbeat",
        breakGlass: false,
        overrideReason: null,
        evidence: {},
        emittedAt: "2026-04-15T00:00:00.000Z",
      },
      releaseGate: {
        gateKind: "release_gate",
        gateScope: "release_readiness",
        buildId: "build-123",
        environment: "test",
        mode: "measure_only",
        baseResult: "fail",
        verdict: "measure_only",
        blockerClass: "not_release_ready",
        summary: "blocked",
        breakGlass: false,
        overrideReason: null,
        evidence: {},
        emittedAt: "2026-04-15T00:00:00.000Z",
      },
    } as never);

    const request = new NextRequest(
      "http://localhost/api/sync/cron?controlPlaneOnly=1&buildId=build-123&enforceDeployGate=1",
      {
        method: "POST",
        headers: { authorization: "Bearer secret" },
      },
    );

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(503);
    expect(payload.ok).toBe(false);
    expect(payload.controlPlaneOnly).toBe(true);
    expect(metaSync.enqueueMetaScheduledWork).not.toHaveBeenCalled();
  });
});

describe("sync cron admission happens BEFORE any work", () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.CRON_SECRET = "secret";
    vi.mocked(dbGrowthFence.assertSyncGrowthBoundary).mockResolvedValue({
      allowed: true,
      reason: "ready",
    } as never);
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValue({
      ok: true,
      businesses: [{ id: "biz_1", name: "Biz 1" }],
    } as never);
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockResolvedValue(emptyDuplicateSweepResult as never);
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  const cronRequest = () =>
    new NextRequest("https://example.com/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });

  it("does ZERO snapshot, repair and reconciliation writes under global-off", async () => {
    delete process.env.ADSECUTE_SYNC_GLOBAL_ENABLED;
    const response = await POST(cronRequest());
    expect(response.status).toBe(503);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload.ok).toBe(false);
    expect(payload.refusal).not.toBeNull();

    // Every writer the pass would have run. Previously all of these executed and
    // the refusal was reported afterwards.
    expect(metaScheduled.runMetaSnapshotJobIfDue).not.toHaveBeenCalled();
    expect(repairPlanner.evaluateAndPersistSyncRepairPlan).not.toHaveBeenCalled();
    expect(repairExecutor.executeAutoSyncRepairPlan).not.toHaveBeenCalled();
    expect(metaSync.enqueueMetaScheduledWork).not.toHaveBeenCalled();
    expect(googleSync.enqueueGoogleAdsScheduledWork).not.toHaveBeenCalled();
    expect(activeBusinesses.readActiveBusinesses).not.toHaveBeenCalled();
  });

  it("does ZERO work when the growth fence refuses", async () => {
    process.env.ADSECUTE_SYNC_GLOBAL_ENABLED = "enabled";
    process.env.ADSECUTE_SYNC_LANE_CRON_ENQUEUE_ENABLED = "enabled";
    vi.mocked(dbGrowthFence.assertSyncGrowthBoundary).mockRejectedValue(
      new dbGrowthFence.DbGrowthFenceRefusal(
        {
          allowed: false,
          reason: "physical_snapshot_stale",
          warning: false,
          databaseBytes: 1,
          databaseBudgetBytes: 2,
          tableBytes: {},
          offender: null,
          evaluatedAt: new Date(0).toISOString(),
          errorMessage: "sampler stopped",
          overridden: false,
          physical: null,
        },
        "sync_cron_tick",
      ),
    );
    const response = await POST(cronRequest());
    expect(response.status).toBe(503);
    expect(activeBusinesses.readActiveBusinesses).not.toHaveBeenCalled();
  });
});

/**
 * The scheduler must publish the SAME verdict the admin page renders.
 *
 * Before this, the cron receipt answered "did the enqueue calls return" and the
 * admin page answered "do rows exist", and neither answered "has any day been
 * re-read since it closed". A worker could go quiet for one reason while every
 * surface claimed another.
 */
describe("POST /api/sync/cron Google Ads freshness receipt", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.resetAllMocks();
    process.env.CRON_SECRET = "secret";
    process.env.ADSECUTE_SYNC_GLOBAL_ENABLED = "enabled";
    process.env.ADSECUTE_SYNC_LANE_CRON_ENQUEUE_ENABLED = "enabled";
    delete process.env.SYNC_CRON_ENFORCE_SOAK_GATE;
    delete process.env.SHOPIFY_SYNC_ENABLED;
    vi.mocked(dbGrowthFence.assertSyncGrowthBoundary).mockResolvedValue({
      allowed: true,
      reason: "ready",
    } as never);
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValue({
      ok: true,
      businesses: [{ id: "biz_1", name: "Biz 1" }],
    } as never);
    vi.mocked(
      duplicateReconciliation.runMetaAdDuplicateReconciliationSweep,
    ).mockResolvedValue(emptyDuplicateSweepResult as never);
    vi.mocked(googleSync.enqueueGoogleAdsScheduledWork).mockResolvedValue({ queued: 0 } as never);
    vi.mocked(metaSync.enqueueMetaScheduledWork).mockResolvedValue({ queued: 0 } as never);
    vi.mocked(ga4Sync.syncGA4Reports).mockResolvedValue({ synced: true } as never);
    vi.mocked(searchConsoleSync.syncSearchConsoleReports).mockResolvedValue({
      synced: true,
    } as never);
    vi.mocked(metaScheduled.runMetaSnapshotJobIfDue).mockResolvedValue({
      skipped: true,
      reason: "outside_slot",
      snapshotDate: "2026-07-26",
    } as never);
    vi.mocked(decisionResponses.runMetaDecisionIgnoredMarkerIfDue).mockResolvedValue({
      skipped: true,
      reason: "not_due",
      snapshotDate: "2026-07-26",
    } as never);
    vi.mocked(outcomeAccrual.runMetaOutcomeAccrualIfDue).mockResolvedValue({
      skipped: true,
      reason: "not_due",
      runDate: "2026-07-26",
    } as never);
    vi.mocked(budgetScheduled.runMetaBudgetAutomationSweepIfDue).mockResolvedValue({
      skipped: true, reason: "release_gate_closed",
    });
    for (const job of [
      creativeDecisionEngine.runEngineV3ProducerChainForActiveBusinessesIfDue,
      creativeDecisionEngine.runNativeAdShadowChainForActiveBusinessesIfDue,
      creativeDecisionEngine.runDecisionOutcomesJobForActiveBusinessesIfDue,
      creativeDecisionEngine.runAdDecisionOutcomesJobForActiveBusinessesIfDue,
    ]) {
      vi.mocked(job).mockResolvedValue({
        skipped: true,
        reason: "outside_slot",
        asOf: "2026-07-26",
      } as never);
    }
    vi.mocked(releaseGates.evaluateAndPersistSyncGates).mockResolvedValue(null as never);
    vi.mocked(repairPlanner.evaluateAndPersistSyncRepairPlan).mockResolvedValue(null as never);
    vi.mocked(googleControlPlane.evaluateAndPersistGoogleAdsControlPlane).mockResolvedValue(
      null as never,
    );
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  const cronRequest = () =>
    new NextRequest("https://example.com/api/sync/cron", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    });

  it("does not let a clean enqueue pass imply Google Ads is caught up when no day was re-read", async () => {
    cronFreshness.readGoogleAdsFreshness.mockResolvedValue(
      buildCronSnapshot({
        businessId: "biz_1",
        totalDays: 14,
        // Full coverage by the OLD definition...
        coveredDays: 14,
        // ...and nothing re-read since the days closed.
        postCloseObservedDays: 0,
        lookbackExhaustedDays: 0,
      }),
    );

    const response = await POST(cronRequest());
    const payload = (await response.json()) as Record<string, any>;

    // The enqueue pass itself succeeded — that part is unchanged and true.
    expect(response.status).toBe(200);
    expect(payload.ok).toBe(true);
    expect(payload.succeeded).toBe(1);
    // NEGATIVE CONTROL: coverage is 14 of 14 in the very same evidence, so a
    // coverage-derived receipt would report 100 / complete / stop polling.
    expect(payload.results[0].googleAdsFreshness.scopes[0].coveredDays).toBe(14);
    expect(payload.googleAdsFreshness.percent).toBeLessThan(100);
    expect(payload.googleAdsFreshness.complete).toBe(false);
    expect(payload.googleAdsFreshness.mayStopPolling).toBe(false);
    expect(payload.googleAdsFreshness.state).toBe("provisional");
    expect(payload.googleAdsFreshness.businessesNotSettled).toBe(1);
    expect(payload.googleAdsFreshness.dueNowDays).toBe(14);
  });

  it("does not report a converging window as complete", async () => {
    cronFreshness.readGoogleAdsFreshness.mockResolvedValue(
      buildCronSnapshot({
        businessId: "biz_1",
        totalDays: 14,
        coveredDays: 14,
        postCloseObservedDays: 14,
        lookbackExhaustedDays: 5,
      }),
    );

    const payload = (await (await POST(cronRequest())).json()) as Record<string, any>;

    expect(payload.googleAdsFreshness.state).toBe("converging");
    expect(payload.googleAdsFreshness.complete).toBe(false);
    expect(payload.googleAdsFreshness.mayStopPolling).toBe(false);
    expect(payload.googleAdsFreshness.percent).toBeLessThan(100);
  });

  it("reports a settled window as complete and safe to stop polling", async () => {
    cronFreshness.readGoogleAdsFreshness.mockResolvedValue(
      buildCronSnapshot({
        businessId: "biz_1",
        totalDays: 14,
        coveredDays: 14,
        postCloseObservedDays: 14,
        lookbackExhaustedDays: 14,
      }),
    );

    const payload = (await (await POST(cronRequest())).json()) as Record<string, any>;

    expect(payload.googleAdsFreshness.state).toBe("settled");
    expect(payload.googleAdsFreshness.percent).toBe(100);
    expect(payload.googleAdsFreshness.complete).toBe(true);
    expect(payload.googleAdsFreshness.mayStopPolling).toBe(true);
    expect(payload.googleAdsFreshness.businessesNotSettled).toBe(0);
  });

  it("fails closed to a RETRYABLE unknown when the evidence is unavailable, without failing the tick", async () => {
    cronFreshness.readGoogleAdsFreshness.mockResolvedValue(
      buildCronUnavailableSnapshot("biz_1", "Google Ads freshness tables are not ready yet."),
    );

    const response = await POST(cronRequest());
    const payload = (await response.json()) as Record<string, any>;

    // Not an error: the rest of the pass still happened and is still reported.
    expect(response.status).toBe(200);
    expect(payload.ok).toBe(true);
    // Not healthy either, and explicitly worth asking again.
    expect(payload.googleAdsFreshness.state).toBe("unknown");
    expect(payload.googleAdsFreshness.complete).toBe(false);
    expect(payload.googleAdsFreshness.mayStopPolling).toBe(false);
    expect(payload.googleAdsFreshness.retryable).toBe(true);
    expect(payload.googleAdsFreshness.evidenceAvailable).toBe(false);
  });

  it("fails closed when the evidence read itself rejects", async () => {
    cronFreshness.readGoogleAdsFreshness.mockRejectedValue(new Error("statement timeout"));

    const payload = (await (await POST(cronRequest())).json()) as Record<string, any>;

    expect(payload.googleAdsFreshness.state).toBe("unknown");
    expect(payload.googleAdsFreshness.complete).toBe(false);
    expect(payload.googleAdsFreshness.retryable).toBe(true);
  });

  it("issues exactly ONE bulk read per business per pass, covering every scope in that one call", async () => {
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValue({
      ok: true,
      businesses: [
        { id: "biz_1", name: "Biz 1" },
        { id: "biz_2", name: "Biz 2" },
        { id: "biz_3", name: "Biz 3" },
      ],
    } as never);
    cronFreshness.readGoogleAdsFreshness.mockImplementation(
      async (input: { businessId: string }) =>
        buildCronSnapshot({
          businessId: input.businessId,
          totalDays: 14,
          coveredDays: 14,
          postCloseObservedDays: 14,
          lookbackExhaustedDays: 14,
        }),
    );

    await POST(cronRequest());

    expect(cronFreshness.readGoogleAdsFreshness).toHaveBeenCalledTimes(3);
    for (const call of cronFreshness.readGoogleAdsFreshness.mock.calls) {
      expect(call[0].scopes).toEqual([...CRON_FRESHNESS_SCOPES]);
    }
  });

  it("rolls the WEAKEST business verdict up, so one stale business cannot be averaged away", async () => {
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValue({
      ok: true,
      businesses: [
        { id: "biz_settled", name: "Settled" },
        { id: "biz_stale", name: "Stale" },
      ],
    } as never);
    cronFreshness.readGoogleAdsFreshness.mockImplementation(
      async (input: { businessId: string }) =>
        input.businessId === "biz_settled"
          ? buildCronSnapshot({
              businessId: input.businessId,
              totalDays: 14,
              coveredDays: 14,
              postCloseObservedDays: 14,
              lookbackExhaustedDays: 14,
            })
          : buildCronSnapshot({
              businessId: input.businessId,
              totalDays: 14,
              coveredDays: 14,
              postCloseObservedDays: 1,
              lookbackExhaustedDays: 0,
            }),
    );

    const payload = (await (await POST(cronRequest())).json()) as Record<string, any>;

    expect(payload.googleAdsFreshness.state).toBe("provisional");
    expect(payload.googleAdsFreshness.complete).toBe(false);
    expect(payload.googleAdsFreshness.businessesNotSettled).toBe(1);
  });

  it("performs no freshness read at all when the cron is refused before doing work", async () => {
    delete process.env.ADSECUTE_SYNC_GLOBAL_ENABLED;
    const response = await POST(cronRequest());
    expect(response.status).toBe(503);
    expect(cronFreshness.readGoogleAdsFreshness).not.toHaveBeenCalled();
  });
  it("finishes each business before starting the next, preserving lane failures and receipt order", async () => {
    const businesses = ["biz_1","biz_2","biz_3"].map(id=>({id,name:id}));
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValue({ok:true,businesses} as never);
    const deferred = () => {
      let resolve!:()=>void;
      const promise=new Promise<void>(done=>{resolve=done;});
      return {promise,resolve};
    };
    const gates=businesses.map(deferred),freshnessGate=deferred(),started:string[]=[];
    vi.mocked(googleSync.enqueueGoogleAdsScheduledWork).mockImplementation(async id=>{
      started.push(id);await gates[businesses.findIndex(b=>b.id===id)]!.promise;
      if(id==="biz_2")throw new Error("owned lane failure");
      return {queued:1} as never;
    });
    cronFreshness.readGoogleAdsFreshness.mockImplementation(async(input:{businessId:string})=>{
      if(input.businessId==="biz_1")await freshnessGate.promise;
      return buildCronSnapshot({businessId:input.businessId,totalDays:14,coveredDays:14,postCloseObservedDays:14,lookbackExhaustedDays:14});
    });
    const pending=POST(cronRequest());
    try {
      await vi.waitFor(()=>expect(started).toContain("biz_1"));
      expect(started).toEqual(["biz_1"]);
      gates[0]!.resolve();
      await vi.waitFor(()=>expect(cronFreshness.readGoogleAdsFreshness).toHaveBeenCalled());
      expect(started).toEqual(["biz_1"]);
      freshnessGate.resolve();
      await vi.waitFor(()=>expect(started).toEqual(["biz_1","biz_2"]));
      gates[1]!.resolve();
      await vi.waitFor(()=>expect(started).toEqual(["biz_1","biz_2","biz_3"]));
      gates[2]!.resolve();
      const response=await pending,payload=await response.json();
      expect(payload.results.map((row:{businessId:string})=>row.businessId)).toEqual(businesses.map(b=>b.id));
      expect(payload.results[1].laneFailures).toContainEqual({lane:"googleAds",message:"owned lane failure"});
      expect(metaSync.enqueueMetaScheduledWork).toHaveBeenCalledTimes(3);
      expect(searchConsoleSync.syncSearchConsoleReports).toHaveBeenCalledTimes(3);
      expect(cronFreshness.readGoogleAdsFreshness).toHaveBeenCalledTimes(3);
    } finally {
      gates.forEach(g=>g.resolve());freshnessGate.resolve();await pending;
    }
  });

  it.runIf(process.env.ADSECUTE_CRON_FAIRNESS_OWNED_PG==="1")("keeps a foreground SELECT responsive during the actual cron handler on owned PostgreSQL", async () => {
    const url=new URL(process.env.DATABASE_URL!);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toBe("/adsecute_cron_fairness");
    expect([5432,15432]).not.toContain(Number(url.port));
    const {Pool}=await import("pg"),pool=new Pool({connectionString:url.href,max:10,ssl:false});
    const businesses=Array.from({length:12},(_,i)=>({id:"owned_"+i,name:"Owned "+i}));
    vi.mocked(activeBusinesses.readActiveBusinesses).mockResolvedValue({ok:true,businesses} as never);
    process.env.SHOPIFY_SYNC_ENABLED="true";
    let lanes=0,peakWaiting=0;
    const lane=async()=>{
      lanes++;const work=pool.query("SELECT pg_sleep(0.08)");peakWaiting=Math.max(peakWaiting,pool.waitingCount);
      await work;return {queued:1,synced:true,attempted:1,succeeded:1,failed:0} as never;
    };
    vi.mocked(googleSync.enqueueGoogleAdsScheduledWork).mockImplementation(lane);
    vi.mocked(ga4Sync.syncGA4Reports).mockImplementation(lane);
    vi.mocked(searchConsoleSync.syncSearchConsoleReports).mockImplementation(lane);
    vi.mocked(metaSync.enqueueMetaScheduledWork).mockImplementation(lane);
    vi.mocked(shopifySync.syncShopifyCommerceReports).mockImplementation(lane);
    vi.mocked(klaviyoSync.syncKlaviyoFlowMetrics).mockImplementation(lane);
    await pool.query("SELECT 1");
    const pending=POST(cronRequest());
    try {
      await vi.waitFor(()=>expect(lanes).toBeGreaterThanOrEqual(6),{interval:1});
      const began=performance.now();await pool.query("SELECT 1");const foregroundMs=performance.now()-began;
      const response=await pending,payload=await response.json();
      console.log("owned-cron-fairness",JSON.stringify({foregroundMs,peakWaiting,lanes,businesses:payload.results.length,ownedOnly:true,actualHandler:true,productionAccess:false}));
      expect(lanes).toBe(72);expect(payload.results).toHaveLength(12);
      expect(foregroundMs).toBeLessThan(180);
      expect(peakWaiting).toBeLessThanOrEqual(6);
    } finally {await pending;await pool.end();}
  });

});
