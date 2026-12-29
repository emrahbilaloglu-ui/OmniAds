import { isDbJitDisabledInScope } from "@/lib/db-jit-scope";
import { observeMetaVerificationTimezones } from "@/lib/meta/verification-timezone-observation";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import {
  metaLanePayload,
  metaPulse,
  metaRec,
} from "@/components/meta/redesign/test-fixtures";
import { GET } from "@/app/api/meta/decisions-workspace/route";
import { META_ACTION_DIGEST_ROW_CAP } from "@/app/api/meta/decisions-workspace/action-digest-window";

const accessMock = vi.hoisted(() => ({
  requireBusinessAccess: vi.fn(),
}));
const reviewerMock = vi.hoisted(() => ({
  isReviewerEmail: vi.fn(),
}));
const dbMock = vi.hoisted(() => ({
  getDb: vi.fn(),
  getDbRuntimeDiagnostics: vi.fn(() => ({
    pool: {
      max: 10,
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
      utilizationPercent: 0,
      saturationState: "idle",
      maxObservedWaitingCount: 0,
      maxObservedUtilizationPercent: 0,
      poolWaitEventCount: 0,
      lastPoolWaitAt: null,
    },
    counters: {},
  })),
}));
const assignmentsMock = vi.hoisted(() => ({
  getProviderAccountAssignments: vi.fn(),
}));
const readModelMock = vi.hoisted(() => ({
  buildUnavailableMetaDecisionsWorkspaceReadModel: vi.fn(),
  applyMetaExecutionGovernanceToReadModel: vi.fn(),
  readMetaDecisionCampaignContextRows: vi.fn(),
  readMetaDecisionAdsetRoleRows: vi.fn(),
  readMetaDecisionsWorkspaceReadModel: vi.fn(),
  recheckMetaDecisionsWorkspacePublication: vi.fn(),
}));
const governanceMock = vi.hoisted(() => ({
  readEffectiveMetaWriteGovernance: vi.fn(),
}));
const pipelineHealthMock = vi.hoisted(() => ({
  readMetaDecisionPipelineOperationalHealth: vi.fn(),
  buildMetaDecisionPipelineHealth: vi.fn(),
}));
const metaApiMock = vi.hoisted(() => ({
  resolveMetaCredentials: vi.fn(),
  fetchMetaActiveAdConfigsReceipt: vi.fn(),
}));
const upstreamRouteMock = vi.hoisted(() => ({
  accountPulseGet: vi.fn(),
  laneClassificationGet: vi.fn(),
}));
const commercialTargetsMock = vi.hoisted(() => ({
  hasMetaHardActionAnchor: vi.fn(),
  readMetaCommercialTargets: vi.fn(),
}));
const accountProfileMock = vi.hoisted(() => ({
  resolveAccountDecisionProfile: vi.fn(),
}));
const engineFlagsMock = vi.hoisted(() => ({
  resolveEngineV3Flags: vi.fn(),
}));

vi.mock("@/app/api/meta/account-pulse/route", () => ({
  GET: upstreamRouteMock.accountPulseGet,
}));

vi.mock("@/app/api/meta/lane-classify/route", () => ({
  GET: upstreamRouteMock.laneClassificationGet,
}));

vi.mock("@/lib/api/meta", () => ({
  resolveMetaCredentials: metaApiMock.resolveMetaCredentials,
  fetchMetaActiveAdConfigsReceipt: metaApiMock.fetchMetaActiveAdConfigsReceipt,
}));

// These cases are the proven-live path. D071 gates this route on posture, so a
// live posture is pinned here; the demo and unverified branches are covered in
// app/api/meta/history/accounts/demo-posture-parity.test.ts.
vi.mock("@/lib/meta/business-data-posture", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/meta/business-data-posture")>();
  return {
    ...actual,
    readMetaBusinessDataPosture: vi.fn(async () => "live" as const),
  };
});

vi.mock("@/lib/access", () => ({
  requireBusinessAccess: accessMock.requireBusinessAccess,
}));

vi.mock("@/lib/reviewer-access", () => ({
  isReviewerEmail: reviewerMock.isReviewerEmail,
}));

vi.mock("@/lib/db", () => ({
  getDb: dbMock.getDb,
  getDbRuntimeDiagnostics: dbMock.getDbRuntimeDiagnostics,
}));

vi.mock("@/lib/provider-account-assignments", () => ({
  getProviderAccountAssignments: assignmentsMock.getProviderAccountAssignments,
}));

vi.mock("@/lib/meta/decisions-workspace-read-model", () => ({
  resolveProvisionalCampaignKind: vi.fn(() => "main"),
  buildUnavailableMetaDecisionsWorkspaceReadModel:
    readModelMock.buildUnavailableMetaDecisionsWorkspaceReadModel,
  applyMetaExecutionGovernanceToReadModel:
    readModelMock.applyMetaExecutionGovernanceToReadModel,
  readMetaDecisionCampaignContextRows:
    readModelMock.readMetaDecisionCampaignContextRows,
  readMetaDecisionAdsetRoleRows:
    readModelMock.readMetaDecisionAdsetRoleRows,
  readMetaDecisionsWorkspaceReadModel:
    readModelMock.readMetaDecisionsWorkspaceReadModel,
  recheckMetaDecisionsWorkspacePublication:
    readModelMock.recheckMetaDecisionsWorkspacePublication,
}));

vi.mock("@/lib/meta/automation-control-plane", () => ({
  readEffectiveMetaWriteGovernance:
    governanceMock.readEffectiveMetaWriteGovernance,
}));

vi.mock("@/lib/meta/decision-pipeline-health", () => ({
  readMetaDecisionPipelineOperationalHealth:
    pipelineHealthMock.readMetaDecisionPipelineOperationalHealth,
  buildMetaDecisionPipelineHealth:
    pipelineHealthMock.buildMetaDecisionPipelineHealth,
}));

vi.mock("@/lib/meta/commercial-targets", () => ({
  hasMetaHardActionAnchor: commercialTargetsMock.hasMetaHardActionAnchor,
  readMetaCommercialTargets: commercialTargetsMock.readMetaCommercialTargets,
}));

vi.mock("@/lib/creative-decision-engine/account-decision-profile", async (
  importOriginal,
) => {
  const actual = await importOriginal<
    typeof import("@/lib/creative-decision-engine/account-decision-profile")
  >();
  return {
    ...actual,
    resolveAccountDecisionProfile:
      accountProfileMock.resolveAccountDecisionProfile,
  };
});

vi.mock("@/lib/creative-decision-engine/feature-flags", async (
  importOriginal,
) => {
  const actual = await importOriginal<
    typeof import("@/lib/creative-decision-engine/feature-flags")
  >();
  return {
    ...actual,
    resolveEngineV3Flags: engineFlagsMock.resolveEngineV3Flags,
  };
});

vi.mock("@/lib/creative-decision-engine/data-source", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/creative-decision-engine/data-source")
  >();
  class StubWarehouseDataSource {
    async readAccountScopeCalibrationMaterialisation() {
      return "account_scope_materialized" as const;
    }

    async getBusinessTargetPack() {
      return {
        targetCpa: null,
        targetRoas: 2.5,
        breakEvenCpa: null,
        breakEvenRoas: 1.8,
        operatorAovAssumption: null,
        defaultRiskPosture: "balanced" as const,
        updatedAt: "2026-07-13T00:00:00.000Z",
        freshness: "fresh" as const,
      };
    }
  }
  return { ...actual, WarehouseDataSource: StubWarehouseDataSource };
});

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setCanonicalProfileEligible() {
  accountProfileMock.resolveAccountDecisionProfile.mockResolvedValue({
    hardActionEligibility: {
      scale: true,
      cut: true,
      refresh: true,
      reason: null,
    },
  });
  engineFlagsMock.resolveEngineV3Flags.mockResolvedValue({
    businessId: "biz_1",
    enabled: true,
    surfaceVisible: true,
    shadowOnly: false,
    presetOverride: null,
    source: {
      enabled: "env",
      surfaceVisible: "env",
      shadowOnly: "env",
      presetOverride: null,
    },
    envDefaults: { enabled: true, surfaceVisible: true, shadowOnly: false },
  });
}

function authorisedBidTarget() {
  return {
    contractVersion: "meta.bid-intent.v1",
    kind: "bid_intent",
    authorityStatus: "authorised",
    blockerCodes: [],
    currentMinorUnits: 1200,
    proposedMinorUnits: 1320,
    bidAmountMinor: 1320,
    currency: "USD",
    currencyExponent: 2,
    direction: "increase",
    percent: 10,
    bidStrategyType: "cost_cap",
    sizingPolicyVersion: "meta.bid-sizing.v1",
  } as const;
}

function healthyPipelineHealth() {
  return {
    contractVersion: "meta-decision-pipeline-health.v1" as const,
    evaluatedAt: "2026-07-07T12:00:00.000Z",
    overall: "healthy" as const,
    executionReady: true,
    blockers: [],
    syncActivity: {
      status: "fresh" as const,
      latestAt: "2026-07-07T11:55:00.000Z",
      ageMinutes: 5,
      maxAgeMinutes: 60,
      latestJobStatus: "succeeded",
      latestRunStatus: "succeeded",
      reason: null,
    },
    warehouse: {
      status: "fresh" as const,
      latestFinalizedDate: "2026-07-06",
      expectedFinalizedDate: "2026-07-06",
      lagDays: 0,
      accountTimeZone: "Europe/Istanbul",
      reason: null,
    },
    admission: {
      status: "fresh" as const,
      allowed: true,
      reason: "ready",
      offender: null,
      evaluatedAt: "2026-07-07T12:00:00.000Z",
    },
    decisionGeneration: {
      status: "fresh" as const,
      computedAt: "2026-07-07T11:50:00.000Z",
      ageHours: 1 / 6,
      maxAgeHours: 12,
      engineVersion: "v3-ad-current",
      reason: null,
    },
    manifest: {
      status: "fresh" as const,
      authority: "native_ad",
      jobRunId: "job_1",
      manifestHash: "a".repeat(64),
      expectedAdCount: 1,
      reason: null,
    },
  };
}

function stubWorkspaceHttpUpstreams() {
  const pulse = metaPulse();
  const lanes = metaLanePayload();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/api/meta/account-pulse") return jsonResponse(pulse);
      if (pathname === "/api/meta/lane-classify") return jsonResponse(lanes);
      return jsonResponse({ error: "unexpected" }, 404);
    }),
  );
}

/**
 * The row bound the action-log query actually ends on.
 *
 * Anchored on the END of the statement rather than the first `LIMIT` it can
 * find, because the digest's other three queries are also bounded and a lazy
 * match would happily prove the wrong one.
 */
