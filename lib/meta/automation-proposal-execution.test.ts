import { readFileSync } from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/meta/entity-action-routes", () => ({
  handleMetaEntityPauseAction: vi.fn(),
  handleMetaEntityResumeAction: vi.fn(),
  handleMetaAdsetBidAction: vi.fn(),
}));
vi.mock("@/lib/meta/ads-action-routes", () => ({ handleMetaAdStatusAction: vi.fn() }));

const entityRoutes = await import("@/lib/meta/entity-action-routes");
const adRoutes = await import("@/lib/meta/ads-action-routes");
const { executeMetaAutomationProposal } = await import(
  "@/lib/meta/automation-proposal-execution"
);
type MetaAutomationProposal =
  import("@/lib/meta/automation-proposals").MetaAutomationProposal;

const BUSINESS_ID = "172d0ab8-495b-4679-a4c6-ffa404c389d3";
const AD = "23851000000031";
const NATIVE_EVIDENCE = {
  creativeId: "23851000000077",
  snapshotId: "55555555-5555-4555-8555-555555555555",
  evaluationId: "66666666-6666-4666-8666-666666666666",
  providerAccountRefId: "77777777-7777-4777-8777-777777777777",
  jobRunId: "88888888-8888-4888-8888-888888888888",
  inputHash: "a".repeat(64),
  decisionHash: "b".repeat(64),
  engineVersion: "v3-native",
};

