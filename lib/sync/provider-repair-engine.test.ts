import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const enqueueMetaScheduledWork = vi.fn();
const syncMetaRepairRange = vi.fn();
const recoverMetaD1FinalizePartitions = vi.fn();
const refreshMetaSyncStateForBusiness = vi.fn();
const enqueueGoogleAdsScheduledWork = vi.fn();
const enqueueGoogleAdsAdvisorGapRepairs = vi.fn();
const syncGoogleAdsRange = vi.fn();
const refreshGoogleAdsSyncStateForBusiness = vi.fn();
const getDb = vi.fn();
const runMigrations = vi.fn();
const getProviderAccountAssignments = vi.fn();
const readProviderAccountSnapshot = vi.fn();
const getProviderPlatformDateBoundaries = vi.fn();
const getProviderPlatformPreviousDate = vi.fn();
const validateMetaLiveAccountAccess = vi.fn();
const readGoogleAdsFreshness = vi.fn();
const getProviderQuotaBudgetState = vi.fn();

vi.mock("@/lib/sync/meta-sync", () => ({
  enqueueMetaScheduledWork,
  recoverMetaD1FinalizePartitions,
  refreshMetaSyncStateForBusiness,
  syncMetaRepairRange,
}));

vi.mock("@/lib/sync/google-ads-sync", () => ({
  enqueueGoogleAdsAdvisorGapRepairs,
  enqueueGoogleAdsScheduledWork,
  syncGoogleAdsRange,
  refreshGoogleAdsSyncStateForBusiness,
}));

vi.mock("@/lib/meta/warehouse", () => ({
  cleanupMetaPartitionOrchestration: vi.fn(),
  getMetaAuthoritativeDayVerification: vi.fn(),
  reconcileMetaAuthoritativeDayStateFromVerification: vi.fn(),
  upsertMetaAuthoritativeDayState: vi.fn(),
  quarantineMetaTerminalActionRequiredPartitions: vi.fn(),
  replayMetaDeadLetterPartitions: vi.fn(),
  requeueMetaRetryableFailedPartitions: vi.fn(),
  getMetaQueueHealth: vi.fn(),
  getMetaCanonicalDriftIncidents: vi.fn(),
  getMetaWarehouseIntegrityIncidents: vi.fn(),
  getMetaSupersededDeadLetterScopes: vi.fn(),
}));

vi.mock("@/lib/provider-account-assignments", () => ({
  getProviderAccountAssignments,
}));

vi.mock("@/lib/provider-account-snapshots", () => ({
  readProviderAccountSnapshot,
}));

vi.mock("@/lib/provider-request-governance", () => ({
  getProviderQuotaBudgetState,
}));

vi.mock("@/lib/google-ads/warehouse", () => ({
  cleanupGoogleAdsPartitionOrchestration: vi.fn(),
  quarantineGoogleAdsTerminalActionRequiredPartitions: vi.fn(),
  replayGoogleAdsDeadLetterPartitions: vi.fn(),
  forceReplayGoogleAdsPoisonedPartitions: vi.fn(),
  requeueGoogleAdsRetryableFailedPartitions: vi.fn(),
  getGoogleAdsQueueHealth: vi.fn(),
  getGoogleAdsCheckpointHealth: vi.fn(),
  getGoogleAdsWarehouseIntegrityIncidents: vi.fn(),
  getGoogleAdsCoveredDates: vi.fn(),
  cancelGoogleAdsUnreadableScopeBacklog: vi.fn(),
  reviveGoogleAdsRestoredScopeBacklog: vi.fn(),
  probeGoogleAdsParkedScopes: vi.fn(),
}));

vi.mock("@/lib/google-ads/freshness-read", async () => {
  const actual = await vi.importActual<typeof import("@/lib/google-ads/freshness-read")>(
    "@/lib/google-ads/freshness-read",
  );
  // Only the evidence READ is faked; `toGoogleAdsFreshnessSummary` and the
  // verdict resolution stay real so these tests exercise production's mapping.
  return { ...actual, readGoogleAdsFreshness };
});

vi.mock("@/lib/provider-platform-date", () => ({
  getProviderPlatformDateBoundaries,
  getProviderPlatformPreviousDate,
}));

vi.mock("@/lib/sync/meta-live-auth", () => ({
  validateMetaLiveAccountAccess,
}));

vi.mock("@/lib/db", () => ({
  getDb,
}));

vi.mock("@/lib/migrations", () => ({
  runMigrations,
}));

const GOOGLE_ADVISOR_SCOPES = ["search_term_daily", "product_daily"] as const;
const GOOGLE_ADVISOR_WINDOW_DAYS = 90;

const { resolveGoogleAdsCompletion, unknownGoogleAdsCompletion } = await import(
  "@/lib/google-ads/completion-semantics"
);

function googleAdvisorFreshnessSnapshot(input: {
  coveredDays: number;
  postCloseObservedDays: number;
  lookbackExhaustedDays?: number;
}) {
  const totalDays = GOOGLE_ADVISOR_WINDOW_DAYS;
  const verdict = resolveGoogleAdsCompletion({
    totalDays,
    coveredDays: input.coveredDays,
    postCloseObservedDays: input.postCloseObservedDays,
    lookbackExhaustedDays: input.lookbackExhaustedDays ?? 0,
    includesOpenDay: false,
  });
  return {
    businessId: "biz-1",
    startDate: "2026-01-07",
    endDate: "2026-04-06",
    totalDays,
    providerAccountIds: ["acc-1"],
    timeZoneSource: "account" as const,
    includesOpenDay: false,
    evidenceAvailable: true,
    unavailableReason: null,
    scopes: Object.fromEntries(
      GOOGLE_ADVISOR_SCOPES.map((scope) => [
        scope,
        {
          scope,
          coveredDays: input.coveredDays,
          postCloseObservedDays: input.postCloseObservedDays,
          lookbackExhaustedDays: input.lookbackExhaustedDays ?? 0,
          dueNowDays: totalDays - input.postCloseObservedDays,
          oldestObservationAt: null,
          latestObservationAt: null,
          verdict,
        },
      ]),
    ),
    overall: verdict,
  };
}