function actionQueryRowLimit(query: string): number | null {
  const match = query.trimEnd().match(/LIMIT\s+(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

function mockDigestSql(input?: {
  labelRows?: Array<Record<string, unknown>>;
  actionRows?: Array<Record<string, unknown>>;
  anomalyRows?: Array<Record<string, unknown>>;
  deferralRows?: Array<Record<string, unknown>>;
}) {
  const sql = vi.fn(async (strings: TemplateStringsArray) => {
    const query = Array.from(strings).join("?");
    if (query.includes("FROM meta_ads_action_log log"))
      return input?.actionRows ?? [];
    if (query.includes("snapshot.kind = 'anomaly'"))
      return input?.anomalyRows ?? [];
    if (query.includes("FROM meta_decision_responses response"))
      return input?.deferralRows ?? [];
    if (query.includes("FROM meta_decision_snapshots_daily snapshot"))
      return input?.labelRows ?? [];
    return [];
  });
  dbMock.getDb.mockReturnValue(sql);
  return sql;
}

describe("GET /api/meta/decisions-workspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    setCanonicalProfileEligible();
    accessMock.requireBusinessAccess.mockResolvedValue({
      session: {
        sessionId: "sess_1",
        activeBusinessId: "biz_1",
        expiresAt: "2026-07-08T00:00:00.000Z",
        user: {
          id: "user_1",
          name: "Operator",
          email: "operator@example.com",
          avatar: null,
          language: "en",
        },
      },
      membership: {
        id: "mem_1",
        userId: "user_1",
        businessId: "biz_1",
        role: "collaborator",
        status: "active",
        joinedAt: "2026-07-08T00:00:00.000Z",
      },
    });
    reviewerMock.isReviewerEmail.mockReturnValue(false);
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue(null);
    metaApiMock.resolveMetaCredentials.mockResolvedValue(null);
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: false,
      termination: "request_failed",
      rows: [],
    });
    readModelMock.buildUnavailableMetaDecisionsWorkspaceReadModel.mockImplementation(
      (input: {
        businessId: string;
        providerAccountId: string | null;
        code: string;
        message: string;
      }) => ({
        contractVersion: "meta-decisions-workspace.read.v1",
        status: "unavailable",
        scope: {
          businessId: input.businessId,
          providerAccountId: input.providerAccountId,
        },
        unavailable: { code: input.code, message: input.message },
      }),
    );
    readModelMock.readMetaDecisionsWorkspaceReadModel.mockResolvedValue({
      contractVersion: "meta-decisions-workspace.read.v1",
      status: "available",
      scope: { businessId: "biz_1", providerAccountId: "act_1" },
    });
    readModelMock.recheckMetaDecisionsWorkspacePublication.mockImplementation(async (model) => model);
    readModelMock.readMetaDecisionCampaignContextRows.mockResolvedValue([]);
    readModelMock.readMetaDecisionAdsetRoleRows.mockResolvedValue([]);
    readModelMock.applyMetaExecutionGovernanceToReadModel.mockImplementation(
      (input: { model: unknown }) => input.model,
    );
    pipelineHealthMock.readMetaDecisionPipelineOperationalHealth.mockResolvedValue(
      healthyPipelineHealth(),
    );
    pipelineHealthMock.buildMetaDecisionPipelineHealth.mockReturnValue(
      healthyPipelineHealth(),
    );
    governanceMock.readEffectiveMetaWriteGovernance.mockImplementation(
      async () => {
        const globallyKilled = ["1", "true"].includes(
          process.env.META_ADS_WRITE_KILL_SWITCH?.trim().toLowerCase() ?? "",
        );
        return globallyKilled
          ? {
              verified: true,
              controlsConfigured: false,
              writeBlocked: true,
              blockReason: "META_ADS_WRITE_KILL_SWITCH",
              killSwitchEngaged: true,
              killSwitchReason: "META_ADS_WRITE_KILL_SWITCH",
            }
          : {
              verified: true,
              controlsConfigured: true,
              writeBlocked: false,
              blockReason: null,
              killSwitchEngaged: false,
              killSwitchReason: null,
            };
      },
    );
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "none",
      targetRoas: null,
      breakEvenRoas: null,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "unknown",
      updatedAt: null,
    });
    commercialTargetsMock.hasMetaHardActionAnchor.mockImplementation(
      (
        targets: {
          source?: string;
          freshness?: string;
          updatedAt?: string | null;
        } | null,
      ) =>
        targets?.source === "configured_targets" &&
        targets.freshness !== "unknown" &&
        Boolean(targets.updatedAt),
    );
    dbMock.getDb.mockImplementation(() => {
      throw new Error("db unavailable in this unit test");
    });
  });

  it("requires a business id before calling upstream read models", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      new NextRequest("http://localhost/api/meta/decisions-workspace"),
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe("businessId is required");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("authorizes the business before using shared workspace caches", async () => {
    accessMock.requireBusinessAccess.mockResolvedValue({
      error: NextResponse.json(
        { error: "auth_error", message: "You do not have access." },
        { status: 403 },
      ),
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );

    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("composes production upstreams in-process without an HTTP self-fetch", async () => {
    vi.stubEnv("META_DECISIONS_UPSTREAM_TRANSPORT", "in_process");
    const pulse = metaPulse();
    const lanes = metaLanePayload();
    upstreamRouteMock.accountPulseGet.mockResolvedValue(jsonResponse(pulse));
    upstreamRouteMock.laneClassificationGet.mockResolvedValue(
      jsonResponse(lanes),
    );
    const fetchMock = vi.fn(() => {
      throw new Error("HTTP self-fetch must not run");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&surface=os",
        { headers: { cookie: "session=test-session" } },
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.businessId).toBe("biz_1");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(upstreamRouteMock.accountPulseGet).toHaveBeenCalledTimes(1);
    expect(upstreamRouteMock.laneClassificationGet).toHaveBeenCalledTimes(1);
    const accountPulseRequest = upstreamRouteMock.accountPulseGet.mock
      .calls[0]?.[0] as NextRequest;
    expect(accountPulseRequest.nextUrl.pathname).toBe(
      "/api/meta/account-pulse",
    );
    expect(accountPulseRequest.headers.get("cookie")).toBe(
      "session=test-session",
    );
  });

  it("starts the expensive decision read while pulse and lane upstreams are still running", async () => {
    vi.stubEnv("META_DECISIONS_UPSTREAM_TRANSPORT", "in_process");
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      businessId: "biz_1",
      accessToken: "test-token",
      accountIds: ["act_1"],
      currency: "USD",
      accountProfiles: {},
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true,
      termination: "complete",
      rows: [],
    });
    upstreamRouteMock.accountPulseGet.mockResolvedValue(
      jsonResponse(metaPulse()),
    );
    let releaseLanes!: (response: Response) => void;
    const lanesPending = new Promise<Response>((resolve) => {
      releaseLanes = resolve;
    });
    upstreamRouteMock.laneClassificationGet.mockReturnValue(lanesPending);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("HTTP self-fetch must not run");
      }),
    );

    const responsePending = GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&surface=os",
        { headers: { cookie: "session=test-session" } },
      ),
    );

    await vi.waitFor(() => {
      expect(
        readModelMock.readMetaDecisionsWorkspaceReadModel,
      ).toHaveBeenCalledTimes(1);
    });
    expect(upstreamRouteMock.laneClassificationGet).toHaveBeenCalledTimes(1);

    releaseLanes(jsonResponse(metaLanePayload()));
    const response = await responsePending;
    expect(response.status).toBe(200);
  });

  it("starts account coverage while the exact decision is pending and awaits both", async () => {
    vi.stubEnv("META_DECISIONS_UPSTREAM_TRANSPORT", "in_process");
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1", business_id: "biz_1", provider: "meta", account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z", updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      businessId: "biz_1", accessToken: "test-token", accountIds: ["act_1"], currency: "USD", accountProfiles: {},
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({ complete: true, termination: "complete", rows: [] });
    upstreamRouteMock.accountPulseGet.mockResolvedValue(jsonResponse(metaPulse()));
    upstreamRouteMock.laneClassificationGet.mockResolvedValue(jsonResponse(metaLanePayload()));
    let releaseDecision!: () => void, signalDecision!: () => void, releaseCoverage!: () => void;
    const decisionGate = new Promise<void>(resolve => { releaseDecision = resolve; });
    const decisionStarted = new Promise<void>(resolve => { signalDecision = resolve; });
    const coverageGate = new Promise<void>(resolve => { releaseCoverage = resolve; });
    const original = readModelMock.readMetaDecisionsWorkspaceReadModel.getMockImplementation()!;
    readModelMock.readMetaDecisionsWorkspaceReadModel.mockImplementation(async (...args: unknown[]) => {
      signalDecision(); await decisionGate; return original(...args);
    });
    const query = vi.fn(async (text: string) => {
      if (text.includes("generation_counts")) { await coverageGate; return []; }
      if (text.includes("candidate_dates AS")) return [{ latest_as_of: "2026-07-08" }];
      return [];
    });
    Object.assign(mockDigestSql(), { query });
    let settled = false;
    const pending = GET(new NextRequest("http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&activeAdDecisions=1"))
      .then(response => { settled = true; return response; });
    await decisionStarted;
    try {
      await vi.waitFor(() => expect(query.mock.calls.some(([text]) => text.includes("generation_counts"))).toBe(true));
      expect(settled).toBe(false);
      releaseDecision();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      releaseDecision(); releaseCoverage();
    }
    const response = await pending;
    expect(response.status).toBe(200);
    expect((await response.json()).assignedAccountStates).toEqual([]);
  });

  it("starts metric upstreams and live Ad inventory while the independent decision date is still being read", async () => {
    vi.stubEnv("META_DECISIONS_UPSTREAM_TRANSPORT", "in_process");
    const timezoneSource = {};
    const timezoneLoad = vi.fn(async () => [{ provider_account_id: "act_1", account_timezone: "UTC" }]);
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1", business_id: "biz_1", provider: "meta",
      account_ids: ["act_1"], created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      businessId: "biz_1", accessToken: "test-token", accountIds: ["act_1"],
      currency: "USD", accountProfiles: {},
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true, termination: "complete", rows: [],
    });
    upstreamRouteMock.accountPulseGet.mockImplementationOnce(async () => {
      expect(isDbJitDisabledInScope()).toBe(true);
      await observeMetaVerificationTimezones(timezoneSource, "owned-same-query", timezoneLoad);
      await Promise.resolve();
      expect(isDbJitDisabledInScope()).toBe(true);
      return jsonResponse(metaPulse());
    });
    upstreamRouteMock.laneClassificationGet.mockImplementationOnce(async () => {
      await observeMetaVerificationTimezones(timezoneSource, "owned-same-query", timezoneLoad);
      return jsonResponse(metaLanePayload());
    });
    let releaseDate!: (rows: Array<{ latest_as_of: string }>) => void;
    let dateStarted!: () => void;
    const pendingDate = new Promise<Array<{ latest_as_of: string }>>((resolve) => { releaseDate = resolve; });
    const started = new Promise<void>((resolve) => { dateStarted = resolve; });
    const sql = mockDigestSql();
    Object.assign(sql, { query: vi.fn(async (query: string) => {
      if (query.includes("candidate_dates AS")) {
        expect(isDbJitDisabledInScope()).toBe(true);
        dateStarted();
        return pendingDate;
      }
      return [];
    }) });
    const responsePending = GET(new NextRequest(
      "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&surface=os&startDate=2026-07-01&endDate=2026-07-07&window=7d",
    ));
    await started;
    // An overlapping caller outside GET must not inherit its request scope.
    expect(isDbJitDisabledInScope()).toBe(false);
    try {
      await vi.waitFor(() => {
        expect(upstreamRouteMock.accountPulseGet).toHaveBeenCalledTimes(1);
        expect(upstreamRouteMock.laneClassificationGet).toHaveBeenCalledTimes(1);
        expect(metaApiMock.fetchMetaActiveAdConfigsReceipt).toHaveBeenCalledWith(
          "act_1", "test-token",
        );
      });
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).not.toHaveBeenCalled();
    } finally {
      releaseDate([{ latest_as_of: "2026-07-08" }]);
    }
    const response = await responsePending;
    expect(response.status).toBe(200);
    expect(timezoneLoad).toHaveBeenCalledTimes(1);
    await observeMetaVerificationTimezones(timezoneSource, "owned-same-query", timezoneLoad);
    expect(timezoneLoad).toHaveBeenCalledTimes(2);
    expect(isDbJitDisabledInScope()).toBe(false);
    expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledWith(
      expect.objectContaining({ asOfDate: "2026-07-08" }),
    );
    for (const mock of [upstreamRouteMock.accountPulseGet, upstreamRouteMock.laneClassificationGet]) {
      const request = mock.mock.calls[0][0] as NextRequest;
      expect(request.nextUrl.searchParams.get("startDate")).toBe("2026-07-01");
      expect(request.nextUrl.searchParams.get("endDate")).toBe("2026-07-07");
    }
  });

  it("keeps the canonical read model unavailable until providerAccountId is explicit", async () => {
    const pulse = metaPulse();
    const lanes = metaLanePayload();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse") return jsonResponse(pulse);
        if (pathname === "/api/meta/lane-classify") return jsonResponse(lanes);
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.decisionReadModel).toMatchObject({
      contractVersion: "meta-decisions-workspace.read.v1",
      status: "unavailable",
      scope: { providerAccountId: null },
      unavailable: { code: "provider_account_required" },
    });
    expect(
      assignmentsMock.getProviderAccountAssignments,
    ).not.toHaveBeenCalled();
    expect(
      readModelMock.readMetaDecisionsWorkspaceReadModel,
    ).not.toHaveBeenCalled();
  });

  it.each(["-1", "1.2", "1000001", "NaN", "300"])("refuses an invalid or unbound page %s before source reads", async (offset) => {
    const response = await GET(new NextRequest(`http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&adOffset=${offset}`));
    expect(response.status).toBe(400);
    expect(readModelMock.readMetaDecisionsWorkspaceReadModel).not.toHaveBeenCalled();
  });

  it.each([["selection-a", 200], ["old-or-other-account-key", 409]])("binds later pages to the current scoped population: %s", async (key, expected) => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({ account_ids: ["act_1"] });
    readModelMock.readMetaDecisionsWorkspaceReadModel.mockResolvedValue({
      contractVersion: "meta-decisions-workspace.read.v1", status: "available", scope: { businessId: "biz_1", providerAccountId: "act_1" },
      queue: { sections: {}, adCandidates: { items: [], selectionKey: "selection-a", offset: 300 } },
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => new URL(String(url)).pathname === "/api/meta/account-pulse" ? jsonResponse(metaPulse()) : jsonResponse(metaLanePayload())));
    const response = await GET(new NextRequest(`http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&adLimit=300&adOffset=300&adSelectionKey=${key}`));
    expect(response.status).toBe(expected);
    expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledWith(expect.objectContaining({ adCandidateOffset: 300, adCandidateLimit: 300, providerAccountId: "act_1" }));
  });

  it("validates and forwards providerAccountId before reading the account-scoped model", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    const pulse = metaPulse();
    const lanes = metaLanePayload();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url));
      expect(requestUrl.searchParams.get("providerAccountId")).toBe("act_1");
      if (requestUrl.pathname === "/api/meta/account-pulse")
        return jsonResponse(pulse);
      if (requestUrl.pathname === "/api/meta/lane-classify")
        return jsonResponse(lanes);
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const ordinaryRead = readModelMock.readMetaDecisionsWorkspaceReadModel.getMockImplementation()!;
    readModelMock.readMetaDecisionsWorkspaceReadModel.mockImplementationOnce(async (input) => {
      input.onReadTiming("native_projection", 17.25);
      input.onReadTiming("native_events", Number.NaN);
      input.onReadTiming("native_outcomes", -1);
      input.onReadTiming("native_bad,header", 1);
      return ordinaryRead(input);
    });
    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&adLimit=120",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(assignmentsMock.getProviderAccountAssignments).toHaveBeenCalledWith(
      "biz_1",
      "meta",
    );
    expect(
      readModelMock.readMetaDecisionsWorkspaceReadModel,
    ).toHaveBeenCalledWith({
      onReadTiming: expect.any(Function),
      businessId: "biz_1",
      providerAccountId: "act_1",
      adCandidateLimit: 120,
      adCandidateOffset: 0,
      asOfDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      generatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      currentAds: [],
      currentAdSourceComplete: false,
      adIds: undefined,
      allowMissingProjectedAdIds: false,
    });
    expect(response.headers.get("server-timing")).toContain("native_projection;dur=17.3");
    expect(response.headers.get("server-timing")).not.toMatch(/NaN|native_events|native_outcomes|header/);
    expect(payload).not.toHaveProperty("nativeReadTimings");
    expect(payload.decisionReadModel).toMatchObject({
      status: "available",
      scope: { businessId: "biz_1", providerAccountId: "act_1" },
    });
    expect(
      readModelMock.readMetaDecisionCampaignContextRows,
    ).toHaveBeenCalledWith({
      businessId: "biz_1",
      providerAccountId: "act_1",
      campaignIds: ["cmp_1"],
      snapshotAsOf: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  it("counts every current ACTIVE Ad awaiting an exact decision, without deciding it", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      businessId: "biz_1",
      accessToken: "test-token",
      accountIds: ["act_1"],
      currency: "USD",
      accountProfiles: {},
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true,
      termination: "natural_end",
      rows: [
        {
          id: "120000000000000001",
          name: "Current active Ad",
          campaign_id: "cmp_1",
          campaign: { id: "cmp_1", name: "Main Winners" },
          adset_id: "adset_1",
          creative: { id: "creative_1" },
          status: "ACTIVE",
          effective_status: "ACTIVE",
          updated_time: "2026-07-13T08:00:00.000Z",
        },
        {
          id: "120000000000000002",
          name: "Paused Ad",
          campaign_id: "cmp_1",
          adset_id: "adset_1",
          creative: { id: "creative_2" },
          status: "PAUSED",
          effective_status: "PAUSED",
          updated_time: "2026-07-13T08:00:00.000Z",
        },
        {
          id: "120000000000000003",
          name: "Provider ACTIVE after its scheduled end",
          campaign_id: "cmp_ended",
          campaign: { id: "cmp_ended", stop_time: "2026-07-15T00:00:00.000Z" },
          adset_id: "adset_ended",
          adset: { id: "adset_ended", end_time: "2026-07-14T00:00:00.000Z" },
          creative: { id: "creative_3" },
          status: "ACTIVE",
          effective_status: "ACTIVE",
          updated_time: "2026-07-13T08:00:00.000Z",
        },
      ],
    });
    readModelMock.readMetaDecisionCampaignContextRows.mockResolvedValue([
      {
        campaignId: "cmp_1",
        kind: null,
        suggestedKind: "main",
        source: "system_inferred",
        confidenceClass: "unknown",
        sourceUpdatedAt: "2026-07-13T04:00:00.000Z",
        resolverVersion: "campaign-context-resolver.v1",
        confidenceScore: 0.34,
        evidence: ["signal volume below threshold"],
        conflictReasons: [],
        unresolvedReason: "insufficient_evidence",
        lastEvaluatedAt: "2026-07-13T04:00:00.000Z",
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse")
          return jsonResponse(metaPulse());
        if (pathname === "/api/meta/lane-classify")
          return jsonResponse(metaLanePayload());
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(
      readModelMock.readMetaDecisionsWorkspaceReadModel,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        currentAdSourceComplete: true,
        currentAds: expect.arrayContaining([
          expect.objectContaining({
            adId: "120000000000000001",
            effectiveStatus: "ACTIVE",
          }),
          expect.objectContaining({
            adId: "120000000000000003",
            effectiveStatus: "ACTIVE",
            campaignStopTime: "2026-07-15T00:00:00.000Z",
            adsetEndTime: "2026-07-14T00:00:00.000Z",
          }),
        ]),
      }),
    );
    /*
     * WHAT CHANGED, AND WHY THE CLAIM SURVIVED IT.
     *
     * This used to assert a SYNTHESISED decision row: an ACTIVE Ad with no
     * exact decision was published into `os.ads.items` as a `lane: "blocked"`
     * placeholder. It is not a decision — every metric on it is null and an
     * operator cannot act on it — and while it sat in the lane it consumed a
     * slot of the response cap, counted into `blockedCount`, and inflated
     * `eligiblePreCapCount` so the surface offered to fetch more decisions
     * that did not exist. It is now served as a count and a sentence.
     *
     * The claim this test exists for is untouched: the ACTIVE inventory still
     * reaches the read model (asserted immediately above) and the resolver's
     * explanation still travels verbatim — on the campaign the account is
     * actually running, which is a decided entity rather than a placeholder.
     */
    expect(payload.os.ads.items).toHaveLength(0);
    expect(payload.os.ads.pendingInventoryCount).toBe(1);
    expect(payload.os.ads.blockedCount).toBe(0);
    expect(
      payload.os.limitations.map((item: { code: string }) => item.code),
    ).toContain("active_ad_inventory_pending_native_decision");

    // D074/D076: the resolver's explanation travels verbatim, and its null
    // kind stays null even though the displayed role is provisionally "main" —
    // the two are separate claims and must stay distinguishable.
    const campaignNode = payload.os.structure.groups[0].campaign;
    expect(campaignNode.lifecycleRole).toBe("main");
    expect(campaignNode.campaignRoleSource).toBe("automatic");
    expect(campaignNode.campaignRoleTrustedForAction).toBe(false);
    expect(campaignNode.campaignRoleExplanation).toEqual({
      kind: null,
      confidenceClass: "unknown",
      confidenceScore: 0.34,
      evidence: ["signal volume below threshold"],
      conflictReasons: [],
      unresolvedReason: "insufficient_evidence",
      lastEvaluatedAt: "2026-07-13T04:00:00.000Z",
      resolverVersion: "campaign-context-resolver.v1",
    });
    expect(
      readModelMock.readMetaDecisionCampaignContextRows,
    ).toHaveBeenCalledWith({
      businessId: "biz_1",
      providerAccountId: "act_1",
      campaignIds: ["cmp_1", "cmp_ended"],
      snapshotAsOf: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(readModelMock.readMetaDecisionAdsetRoleRows).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz_1",
        providerAccountId: "act_1",
        adsets: expect.arrayContaining([
          { adsetId: "adset_1", campaignId: "cmp_1" },
          { adsetId: "adset_ended", campaignId: "cmp_ended" },
        ]),
      }),
    );
  });

  it("explains a campaign the resolver has never evaluated as not yet evaluated", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      businessId: "biz_1",
      accessToken: "test-token",
      accountIds: ["act_1"],
      currency: "USD",
      accountProfiles: {},
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true,
      termination: "natural_end",
      rows: [
        {
          id: "120000000000000001",
          name: "Current active Ad",
          campaign_id: "cmp_1",
          campaign: { id: "cmp_1", name: "Main Winners" },
          adset_id: "adset_1",
          creative: { id: "creative_1" },
          status: "ACTIVE",
          effective_status: "ACTIVE",
          updated_time: "2026-07-13T08:00:00.000Z",
        },
      ],
    });
    // No context row was persisted for cmp_1 at all.
    readModelMock.readMetaDecisionCampaignContextRows.mockResolvedValue([]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse")
          return jsonResponse(metaPulse());
        if (pathname === "/api/meta/lane-classify")
          return jsonResponse(metaLanePayload());
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    // Same relocation as above: the un-decided ACTIVE Ad is a count, and the
    // resolver's "never evaluated" explanation rides the campaign it belongs
    // to. @see the pending-inventory note earlier in this file.
    expect(payload.os.ads.items).toHaveLength(0);
    expect(payload.os.ads.pendingInventoryCount).toBe(1);
    expect(
      payload.os.structure.groups[0].campaign.campaignRoleExplanation,
    ).toEqual({
      kind: null,
      confidenceClass: "unknown",
      confidenceScore: null,
      evidence: [],
      conflictReasons: [],
      unresolvedReason: "not_yet_evaluated",
      lastEvaluatedAt: null,
      resolverVersion: null,
    });
  });

  it("keeps metric dates separate while aligning decision evidence to the latest account snapshot or native job attempt", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    const sql = mockDigestSql();
    Object.assign(sql, {
      query: vi.fn().mockResolvedValue([{ latest_as_of: "2026-07-10" }]),
    });
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url));
      expect(requestUrl.searchParams.get("startDate")).toBe("2026-07-01");
      expect(requestUrl.searchParams.get("endDate")).toBe("2026-07-07");
      if (requestUrl.pathname === "/api/meta/account-pulse")
        return jsonResponse(metaPulse());
      if (requestUrl.pathname === "/api/meta/lane-classify")
        return jsonResponse(metaLanePayload());
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&window=7d&startDate=2026-07-01&endDate=2026-07-07",
      ),
    );

    expect(response.status).toBe(200);
    expect(
      (sql as typeof sql & { query: ReturnType<typeof vi.fn> }).query,
    ).toHaveBeenCalledWith(
      expect.stringMatching(
        /engine_v3_ad_decision_snapshots_daily[\s\S]*engine_v3_job_runs/,
      ),
      ["biz_1", "act_1"],
    );
    expect(
      readModelMock.readMetaDecisionsWorkspaceReadModel,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ asOfDate: "2026-07-10" }),
    );
    expect(
      readModelMock.readMetaDecisionCampaignContextRows,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ snapshotAsOf: "2026-07-10" }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("drops warm decision caches when a native job publishes, including a second generation on the same day", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");
    delete (globalThis as Record<string, unknown>).__omniadsServerCache;
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    stubWorkspaceHttpUpstreams();
    upstreamRouteMock.accountPulseGet.mockResolvedValue(jsonResponse(metaPulse()));
    upstreamRouteMock.laneClassificationGet.mockResolvedValue(
      jsonResponse(metaLanePayload()),
    );
    const sql = mockDigestSql();
    let asOfDate = "2026-07-10";
    let jobRunId = "00000000-0000-4000-8000-000000000001";
    let publishedJobRunId = jobRunId;
    const query = vi.fn(async (statement: string) => {
      if (statement.includes("AS job_run_id")) {
        return [{
          job_run_id: jobRunId,
          as_of_date: asOfDate,
          status: "success",
          finished_at: "2026-07-11T06:00:00Z",
          published_job_run_id: publishedJobRunId,
          published_status: "success",
          published_updated_at: "2026-07-11T06:00:00Z",
        }];
      }
      if (statement.includes("SELECT MAX(as_of_date)::text AS latest_as_of")) {
        return [{ latest_as_of: asOfDate }];
      }
      return [];
    });
    Object.assign(sql, { query });
    const url =
      "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&window=7d&startDate=2026-07-01&endDate=2026-07-07";

    try {
      const first = await GET(new NextRequest(url));
      expect(first.status, JSON.stringify(await first.clone().json())).toBe(200);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(1);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenLastCalledWith(
        expect.objectContaining({ asOfDate: "2026-07-10" }),
      );

      // A new persisted day must not wait for the old as-of cache's five-minute
      // TTL, and the metric URL remains on its original completed-day range.
      asOfDate = "2026-07-11";
      jobRunId = "00000000-0000-4000-8000-000000000002";
      publishedJobRunId = jobRunId;
      const second = await GET(new NextRequest(url));
      expect(second.status).toBe(200);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(2);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenLastCalledWith(
        expect.objectContaining({ asOfDate: "2026-07-11" }),
      );

      // An engine deployment can publish another generation for the SAME day.
      // Date-only cache identity would keep the earlier decision envelope.
      jobRunId = "00000000-0000-4000-8000-000000000003";
      publishedJobRunId = jobRunId;
      const third = await GET(new NextRequest(url));
      expect(third.status).toBe(200);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(3);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenLastCalledWith(
        expect.objectContaining({ asOfDate: "2026-07-11" }),
      );
      // A later published backfill can change the retained fallback even
      // though the maximum as-of day and its job stay unchanged.
      publishedJobRunId = "00000000-0000-4000-8000-000000000004";
      const fourth = await GET(new NextRequest(url));
      expect(fourth.status).toBe(200);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(4);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenLastCalledWith(
        expect.objectContaining({ asOfDate: "2026-07-11" }),
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("FROM engine_v3_job_runs"),
        ["biz_1", 7],
      );
      // A later advisory-lock skip is not the effective terminal generation
      // when its overlapping lock holder publishes. Cache identity must use
      // the same skip exclusion as the canonical native reader.
      expect(query).toHaveBeenCalledWith(
        expect.stringMatching(
          /run\.status = 'skipped'[\s\S]*Advisory lock not acquired%[\s\S]*holder\.status IN \('success', 'failed'\)/,
        ),
        ["biz_1", 7],
      );
    } finally {
      delete (globalThis as Record<string, unknown>).__omniadsServerCache;
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it("rechecks publication despite a warm cache, an unchanged job marker, and a later route dependency", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_READ_GATE_ENABLED", undefined);
    delete (globalThis as Record<string, unknown>).__omniadsServerCache;
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    stubWorkspaceHttpUpstreams();
    upstreamRouteMock.accountPulseGet.mockResolvedValue(jsonResponse(metaPulse()));
    upstreamRouteMock.laneClassificationGet.mockResolvedValue(jsonResponse(metaLanePayload()));
    const computedAt = new Date().toISOString();
    const asOfDate = computedAt.slice(0, 10);
    const jobRunId = "00000000-0000-4000-8000-000000000001";
    const sql = mockDigestSql();
    Object.assign(sql, { query: vi.fn(async (statement: string) => {
      if (statement.includes("AS job_run_id")) return [{
        job_run_id: jobRunId,
        as_of_date: asOfDate,
        status: "success",
        finished_at: computedAt,
        published_job_run_id: jobRunId,
        published_status: "success",
        published_updated_at: computedAt,
      }];
      if (statement.includes("AS latest_as_of")) return [{ latest_as_of: asOfDate }];
      return [];
    }) });
    const { buildMetaDecisionPipelineHealth } = await vi.importActual<
      typeof import("@/lib/meta/decision-pipeline-health")
    >("@/lib/meta/decision-pipeline-health");
    pipelineHealthMock.buildMetaDecisionPipelineHealth.mockImplementation(buildMetaDecisionPipelineHealth);
    const availableModel = {
      contractVersion: "meta-decisions-workspace.read.v5",
      status: "available",
      scope: { businessId: "biz_1", providerAccountId: "act_1" },
      source: {
        status: "available",
        fallbackReason: null,
        authority: "native_ad",
        snapshotAsOf: asOfDate,
        computedAt,
        engineVersion: "native",
        generation: { jobRunId, manifestHash: "a".repeat(64), expectedAdCount: 1 },
      },
    };
    readModelMock.readMetaDecisionsWorkspaceReadModel.mockResolvedValue(availableModel);
    const request = () => new NextRequest(
      "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1",
    );

    try {
      const initialResponse = await GET(request());
      expect(initialResponse.status, JSON.stringify(await initialResponse.clone().json())).toBe(200);
      expect(initialResponse.headers.get("cache-control")).toBe("private, max-age=0");
      expect((await initialResponse.json()).system.pipelineHealth.executionReady).toBe(true);
      expect((await GET(request())).status).toBe(200);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(1);

      vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_READ_GATE_ENABLED", "true");
      const verified = await GET(request());
      expect(verified.headers.get("cache-control")).toBe("private, no-store, max-age=0");
      expect((await verified.json()).system.pipelineHealth.executionReady).toBe(true);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(2);

      const fallbackReason = "native_publication_changed";
      let acknowledgeModel!: () => void;
      const modelCaptured = new Promise<void>((resolve) => { acknowledgeModel = resolve; });
      let releaseGovernance!: () => void;
      const governanceBlocked = new Promise<void>((resolve) => { releaseGovernance = resolve; });
      let publicationChanged = false;
      const normalGovernance = governanceMock.readEffectiveMetaWriteGovernance.getMockImplementation()!;
      governanceMock.readEffectiveMetaWriteGovernance.mockImplementationOnce(async () => {
        await governanceBlocked;
        publicationChanged = true;
        return normalGovernance();
      });
      readModelMock.readMetaDecisionsWorkspaceReadModel.mockImplementationOnce(async () => {
        acknowledgeModel();
        return availableModel;
      });
      readModelMock.recheckMetaDecisionsWorkspacePublication.mockImplementationOnce(async (model) => {
        expect(model.source.status).toBe("available");
        return publicationChanged ? {
          ...model,
          source: { ...model.source, status: "unavailable", fallbackReason },
        } : model;
      });

      const pending = GET(request());
      await modelCaptured;
      try {
        expect(readModelMock.recheckMetaDecisionsWorkspacePublication).toHaveBeenCalledTimes(1);
      } finally {
        releaseGovernance();
      }
      const changedResponse = await pending;
      expect(changedResponse.status).toBe(200);
      const changedPayload = await changedResponse.json();
      expect(changedPayload.decisionReadModel.source).toMatchObject({
        status: "unavailable",
        fallbackReason,
      });
      expect(changedPayload.system.pipelineHealth.executionReady).toBe(false);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(3);
      expect(readModelMock.recheckMetaDecisionsWorkspacePublication).toHaveBeenCalledTimes(2);
    } finally {
      delete (globalThis as Record<string, unknown>).__omniadsServerCache;
      vi.unstubAllEnvs();
    }
  });

  it("reads decisions afresh when the native job marker query fails", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");
    delete (globalThis as Record<string, unknown>).__omniadsServerCache;
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    stubWorkspaceHttpUpstreams();
    upstreamRouteMock.accountPulseGet.mockResolvedValue(jsonResponse(metaPulse()));
    upstreamRouteMock.laneClassificationGet.mockResolvedValue(
      jsonResponse(metaLanePayload()),
    );
    const sql = mockDigestSql();
    let asOfDate = "2026-07-10";
    Object.assign(sql, {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("AS job_run_id")) {
          throw new Error("marker read unavailable");
        }
        if (statement.includes("SELECT MAX(as_of_date)::text AS latest_as_of")) {
          return [{ latest_as_of: asOfDate }];
        }
        return [];
      }),
    });
    const url =
      "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&window=7d&startDate=2026-07-01&endDate=2026-07-07";

    try {
      expect((await GET(new NextRequest(url))).status).toBe(200);
      asOfDate = "2026-07-11";
      expect((await GET(new NextRequest(url))).status).toBe(200);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledTimes(2);
      expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenLastCalledWith(
        expect.objectContaining({ asOfDate: "2026-07-11" }),
      );
    } finally {
      delete (globalThis as Record<string, unknown>).__omniadsServerCache;
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it("rejects provider accounts that are not assigned to the business", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_other"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    const pulse = metaPulse();
    const lanes = metaLanePayload();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse") return jsonResponse(pulse);
        if (pathname === "/api/meta/lane-classify") return jsonResponse(lanes);
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error).toBe("provider_account_not_assigned");
    expect(
      readModelMock.readMetaDecisionsWorkspaceReadModel,
    ).not.toHaveBeenCalled();
  });

  it("forwards query and auth context, rechecks current commercial authority, then composes the workspace", async () => {
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "configured_targets",
      targetRoas: 2.5,
      breakEvenRoas: 1.8,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "fresh",
      updatedAt: "2026-07-13T00:00:00.000Z",
    });
    const pulse = metaPulse({ currency: "EUR" });
    const missingActionKind = metaRec({ id: "missing" });
    delete missingActionKind.actionKind;
    const lanes = metaLanePayload({
      actionNow: [
        metaRec({
          id: "pause",
          level: "adset",
          adsetId: "set_pause",
          type: "scenario_a5_post_learning_underperformer",
          proposedAction: { kind: "pause" },
        }),
        metaRec({
          id: "bid",
          level: "adset",
          adsetId: "set_bid",
          type: "scenario_b1_capped_winner_bid_raise",
          targetValue: authorisedBidTarget(),
          proposedAction: { kind: "apply_bid", bidAmountMinor: 1320 },
        }),
        metaRec({ id: "route", type: "winner_promotion_flow" }),
      ],
      watching: [
        metaRec({ id: "review", kind: "state", decisionState: "watch" }),
      ],
      nonSales: [missingActionKind],
      healthy: [],
      archive: [],
      counts: {
        actionNow: 3,
        watching: 1,
        healthy: 0,
        nonSales: 1,
        archive: 0,
      },
    });
    const sql = mockDigestSql({
      labelRows: [
        {
          rec_id: "rec_flip",
          scope_id: "cmp_1",
          title: "Retargeting 30d",
          snapshot_date: "2026-05-07",
          previous_label: "watch",
          current_label: "act",
        },
      ],
      actionRows: [
        {
          id: "action_1",
          action: "pause",
          status: "success",
          target: "Broad LAL 2",
          actor: "Autopilot",
          occurred_at: "2026-05-07T06:41:00.000Z",
          error_code: null,
          error_message: null,
        },
        {
          id: "action_2",
          action: "pause",
          status: "silent_failure",
          target: "Broad Test 01",
          actor: "Deniz",
          occurred_at: "2026-05-07T06:52:00.000Z",
          error_code: "silent_failure",
          error_message: "Meta verification disagreed.",
        },
      ],
      anomalyRows: [
        {
          id: "anom_1",
          title: "Purchase-event drop",
          status: "open",
          occurred_at: "2026-05-07T05:12:00.000Z",
        },
      ],
      deferralRows: [
        {
          rec_id: "rec_deferred",
          title: "Creator Test 03",
          due_at: "2026-05-07T06:00:00.000Z",
          detail: "let_cook_24h",
        },
      ],
    });
    const fetchMock = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const requestUrl = new URL(String(url));
        expect(requestUrl.searchParams.get("businessId")).toBe("biz_1");
        expect(requestUrl.searchParams.get("window")).toBe("custom");
        expect(requestUrl.searchParams.get("status_filter")).toBe("all");
        expect(requestUrl.searchParams.get("startDate")).toBe("2026-05-01");
        expect(requestUrl.searchParams.get("endDate")).toBe("2026-05-07");
        expect(new Headers(init?.headers).get("cookie")).toBe("session=abc");
        if (requestUrl.pathname === "/api/meta/account-pulse")
          return jsonResponse(pulse);
        if (requestUrl.pathname === "/api/meta/lane-classify")
          return jsonResponse(lanes);
        return jsonResponse({ error: "unexpected" }, 404);
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&window=custom&status_filter=all&startDate=2026-05-01&endDate=2026-05-07",
        { headers: { cookie: "session=abc" } },
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      commercialTargetsMock.readMetaCommercialTargets,
    ).toHaveBeenCalledWith("biz_1");
    expect(payload.system.currency).toBe("EUR");
    expect(payload.queue.groups).toEqual([
      { key: "action", label: "Action Now", count: 3 },
      { key: "watching", label: "Watching", count: 1 },
      { key: "healthy", label: "Healthy", count: 0 },
      { key: "nonSales", label: "Non-sales", count: 1 },
      { key: "archive", label: "Inactive assets", count: 0 },
    ]);
    expect(payload.queue.actionStates).toEqual({
      executablePause: 1,
      executableBid: 1,
      executableResume: 0,
      launchpadRoutes: 1,
      reviewOnly: 1,
      missingActionKind: 1,
    });
    const digestQueries = sql.mock.calls
      .map(([strings]) => Array.from(strings as TemplateStringsArray).join("?"))
      .filter((query) =>
        [
          "FROM meta_ads_action_log log",
          "snapshot.kind = 'anomaly'",
          "FROM meta_decision_responses response",
          "FROM meta_decision_snapshots_daily snapshot",
        ].some((fragment) => query.includes(fragment)),
      );
    expect(digestQueries).toHaveLength(4);
    expect(payload.digest).toMatchObject({
      snapshotDate: "2026-05-07",
      labelFlips: {
        count: 1,
        publishedCount: 1,
        items: [
          {
            title: "Retargeting 30d",
            previousLabel: "watch",
            currentLabel: "act",
          },
        ],
      },
      actions: {
        verifiedCount: 1,
        silentFailureCount: 1,
        // Two rows against a 20-row cap: the query saw the whole window, so
        // the sentence built from these counts may speak for the whole window.
        countedRowCap: META_ACTION_DIGEST_ROW_CAP,
        countsTruncated: false,
        items: [
          { target: "Broad LAL 2", status: "verified" },
          {
            target: "Broad Test 01",
            status: "silent_failure",
            detail: "Meta verification disagreed.",
          },
        ],
      },
      anomalies: { openedCount: 1 },
      deferrals: { dueCount: 1 },
    });
  });

  /**
   * A CAPPED COUNT MUST NOT BE SERVED AS THE WINDOW'S TOTAL.
   *
   * `actions.verifiedCount` and `actions.silentFailureCount` are both computed
   * by filtering the rows the action-log query RETURNED, and that query is
   * ordered newest-first under `META_ACTION_DIGEST_ROW_CAP`. On an account
   * with more qualifying rows in the window than the cap allows, the two
   * numbers describe the newest page — while the banner that reads them said
   * "This account's action digest since <date> carries M recorded actions",
   * which a reader takes as the window's total. Every number was measured; the
   * frame around it was wider than the measurement.
   *
   * The route already knows: a full page IS the evidence that rows were left
   * behind. These tests pin that it says so, and that the cap it reports is
   * the same number the query was bound by — a digest claiming a 20-row cap
   * over a query that ran with 50 would be a fresh lie in the same shape.
   */
  it("reports the cap it read under and flags a full page as truncated", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    // Exactly a full page: 17 verified and 3 silent failures, which is what an
    // account busier than the cap looks like from inside the route.
    const actionRows = Array.from(
      { length: META_ACTION_DIGEST_ROW_CAP },
      (_unused, index) => ({
        id: `action_${index}`,
        action: "pause",
        status: index < 3 ? "silent_failure" : "success",
        target: `Ad ${index}`,
        actor: "Autopilot",
        occurred_at: "2026-05-07T06:41:00.000Z",
        error_code: index < 3 ? "silent_failure" : null,
        error_message: index < 3 ? "Meta verification disagreed." : null,
      }),
    );
    const sql = mockDigestSql({ actionRows });
    stubWorkspaceHttpUpstreams();

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&window=28d&status_filter=all",
        { headers: { cookie: "session=abc" } },
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.digest.actions).toMatchObject({
      verifiedCount: META_ACTION_DIGEST_ROW_CAP - 3,
      silentFailureCount: 3,
      countedRowCap: META_ACTION_DIGEST_ROW_CAP,
      countsTruncated: true,
    });
    // The two counts still sum to what was actually read, and what was
    // actually read is the cap - which is precisely why neither may be
    // presented as the window's total.
    expect(
      payload.digest.actions.verifiedCount +
        payload.digest.actions.silentFailureCount,
    ).toBe(META_ACTION_DIGEST_ROW_CAP);

    // The digest is only allowed to describe itself as capped at 20 because
    // the query it read really stopped at 20.
    const actionCall = sql.mock.calls.find((call) =>
      Array.from(call[0] as TemplateStringsArray)
        .join("?")
        .includes("FROM meta_ads_action_log log"),
    );
    expect(actionCall).toBeDefined();
    expect(actionQueryRowLimit(Array.from(actionCall![0]).join("?"))).toBe(
      META_ACTION_DIGEST_ROW_CAP,
    );
  });

  /**
   * THE SERVED CAP AND THE QUERY'S BOUND ARE ONE NUMBER.
   *
   * The bound stays a LITERAL in the SQL on purpose: `LIMIT ${cap}` in a
   * tagged template makes it a bind parameter, and a parameterised LIMIT lets
   * Postgres build a generic plan where the literal pins one — the shape of
   * change that once turned a Decision Center read into 258s against an 8s
   * timeout. The cost of keeping the literal is that two places now state 20,
   * so this reads the route's own source and refuses to let them differ. A
   * digest that reported a 20-row cap over a query bounded at 50 would be a
   * fresh measurement-shaped lie in the same family as the one being closed.
   */
  it("pins the served cap to the literal bound in the route's own SQL", () => {
    const source = readFileSync(
      "app/api/meta/decisions-workspace/route.ts",
      "utf8",
    );
    const start = source.indexOf("FROM meta_ads_action_log log");
    // Guards the guard: an anchor that stopped matching would make the
    // assertion below vacuous rather than failing.
    expect(start).toBeGreaterThan(0);
    const end = source.indexOf("` as Promise<ActionDigestRow[]>", start);
    expect(end).toBeGreaterThan(start);
    expect(actionQueryRowLimit(source.slice(start, end))).toBe(
      META_ACTION_DIGEST_ROW_CAP,
    );
  });

  it("serves a compact OS payload without duplicate lane, digest, or canonical queues", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      accessToken: "token",
      accountIds: ["act_1"],
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true,
      termination: "complete",
      rows: [
        {
          id: "ad_1",
          name: "Active Ad",
          campaign_id: "campaign_1",
          adset_id: "adset_1",
          status: "ACTIVE",
          effective_status: "ACTIVE",
          creative: { id: "creative_1" },
        },
      ],
    });
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url));
      expect(requestUrl.searchParams.get("status_filter")).toBe("active");
      expect(requestUrl.searchParams.get("workspace_surface")).toBe("os");
      if (requestUrl.pathname === "/api/meta/account-pulse") {
        return jsonResponse(
          metaPulse({
            lastSyncAt: "2026-07-13T03:05:00.000Z",
            roasHistory: [3.9, 4.05, 4.26],
          }),
        );
      }
      if (requestUrl.pathname === "/api/meta/lane-classify") {
        return jsonResponse(metaLanePayload());
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&surface=os",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.os).toBeDefined();
    // The compact surface carries the account facts the Decision Center header
    // states -- a projection of the pulse already loaded, not a second read.
    expect(payload.pulse.lastSyncAt).toBe("2026-07-13T03:05:00.000Z");
    expect(payload.pulse.roasHistory).toEqual([3.9, 4.05, 4.26]);
    expect(Object.keys(payload.pulse).sort()).toEqual(
      [
        "campaignRoleCoverage",
        "lastSyncAt",
        "operatingMode",
        "pacing",
        "roas",
        "roasHistory",
        "seasonalRegime",
        "trackingHealth",
      ].sort(),
    );
    // Still compact: the heavy lane/queue/digest sections stay stripped.
    expect(payload.decisionReadModel).toEqual({
      status: "available",
      unavailable: null,
    });
    expect(payload).not.toHaveProperty("lanes");
    expect(payload).not.toHaveProperty("queue");
    expect(payload).not.toHaveProperty("digest");
  });

  it("serves the full Decision Center payload from a validated active-Ad subset", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      accessToken: "token",
      accountIds: ["act_1"],
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true,
      termination: "complete",
      rows: [{
        id: "ad_1",
        name: "Active Ad",
        campaign_id: "campaign_1",
        adset_id: "adset_1",
        status: "ACTIVE",
        effective_status: "ACTIVE",
        creative: { id: "creative_1" },
      }],
    });
    stubWorkspaceHttpUpstreams();

    const response = await GET(new NextRequest(
      "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&activeAdDecisions=1",
    ));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(readModelMock.readMetaDecisionsWorkspaceReadModel).toHaveBeenCalledWith(
      expect.objectContaining({
        adIds: ["ad_1"],
        currentAdSourceComplete: true,
        allowMissingProjectedAdIds: true,
      }),
    );
    expect(payload).toHaveProperty("lanes");
    expect(payload).toHaveProperty("digest");
    expect(payload).toHaveProperty("decisionReadModel");
  });

  it("does not substitute stale snapshots when compact active inventory is unavailable", async () => {
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    stubWorkspaceHttpUpstreams();

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1&surface=os",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.decisionReadModel.status).toBe("unavailable");
    expect(payload.decisionReadModel.unavailable).toMatchObject({
      code: "source_read_failed",
    });
    expect(
      readModelMock.readMetaDecisionsWorkspaceReadModel,
    ).not.toHaveBeenCalled();
  });

  it("surfaces missing-data, tracking, snapshot, and kill-switch banners without fabricating zeros", async () => {
    vi.stubEnv("META_ADS_WRITE_KILL_SWITCH", "1");
    const pulse = metaPulse({
      currency: null,
      trackingAnomalyActive: true,
      trackingHealth: {
        status: "degraded",
        detail: "Purchase signal is incomplete.",
      },
      dataReadiness: {
        status: "not_connected",
        isPartial: true,
        notReadyReason: "Meta account is not connected.",
        evidenceSource: "meta_status",
      },
      snapshotHealth: {
        latestSnapshotDate: null,
        lastRunAt: null,
        engineVersion: null,
        currentEngineVersion: "v-current",
        isCurrentEngineVersion: false,
        ageHours: null,
        status: "missing",
        staleReason:
          "No persisted recommendation snapshot exists for this business.",
      },
    });
    const lanes = metaLanePayload({
      actionNow: [],
      watching: [],
      healthy: [],
      nonSales: [],
      archive: [],
      counts: {
        actionNow: 0,
        watching: 0,
        healthy: 0,
        nonSales: 0,
        archive: 0,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse") return jsonResponse(pulse);
        if (pathname === "/api/meta/lane-classify") return jsonResponse(lanes);
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.system.currency).toBeNull();
    expect(payload.system.trackingBlocked).toBe(true);
    expect(payload.system.killSwitchEngaged).toBe(true);
    expect(payload.banners.map((banner: { id: string }) => banner.id)).toEqual([
      "data_readiness",
      "commercial_target_authority_missing",
      "tracking_write_gate",
      "snapshot_health",
      "meta_write_kill_switch",
    ]);
    expect(
      payload.queue.groups.find(
        (group: { key: string }) => group.key === "action",
      ).count,
    ).toBe(0);
  });

  it("keeps decisions readable while missing business controls block every write", async () => {
    governanceMock.readEffectiveMetaWriteGovernance.mockResolvedValue({
      verified: true,
      controlsConfigured: false,
      writeBlocked: true,
      blockReason: "business_control_not_configured",
      killSwitchEngaged: false,
      killSwitchReason: null,
    });
    stubWorkspaceHttpUpstreams();

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.decisionReadModel.status).toBe("unavailable");
    expect(payload.system).toMatchObject({
      killSwitchEngaged: false,
      governanceVerified: true,
      businessControlsConfigured: false,
      executionGovernanceState: "unavailable",
      executionGovernanceReason: "business_control_not_configured",
    });
    expect(payload.banners).toContainEqual(
      expect.objectContaining({
        id: "meta_execution_governance_unavailable",
        blocking: true,
      }),
    );
  });

  it("serves live pipeline blockage as a blocking banner and withholds execution readiness", async () => {
    const blocked = {
      ...healthyPipelineHealth(),
      overall: "blocked" as const,
      executionReady: false,
      blockers: ["sync_admission_blocked"],
      syncActivity: {
        ...healthyPipelineHealth().syncActivity,
        status: "blocked" as const,
        reason: "New sync work is refused by the growth fence.",
      },
      admission: {
        ...healthyPipelineHealth().admission,
        status: "blocked" as const,
        allowed: false,
        reason: "table_budget_exceeded",
        offender: {
          table: "meta_entity_state_history",
          bytes: 5_368_750_080,
          budget: 5_368_709_120,
          overByBytes: 40_960,
        },
      },
    };
    pipelineHealthMock.buildMetaDecisionPipelineHealth.mockReturnValue(blocked);
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      businessId: "biz_1",
      accessToken: "test-token",
      accountIds: ["act_1"],
      currency: "USD",
      accountProfiles: {},
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true,
      termination: "complete",
      rows: [],
    });
    stubWorkspaceHttpUpstreams();

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.system.pipelineHealth).toMatchObject({
      overall: "blocked",
      executionReady: false,
      blockers: ["sync_admission_blocked"],
    });
    expect(payload.banners).toContainEqual(
      expect.objectContaining({
        id: "meta_decision_pipeline_health",
        tone: "danger",
        blocking: true,
      }),
    );
    expect(
      readModelMock.applyMetaExecutionGovernanceToReadModel,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        pipeline: { verified: true, executionReady: false },
      }),
    );
    expect(payload.os.source).toMatchObject({
      health: "degraded",
      fallbackReason: "sync_admission_blocked",
    });
  });

  it.each(["physical_snapshot_stale", "measurement_invalid"])(
    "names a completed %s safety refusal without asserting storage is full", async (reason) => {
      const healthy = healthyPipelineHealth();
      pipelineHealthMock.buildMetaDecisionPipelineHealth.mockReturnValue({
        ...healthy, overall: "blocked", executionReady: false,
        blockers: ["sync_admission_blocked"],
        admission: { ...healthy.admission, status: "blocked", allowed: false, reason, offender: null },
      });
      stubWorkspaceHttpUpstreams();
      const response = await GET(new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ));
      const payload = await response.json();
      const banner = payload.banners.find((item: { id: string }) => item.id === "meta_decision_pipeline_health");
      expect(banner.title).toContain("New Meta sync work is blocked");
      expect(banner.detail).toContain("Available capacity is unknown");
      expect(banner.detail).not.toContain("does not establish");
      expect(banner.detail).not.toContain("measured storage safety limit");
      expect(payload.system.pipelineHealth.executionReady).toBe(false);
    },
  );

  it("does not call sync stopped when operational health could not be read", async () => {
    const healthy = healthyPipelineHealth();
    pipelineHealthMock.buildMetaDecisionPipelineHealth.mockReturnValue({
      ...healthy,
      overall: "unavailable",
      executionReady: false,
      blockers: ["pipeline_read_failed"],
      syncActivity: { ...healthy.syncActivity, status: "unavailable", reason: "Read failed" },
      warehouse: { ...healthy.warehouse, status: "unavailable" },
      admission: { ...healthy.admission, status: "unavailable", allowed: false },
    });
    stubWorkspaceHttpUpstreams();
    const response = await GET(new NextRequest(
      "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
    ));
    const payload = await response.json();
    const banner = payload.banners.find((item: { id: string }) =>
      item.id === "meta_decision_pipeline_health",
    );
    expect(response.status).toBe(200);
    expect(banner).toMatchObject({
      title: "Meta pipeline health could not be verified — decisions are review-only.",
      blocking: true,
    });
    expect(banner.title).not.toContain("sync is stopped");
    expect(banner.detail).not.toContain("gate is closed");
    expect(banner.detail).toContain("could not be verified");
    expect(payload.system.pipelineHealth.executionReady).toBe(false);
  });

  it("names a decision-generation failure without misdirecting the operator to sync recovery", async () => {
    const degraded = {
      ...healthyPipelineHealth(),
      overall: "degraded" as const,
      executionReady: false,
      blockers: ["decision_generation_stale" as const],
      decisionGeneration: {
        ...healthyPipelineHealth().decisionGeneration,
        status: "stale" as const,
        reason: "Exact decision generation is stale.",
      },
    };
    pipelineHealthMock.buildMetaDecisionPipelineHealth.mockReturnValue(
      degraded,
    );
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue({
      id: "assignment_1",
      business_id: "biz_1",
      provider: "meta",
      account_ids: ["act_1"],
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    metaApiMock.resolveMetaCredentials.mockResolvedValue({
      businessId: "biz_1",
      accessToken: "test-token",
      accountIds: ["act_1"],
      currency: "USD",
      accountProfiles: {},
    });
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: true,
      termination: "complete",
      rows: [],
    });
    stubWorkspaceHttpUpstreams();

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&providerAccountId=act_1",
      ),
    );
    const body = await response.json();
    const banner = body.banners.find(
      (item: { id: string }) => item.id === "meta_decision_pipeline_health",
    );

    expect(response.status).toBe(200);
    expect(banner).toMatchObject({
      title: "Decision generation is not current — decisions are review-only.",
      blocking: true,
    });
    expect(banner.detail).toContain("Meta facts are verified through");
    expect(banner.detail).toContain("Exact decision generation is stale.");
    expect(banner.title).not.toContain("data sync");
  });

  it.each(["stale", "unknown"] as const)(
    "does not warn when commercial targets are configured with %s freshness",
    async (freshness) => {
      commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
        source: "configured_targets",
        targetRoas: 2.5,
        breakEvenRoas: 1.8,
        targetCpa: null,
        breakEvenCpa: null,
        riskPosture: "balanced",
        freshness,
        updatedAt: freshness === "stale" ? "2026-05-01T00:00:00.000Z" : null,
      });
      const pulse = metaPulse();
      const lanes = metaLanePayload();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/api/meta/account-pulse")
            return jsonResponse(pulse);
          if (pathname === "/api/meta/lane-classify")
            return jsonResponse(lanes);
          return jsonResponse({ error: "unexpected" }, 404);
        }),
      );

      const response = await GET(
        new NextRequest(
          "http://localhost/api/meta/decisions-workspace?businessId=biz_1&surface=os",
        ),
      );
      const payload = await response.json();
      expect(response.status).toBe(200);
      expect(
        commercialTargetsMock.readMetaCommercialTargets,
      ).toHaveBeenCalledWith("biz_1");
      expect(
        payload.banners.some(
          (item: { scope?: string }) => item.scope === "target_hard_actions",
        ),
      ).toBe(false);
    },
  );

  it("does not show a target-authority warning for fresh configured targets", async () => {
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "configured_targets",
      targetRoas: 2.5,
      breakEvenRoas: 1.8,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "fresh",
      updatedAt: "2026-07-13T00:00:00.000Z",
    });
    const pulse = metaPulse();
    const lanes = metaLanePayload();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse") return jsonResponse(pulse);
        if (pathname === "/api/meta/lane-classify") return jsonResponse(lanes);
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(
      payload.banners.some(
        (item: { scope?: string }) => item.scope === "target_hard_actions",
      ),
    ).toBe(false);
  });

  it("warns when commercial targets are not configured", async () => {
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "none",
      targetRoas: null,
      breakEvenRoas: null,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "unknown",
      updatedAt: null,
    });
    stubWorkspaceHttpUpstreams();
    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&surface=os",
      ),
    );
    const payload = await response.json();
    const banner = payload.banners.find(
      (item: { id: string }) =>
        item.id === "commercial_target_authority_missing",
    );

    expect(response.status).toBe(200);
    expect(banner).toMatchObject({
      title: "Commercial targets are not configured.",
      scope: "target_hard_actions",
      blocking: false,
    });
  });

  it("surfaces a target read failure without globally blocking review flows", async () => {
    commercialTargetsMock.readMetaCommercialTargets.mockRejectedValue(
      new Error("target history unavailable"),
    );
    stubWorkspaceHttpUpstreams();
    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1&surface=os",
      ),
    );
    const payload = await response.json();
    const banner = payload.banners.find(
      (item: { id: string }) =>
        item.id === "commercial_target_authority_unavailable",
    );

    expect(response.status).toBe(200);
    expect(banner).toMatchObject({
      scope: "target_hard_actions",
      blocking: false,
    });
  });

  it("adds reviewer read-only posture from server session state without changing queue action authority", async () => {
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "configured_targets",
      targetRoas: 2.5,
      breakEvenRoas: 1.8,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "fresh",
      updatedAt: "2026-07-13T00:00:00.000Z",
    });
    accessMock.requireBusinessAccess.mockResolvedValue({
      session: {
        sessionId: "sess_1",
        activeBusinessId: "biz_1",
        expiresAt: "2026-07-08T00:00:00.000Z",
        user: {
          id: "user_1",
          name: "Reviewer",
          email: "shopify-review@adsecute.com",
          avatar: null,
          language: "en",
        },
      },
      membership: {
        id: "mem_1",
        userId: "user_1",
        businessId: "biz_1",
        role: "collaborator",
        status: "active",
        joinedAt: "2026-07-08T00:00:00.000Z",
      },
    });
    reviewerMock.isReviewerEmail.mockReturnValue(true);
    const pulse = metaPulse();
    const lanes = metaLanePayload({
      actionNow: [
        metaRec({
          id: "pause-rec",
          level: "adset",
          adsetId: "set_pause",
          type: "scenario_a5_post_learning_underperformer",
          proposedAction: { kind: "pause" },
        }),
      ],
      watching: [],
      nonSales: [],
      healthy: [],
      archive: [],
      counts: {
        actionNow: 1,
        watching: 0,
        healthy: 0,
        nonSales: 0,
        archive: 0,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse") return jsonResponse(pulse);
        if (pathname === "/api/meta/lane-classify") return jsonResponse(lanes);
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(accessMock.requireBusinessAccess).toHaveBeenCalledWith({
      request: expect.any(NextRequest),
      businessId: "biz_1",
      minRole: "guest",
    });
    expect(payload.viewer).toMatchObject({
      role: "collaborator",
      isReviewer: true,
      readOnly: true,
    });
    expect(
      payload.banners.map((banner: { id: string }) => banner.id),
    ).toContain("reviewer_read_only");
    expect(payload.queue.actionStates.executablePause).toBe(1);
  });

  it("does not downgrade Structure hard actions because a valid target is old", async () => {
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "configured_targets",
      targetRoas: 2.5,
      breakEvenRoas: 1.8,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "stale",
      updatedAt: "2026-05-01T00:00:00.000Z",
    });
    const cut = metaRec({
      id: "stale-structure-cut",
      level: "adset",
      campaignId: "cmp_1",
      campaignName: "Main campaign",
      adsetId: "set_1",
      adsetName: "Broad",
      type: "scenario_a5_post_learning_underperformer",
      decisionLabel: "cut",
      proposedAction: { kind: "pause" },
    });
    const lanes = metaLanePayload({
      actionNow: [cut],
      watching: [],
      nonSales: [],
      healthy: [],
      archive: [],
      counts: {
        actionNow: 1,
        watching: 0,
        healthy: 0,
        nonSales: 0,
        archive: 0,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse") {
          return jsonResponse(metaPulse());
        }
        if (pathname === "/api/meta/lane-classify") return jsonResponse(lanes);
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );
    const payload = await response.json();
    const structureNode = payload.os.structure.groups[0].adsets[0];

    expect(response.status).toBe(200);
    expect(payload.lanes.actionNow[0]).toMatchObject({
      id: "stale-structure-cut",
      decisionLabel: "cut",
      actionKind: "review_drill",
      primaryActionLabel: "Review cut plan",
      operatorApply: {
        action: "pause",
        grain: "adset",
        entityId: "set_1",
      },
    });
    expect(payload.lanes.watching).toHaveLength(0);
    expect(payload.lanes.watchingSegments).toEqual([]);
    expect(payload.queue.groups[0]).toMatchObject({
      key: "action",
      count: 1,
    });
    expect(payload.queue.groups[1]).toMatchObject({
      key: "watching",
      count: 0,
    });
    expect(payload.queue.actionStates).toMatchObject({
      executablePause: 1,
      reviewOnly: 0,
    });
    expect(structureNode).toMatchObject({
      lane: "act",
      assessment: "Underperformer",
      action: {
        code: "review_drill",
        intent: "review",
        providerMutation: null,
      },
    });
  });

  it("propagates upstream failures with source metadata", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/meta/account-pulse")
          return jsonResponse({ message: "not allowed" }, 403);
        if (pathname === "/api/meta/lane-classify")
          return jsonResponse(metaLanePayload());
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error).toBe("upstream_failed");
    expect(payload.source).toBe("account-pulse");
    expect(payload.detail).toEqual({ message: "not allowed" });
    expect(payload.message).toContain("account-pulse decision source");
  });
});