function proposal(
  overrides: Partial<MetaAutomationProposal> = {},
): MetaAutomationProposal {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    businessId: BUSINESS_ID,
    providerAccountId: "act_1",
    origin: "engine_decision",
    ruleId: null,
    dedupeKey: null,
    decisionKey: "adset:23848",
    scopeType: "adset",
    scopeId: "23848",
    recId: "rec_1",
    recType: "scenario_m3_mid_funnel_inefficient_cut",
    snapshotDate: "2026-08-17",
    engineVersion: "meta-v3",
    decisionLabel: "cut",
    proposedAction: "pause",
    actionLabel: "Pause ad set",
    primaryCaption: "Approve & apply",
    entityLabel: "Retargeting 7d — DPA",
    reason: "ROAS below breakeven.",
    evidenceLabel: null,
    evidenceRef: {},
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    status: "pending",
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    receipt: null,
    bidEnvelope: null,
    budgetEnvelope: null,
    // Claim fields are part of the row now. A fixture that omitted them would
    // let a test assert on a proposal shape the database can no longer produce.
    launchIntentId: null,
    claimToken: null,
    claimedBy: null,
    claimedAt: null,
    dispatchStartedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function operatorRequest() {
  return new NextRequest(
    "http://localhost/api/meta/automation/proposals?businessId=" + BUSINESS_ID,
    { method: "POST", headers: { cookie: "adsecute_session=token-abc" } },
  );
}

async function capturedDispatch() {
  const [request, context] = vi.mocked(entityRoutes.handleMetaEntityPauseAction)
    .mock.calls[0];
  return {
    url: request.nextUrl.pathname,
    cookie: request.headers.get("cookie"),
    body: await request.json(),
    params: await context.params,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(entityRoutes.handleMetaEntityPauseAction).mockResolvedValue(
    NextResponse.json(
      { ok: true, action: "pause", entityId: "23848", status: "PAUSED" },
      { status: 200 },
    ) as never,
  );
});

describe("approval executes through the existing guarded handler", () => {
  it("routes an armed native cut with its exact lineage and reports a final typed refusal after marking dispatch", async () => {
    vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_ACTION_GATE_ENABLED", "true");
    const handleAdStatus = vi.mocked(adRoutes.handleMetaAdStatusAction);
    handleAdStatus.mockImplementationOnce(async (request, context, action, hooks) => {
      expect(request.nextUrl.pathname).toBe(`/api/meta/ads/${AD}/pause`);
      expect(await context.params).toEqual({ adId: AD });
      expect(action).toBe("pause");
      const body = await request.json();
      expect(body).toMatchObject({
        actionOrigin: "native_decision_v1", adId: AD,
        snapshotId: NATIVE_EVIDENCE.snapshotId, evaluationId: NATIVE_EVIDENCE.evaluationId,
        decisionHash: NATIVE_EVIDENCE.decisionHash,
      });
      expect(body).not.toHaveProperty("manualConfirmation");
      expect(hooks?.expectedNativePublication).toEqual({
        providerAccountRefId: NATIVE_EVIDENCE.providerAccountRefId,
        jobRunId: NATIVE_EVIDENCE.jobRunId,
        inputHash: NATIVE_EVIDENCE.inputHash,
      });
      await hooks?.beforeMutationAttempt?.();
      return NextResponse.json({ ok: false, error: { code: "native_publication_changed" }, providerWriteAttempted: false }, { status: 409 });
    });
    const markDispatchStarted = vi.fn(async () => true);

    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal({ scopeType: "ad", scopeId: AD, recType: "native_ad_cut", evidenceRef: NATIVE_EVIDENCE }),
      dryRunOnly: false,
      markDispatchStarted,
    });

    expect(handleAdStatus).toHaveBeenCalledTimes(1);
    expect(markDispatchStarted).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, receipt: { httpStatus: 409,
      response: { error: { code: "native_publication_changed" } }, providerMutationAttempted: false } });
  });

  it("withholds a legacy ad decision from the approval path when exact native proof is required", async () => {
    vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_ACTION_GATE_ENABLED", "true");
    const markDispatchStarted = vi.fn(async () => true);

    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal({ scopeType: "ad", scopeId: AD, recType: "native_ad_cut", evidenceRef: {
        ...NATIVE_EVIDENCE, inputHash: "missing",
      } }),
      dryRunOnly: false,
      markDispatchStarted,
    });

    expect(result).toMatchObject({ ok: false, receipt: { httpStatus: 409,
      withheld: "native_publication_unverified", providerMutationAttempted: false } });
    expect(adRoutes.handleMetaAdStatusAction).not.toHaveBeenCalled();
    expect(markDispatchStarted).not.toHaveBeenCalled();
  });

  it("calls the entity-action handler rather than any provider client", async () => {
    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
    });

    expect(entityRoutes.handleMetaEntityPauseAction).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(result.receipt.httpStatus).toBe(200);
    expect(result.receipt.endpoint).toBe("/api/meta/adsets/23848/pause");
  });

  it("sends exactly the manual-operator contract that handler demands", async () => {
    await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
    });

    const dispatch = await capturedDispatch();
    expect(dispatch.url).toBe("/api/meta/adsets/23848/pause");
    expect(dispatch.params).toEqual({ adsetId: "23848" });
    expect(dispatch.body).toEqual({
      actionOrigin: "manual_operator_v1",
      manualConfirmation: "explicit_operator_confirmation",
      businessId: BUSINESS_ID,
      providerAccountId: "act_1",
      // Lineage of the evidence, so the action-log row points back at the
      // engine decision the proposal projects.
      recId: "rec_1",
    });
  });

  it("carries no native decision-lineage field, so it cannot claim engine authority", async () => {
    await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
    });

    const body = (await capturedDispatch()).body as Record<string, unknown>;
    for (const forbidden of [
      "decisionId",
      "decisionSnapshotId",
      "snapshotId",
      "evaluationId",
      "engineVersion",
      "decisionHash",
      "decisionOrigin",
      "action_origin",
      "executionOrigin",
    ]) {
      expect(body).not.toHaveProperty(forbidden);
    }
  });

  it("forwards the operator's own session so every guard runs on their authority", async () => {
    await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
    });

    expect((await capturedDispatch()).cookie).toBe(
      "adsecute_session=token-abc",
    );
  });

  it("hands the persisted dryRunOnly guardrail to the handler's own dry-run mode", async () => {
    await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: true,
    });

    expect((await capturedDispatch()).body).toMatchObject({ dryRun: true });
  });

  it("routes a campaign-grain proposal to the campaign parameter name", async () => {
    await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal({ scopeType: "campaign", scopeId: "9911" }),
      dryRunOnly: false,
    });

    const dispatch = await capturedDispatch();
    expect(dispatch.url).toBe("/api/meta/campaigns/9911/pause");
    expect(dispatch.params).toEqual({ campaignId: "9911" });
  });

  it("reports a handler refusal as a failed receipt, not as a success", async () => {
    vi.mocked(entityRoutes.handleMetaEntityPauseAction).mockResolvedValue(
      NextResponse.json(
        { ok: false, error: { code: "kill_switch_engaged" } },
        { status: 503 },
      ) as never,
    );

    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
    });

    expect(result.ok).toBe(false);
    expect(result.receipt.httpStatus).toBe(503);
    expect(result.receipt.response).toMatchObject({
      error: { code: "kill_switch_engaged" },
    });
  });

  it("does not stamp dispatch when the guarded handler refuses before its provider boundary", async () => {
    const markDispatchStarted = vi.fn(async () => true);
    vi.mocked(entityRoutes.handleMetaEntityPauseAction).mockResolvedValue(
      NextResponse.json(
        { ok: false, error: { code: "current_entity_state_incompatible" } },
        { status: 409 },
      ) as never,
    );

    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
      markDispatchStarted,
    });

    expect(markDispatchStarted).not.toHaveBeenCalled();
    expect(result.receipt.providerMutationAttempted).toBe(false);
  });

  it("stamps dispatch inside the status handler's exact provider boundary", async () => {
    const markDispatchStarted = vi.fn(async () => true);
    vi.mocked(entityRoutes.handleMetaEntityPauseAction).mockImplementationOnce(
      async (_request, _context, _input, hooks) => {
        await hooks?.beforeMutationAttempt?.();
        return NextResponse.json(
          { ok: true, action: "pause", entityId: "23848", status: "PAUSED" },
          { status: 200 },
        ) as never;
      },
    );

    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
      markDispatchStarted,
    });

    expect(markDispatchStarted).toHaveBeenCalledTimes(1);
    expect(result.receipt.providerMutationAttempted).toBe(true);
  });

  it("reports a status marker veto as a definite non-attempt", async () => {
    const markDispatchStarted = vi.fn(async () => false);
    vi.mocked(entityRoutes.handleMetaEntityPauseAction).mockImplementationOnce(
      async (_request, _context, _input, hooks) => {
        try {
          await hooks?.beforeMutationAttempt?.();
        } catch {
          return NextResponse.json(
            { ok: false, error: { code: "proposal_claim_lost" } },
            { status: 409 },
          ) as never;
        }
        throw new Error("the vetoed handler must not continue");
      },
    );

    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal(),
      dryRunOnly: false,
      markDispatchStarted,
    });

    expect(markDispatchStarted).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.receipt.providerMutationAttempted).toBe(false);
  });

  it("refuses a malformed status descriptor without stamping dispatch", async () => {
    const markDispatchStarted = vi.fn(async () => true);
    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal({ scopeType: "ad", scopeId: "ad_1", evidenceRef: {} }),
      dryRunOnly: false,
      markDispatchStarted,
    });

    expect(result.ok).toBe(false);
    expect(result.receipt.endpoint).toBeNull();
    expect(result.receipt.providerMutationAttempted).toBe(false);
    expect(markDispatchStarted).not.toHaveBeenCalled();
  });

  it("withholds an action that has no endpoint instead of improvising one", async () => {
    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      // `duplicate` exists only at ad grain, whose write path is the
      // decision-origin contract; this module refuses it before any dispatch
      // is built rather than sending it somewhere that would take it.
      proposal: proposal({ proposedAction: "duplicate" }),
      dryRunOnly: false,
    });

    expect(result.ok).toBe(false);
    expect(result.receipt.withheld).toBe("unsupported_action");
    expect(entityRoutes.handleMetaEntityPauseAction).not.toHaveBeenCalled();
    expect(entityRoutes.handleMetaEntityResumeAction).not.toHaveBeenCalled();
  });

  it("refuses a bid row that cannot prove its amount", async () => {
    /*
      `bid` used to land in the branch above because no proposal could prove an
      amount. Now it has its own, and the refusal is specific: an envelope that
      did not parse, or was copied from another row, means a bid change of
      unknown size — not an unsupported action.
    */
    const result = await executeMetaAutomationProposal({
      request: operatorRequest(),
      businessId: BUSINESS_ID,
      proposal: proposal({ proposedAction: "bid", bidEnvelope: null }),
      dryRunOnly: false,
    });

    expect(result.ok).toBe(false);
    expect(result.receipt.withheld).toBe("bid_envelope_absent");
    expect(entityRoutes.handleMetaAdsetBidAction).not.toHaveBeenCalled();
  });
});

describe("there is no second write path", () => {
  it("never imports a Meta write client or the action log directly", () => {
    const source = readFileSync(
      "lib/meta/automation-proposal-execution.ts",
      "utf8",
    );

    // Everything a provider write needs — the HTTP call, the action log, the
    // preflight, the kill switch — belongs to the handler this delegates to.
    // Importing any of it here would be the beginning of a second path.
    expect(source).not.toContain("@/lib/meta/ads-write");
    expect(source).not.toContain("@/lib/meta/ads-action-log");
    expect(source).not.toContain("graph.facebook.com");
    expect(source).not.toMatch(/\bfetch\(/);
    expect(source).toContain("@/lib/meta/entity-action-routes");
  });
});