function googleAdvisorUnavailableSnapshot(reason: string) {
  const verdict = unknownGoogleAdsCompletion(reason);
  return {
    businessId: "biz-1",
    startDate: "2026-01-07",
    endDate: "2026-04-06",
    totalDays: GOOGLE_ADVISOR_WINDOW_DAYS,
    providerAccountIds: [] as string[],
    timeZoneSource: "default" as const,
    includesOpenDay: true,
    evidenceAvailable: false,
    unavailableReason: reason,
    scopes: Object.fromEntries(
      GOOGLE_ADVISOR_SCOPES.map((scope) => [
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

/** Mock coverage as complete across whatever window the engine asks for. */
function mockFullGoogleAdsCoverage(
  mocked: { mockImplementation: (fn: (input: { startDate: string; endDate: string }) => Promise<string[]>) => unknown },
) {
  mocked.mockImplementation(async (input) => {
    const dates: string[] = [];
    const cursor = new Date(`${input.startDate}T00:00:00Z`);
    const end = new Date(`${input.endDate}T00:00:00Z`);
    while (cursor <= end) {
      dates.push(cursor.toISOString().slice(0, 10));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return dates;
  });
}

describe("provider repair engine", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-13T12:00:00Z"));
    vi.resetAllMocks();
    runMigrations.mockResolvedValue(undefined);
    // Healthy budget by default: repair admission must behave exactly as it did
    // before the daily-budget gate existed unless a test says otherwise.
    getProviderQuotaBudgetState.mockResolvedValue({
      provider: "google",
      businessId: "biz-1",
      quotaDate: "2026-04-13",
      callCount: 10,
      withinDailyBudget: true,
      maintenanceAllowed: true,
      extendedAllowed: true,
      pressure: 0.1,
    });
    getDb.mockReturnValue(
      vi.fn(async () => [{ count: 0 }]) as never,
    );
    recoverMetaD1FinalizePartitions.mockResolvedValue({
      businessId: "biz-1",
      targetDate: "2026-04-06",
      candidateCount: 0,
      aliveSlowCount: 0,
      stalledReclaimableCount: 0,
      reclaimedPartitionIds: [],
      reconciledRunCount: 0,
      d1FinalizeRecoveryQueued: false,
      requeueResult: null,
    });
    {
      const mw = await import("@/lib/meta/warehouse");
      // Default: nothing superseded, so every pre-existing test exercises the
      // same path it did before the superseded-scope pass was added.
      vi.mocked(mw.getMetaSupersededDeadLetterScopes).mockResolvedValue([] as never);
    }
    refreshMetaSyncStateForBusiness.mockResolvedValue(undefined);
    refreshGoogleAdsSyncStateForBusiness.mockResolvedValue(undefined);
    syncGoogleAdsRange.mockResolvedValue(undefined);
    validateMetaLiveAccountAccess.mockResolvedValue({
      status: "invalid",
      checkedAccountCount: 0,
      validAccountIds: [],
      invalidAccountIds: [],
      unknownAccountIds: [],
      errorMessage: null,
    });
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(
      googleAdsWarehouse.quarantineGoogleAdsTerminalActionRequiredPartitions,
    ).mockResolvedValue({
      candidateCount: 0,
      terminalMatchedCount: 0,
      changedCount: 0,
      partitions: [],
    } as never);
    vi.mocked(
      googleAdsWarehouse.requeueGoogleAdsRetryableFailedPartitions,
    ).mockResolvedValue([] as never);
    // Default: nothing unreadable, so every pre-existing test keeps its old path.
    vi.mocked(googleAdsWarehouse.cancelGoogleAdsUnreadableScopeBacklog).mockResolvedValue({
      scopes: [],
      cancelledTotal: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.reviveGoogleAdsRestoredScopeBacklog).mockResolvedValue({
      scopes: [],
      revivedTotal: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.probeGoogleAdsParkedScopes).mockResolvedValue({
      probes: [],
      probedTotal: 0,
    } as never);
    // Default: the advisor window is covered, re-read after every close, and
    // past the conversion lookback. Tests that care override this.
    readGoogleAdsFreshness.mockResolvedValue(
      googleAdvisorFreshnessSnapshot({
        coveredDays: GOOGLE_ADVISOR_WINDOW_DAYS,
        postCloseObservedDays: GOOGLE_ADVISOR_WINDOW_DAYS,
        lookbackExhaustedDays: GOOGLE_ADVISOR_WINDOW_DAYS,
      }),
    );
    getProviderAccountAssignments.mockResolvedValue(null);
    readProviderAccountSnapshot.mockResolvedValue(null);
    getProviderPlatformDateBoundaries.mockResolvedValue([
      {
        provider: "meta",
        businessId: "biz-1",
        providerAccountId: "act_1",
        timeZone: "UTC",
        currentDate: "2026-04-07",
        previousDate: "2026-04-06",
        isPrimary: true,
      },
    ]);
    getProviderPlatformPreviousDate.mockResolvedValue("2026-04-06");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Daily-budget admission for the Google repair cycle ────────────────────
  //
  // Incident of 2026-08-04: one business produced 21,282 failed `repair_window`
  // jobs in 24h (159,418 over 7 days, against 14 successes). The cycle runs
  // ~1/min and re-issued every repair range unconditionally; with the daily
  // Google Ads request budget spent, each range failed on arrival, the integrity
  // incidents never cleared, and the next pass rebuilt the identical ranges.
  async function setupGoogleIntegrityRepairScenario() {
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(
      googleAdsWarehouse.cleanupGoogleAdsPartitionOrchestration,
    ).mockResolvedValue({ stalePartitionCount: 0 } as never);
    vi.mocked(googleAdsWarehouse.replayGoogleAdsDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.forceReplayGoogleAdsPoisonedPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsCheckpointHealth).mockResolvedValue({
      checkpointFailures: 0,
    } as never);
    vi.mocked(
      googleAdsWarehouse.getGoogleAdsWarehouseIntegrityIncidents,
    ).mockResolvedValue([
      {
        businessId: "biz-1",
        providerAccountId: "acc-1",
        date: "2026-04-01",
        scope: "system",
        severity: "error",
        metricsCompared: ["spend"],
        delta: {},
        repairRecommended: true,
        repairStatus: "pending",
        suspectedCause: "account_campaign_drift",
      },
    ] as never);
  }

  it("issues no Google repair work while the daily request budget is spent", async () => {
    await setupGoogleIntegrityRepairScenario();
    getProviderQuotaBudgetState.mockResolvedValue({
      provider: "google",
      businessId: "biz-1",
      quotaDate: "2026-04-13",
      callCount: 25000,
      withinDailyBudget: false,
      maintenanceAllowed: false,
      extendedAllowed: false,
      pressure: 1.4,
    });

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    // The whole point: not one doomed API attempt is issued.
    expect(syncGoogleAdsRange).not.toHaveBeenCalled();
    // ...and the hold is reported, never silently swallowed.
    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "daily_request_budget_exhausted",
          repairable: false,
        }),
      ]),
    );
  });

  it("resumes Google repair work once the daily budget is available again", async () => {
    await setupGoogleIntegrityRepairScenario();
    // beforeEach already supplies a healthy budget; assert the gate is not
    // sticky, so a budget hold cannot become a permanent repair outage.
    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(syncGoogleAdsRange).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        startDate: "2026-04-01",
        endDate: "2026-04-01",
        syncType: "repair_window",
      }),
    );
    expect(
      (result.repair.blockingReasons ?? []).map((reason) => reason.code),
    ).not.toContain("daily_request_budget_exhausted");
  });

  it("still repairs when the budget state cannot be read", async () => {
    await setupGoogleIntegrityRepairScenario();
    // Fail OPEN. A governance read that throws must not silently stop repair
    // work — that would turn a monitoring outage into a data outage.
    getProviderQuotaBudgetState.mockRejectedValue(
      new Error("quota usage table unavailable"),
    );

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(syncGoogleAdsRange).toHaveBeenCalled();
    expect(
      (result.repair.blockingReasons ?? []).map((reason) => reason.code),
    ).not.toContain("daily_request_budget_exhausted");
  });

  // ── Dead letters the account's own later success has contradicted ────────
  //
  // Incident of 2026-08-05: 22 Meta partitions across 11 businesses sat
  // dead-lettered since June/July, every one `account_daily` carrying Meta's
  // generic "Invalid parameter" (errorClass=payload, recoveryKind=unknown).
  // Replay is only ever driven with `replayable_transient` and
  // `terminal_action_required`, so nothing ever picked them up — while the same
  // scope had 11,098 successful partitions. A May verdict is not evidence about
  // August.
  async function setupMetaCleanCycle() {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
      unknownMatchedCount: 0,
      replayableMatchedCount: 0,
      terminalActionRequiredCount: 0,
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);
    return metaWarehouse;
  }

  it("replays dead letters only for scopes the account has since proven working", async () => {
    const metaWarehouse = await setupMetaCleanCycle();
    vi.mocked(metaWarehouse.getMetaSupersededDeadLetterScopes).mockResolvedValue([
      "account_daily",
    ] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    // The stranded class is `unknown`, and only for the proven scope.
    expect(metaWarehouse.replayMetaDeadLetterPartitions).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        scope: "account_daily",
        recoveryKinds: ["unknown"],
      }),
    );
  });

  it("does not touch unknown dead letters for scopes with no later success", async () => {
    const metaWarehouse = await setupMetaCleanCycle();
    vi.mocked(metaWarehouse.getMetaSupersededDeadLetterScopes).mockResolvedValue([] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    // Blanket replay of `unknown` would thrash a genuinely broken surface.
    expect(metaWarehouse.replayMetaDeadLetterPartitions).not.toHaveBeenCalledWith(
      expect.objectContaining({ recoveryKinds: ["unknown"] }),
    );
  });

  it("clears the unknown-backlog verdict in the same cycle it revives them", async () => {
    const metaWarehouse = await setupMetaCleanCycle();
    // The first pass reports 3 stranded unknowns...
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValueOnce({
      outcome: "replayed",
      partitions: [],
      matchedCount: 3,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
      unknownMatchedCount: 3,
      replayableMatchedCount: 0,
      terminalActionRequiredCount: 0,
    } as never);
    // ...and the superseded pass revives exactly those 3.
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValueOnce({
      outcome: "replayed",
      partitions: [],
      matchedCount: 3,
      changedCount: 3,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
      unknownMatchedCount: 0,
      replayableMatchedCount: 0,
      terminalActionRequiredCount: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaSupersededDeadLetterScopes).mockResolvedValue([
      "account_daily",
    ] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    // Reporting a backlog that no longer exists would keep the page red for a
    // whole tick after the work was already done.
    expect(result.repair.blocked).toBe(false);
  });

  // ── Surfaces a connected account provably cannot read ────────────────────
  //
  // Incident of 2026-08-05: one connected Google Ads account held ad_daily,
  // audience_daily, device_daily and keyword_daily with 793 partitions each and
  // ZERO successes ever, after refusing them with PERMISSION_DENIED in May. The
  // scheduler kept adding more — 40 in June, 31 in July, 5 in August — so ~2,700
  // partitions that could never complete kept the queue permanently unhealthy
  // and buried the one actionable fact.
  it("cancels the backlog for an unreadable scope and says why", async () => {
    await setupGoogleIntegrityRepairScenario();
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(
      googleAdsWarehouse.cancelGoogleAdsUnreadableScopeBacklog,
    ).mockResolvedValue({
      scopes: [
        { providerAccountId: "acc-1", scope: "ad_daily", cancelled: 680 },
        { providerAccountId: "acc-1", scope: "keyword_daily", cancelled: 680 },
      ],
      cancelledTotal: 1360,
    } as never);

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    const reason = (result.repair.blockingReasons ?? []).find(
      (entry) => entry.code === "scope_unreadable_for_account",
    );
    expect(reason).toBeDefined();
    // The operator needs the surfaces named, not a count of unhappy rows.
    expect(reason?.detail).toContain("ad_daily");
    expect(reason?.detail).toContain("keyword_daily");
    expect(reason?.detail).toContain("1360");
    // Only granting access in Google restores it, so nothing here can repair it.
    expect(reason?.repairable).toBe(false);
  });

  it("stays silent when every scope is readable", async () => {
    await setupGoogleIntegrityRepairScenario();
    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(
      (result.repair.blockingReasons ?? []).map((entry) => entry.code),
    ).not.toContain("scope_unreadable_for_account");
  });

  it("brings parked work back the moment the account proves the surface reads again", async () => {
    await setupGoogleIntegrityRepairScenario();
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(googleAdsWarehouse.reviveGoogleAdsRestoredScopeBacklog).mockResolvedValue({
      scopes: [{ providerAccountId: "acc-1", scope: "ad_daily", revived: 680 }],
      revivedTotal: 680,
    } as never);

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(googleAdsWarehouse.reviveGoogleAdsRestoredScopeBacklog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1" }),
    );
  });

  it("revives before it cancels, so a restored scope is not re-parked first", async () => {
    await setupGoogleIntegrityRepairScenario();
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    const order: string[] = [];
    vi.mocked(googleAdsWarehouse.reviveGoogleAdsRestoredScopeBacklog).mockImplementation(
      (async () => {
        order.push("revive");
        return { scopes: [], revivedTotal: 0 };
      }) as never,
    );
    vi.mocked(googleAdsWarehouse.cancelGoogleAdsUnreadableScopeBacklog).mockImplementation(
      (async () => {
        order.push("cancel");
        return { scopes: [], cancelledTotal: 0 };
      }) as never,
    );

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    // Cancel-then-revive would park a working surface for a whole cycle.
    expect(order).toEqual(["revive", "cancel"]);
  });

  it("probes parked surfaces so a park can never become permanent", async () => {
    await setupGoogleIntegrityRepairScenario();
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(googleAdsWarehouse.probeGoogleAdsParkedScopes).mockResolvedValue({
      probes: [{ providerAccountId: "acc-1", scope: "ad_daily", partitionDate: "2026-08-05" }],
      probedTotal: 1,
    } as never);

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(googleAdsWarehouse.probeGoogleAdsParkedScopes).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1" }),
    );
  });

  it("orders revive, probe, then cancel so the loop cannot deadlock", async () => {
    await setupGoogleIntegrityRepairScenario();
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    const order: string[] = [];
    vi.mocked(googleAdsWarehouse.reviveGoogleAdsRestoredScopeBacklog).mockImplementation(
      (async () => { order.push("revive"); return { scopes: [], revivedTotal: 0 }; }) as never,
    );
    vi.mocked(googleAdsWarehouse.probeGoogleAdsParkedScopes).mockImplementation(
      (async () => { order.push("probe"); return { probes: [], probedTotal: 0 }; }) as never,
    );
    vi.mocked(googleAdsWarehouse.cancelGoogleAdsUnreadableScopeBacklog).mockImplementation(
      (async () => { order.push("cancel"); return { scopes: [], cancelledTotal: 0 }; }) as never,
    );

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    // Probe must land before cancel, or the cycle would park the probe it just
    // issued and the surface would never be re-tested.
    expect(order).toEqual(["revive", "probe", "cancel"]);
  });

  it("keeps parking after the dead letters that justified it are resolved", async () => {
    // The park proof used to live only in dead-letter rows. Resolving them into
    // the parked state would then erase the reason for parking, and the surface
    // would start accumulating doomed work again on the very next tick — the
    // fix undoing itself. A prior park now counts as the same evidence.
    await setupGoogleIntegrityRepairScenario();
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(googleAdsWarehouse.cancelGoogleAdsUnreadableScopeBacklog).mockResolvedValue({
      scopes: [{ providerAccountId: "acc-1", scope: "ad_daily", cancelled: 12 }],
      cancelledTotal: 12,
    } as never);

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    // Still reported, still naming the surface — parked is not hidden.
    const reason = (result.repair.blockingReasons ?? []).find(
      (entry) => entry.code === "scope_unreadable_for_account",
    );
    expect(reason?.detail).toContain("ad_daily");
    expect(reason?.repairable).toBe(false);
  });

  it("gives a probe a priority that will actually be served", async () => {
    // Leasing is ordered by priority DESC. Requeued rows kept the negative
    // priority they were parked with, so seven probes sat at -5 behind 268 core
    // rows and 1,117 other -5 rows — the mechanism produced rows and answered
    // nothing. Pinning the floor here keeps that from silently regressing.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/google-ads/warehouse.ts", "utf8");
    const probeStart = source.indexOf("export async function probeGoogleAdsParkedScopes");
    expect(probeStart).toBeGreaterThan(-1);
    const probeBody = source.slice(probeStart, source.indexOf("\nexport ", probeStart + 10));
    expect(probeBody).toContain("priority = GREATEST(partition.priority, 100)");
  });

  it("exempts probe rows from the action-required scope exclusion", async () => {
    // Every lease step excludes scopes carrying an action-required dead letter.
    // That is right for ordinary work and fatal for the probe, which targets
    // exactly those scopes to ask whether the verdict still holds: seven probes
    // sat at attempt_count = 0 for hours, unleasable by construction.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/google-ads/warehouse.ts", "utf8");
    const leaseStart = source.indexOf("export async function leaseGoogleAdsSyncPartitions");
    expect(leaseStart).toBeGreaterThan(-1);
    const leaseBody = source.slice(leaseStart, source.indexOf("\nexport ", leaseStart + 10));
    expect(leaseBody).toContain("NOT (scope = ANY($10::text[]))");
    expect(leaseBody).toContain("OR last_error LIKE 'google_ads_scope_probe%'");
  });

  it("lets revive and probe see a dead letter still carrying the restored marker", async () => {
    // Revive sets status='queued' and stamps last_error with the restored
    // marker. If such a row dies again without recording a new reason, it holds
    // dead_letter status AND a "reads again" message — unleasable (dead_letter
    // is not a leasable status) and unrevivable (the message no longer looks
    // like a permission failure). Measured 2026-08-06: 82 partitions in that
    // state and the parked ARRAY matched exactly zero of them, so the park was
    // permanent by construction. Both escape hatches must recognise it.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/google-ads/warehouse.ts", "utf8");

    for (const fn of [
      "export async function reviveGoogleAdsRestoredScopeBacklog",
      "export async function probeGoogleAdsParkedScopes",
    ]) {
      const start = source.indexOf(fn);
      expect(start).toBeGreaterThan(-1);
      const body = source.slice(start, source.indexOf("\nexport ", start + 10));
      expect(body).toContain("'%google_ads_scope_restored%'");
    }

    // The proof requirement must survive: revival still demands a success for
    // the same account and scope recorded AFTER the park, so recognising the
    // marker cannot resurrect a surface that is genuinely still refused.
    const reviveStart = source.indexOf(
      "export async function reviveGoogleAdsRestoredScopeBacklog",
    );
    const reviveBody = source.slice(
      reviveStart,
      source.indexOf("\nexport ", reviveStart + 10),
    );
    expect(reviveBody).toContain("ok.status = 'succeeded'");
    expect(reviveBody).toContain("ok.finished_at > parked.updated_at");
  });

  it("does not start the probe backoff on a refusal that never reached Google", async () => {
    // The seven-day backoff protects the PROVIDER from being hammered, so only
    // requests the provider saw should start it. A partition rejected by our
    // own scope-pause guard never leaves the process (~90ms, our message, not
    // Google's), yet it moved started_at and bought a week of silence on a
    // verdict we invented. Measured 2026-08-07: eight of ten parked surfaces on
    // TheSwaf and IwaStore were locked out this way - product_daily by the five
    // probes that died on that guard minutes after being minted.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/google-ads/warehouse.ts", "utf8");
    const start = source.indexOf("export async function probeGoogleAdsParkedScopes");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("\nexport ", start + 10));

    expect(body).toContain("max(partition.started_at) FILTER (");
    expect(body).toContain("NOT LIKE");
    expect(body).toContain("'google_ads_scope_action_required%'");
    // A genuine provider failure must still back off, so the attempt_count
    // condition stays.
    expect(body).toContain("partition.attempt_count > 0");
  });

  it("lets a probe reach the provider instead of dying on our own pause guard", async () => {
    // The fourth and last gate on the same path. processGoogleAdsPartition
    // refuses a scope with a recent terminal action-required dead letter
    // BEFORE any provider call - the verdict the probe exists to re-test.
    // Measured 2026-08-07, once the lease exemption let probes through: five
    // TheSwaf product_daily probes were leased and every one died in ~90ms,
    // far too fast to have reached Google, carrying our message rather than
    // the provider's. A probe that cannot call the provider cannot discover
    // that access came back.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/sync/google-ads-sync.ts", "utf8");
    const guardIndex = source.indexOf("hasRecentGoogleAdsTerminalActionRequiredDeadLetter({");
    expect(guardIndex).toBeGreaterThan(-1);
    const guard = source.slice(guardIndex - 900, guardIndex + 200);
    expect(guard).toContain('startsWith(');
    expect(guard).toContain("google_ads_scope_probe");
    expect(guard).toContain("!isScopeProbe");

    // The marker has to survive the trip, or the guard can never see it.
    const adapters = readFileSync("lib/sync/provider-worker-adapters.ts", "utf8");
    expect(adapters).toContain("lastError: partition.lastError ?? null");
  });

  it("exempts probe rows from the account-wide dead-letter block too", async () => {
    // The scope-exclusion clause was already exempted for probes; the
    // account-wide block was not, and that asymmetry made the probe unaskable:
    // the verdict the block enforces is the verdict the probe exists to
    // re-test. Measured 2026-08-07, once probes could finally be created: five
    // probe rows for TheSwaf product_daily sat at attempt_count=0 over 24
    // minutes and a direct test of this clause returned blocked for all five,
    // while each repair cycle minted another one that also could not run.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/google-ads/warehouse.ts", "utf8");
    const leaseStart = source.indexOf("export async function leaseGoogleAdsSyncPartitions");
    expect(leaseStart).toBeGreaterThan(-1);
    const leaseBody = source.slice(leaseStart, source.indexOf("\nexport ", leaseStart + 10));

    // Both gates carry the same exemption.
    const exemptions = leaseBody.match(/last_error LIKE 'google_ads_scope_probe%'/g) ?? [];
    expect(exemptions.length).toBeGreaterThanOrEqual(2);
    // The exemption guards the account-wide block specifically.
    const blockIndex = leaseBody.indexOf("FROM google_ads_sync_partitions action_partition");
    expect(blockIndex).toBeGreaterThan(-1);
    const guard = leaseBody.slice(blockIndex - 400, blockIndex);
    expect(guard).toContain("last_error LIKE 'google_ads_scope_probe%'");
    expect(guard).toContain("OR NOT EXISTS");
  });

  it("asks Meta instead of refusing on our own stored expiry stamp", async () => {
    // Nothing can move a Meta token_expires_at except a human redoing OAuth:
    // the callback is its only writer and Meta issues no refresh token, so the
    // Google-only refreshIntegrationCredentialTokens never touches it. Refusing
    // the call locally past that stamp was therefore a one-way door, and the
    // stamp is an estimate Meta's long-lived tokens routinely outlive.
    // Measured 2026-08-06: 12/12 Meta connections connected with a token, 0
    // refresh tokens, 10 stamps already in the past.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/sync/provider-worker-adapters.ts", "utf8");
    const start = source.indexOf("async function loadMetaProviderAccountsForSnapshot");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("\nasync function", start + 10));

    // A missing token is still refused locally - there is nothing to ask with.
    expect(body).toContain("Meta access token is missing");
    // But an expiry stamp must never short-circuit the provider call.
    expect(body).not.toContain("tokenExpiresAt");
    expect(body).not.toContain("Meta access token has expired");
    // Meta's own refusal is the only thing that raises the error.
    expect(body).toContain("fetchMetaAdAccounts(input.accessToken)");
    expect(body).toContain("getMetaApiErrorMessage(metaResult)");
  });

  it("ignores inert queued work when deciding whether a parked scope needs a probe", async () => {
    // "Queued work IS the test" only holds if the work can be leased. A parked
    // surface carries an action-required dead letter and every lease step
    // excludes exactly those scopes, so its queued rows are a test that can
    // never run - and reviving the surface makes more of them, sustaining the
    // suppression. Measured 2026-08-07: all 8 parked surfaces on TheSwaf and
    // IwaStore had the 7-day interval gate OPEN and were held shut by this
    // clause alone; zero probes existed and none had run in 48 hours.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/google-ads/warehouse.ts", "utf8");
    const start = source.indexOf("export async function probeGoogleAdsParkedScopes");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("\nexport ", start + 10));

    // Pending work is still consulted...
    expect(body).toContain("pending.status IN ('queued', 'leased', 'running')");
    // ...but only counts when no live action-required block makes it unleasable,
    // mirroring the lease's own 24-hour window.
    expect(body).toContain("blocker.status = 'dead_letter'");
    expect(body).toContain("now() - interval '24 hours'");
    expect(body).toContain("'scope_action_required'");
  });

  it("does not clamp the core lease step to the historical replay frontier", async () => {
    // `historicalLeaseStartDate` collapses to recent90Start while recent-90 is
    // incomplete. On the core lane that is a deadlock, not a priority: a core
    // backlog dated entirely before the frontier becomes unleasable, and the
    // frontier can only advance on core work the clamp forbids. Measured
    // 2026-08-06: IwaStore and Grandmix each held 134 queued core rows from
    // 2024, zero inside the window, leasing nothing for hours.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/sync/google-ads-sync.ts", "utf8");
    const coreStart = source.indexOf('key: "core"');
    expect(coreStart).toBeGreaterThan(-1);
    const coreBody = source.slice(coreStart, source.indexOf("},", coreStart));
    expect(coreBody).not.toContain("startDate");
    // The upper bound stays: today's date is still incomplete.
    expect(coreBody).toContain("endDate: fullSyncPriority.yesterday");
  });

  it("records the lease step date window when a lease returns nothing", async () => {
    // The window was the one filter the empty-lease log did not print, so an
    // empty lease caused purely by it read as "limits positive, nothing
    // excluded, still nothing leased".
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/sync/provider-worker-adapters.ts", "utf8");
    const logStart = source.indexOf("lease_returned_nothing");
    expect(logStart).toBeGreaterThan(-1);
    const logBody = source.slice(logStart, logStart + 2000);
    expect(logBody).toContain("startDate: step.startDate ?? null");
    expect(logBody).toContain("endDate: step.endDate ?? null");
  });

  it("keeps an ungated probe step so a probe survives every other gate", async () => {
    // Every other lease step can legitimately fall to limit 0: historical work
    // waits on the recent-90 frontier, extended waits on budget and breaker.
    // When they all do, the plan has no steps and the worker reports
    // "skipped_no_partitions" while thousands of rows sit queued — measured on
    // TheSwaf, six scopes at 0/90 recent days and 1,462 rows queued. The probe
    // must survive that, because those gates are what it exists to re-test.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("lib/sync/google-ads-sync.ts", "utf8");
    expect(source).toContain('key: "scope_probe"');
    expect(source).toContain("probeOnly: true");
    // Declared BEFORE the limit filter, so it is never dropped with the rest.
    const probeIndex = source.indexOf('key: "scope_probe"');
    const filterIndex = source.indexOf("].filter((step) => step.limit > 0)");
    expect(probeIndex).toBeGreaterThan(-1);
    expect(probeIndex).toBeLessThan(filterIndex);

    const warehouse = readFileSync("lib/google-ads/warehouse.ts", "utf8");
    // A probe-only step leases probes and nothing else.
    expect(warehouse).toContain(
      "AND ($11::boolean IS NOT TRUE OR last_error LIKE 'google_ads_scope_probe%')",
    );
  });

  it("surfaces Meta cleanup summary on successful repair", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 2,
      stalePartitionCount: 1,
      aliveSlowCount: 1,
      reconciledRunCount: 1,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {
        stalledReclaimable: ["lease_expired_no_progress"],
      },
      preservedByReason: {
        recentCheckpointProgress: 1,
        matchingRunnerLeasePresent: 0,
        leaseNotExpired: 0,
      },
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    expect(result.repair.blocked).toBe(false);
    expect(result.repair.reclaimed).toBe(1);
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        cleanupSummary: expect.objectContaining({
          candidateCount: 2,
          stalePartitionCount: 1,
          reconciledRunCount: 1,
        }),
        cleanupError: null,
        integrityIncidentCount: 0,
        d1FinalizeRecoveryQueued: false,
        stageTimings: expect.arrayContaining([
          expect.objectContaining({
            stage: "runMetaRepairCycle.cleanup",
            ok: true,
          }),
          expect.objectContaining({
            stage: "runMetaRepairCycle.refresh_state",
            ok: true,
          }),
        ]),
      })
    );
    expect(refreshMetaSyncStateForBusiness).toHaveBeenCalledWith({
      businessId: "biz-1",
    });
  });

  it("replays stale Meta action-required dead letters when live account access validates", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(
      metaWarehouse.quarantineMetaTerminalActionRequiredPartitions,
    ).mockResolvedValue({
      candidateCount: 0,
      terminalMatchedCount: 0,
      changedCount: 0,
      partitions: [],
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions)
      .mockResolvedValueOnce({
        outcome: "no_matching_partitions",
        partitions: [],
        matchedCount: 2,
        changedCount: 0,
        skippedActiveLeaseCount: 0,
        replayableMatchedCount: 0,
        terminalActionRequiredCount: 2,
        unknownMatchedCount: 0,
        manualTruthDefectCount: 0,
        manualTruthDefectPartitions: [],
      } as never)
      .mockResolvedValueOnce({
        outcome: "replayed",
        partitions: [
          {
            id: "partition-1",
            lane: "maintenance",
            scope: "account_daily",
            partitionDate: "2026-04-12",
          },
          {
            id: "partition-2",
            lane: "maintenance",
            scope: "account_daily",
            partitionDate: "2026-04-13",
          },
        ],
        matchedCount: 2,
        changedCount: 2,
        skippedActiveLeaseCount: 0,
        replayableMatchedCount: 0,
        terminalActionRequiredCount: 2,
        unknownMatchedCount: 0,
        manualTruthDefectCount: 0,
        manualTruthDefectPartitions: [],
      } as never);
    validateMetaLiveAccountAccess.mockResolvedValue({
      status: "valid",
      checkedAccountCount: 1,
      validAccountIds: ["act_1"],
      invalidAccountIds: [],
      unknownAccountIds: [],
      errorMessage: null,
    });
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 2,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    expect(validateMetaLiveAccountAccess).toHaveBeenCalledWith({ businessId: "biz-1" });
    expect(metaWarehouse.replayMetaDeadLetterPartitions).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        businessId: "biz-1",
        recoveryKinds: ["terminal_action_required"],
      }),
    );
    expect(result.repair.replayed).toBe(2);
    expect(result.repair.blocked).toBe(false);
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        staleActionRequiredLiveAuth: expect.objectContaining({
          status: "valid",
        }),
        staleActionRequiredDeadLetters: expect.objectContaining({
          changedCount: 2,
        }),
      }),
    );
  });

  it("surfaces cleanup_error when Meta cleanup throws", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockRejectedValue(
      new Error("cleanup blew up")
    );
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    expect(result.repair.reclaimed).toBe(0);
    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "cleanup_error",
          repairable: true,
        }),
      ])
    );
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        cleanupSummary: null,
        cleanupError: "cleanup blew up",
        stageTimings: expect.arrayContaining([
          expect.objectContaining({
            stage: "runMetaRepairCycle.cleanup",
            ok: false,
            errorMessage: "cleanup blew up",
          }),
        ]),
      })
    );
  });

  it("treats blocked publication mismatches as blocked auto-heal outcomes", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    getProviderAccountAssignments.mockResolvedValue({
      account_ids: ["act_1"],
    });
    readProviderAccountSnapshot.mockResolvedValue({
      accounts: [{ id: "act_1", timezone: "UTC" }],
    });
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaAuthoritativeDayVerification).mockImplementation(
      async ({ day }) =>
        day === "2026-04-05"
          ? ({
              businessId: "biz-1",
              providerAccountId: "act_1",
              day: "2026-04-05",
              verificationState: "blocked",
              sourceManifestState: "completed",
              validationState: "blocked",
              activePublication: null,
              surfaces: [
                {
                  surface: "account_daily",
                  manifest: null,
                  publication: null,
                  detectorState: "blocked",
                  detectorReasonCode: "publication_pointer_missing_after_finalize",
                },
              ],
              lastFailure: null,
              detectorReasonCodes: ["publication_pointer_missing_after_finalize"],
              repairBacklog: 0,
              deadLetters: 0,
              staleLeases: 0,
              queuedPartitions: 0,
              leasedPartitions: 0,
            } as never)
          : (null as never),
    );
    vi.mocked(
      metaWarehouse.reconcileMetaAuthoritativeDayStateFromVerification,
    ).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.upsertMetaAuthoritativeDayState).mockResolvedValue(
      null as never,
    );

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "blocked_authoritative_publication_mismatch",
          repairable: false,
        }),
      ]),
    );
    expect(result.repair.repairableActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "inspect_blocked_authoritative_days",
          available: true,
        }),
      ]),
    );
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        recentAuthoritativeWindow: expect.objectContaining({
          blockedDays: 1,
        }),
        queuedRecentAuthoritativeRepairs: 0,
      }),
    );
    expect(syncMetaRepairRange).not.toHaveBeenCalled();
  });

  it("keeps stale-lease proof cases non-terminal until no-progress evidence exists", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    getProviderAccountAssignments.mockResolvedValue({
      account_ids: ["act_1"],
    });
    readProviderAccountSnapshot.mockResolvedValue({
      accounts: [{ id: "act_1", timezone: "UTC" }],
    });
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 1,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: { recentCheckpointProgress: 1 },
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaAuthoritativeDayVerification).mockImplementation(
      async ({ day }) =>
        day === "2026-04-05"
          ? ({
              businessId: "biz-1",
              providerAccountId: "act_1",
              day: "2026-04-05",
              verificationState: "processing",
              sourceManifestState: "completed",
              validationState: "processing",
              activePublication: null,
              surfaces: [
                {
                  surface: "account_daily",
                  manifest: null,
                  publication: null,
                  detectorState: "pending",
                  detectorReasonCode: "stale_lease_pending_proof",
                },
              ],
              lastFailure: null,
              detectorReasonCodes: ["stale_lease_pending_proof"],
              repairBacklog: 0,
              deadLetters: 0,
              staleLeases: 1,
              queuedPartitions: 0,
              leasedPartitions: 0,
            } as never)
          : (null as never),
    );
    vi.mocked(
      metaWarehouse.reconcileMetaAuthoritativeDayStateFromVerification,
    ).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.upsertMetaAuthoritativeDayState).mockResolvedValue(
      null as never,
    );

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(result.repair.blocked).toBe(false);
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        recentAuthoritativeWindow: expect.objectContaining({
          staleLeaseProofDays: 1,
          blockedDays: 0,
        }),
        queuedRecentAuthoritativeRepairs: 0,
      }),
    );
    expect(result.repair.repairableActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "prove_stale_leases_before_cleanup",
          available: true,
        }),
      ]),
    );
    expect(syncMetaRepairRange).not.toHaveBeenCalled();
  });

  it("requeues idle queued Meta authoritative days so repair sources can take priority", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    getProviderAccountAssignments.mockResolvedValue({
      account_ids: ["act_1"],
    });
    readProviderAccountSnapshot.mockResolvedValue({
      accounts: [{ id: "act_1", timezone: "UTC" }],
    });
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 1,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaAuthoritativeDayVerification).mockImplementation(
      async ({ day }) =>
        day === "2026-04-12"
          ? ({
              businessId: "biz-1",
              providerAccountId: "act_1",
              day: "2026-04-12",
              verificationState: "processing",
              sourceManifestState: "missing",
              validationState: "processing",
              activePublication: null,
              surfaces: [
                {
                  surface: "account_daily",
                  manifest: null,
                  publication: null,
                  detectorState: "queued",
                  detectorReasonCode: "authoritative_retry_pending",
                },
              ],
              lastFailure: null,
              detectorReasonCodes: ["authoritative_retry_pending"],
              repairBacklog: 1,
              deadLetters: 0,
              staleLeases: 0,
              queuedPartitions: 1,
              leasedPartitions: 0,
            } as never)
          : ({
              businessId: "biz-1",
              providerAccountId: "act_1",
              day,
              verificationState: "finalized_verified",
              sourceManifestState: "completed",
              validationState: "passed",
              activePublication: null,
              surfaces: [],
              lastFailure: null,
              detectorReasonCodes: [],
              repairBacklog: 0,
              deadLetters: 0,
              staleLeases: 0,
              queuedPartitions: 0,
              leasedPartitions: 0,
            } as never),
    );
    vi.mocked(
      metaWarehouse.reconcileMetaAuthoritativeDayStateFromVerification,
    ).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.upsertMetaAuthoritativeDayState).mockResolvedValue(
      null as never,
    );
    syncMetaRepairRange.mockResolvedValue({
      businessId: "biz-1",
      attempted: 1,
      succeeded: 1,
      failed: 0,
      skipped: false,
    });

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(metaWarehouse.getMetaWarehouseIntegrityIncidents).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        endDate: "2026-04-06",
        persistReconciliationEvents: true,
      }),
    );
    expect(syncMetaRepairRange).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        startDate: "2026-04-12",
        endDate: "2026-04-12",
        triggerSource: "repair_recent_day",
      }),
    );
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        recentAuthoritativeWindow: expect.objectContaining({
          retryableQueuedDays: 1,
          blockedDays: 0,
        }),
        recentAuthoritativeRepairRanges: [
          { startDate: "2026-04-12", endDate: "2026-04-12" },
        ],
        queuedRecentAuthoritativeRepairs: 1,
      }),
    );
  });

  it("requeues idle pending Meta authoritative days when no work remains queued", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    getProviderAccountAssignments.mockResolvedValue({
      account_ids: ["act_1"],
    });
    readProviderAccountSnapshot.mockResolvedValue({
      accounts: [{ id: "act_1", timezone: "UTC" }],
    });
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaAuthoritativeDayVerification).mockImplementation(
      async ({ day }) =>
        day === "2026-04-12"
          ? ({
              businessId: "biz-1",
              providerAccountId: "act_1",
              day: "2026-04-12",
              verificationState: "processing",
              sourceManifestState: "missing",
              validationState: "processing",
              activePublication: null,
              surfaces: [
                {
                  surface: "account_daily",
                  manifest: null,
                  publication: null,
                  detectorState: "pending",
                  detectorReasonCode: "awaiting_authoritative_work",
                },
              ],
              lastFailure: null,
              detectorReasonCodes: ["awaiting_authoritative_work"],
              repairBacklog: 0,
              deadLetters: 0,
              staleLeases: 0,
              queuedPartitions: 0,
              leasedPartitions: 0,
            } as never)
          : ({
              businessId: "biz-1",
              providerAccountId: "act_1",
              day,
              verificationState: "finalized_verified",
              sourceManifestState: "completed",
              validationState: "passed",
              activePublication: null,
              surfaces: [],
              lastFailure: null,
              detectorReasonCodes: [],
              repairBacklog: 0,
              deadLetters: 0,
              staleLeases: 0,
              queuedPartitions: 0,
              leasedPartitions: 0,
            } as never),
    );
    vi.mocked(
      metaWarehouse.reconcileMetaAuthoritativeDayStateFromVerification,
    ).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.upsertMetaAuthoritativeDayState).mockResolvedValue(
      null as never,
    );
    syncMetaRepairRange.mockResolvedValue({
      businessId: "biz-1",
      attempted: 1,
      succeeded: 1,
      failed: 0,
      skipped: false,
    });

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(syncMetaRepairRange).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        startDate: "2026-04-12",
        endDate: "2026-04-12",
        triggerSource: "repair_recent_day",
      }),
    );
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        recentAuthoritativeWindow: expect.objectContaining({
          idlePendingDays: 1,
          blockedDays: 0,
        }),
        recentAuthoritativeRepairRanges: [
          { startDate: "2026-04-12", endDate: "2026-04-12" },
        ],
        queuedRecentAuthoritativeRepairs: 1,
      }),
    );
  });

  it("queues integrity repair windows when warehouse incidents are found", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([
      {
        businessId: "biz-1",
        providerAccountId: "act_1",
        date: "2026-04-01",
        scope: "system",
        severity: "error",
        metricsCompared: ["spend"],
        delta: {},
        provenanceState: "missing_source_run",
        repairRecommended: true,
        repairStatus: "pending",
        suspectedCause: "missing_provenance",
      },
      {
        businessId: "biz-1",
        providerAccountId: "act_1",
        date: "2026-04-02",
        scope: "system",
        severity: "error",
        metricsCompared: ["clicks"],
        delta: {},
        provenanceState: "legacy_schema",
        repairRecommended: true,
        repairStatus: "pending",
        suspectedCause: "legacy_click_semantics",
      },
    ] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);
    syncMetaRepairRange.mockResolvedValue({
      businessId: "biz-1",
      attempted: 1,
      succeeded: 1,
      failed: 0,
    });

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(syncMetaRepairRange).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        startDate: "2026-04-01",
        endDate: "2026-04-02",
        triggerSource: "priority_window",
      }),
    );
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        integrityIncidentCount: 2,
        integrityAttemptCount: 1,
        queuedWarehouseRepairs: 1,
        integrityRepairRanges: [
          { startDate: "2026-04-01", endDate: "2026-04-02" },
        ],
      }),
    );
  });

  it("blocks Meta auto-heal when finalized truth defects remain dead-lettered", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 1,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 1,
      manualTruthDefectPartitions: [
        {
          id: "partition-1",
          scope: "account_daily",
          partitionDate: "2026-04-01",
          lastError: "Meta finalized truth validation failed",
        },
      ],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 1,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "manual_truth_defect",
          repairable: false,
        }),
      ]),
    );
  });

  it("keeps the first Google integrity mismatch attempt repairable", async () => {
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(googleAdsWarehouse.cleanupGoogleAdsPartitionOrchestration).mockResolvedValue({
      stalePartitionCount: 1,
    } as never);
    vi.mocked(googleAdsWarehouse.replayGoogleAdsDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.forceReplayGoogleAdsPoisonedPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsCheckpointHealth).mockResolvedValue({
      latestCheckpointScope: null,
      latestCheckpointPhase: null,
      latestCheckpointStatus: null,
      latestCheckpointUpdatedAt: null,
      checkpointLagMinutes: null,
      lastSuccessfulPageIndex: null,
      resumeCapable: false,
      checkpointFailures: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsCoveredDates).mockImplementation(
      async (input) => {
        const dates: string[] = [];
        const cursor = new Date(`${input.startDate}T00:00:00Z`);
        const end = new Date(`${input.endDate}T00:00:00Z`);
        while (cursor <= end) {
          dates.push(cursor.toISOString().slice(0, 10));
          cursor.setUTCDate(cursor.getUTCDate() + 1);
        }
        return dates as never;
      },
    );
    vi.mocked(googleAdsWarehouse.getGoogleAdsWarehouseIntegrityIncidents)
      .mockResolvedValueOnce([
        {
          businessId: "biz-1",
          providerAccountId: "acc-1",
          date: "2026-04-01",
          scope: "system",
          severity: "error",
          metricsCompared: ["spend"],
          delta: {},
          repairRecommended: true,
          repairStatus: "pending",
          suspectedCause: "account_campaign_drift",
        },
      ] as never)
      .mockResolvedValueOnce([
        {
          businessId: "biz-1",
          providerAccountId: "acc-1",
          date: "2026-04-01",
          scope: "system",
          severity: "error",
          metricsCompared: ["spend"],
          delta: {},
          repairRecommended: true,
          repairStatus: "pending",
          suspectedCause: "account_campaign_drift",
        },
      ] as never);
    syncGoogleAdsRange.mockResolvedValue({
      businessId: "biz-1",
      attempted: 1,
      succeeded: 1,
      failed: 0,
      skipped: false,
    });

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(syncGoogleAdsRange).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        startDate: "2026-04-01",
        endDate: "2026-04-01",
        scopes: ["account_daily", "campaign_daily"],
      }),
    );
    expect(refreshGoogleAdsSyncStateForBusiness).toHaveBeenCalledWith({
      businessId: "biz-1",
      scopes: ["account_daily", "campaign_daily", "search_term_daily", "product_daily"],
    });
    expect(result.repair.blocked).toBe(false);
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        integrityAttemptCount: 1,
        remainingMismatchDates: ["2026-04-01"],
      }),
    );
  });

  it("runs Google integrity repair windows and blocks on persistent mismatches", async () => {
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(googleAdsWarehouse.cleanupGoogleAdsPartitionOrchestration).mockResolvedValue({
      stalePartitionCount: 1,
    } as never);
    vi.mocked(googleAdsWarehouse.replayGoogleAdsDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.forceReplayGoogleAdsPoisonedPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsCheckpointHealth).mockResolvedValue({
      latestCheckpointScope: null,
      latestCheckpointPhase: null,
      latestCheckpointStatus: null,
      latestCheckpointUpdatedAt: null,
      checkpointLagMinutes: null,
      lastSuccessfulPageIndex: null,
      resumeCapable: false,
      checkpointFailures: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsCoveredDates).mockImplementation(
      async (input) => {
        const dates: string[] = [];
        const cursor = new Date(`${input.startDate}T00:00:00Z`);
        const end = new Date(`${input.endDate}T00:00:00Z`);
        while (cursor <= end) {
          dates.push(cursor.toISOString().slice(0, 10));
          cursor.setUTCDate(cursor.getUTCDate() + 1);
        }
        return dates as never;
      },
    );
    vi.mocked(googleAdsWarehouse.getGoogleAdsWarehouseIntegrityIncidents)
      .mockResolvedValueOnce([
        {
          businessId: "biz-1",
          providerAccountId: "acc-1",
          date: "2026-04-01",
          scope: "system",
          severity: "error",
          metricsCompared: ["spend"],
          delta: {},
          repairRecommended: true,
          repairStatus: "pending",
          suspectedCause: "account_campaign_drift",
        },
      ] as never)
      .mockResolvedValueOnce([
        {
          businessId: "biz-1",
          providerAccountId: "acc-1",
          date: "2026-04-01",
          scope: "system",
          severity: "error",
          metricsCompared: ["spend"],
          delta: {},
          repairRecommended: true,
          repairStatus: "pending",
          suspectedCause: "account_campaign_drift",
        },
      ] as never);
    getDb.mockReturnValue(
      vi.fn(async (strings: TemplateStringsArray) => {
        const query = strings.join(" ");
        if (query.includes("FROM admin_audit_logs")) {
          return [{ count: 1 }];
        }
        return [];
      }) as never,
    );
    syncGoogleAdsRange.mockResolvedValue({
      businessId: "biz-1",
      attempted: 1,
      succeeded: 1,
      failed: 0,
      skipped: false,
    });

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
      queueWarehouseRepairs: true,
    });

    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "integrity_mismatch_persistent",
          repairable: false,
        }),
      ]),
    );
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        integrityAttemptCount: 2,
      }),
    );
  });

  it("blocks Google auto repair on terminal account action-required dead letters", async () => {
    const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
    vi.mocked(googleAdsWarehouse.cleanupGoogleAdsPartitionOrchestration).mockResolvedValue({
      stalePartitionCount: 0,
      staleRunCount: 0,
      poisonCandidateCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.replayGoogleAdsDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 1,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      replayableMatchedCount: 0,
      terminalActionRequiredCount: 1,
      unknownMatchedCount: 0,
      actionRequiredPartitions: [
        {
          id: "partition-auth",
          scope: "campaign_daily",
          source: "historical",
          partitionDate: "2026-05-01",
          lastError: "invalid_grant: token has been expired or revoked",
          errorClass: "account_action_required",
          reasonCode: "google_ads_auth_action_required",
        },
      ],
    } as never);
    vi.mocked(googleAdsWarehouse.forceReplayGoogleAdsPoisonedPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 1,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsCheckpointHealth).mockResolvedValue({
      latestCheckpointScope: null,
      latestCheckpointPhase: null,
      latestCheckpointStatus: null,
      latestCheckpointUpdatedAt: null,
      checkpointLagMinutes: null,
      lastSuccessfulPageIndex: null,
      resumeCapable: false,
      checkpointFailures: 0,
    } as never);
    vi.mocked(googleAdsWarehouse.getGoogleAdsWarehouseIntegrityIncidents).mockResolvedValue([] as never);

    const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runGoogleAdsRepairCycle("biz-1", {
      enqueueScheduledWork: false,
    });

    expect(googleAdsWarehouse.replayGoogleAdsDeadLetterPartitions).toHaveBeenCalledWith({
      businessId: "biz-1",
      recoveryKinds: ["replayable_transient"],
    });
    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "account_action_required",
          repairable: false,
        }),
      ]),
    );
  });

  it("quarantines queued Meta checkpoint partitions and blocks replay as account action required", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.quarantineMetaTerminalActionRequiredPartitions).mockResolvedValue({
      candidateCount: 1,
      terminalMatchedCount: 1,
      changedCount: 1,
      partitions: [
        {
          id: "partition-checkpoint",
          lane: "maintenance",
          scope: "account_daily",
          source: "finalize_day",
          partitionDate: "2026-05-09",
          reasonCode: "meta_account_checkpoint",
        },
      ],
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 1,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      replayableMatchedCount: 0,
      terminalActionRequiredCount: 1,
      unknownMatchedCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
      actionRequiredPartitions: [
        {
          id: "partition-checkpoint",
          scope: "account_daily",
          source: "finalize_day",
          partitionDate: "2026-05-09",
          lastError: "You cannot access the app till you log in to www.facebook.com and follow the instructions given.",
          errorClass: "account_checkpoint",
          reasonCode: "meta_account_checkpoint",
        },
      ],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 1,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "account_action_required",
          repairable: false,
        }),
      ]),
    );
    expect(result.repair.meta).toEqual(
      expect.objectContaining({
        quarantinedTerminalActionRequired: expect.objectContaining({
          changedCount: 1,
        }),
        stageTimings: expect.arrayContaining([
          expect.objectContaining({
            stage: "runMetaRepairCycle.quarantine_terminal_action_required",
            ok: true,
          }),
        ]),
      }),
    );
  });

  it("blocks Meta when canonical drift repeats within 24 hours", async () => {
    const metaWarehouse = await import("@/lib/meta/warehouse");
    vi.mocked(metaWarehouse.cleanupMetaPartitionOrchestration).mockResolvedValue({
      candidateCount: 0,
      stalePartitionCount: 0,
      aliveSlowCount: 0,
      reconciledRunCount: 0,
      staleRunCount: 0,
      staleLegacyCount: 0,
      reclaimReasons: {},
      preservedByReason: {},
    } as never);
    vi.mocked(metaWarehouse.replayMetaDeadLetterPartitions).mockResolvedValue({
      outcome: "no_matching_partitions",
      partitions: [],
      matchedCount: 0,
      changedCount: 0,
      skippedActiveLeaseCount: 0,
      manualTruthDefectCount: 0,
      manualTruthDefectPartitions: [],
    } as never);
    vi.mocked(metaWarehouse.requeueMetaRetryableFailedPartitions).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaQueueHealth).mockResolvedValue({
      queueDepth: 0,
      leasedPartitions: 0,
      deadLetterPartitions: 0,
      retryableFailedPartitions: 0,
    } as never);
    vi.mocked(metaWarehouse.getMetaWarehouseIntegrityIncidents).mockResolvedValue([] as never);
    vi.mocked(metaWarehouse.getMetaCanonicalDriftIncidents).mockResolvedValue([
      {
        providerAccountId: "act_1",
        date: "2026-04-01",
        sourceSpend: 9,
        warehouseAccountSpend: 12.5,
        warehouseCampaignSpend: 12.5,
        occurrenceCount: 2,
        latestCreatedAt: "2026-04-07T10:00:00.000Z",
        signature: "act_1:2026-04-01:9:12.5:12.5",
      },
    ] as never);

    const { runMetaRepairCycle } = await import("@/lib/sync/provider-repair-engine");
    const result = await runMetaRepairCycle("biz-1", { enqueueScheduledWork: false });

    expect(result.repair.blocked).toBe(true);
    expect(result.repair.blockingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "manual_truth_defect",
          repairable: false,
        }),
      ]),
    );
  });

  /**
   * The Google recent-gap gate used to conclude "nothing to repair" from
   * `SELECT DISTINCT date`. Every test below pins coverage COMPLETE, so a
   * regression to the coverage-based gate makes each of them read `blocked:
   * false` with no blocking reason — that is the negative control.
   */
  describe("Google advisor recency claims", () => {
    async function setUpQuietGoogleRepairCycle() {
      const googleAdsWarehouse = await import("@/lib/google-ads/warehouse");
      vi.mocked(googleAdsWarehouse.cleanupGoogleAdsPartitionOrchestration).mockResolvedValue({
        stalePartitionCount: 0,
      } as never);
      vi.mocked(googleAdsWarehouse.replayGoogleAdsDeadLetterPartitions).mockResolvedValue({
        outcome: "no_matching_partitions",
        partitions: [],
        matchedCount: 0,
        changedCount: 0,
        skippedActiveLeaseCount: 0,
      } as never);
      vi.mocked(googleAdsWarehouse.forceReplayGoogleAdsPoisonedPartitions).mockResolvedValue({
        outcome: "no_matching_partitions",
        partitions: [],
        matchedCount: 0,
        changedCount: 0,
        skippedActiveLeaseCount: 0,
      } as never);
      vi.mocked(googleAdsWarehouse.getGoogleAdsQueueHealth).mockResolvedValue({
        queueDepth: 0,
        leasedPartitions: 0,
        deadLetterPartitions: 0,
        retryableFailedPartitions: 0,
      } as never);
      vi.mocked(googleAdsWarehouse.getGoogleAdsCheckpointHealth).mockResolvedValue({
        checkpointFailures: 0,
      } as never);
      vi.mocked(googleAdsWarehouse.getGoogleAdsWarehouseIntegrityIncidents).mockResolvedValue(
        [] as never,
      );
      syncGoogleAdsRange.mockResolvedValue({
        businessId: "biz-1",
        attempted: 0,
        succeeded: 0,
        failed: 0,
        skipped: false,
      });
      return googleAdsWarehouse;
    }

    it("refuses to report a clean cycle when covered days were never re-read after closing", async () => {
      const googleAdsWarehouse = await setUpQuietGoogleRepairCycle();
      mockFullGoogleAdsCoverage(
        vi.mocked(googleAdsWarehouse.getGoogleAdsCoveredDates) as never,
      );
      readGoogleAdsFreshness.mockResolvedValue(
        googleAdvisorFreshnessSnapshot({
          coveredDays: GOOGLE_ADVISOR_WINDOW_DAYS,
          postCloseObservedDays: 0,
        }),
      );

      const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
      const result = await runGoogleAdsRepairCycle("biz-1", {
        enqueueScheduledWork: false,
        queueWarehouseRepairs: true,
      });

      expect(result.repair.blocked).toBe(true);
      expect(result.repair.blockingReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "recent_surface_never_reobserved",
            // Retryable: the rolling refresh will get to them.
            repairable: true,
          }),
        ]),
      );
      expect(result.repair.meta).toEqual(
        expect.objectContaining({
          recentSurfaceComplete: false,
          recentSurfaceState: "provisional",
          recentGapRepairScopes: [],
        }),
      );
      expect(
        (result.repair.meta as { recentSurfaceUnreobservedScopes: unknown[] })
          .recentSurfaceUnreobservedScopes,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            scope: "search_term_daily",
            unreobservedDays: GOOGLE_ADVISOR_WINDOW_DAYS,
          }),
        ]),
      );
      // Reported, not enqueued: the bounded rolling refresh owns these days, so
      // the ~1/min cycle must not queue the whole 90-day window.
      expect(syncGoogleAdsRange).not.toHaveBeenCalled();
    });

    it("fails closed and stays retryable when the freshness evidence cannot be read", async () => {
      const googleAdsWarehouse = await setUpQuietGoogleRepairCycle();
      mockFullGoogleAdsCoverage(
        vi.mocked(googleAdsWarehouse.getGoogleAdsCoveredDates) as never,
      );
      readGoogleAdsFreshness.mockResolvedValue(
        googleAdvisorUnavailableSnapshot("Google Ads freshness tables are not ready yet."),
      );

      const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
      const result = await runGoogleAdsRepairCycle("biz-1", {
        enqueueScheduledWork: false,
        queueWarehouseRepairs: true,
      });

      expect(result.repair.blocked).toBe(true);
      expect(result.repair.blockingReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "recent_surface_freshness_unverified",
            repairable: true,
          }),
        ]),
      );
      expect(result.repair.meta).toEqual(
        expect.objectContaining({
          recentSurfaceFreshnessUnverified: true,
          recentSurfaceComplete: false,
          recentSurfaceState: "unknown",
        }),
      );
    });

    it("reports a clean cycle only when every advisor day was re-read after it closed", async () => {
      const googleAdsWarehouse = await setUpQuietGoogleRepairCycle();
      mockFullGoogleAdsCoverage(
        vi.mocked(googleAdsWarehouse.getGoogleAdsCoveredDates) as never,
      );
      readGoogleAdsFreshness.mockResolvedValue(
        googleAdvisorFreshnessSnapshot({
          coveredDays: GOOGLE_ADVISOR_WINDOW_DAYS,
          postCloseObservedDays: GOOGLE_ADVISOR_WINDOW_DAYS,
          lookbackExhaustedDays: GOOGLE_ADVISOR_WINDOW_DAYS,
        }),
      );

      const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
      const result = await runGoogleAdsRepairCycle("biz-1", {
        enqueueScheduledWork: false,
        queueWarehouseRepairs: true,
      });

      expect(result.repair.blocked).toBe(false);
      expect(result.repair.meta).toEqual(
        expect.objectContaining({
          recentSurfaceComplete: true,
          recentSurfaceState: "settled",
          recentSurfaceFreshnessUnverified: false,
        }),
      );
    });

    it("queues genuine advisor gaps through the durable partition path", async () => {
      const googleAdsWarehouse = await setUpQuietGoogleRepairCycle();
      // Zero rows on 2026-04-06 for both advisor scopes: a real gap, detected
      // exactly as before and independent of any freshness verdict.
      vi.mocked(googleAdsWarehouse.getGoogleAdsCoveredDates).mockImplementation(
        async (input) => {
          const dates: string[] = [];
          const cursor = new Date(`${input.startDate}T00:00:00Z`);
          const end = new Date(`${input.endDate}T00:00:00Z`);
          while (cursor <= end) {
            const date = cursor.toISOString().slice(0, 10);
            if (date !== "2026-04-06") dates.push(date);
            cursor.setUTCDate(cursor.getUTCDate() + 1);
          }
          return dates as never;
        },
      );
      readGoogleAdsFreshness.mockResolvedValue(
        googleAdvisorFreshnessSnapshot({
          coveredDays: GOOGLE_ADVISOR_WINDOW_DAYS - 1,
          postCloseObservedDays: GOOGLE_ADVISOR_WINDOW_DAYS - 1,
          lookbackExhaustedDays: GOOGLE_ADVISOR_WINDOW_DAYS - 1,
        }),
      );
      enqueueGoogleAdsAdvisorGapRepairs.mockResolvedValue({ queuedRecent: 2 });

      const { runGoogleAdsRepairCycle } = await import("@/lib/sync/provider-repair-engine");
      const result = await runGoogleAdsRepairCycle("biz-1", {
        enqueueScheduledWork: false,
        queueWarehouseRepairs: true,
      });

      expect(syncGoogleAdsRange).not.toHaveBeenCalled();
      expect(enqueueGoogleAdsAdvisorGapRepairs).toHaveBeenCalledExactlyOnceWith({
        businessId: "biz-1",
        startDate: "2026-01-07",
        endDate: "2026-04-06",
      });
      expect(result.repair.meta).toEqual(
        expect.objectContaining({
          queuedRecentGapRepairs: 2,
          recentGapRepairScopes: expect.arrayContaining([
            expect.objectContaining({
              scope: "product_daily",
              missingDates: ["2026-04-06"],
            }),
          ]),
        }),
      );
      expect(result.repair.blockingReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "missing_recent_required_surfaces" }),
        ]),
      );
    });
  });
});