/**
 * D084 Correction 1 — the budget-decision evidence panel is actually served.
 *
 * The panel and its gate layer existed and were unit-tested, but no route ever
 * returned one, so nothing a buyer could open was affected by any of it. These
 * cases assert the panel reaches the response body with the server's own
 * verdict, and that its posture is the fail-closed one: not executable, no CTA,
 * and never a silent "nothing is blocking".
 */
describe("GET /api/meta/decisions-workspace budget evidence panel", () => {
  async function servePayload() {
    vi.stubEnv("META_DECISIONS_UPSTREAM_TRANSPORT", "in_process");
    upstreamRouteMock.accountPulseGet.mockResolvedValue(
      jsonResponse(metaPulse()),
    );
    upstreamRouteMock.laneClassificationGet.mockResolvedValue(
      jsonResponse(metaLanePayload()),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("HTTP self-fetch must not run");
      }),
    );
    const response = await GET(
      new NextRequest(
        "http://localhost/api/meta/decisions-workspace?businessId=biz_1",
        { headers: { cookie: "session=test-session" } },
      ),
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    setCanonicalProfileEligible();
    accessMock.requireBusinessAccess.mockResolvedValue({
      session: {
        sessionId: "sess_1",
        activeBusinessId: "biz_1",
        expiresAt: "2026-09-08T00:00:00.000Z",
        user: {
          id: "user_1",
          name: "Operator",
          email: "operator@example.com",
          avatar: null,
          language: "en",
        },
      },
      membership: {
        id: "mem_1",
        userId: "user_1",
        businessId: "biz_1",
        role: "collaborator",
        status: "active",
        joinedAt: "2026-07-08T00:00:00.000Z",
      },
    });
    reviewerMock.isReviewerEmail.mockReturnValue(false);
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue(null);
    metaApiMock.resolveMetaCredentials.mockResolvedValue(null);
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: false,
      termination: "request_failed",
      rows: [],
    });
    readModelMock.buildUnavailableMetaDecisionsWorkspaceReadModel.mockReturnValue(
      {
        contractVersion: "meta-decisions-workspace.read.v1",
        status: "unavailable",
        scope: { businessId: "biz_1", providerAccountId: null },
        unavailable: { code: "provider_account_required", message: "n/a" },
      },
    );
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "none",
      targetRoas: null,
      breakEvenRoas: null,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "unknown",
      updatedAt: null,
    });
    commercialTargetsMock.hasMetaHardActionAnchor.mockReturnValue(false);
    dbMock.getDb.mockImplementation(() => {
      throw new Error("db unavailable in this unit test");
    });
  });

  it("publishes BOTH review-only directions and selects neither", () => {
    // Correction 1 hardcoded `direction: "increase"` on an account-scoped panel
    // where nothing had been selected.
    return servePayload().then((payload) => {
      const evidence = payload.system.budgetEvidence;
      expect(evidence.contractVersion).toBe(
        "meta-budget-decision-evidence-directional.v3",
      );
      // The server owns the direction-to-action mapping the client used to hold.
      expect(evidence.directionToAction).toEqual({
        increase: "scale",
        decrease: "cut",
      });
      expect(evidence.directionToActionWhy).toContain("refresh");
      expect(evidence.directionSelected).toBeNull();
      expect(evidence.directionSelectedWhy).toContain("no proposal direction");
      expect(evidence.increase).toBeTruthy();
      expect(evidence.decrease).toBeTruthy();
    });
  });

  it("serves the gate contract and every declared section, in contract order", async () => {
    const payload = await servePayload();
    for (const direction of ["increase", "decrease"] as const) {
      const panel = payload.system.budgetEvidence[direction];
      expect(panel.contractVersion, direction).toBe(
        "meta-budget-decision-evidence-panel.v4",
      );
      expect(panel.sections.map((s: { section: string }) => s.section)).toEqual(
        [
          "input_integrity",
          "commercial_target",
          "evidence_floor",
          "change_safety",
          "execution_capability",
        ],
      );
    }
  });

  it("never serves an executable panel or an enabled call to action", async () => {
    const payload = await servePayload();
    for (const direction of ["increase", "decrease"] as const) {
      const panel = payload.system.budgetEvidence[direction];
      expect(panel.executionReadiness.state).toBe("not_executable");
      expect(panel.executionReadiness.ctaEnabled).toBe(false);
    }
  });

  it("names a blocker with its OWN sentence, in the section that owns it", async () => {
    const payload = await servePayload();
    for (const direction of ["increase", "decrease"] as const) {
      const panel = payload.system.budgetEvidence[direction];
      expect(panel.authority, direction).toBe("blocked");
      expect(panel.primaryBlocker, direction).not.toBeNull();
      const owning = panel.sections.find((s: { blockerCodes: string[] }) =>
        s.blockerCodes.includes(panel.primaryBlocker.code),
      );
      expect(
        owning,
        `${direction}: the primary blocker is in no section`,
      ).toBeTruthy();
      expect(owning.reasons).toContain(panel.primaryBlocker.reason);
    }
  });

  it("reports unread change history as a blocker, never as a measured zero", async () => {
    // This route performs no history read at all. Silence there used to clear
    // the cooldown, all four caps and the concentration control.
    const payload = await servePayload();
    for (const direction of ["increase", "decrease"] as const) {
      const panel = payload.system.budgetEvidence[direction];
      const codes = panel.sections.flatMap(
        (s: { blockerCodes: string[] }) => s.blockerCodes,
      );
      expect(codes, direction).toContain("change_safety_history_unavailable");
    }
  });

  it("does not report any section clear while the account is blocked", async () => {
    const payload = await servePayload();
    const panel = payload.system.budgetEvidence.increase;
    expect(
      panel.sections.some(
        (s: { blockerCodes: string[] }) => s.blockerCodes.length > 0,
      ),
    ).toBe(true);
  });
});

/**
 * The server end of "one picked preset, one window".
 *
 * This route was the third disagreeing resolver. It forwarded whatever dates
 * it was handed and, given none, supplied only an END date of its own
 * (`resolveWorkspaceEndDate`) — leaving each upstream to derive a start from
 * its own private `windowDays` table, and leaving a caller who stated a start
 * with no end holding a window of arbitrary length still labelled "7d".
 *
 * The rule is now the one the client obeys: a stated pair of dates IS the
 * window and travels verbatim; anything half-stated is completed from the
 * preset's own day count. Both upstreams are handed the SAME two days, so the
 * lanes and the pulse can never answer for different weeks.
 */
describe("GET /api/meta/decisions-workspace window resolution", () => {
  function upstreamWindows() {
    const pulseRequest = upstreamRouteMock.accountPulseGet.mock
      .calls[0]?.[0] as NextRequest;
    const laneRequest = upstreamRouteMock.laneClassificationGet.mock
      .calls[0]?.[0] as NextRequest;
    return {
      pulse: {
        start: pulseRequest?.nextUrl.searchParams.get("startDate"),
        end: pulseRequest?.nextUrl.searchParams.get("endDate"),
        window: pulseRequest?.nextUrl.searchParams.get("window"),
      },
      lanes: {
        start: laneRequest?.nextUrl.searchParams.get("startDate"),
        end: laneRequest?.nextUrl.searchParams.get("endDate"),
      },
    };
  }

  async function callWith(query: string) {
    vi.stubEnv("META_DECISIONS_UPSTREAM_TRANSPORT", "in_process");
    upstreamRouteMock.accountPulseGet.mockResolvedValue(
      jsonResponse(metaPulse()),
    );
    upstreamRouteMock.laneClassificationGet.mockResolvedValue(
      jsonResponse(metaLanePayload()),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("HTTP self-fetch must not run");
      }),
    );
    const response = await GET(
      new NextRequest(
        `http://localhost/api/meta/decisions-workspace?${query}`,
        { headers: { cookie: "session=test-session" } },
      ),
    );
    expect(response.status).toBe(200);
    return upstreamWindows();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    setCanonicalProfileEligible();
    accessMock.requireBusinessAccess.mockResolvedValue({
      session: {
        sessionId: "sess_1",
        activeBusinessId: "biz_1",
        expiresAt: "2026-09-08T00:00:00.000Z",
        user: {
          id: "user_1",
          name: "Operator",
          email: "operator@example.com",
          avatar: null,
          language: "en",
        },
      },
      membership: {
        id: "mem_1",
        userId: "user_1",
        businessId: "biz_1",
        role: "collaborator",
        status: "active",
        joinedAt: "2026-07-08T00:00:00.000Z",
      },
    });
    reviewerMock.isReviewerEmail.mockReturnValue(false);
    assignmentsMock.getProviderAccountAssignments.mockResolvedValue(null);
    metaApiMock.resolveMetaCredentials.mockResolvedValue(null);
    metaApiMock.fetchMetaActiveAdConfigsReceipt.mockResolvedValue({
      complete: false,
      termination: "request_failed",
      rows: [],
    });
    readModelMock.buildUnavailableMetaDecisionsWorkspaceReadModel.mockReturnValue(
      {
        contractVersion: "meta-decisions-workspace.read.v1",
        status: "unavailable",
        scope: { businessId: "biz_1", providerAccountId: null },
        unavailable: { code: "provider_account_required", message: "n/a" },
      },
    );
    commercialTargetsMock.readMetaCommercialTargets.mockResolvedValue({
      source: "none",
      targetRoas: null,
      breakEvenRoas: null,
      targetCpa: null,
      breakEvenCpa: null,
      riskPosture: "balanced",
      freshness: "unknown",
      updatedAt: null,
    });
    commercialTargetsMock.hasMetaHardActionAnchor.mockReturnValue(false);
    dbMock.getDb.mockImplementation(() => {
      throw new Error("db unavailable in this unit test");
    });
  });

  it("forwards a stated window verbatim to both upstreams", async () => {
    const seen = await callWith(
      "businessId=biz_1&window=7d&startDate=2026-08-11&endDate=2026-08-17",
    );
    expect(seen.pulse).toMatchObject({
      start: "2026-08-11",
      end: "2026-08-17",
      window: "7d",
    });
    // The lanes must be classified over the very same days the pulse measures.
    expect(seen.lanes).toEqual({ start: "2026-08-11", end: "2026-08-17" });
  });

  it("does not re-derive a window from the preset key when exact dates are stated", async () => {
    // A fourteen-day span labelled "7d". The label is a name, not an
    // instruction to re-measure.
    const seen = await callWith(
      "businessId=biz_1&window=7d&startDate=2026-06-01&endDate=2026-06-14",
    );
    expect(seen.pulse.start).toBe("2026-06-01");
    expect(seen.pulse.end).toBe("2026-06-14");
  });

  it("completes a half-stated window from the preset's own day count", async () => {
    // A start with no end used to be paired with a data-derived end date, so
    // the served window could be any length while still labelled "7d".
    const seen = await callWith(
      "businessId=biz_1&window=7d&startDate=2026-06-01",
    );
    expect(seen.pulse.start).toBe("2026-06-01");
    expect(seen.pulse.end).toBe("2026-06-07");
    expect(seen.lanes).toEqual({ start: "2026-06-01", end: "2026-06-07" });
  });

  it("states both dates even when the caller named only a preset", async () => {
    const seen = await callWith(
      "businessId=biz_1&window=14d&endDate=2026-08-17",
    );
    // Both upstreams are told the same fourteen days rather than each deriving
    // a start from its own copy of the rule.
    expect(seen.pulse.start).toBe("2026-08-04");
    expect(seen.pulse.end).toBe("2026-08-17");
    expect(seen.lanes).toEqual({ start: "2026-08-04", end: "2026-08-17" });
  });
});
