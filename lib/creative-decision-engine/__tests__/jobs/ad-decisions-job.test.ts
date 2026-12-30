import {
  observedConfigAuthority,
  purchaseIntentConfigAuthority,
  type PurchaseIntentFixtureDay,
} from "@/lib/creative-decision-engine/__tests__/config-authority-fixture";
import { EMPTY_HYDRATED_CONFIG_AUTHORITY } from "@/lib/creative-decision-engine/native-ad-hydration-authority";
import { readFileSync } from "node:fs";
import { NATIVE_AD_CALIBRATION_CONTRACT_VERSION } from "../../jobs/ad-calibration-job";
import { describe, expect, it, vi } from "vitest";

import type { DbClient } from "@/lib/db";
import { NATIVE_AD_DB_BATCH_SIZE } from "../../batching";
import * as campaignContextSource from "../../campaign-context/source";
import type { CampaignContextLabelMap } from "../../campaign-context/source";
import {
  adsetRoleKey,
  declaredEntityRoleEntry,
  ENTITY_ROLE_DECLARATION_CONTRACT_VERSION,
} from "../../campaign-context/entity-role";
import {
  AD_DECISION_HYDRATION_RECEIPT_CONTRACT_VERSION,
  hashAdDecisionIdentityManifest,
  type AdDecisionHydrationReceipt,
} from "../../data-source";
import { READ_PREVIOUS_PUBLISHED_AD_LABELS_QUERY } from "../../decision-stability";
import * as evaluationStore from "../../evaluation-store";
import {
  INSERT_NATIVE_AD_DECISION_CHANGE_EVENTS_QUERY,
  PRUNE_STALE_NATIVE_AD_DECISION_SNAPSHOTS_QUERY,
  UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY,
  assertEmptyNativeAdHydrationIsAuthoritative,
  buildNativeAdDecisionChangeEvents,
  buildNativeManualCutAdvisory,
  buildNativeAdDataHealth,
  computeNativeAdDecisions,
  computeSoftOnlyNativeAdDecisions,
  persistedAdDecisionHydrationReceipt,
  pruneStaleNativeAdSnapshots,
  reconcileNativeAdDecisionChangeEvents,
  resolveNativeAdDecisionProfileGroups,
  runAdDecisionsJob,
  toNativeSnapshotPayload,
  upsertNativeAdDecisionSnapshots,
  type AdDecisionComputation,
  type NativeSnapshotPayloadRow,
} from "../../jobs/ad-decisions-job";
import {
  buildNativeAdOptimizationContext,
  NATIVE_AD_CALIBRATION_POLICY_VERSION,
  NATIVE_AD_SPEND_UNIT_AUTHORITY_CONTRACT_VERSION,
  resolveNativeAdCalibrationCutoff,
  resolveNativeAdCalibrationActionReadiness,
  resolveNativeAdTargetAuthority,
  recomputeNativeAdCalibrationCellInputManifestHash,
  recomputeNativeAdSpendUnitAuthorityHash,
  type NativeAdCalibrationCell,
  type NativeAdSpendUnitAuthority,
  type NativeAdTargetAuthorityInput,
} from "../../jobs/ad-calibration-job";
import type { EngineV3Flags } from "../../feature-flags";
import {
  NATIVE_PUBLICATION_OBSERVATION_CONTRACT,
  NATIVE_PUBLICATION_SURFACES,
  READ_NATIVE_PUBLICATION_OBSERVATION_SQL,
} from "../../jobs/native-publication-authority";
import {
  META_NATIVE_MANUAL_CUT_ADVISORY_CONTRACT,
  parseNativeManualCutAdvisoryProof,
} from "../../native-manual-cut-advisory";
import {
  META_AD_SOURCE_COVERAGE_FRESHNESS_CONTRACT_VERSION,
  NATIVE_AD_ENGINE_VERSION,
  type AdDecisionInput,
  type DecisionOutput,
} from "../../types";
import {
  makeAccountDecisionProfile,
  makeCreativeInput,
  makeDataHealth,
} from "../helpers";

const BUSINESS_ID = "biz-1";
const AS_OF = "2026-07-12";
const NATIVE_CALIBRATION_ROW_ID = "00000000-0000-4000-8000-000000000744";
const PROVIDER_ACCOUNT_REF_ID = "00000000-0000-4000-8000-000000000740";
const TARGET_AUTHORITY: NativeAdTargetAuthorityInput = {
  sourceRowId: "00000000-0000-4000-8000-000000000745",
  operation: "upsert",
  targetCpa: 50,
  targetRoas: 2,
  breakEvenCpa: 70,
  breakEvenRoas: 1.5,
  operatorAovAssumption: 100,
  defaultRiskPosture: "balanced",
  effectiveAt: "2026-07-01T00:00:00.000Z",
  recordedAt: "2026-07-01T00:00:01.000Z",
};

/*
  RE-PINNED for the reordered spend-unit ladder.

  This helper used to mint `basis: "target_cpa"` over an `unavailable` account
  AOV evidence. The target pack it is built against carries a Target ROAS as
  well as a legacy Target CPA, and with a Target ROAS the only lane
  `buildNativeAdSpendUnitAuthority` has is Meta's own attributed AOV over that
  ratio — so a stored `target_cpa` basis now matches no expected basis and
  `nativeSpendUnitAuthorityMatchesTarget` fails it CLOSED as
  `native_target_authority_mismatch`. That refusal is the new rule working, not
  a defect in these fixtures.

  The evidence below is therefore `ready` at a mean of 100.00 over 20 purchases,
  which reproduces the SAME `baseSpendUnit` of 50 (100 / targetRoas 2) that the
  Target CPA supplied, so every downstream threshold in these suites is
  unchanged and only the provenance moved.
*/
function targetCpaSpendUnitAuthority(input: {
  targetAuthority: ReturnType<typeof resolveNativeAdTargetAuthority>;
  cutoff: ReturnType<typeof resolveNativeAdCalibrationCutoff>;
}): NativeAdSpendUnitAuthority {
  const authority: NativeAdSpendUnitAuthority = {
    /*
      The CURRENT contract, where this fixture hardcoded `.v1`. Under Codex A6
      a historical authority may be parsed and hash-verified but may not
      authorize a current decision, so a `.v1` fixture now fails closed with
      `native_target_authority_mismatch` — correctly. This suite is about
      native decision computation, not version transitions, so it mints what
      the producer mints; the transition itself is exercised in
      `ad-account-decision-profile-store.test.ts`.
    */
    contractVersion: NATIVE_AD_SPEND_UNIT_AUTHORITY_CONTRACT_VERSION,
    status: "ready",
    basis: "physical_account_purchase_aov_90d",
    businessId: BUSINESS_ID,
    providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
    providerAccountId: "act-1",
    accountCurrency: "USD",
    asOfCutoff: input.cutoff.asOfCutoff,
    targetAuthorityHash: input.targetAuthority.authorityHash,
    baseSpendUnit: 100 / input.targetAuthority.targetRoas!,
    accountAovEvidence: {
      status: "ready",
      scope: "business_provider_account_currency",
      businessId: BUSINESS_ID,
      providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
      providerAccountId: "act-1",
      accountCurrency: "USD",
      sampleWindowStart: input.cutoff.sampleWindowStart,
      sampleWindowEnd: input.cutoff.sampleWindowEnd,
      asOfCutoff: input.cutoff.asOfCutoff,
      observedPurchaseCount: 20,
      requiredPurchaseCount: 20,
      revenueBackedRowCount: 20,
      canonicalRowCount: 20,
      contradictoryRowCount: 0,
      legacySchemaRowCount: 0,
      unsupportedSchemaRowCount: 0,
      totalRevenue: 2000,
      meanAov: 100,
      evidenceHash: "5".repeat(64),
    },
    authorityHash: "",
  };
  authority.authorityHash = recomputeNativeAdSpendUnitAuthorityHash(authority);
  return authority;
}

function nativeFlags(): EngineV3Flags {
  return {
    businessId: BUSINESS_ID,
    enabled: true,
    surfaceVisible: false,
    shadowOnly: true,
    presetOverride: null,
    source: {
      enabled: "env",
      surfaceVisible: "env",
      shadowOnly: "env",
      presetOverride: null,
    },
    envDefaults: {
      enabled: true,
      surfaceVisible: false,
      shadowOnly: true,
    },
  };
}

function readyNativeCalibrationCell(): NativeAdCalibrationCell {
  const profile = makeAccountDecisionProfile({
    businessId: BUSINESS_ID,
    asOfDate: AS_OF,
    scope: { type: "account", id: "act-1" },
  });
  const cutoff = resolveNativeAdCalibrationCutoff(
    AS_OF,
    `${AS_OF}T03:05:00.000Z`,
  );
  const key = {
    businessId: BUSINESS_ID,
    providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
    providerAccountId: "act-1",
    accountTimezone: "Europe/Istanbul",
    accountCurrency: "USD",
    cellScope: "objective_cohort_context" as const,
    objective: "OUTCOME_SALES",
    cohort: "purchase" as const,
    optimizationContext: buildNativeAdOptimizationContext(
      "PURCHASE",
      "PURCHASE",
    )!,
  };
  const metricSampleCounts = {
    roas: 50,
    roasRatio: 50,
    cpa: 50,
    winner: 50,
    refreshRatio: 50,
    lowCtr: 50,
    ctr: 50,
    cpm: 50,
    thumbstop: 50,
    linkToLpv: 50,
    linkToAtc: 50,
    lpvToAtc: 50,
    atcToIc: 50,
    icToPurchase: 50,
    clickToPurchase: 50,
  };
  const targetAuthority = resolveNativeAdTargetAuthority(
    TARGET_AUTHORITY,
    cutoff.asOfCutoff,
  );
  const accountCalibration = {
    ...profile.accountBaselines,
    businessId: BUSINESS_ID,
    computedAt: `${AS_OF}T03:05:00.000Z`,
    matureCreativeCount: 50,
  };
  const spendUnitAuthority = targetCpaSpendUnitAuthority({
    targetAuthority,
    cutoff,
  });
  const cell: NativeAdCalibrationCell = {
    contractVersion: NATIVE_AD_CALIBRATION_CONTRACT_VERSION,
    batchId: "00000000-0000-4000-8000-000000000746",
    batchCompleteness: "complete",
    batchCellCount: 1,
    batchCellSetHash: "9".repeat(64),
    key,
    asOfDate: AS_OF,
    asOfCutoff: cutoff.asOfCutoff,
    sampleWindowStart: cutoff.sampleWindowStart,
    sampleWindowEnd: cutoff.sampleWindowEnd,
    sampleWindowDays: 90,
    computedAt: `${AS_OF}T03:05:00.000Z`,
    engineVersion: NATIVE_AD_ENGINE_VERSION,
    policyVersion: NATIVE_AD_CALIBRATION_POLICY_VERSION,
    qualityStatus: "ready",
    sourceAdCount: 50,
    sourceDayCount: 50,
    eligibleAdCount: 50,
    matureAdCount: 50,
    zeroConversionAdCount: 0,
    metricSampleCounts,
    actionReadiness: resolveNativeAdCalibrationActionReadiness({
      key,
      matureAdCount: 50,
      metricSampleCounts,
      targetAuthority,
      accountCalibration,
      spendUnitAuthority,
    }),
    sourceMinDate: cutoff.sampleWindowStart,
    sourceMaxDate: cutoff.sampleWindowEnd,
    sourceMaxUpdatedAt: `${AS_OF}T02:00:00.000Z`,
    targetAuthority,
    accountCalibration,
    funnelCalibration: profile.funnelCalibration,
    batchInputManifestHash: "8".repeat(64),
    inputManifestHash: "0".repeat(64),
    sourceManifestHash: "6".repeat(64),
    /*
      A fully authoritative sample, so this fixture keeps testing what it was
      written to test. The cases where the sample is NOT authoritative belong in
      their own fixtures rather than silently weakening this one.
    */
    configAuthorityCounts: {
      decisionAuthorityDays: 50,
      reviewOnlyPendingDays: 0,
      reviewOnlySettledDays: 0,
      noneDays: 0,
      decisionAuthoritySpend: 5000,
      reviewOnlyPendingSpend: 0,
      reviewOnlySettledSpend: 0,
      noneSpend: 0,
      decisionAuthorityAds: 50,
      reviewOnlyAds: 0,
      noneAds: 0,
      verifiedSuffixAds: 50,
      verifiedSuffixDays: 1500,
      verifiedSuffixSpend: 5000,
    },
    qualityCounts: {
      candidateSourceRowCount: 50,
      cutoffSafeSourceRowCount: 50,
      candidateAdCount: 50,
      eligibleAdObservationCount: 50,
      identitySourceRowExclusionCount: 0,
      duplicateSourceRowExclusionCount: 0,
      duplicateConflictAdExclusionCount: 0,
      missingContextAdExclusionCount: 0,
      mixedContextAdExclusionCount: 0,
      contextWindowTruncatedAdCount: 0,
      contextWindowTruncatedSourceRowCount: 0,
      contextChangeTruncatedAdCount: 0,
      contextGapTruncatedAdCount: 0,
      mixedCurrencyAdExclusionCount: 0,
      mixedObjectiveAdExclusionCount: 0,
      mixedCohortAdExclusionCount: 0,
      peerTruthFinalizedAtMissingSourceRowCount: 0,
      peerTruthFinalizedAtMissingAdCount: 0,
      censoredSourceRowExclusionCount: 0,
      censoredAdExclusionCount: 0,
      freshnessSourceRowExclusionCount: 0,
      freshnessAdExclusionCount: 0,
      commercialAuthorityAdExclusionCount: 0,
    },
  };
  cell.inputManifestHash =
    recomputeNativeAdCalibrationCellInputManifestHash(cell);
  return cell;
}

function adInput(input: {
  adId: string;
  campaignId: string;
  creativeId?: string | null;
  metricsObserved?: boolean;
  objective?: AdDecisionInput["objective"];
  effectiveCohort?: AdDecisionInput["effectiveCohort"];
  optimizationGoal?: string | null;
  customEventType?: string | null;
  configAuthority?: AdDecisionInput["configAuthority"];
}): AdDecisionInput {
  const creative = makeCreativeInput({
    businessId: BUSINESS_ID,
    creativeId:
      input.creativeId === null ? "resolver-placeholder" : "shared-creative",
    campaignId: input.campaignId,
    objective: input.objective ?? "OUTCOME_SALES",
    effectiveCohort: input.effectiveCohort ?? "purchase",
    contextGrain: {
      providerAccountCount: 1,
      campaignCount: 1,
      adsetCount: 1,
      optimizationContextCount: 1,
      objectiveCount: 1,
      contextIdentityUnknown: false,
    },
  });
  return {
    /* Producer evidence; the config is known, which is what this fixture always meant. */
    configAuthority: input.configAuthority ?? observedConfigAuthority(),
    ...creative,
    decisionEntityType: "ad",
    decisionEntityId: input.adId,
    adId: input.adId,
    providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
    providerAccountId: "act-1",
    accountTimezone: "Europe/Istanbul",
    accountCurrency: "USD",
    adsetId: `adset-${input.adId}`,
    creativeId:
      input.creativeId === undefined ? "shared-creative" : input.creativeId,
    optimizationGoal:
      input.optimizationGoal === undefined
        ? "PURCHASE"
        : input.optimizationGoal,
    customEventType:
      input.customEventType === undefined ? "PURCHASE" : input.customEventType,
    metricEvidence: {
      sourceRowCount: input.metricsObserved === false ? 0 : 28,
      performanceMetricsObserved: input.metricsObserved !== false,
      eventMetricsObserved: input.metricsObserved !== false,
      purchaseUnverifiedEconomicDays: 0,
      sourceCoverage: {
        contractVersion:
          META_AD_SOURCE_COVERAGE_FRESHNESS_CONTRACT_VERSION,
        status: "complete",
        expectedThroughDay: "2026-07-11",
        coverageThroughDay: "2026-07-11",
        sourceCompletedAt: "2026-07-11T21:05:00.000Z",
        publishedAt: "2026-07-12T02:00:00.000Z",
      },
    },
    statusEvidence: {
      source: "entity_state_history",
      sourceRecordId: `state-${input.adId}`,
      observedAt: `${AS_OF}T02:00:00.000Z`,
      capturedAt: `${AS_OF}T02:01:00.000Z`,
    },
    creativeEvidence: {
      sourceLifecycleRowId:
        input.creativeId === null ? null : `lifecycle-${input.adId}`,
      sourceAsOfDate: input.creativeId === null ? null : AS_OF,
      sourceComputedAt:
        input.creativeId === null ? null : `${AS_OF}T02:30:00.000Z`,
      sourceMaxUpdatedAt:
        input.creativeId === null ? null : `${AS_OF}T02:00:00.000Z`,
      lifecyclePosition: creative.lifecyclePosition ?? null,
      daysSincePeak: creative.daysSincePeak ?? null,
      peakRoas30d: creative.peakRoas30d ?? null,
      peakConfidence: creative.peakConfidence ?? null,
      spendTrajectory30d: creative.spendTrajectory30d ?? null,
      spendSlope7d: creative.spendSlope7d ?? null,
      spendSlope30d: creative.spendSlope30d ?? null,
      roasSlope7d: creative.roasSlope7d ?? null,
      roasSlope30d: creative.roasSlope30d ?? null,
      fatigueStatus: creative.fatigueStatus,
      qualityRanking: creative.qualityRanking,
      engagementRateRanking: creative.engagementRateRanking,
      conversionRateRanking: creative.conversionRateRanking,
      creativeFormat: creative.creativeFormat,
    },
  };
}

function campaignContext(): CampaignContextLabelMap {
  // D074: runtime context is automatic-only. These fixtures represent the
  // fully trusted state (`contextTrust: "high"`), which the live source can
  // emit only for a high-confidence row under the validated resolver-version
  // gate; the legacy_labels/meta_campaign_label shape no longer reaches the
  // guard and would fail closed.
  return new Map(
    ["campaign-a", "campaign-b"].map((campaignId) => [
      campaignId,
      {
        kind: "main" as const,
        testDimension: null,
        contextTrust: "high" as const,
        provenance: {
          mode: "automatic" as const,
          source: "system_inferred" as const,
          campaignId,
          kind: "main" as const,
          testDimension: null,
          contextTrust: "high" as const,
          sourceRecordType: "engine_v3_campaign_context_daily" as const,
          sourceRecordId: `context-${campaignId}`,
          sourceAsOfDate: AS_OF,
          sourceUpdatedAt: `${AS_OF}T01:00:00.000Z`,
          sourceHash:
            campaignId === "campaign-a" ? "a".repeat(64) : "b".repeat(64),
        },
      },
    ]),
  );
}

function automaticCampaignContext(
  contextTrust: "medium" | "high",
): CampaignContextLabelMap {
  return new Map([
    [
      "campaign-a",
      {
        kind: "main",
        testDimension: null,
        contextTrust,
        provenance: {
          mode: "automatic",
          source: "system_inferred",
          campaignId: "campaign-a",
          kind: "main",
          testDimension: null,
          contextTrust,
          sourceRecordType: "engine_v3_campaign_context_daily",
          sourceRecordId: `context-campaign-a-${contextTrust}`,
          sourceAsOfDate: AS_OF,
          sourceUpdatedAt: `${AS_OF}T01:00:00.000Z`,
          sourceHash:
            contextTrust === "high" ? "c".repeat(64) : "d".repeat(64),
        },
      },
    ],
  ]);
}

/**
 * D118 — an Ad's role-dependent authority reads its OWN ad set's role; a
 * trusted campaign no longer passes it down. "Fully trusted" fixtures name the
 * ad set's declaration, built through the production projection.
 */
function declaredAdsetRoles(
  adIds: readonly string[],
  role: "main" | "test" = "main",
): CampaignContextLabelMap {
  return new Map(
    adIds.map((adId) => [
      adsetRoleKey("act-1", `adset-${adId}`),
      declaredEntityRoleEntry({
        mode: "automatic",
        declaration: {
          id: `declaration-adset-${adId}`,
          businessId: BUSINESS_ID,
          providerAccountId: "act-1",
          entityType: "adset",
          entityId: `adset-${adId}`,
          parentCampaignId: "campaign-a",
          event: "declare",
          declaredRole: role,
          effectiveFrom: AS_OF,
          declaredAt: `${AS_OF}T00:30:00.000Z`,
          declaredBy: "operator-1",
          reason: null,
          contractVersion: ENTITY_ROLE_DECLARATION_CONTRACT_VERSION,
        },
      }),
    ]),
  );
}

function hydrationReceipt(input: {
  adIds: string[];
  authoritative?: boolean;
}): AdDecisionHydrationReceipt {
  const adIds = [...input.adIds].sort();
  const manifestHash = hashAdDecisionIdentityManifest({
    businessId: BUSINESS_ID,
    providerAccountId: "act-1",
    asOfDate: AS_OF,
    adIds,
  });
  const authoritative = input.authoritative ?? true;
  return {
    contractVersion: AD_DECISION_HYDRATION_RECEIPT_CONTRACT_VERSION,
    businessId: BUSINESS_ID,
    providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
    providerAccountId: "act-1",
    scopeType: "account",
    scopeId: "act-1",
    asOfDate: AS_OF,
    decisionCutoff: `${AS_OF}T03:10:00.000Z`,
    sourceRunId: "00000000-0000-4000-8000-000000000749",
    sourceObservedAt: `${AS_OF}T02:00:00.000Z`,
    sourceCapturedAt: `${AS_OF}T02:01:00.000Z`,
    sourcePayloadCapturedAt: `${AS_OF}T02:01:00.000Z`,
    sourceManifestKind: null,
    sourceRunHash: "a".repeat(64),
    sourcePayloadHash: "b".repeat(64),
    sourceExpectedRowCount: adIds.length,
    sourcePersistedRowCount: adIds.length,
    expectedAdCount: adIds.length,
    expectedAdIds: adIds,
    expectedManifestHash: manifestHash,
    hydratedAdCount: adIds.length,
    hydratedManifestHash: manifestHash,
    sourceComplete: authoritative,
    hydrationComplete: authoritative,
    authoritativeForPrune: authoritative,
    reason: authoritative ? null : "source_receipt_unproven",
  };
}

function hardScaleDecision(input: { creativeId: string }): DecisionOutput {
  return {
    creativeId: input.creativeId,
    creativeName: "Shared creative",
    label: "scale",
    reason: "Controlled native-ad producer test decision.",
    confidence: 80,
    truthSource: "commercial_truth",
    effectiveTargetRoas: 2,
    ratioToTarget: 1.5,
    badges: [
      {
        type: "pending_transition",
        label: "Hard action pending.",
        severity: "info",
      },
    ],
    metrics: { spend: 100, purchases: 4, roas: 3, recent7dRoas: 3 },
    preAuthorityLabel: "scale",
    authorityBlocker: null,
    engineVersion: "legacy-resolver-epoch",
    generatedAt: `${AS_OF}T03:00:00.000Z`,
  };
}

function hardCutDecision(input: { creativeId: string }): DecisionOutput {
  return {
    creativeId: input.creativeId,
    creativeName: "Shared creative",
    label: "cut",
    reason: "Mature target-relative loss.",
    confidence: 80,
    truthSource: "commercial_truth",
    effectiveTargetRoas: 2,
    ratioToTarget: 0.4,
    badges: [],
    metrics: { spend: 500, purchases: 4, roas: 0.8, recent7dRoas: 0.8 },
    preAuthorityLabel: "cut",
    authorityBlocker: null,
    blockedActionType: null,
    engineVersion: "legacy-resolver-epoch",
    generatedAt: `${AS_OF}T03:00:00.000Z`,
  };
}

describe("native ad decision computation", () => {
  it("persists an engine-authorized cut when target age is the only advisory", () => {
    const adId = "ad-old-target-cut";
    const profile = makeAccountDecisionProfile({
      asOfDate: AS_OF,
      quality: {
        commercialTruthReady: true,
        commercialTruthFreshness: "stale",
        calibrationReady: true,
        metaAovQuality: "ready",
        thresholdQuality: "ready",
      },
    });
    const previousLabels = new Map([
      [
        `${BUSINESS_ID}\u0000${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000${adId}\u0000account\u0000*`,
        {
          businessId: BUSINESS_ID,
          providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
          providerAccountId: "act-1",
          decisionEntityType: "ad" as const,
          decisionEntityId: adId,
          sourceSnapshotId: "snapshot-prior-cut",
          sourceEvaluationId: "evaluation-prior-cut",
          sourceEngineVersion: NATIVE_AD_ENGINE_VERSION,
          sourceAsOfDate: "2026-07-11",
          sourceComputedAt: "2026-07-11T03:15:00.000Z",
          sourceInputHash: "a".repeat(64),
          sourceDecisionHash: "b".repeat(64),
          publishedLabel: "keep" as const,
          rawLabel: "cut" as const,
        },
      ],
    ]);
    const [computation] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [adInput({ adId, campaignId: "campaign-a" })],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles([adId]),
      previousLabels,
      resolveDecision: (resolverInput) =>
        hardCutDecision({ creativeId: resolverInput.creativeId }),
    });
    if (!computation) throw new Error("Expected native Ad computation.");

    const payload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000741",
      scope: profile.scope,
      computation,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000742",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "1".repeat(64),
        decisionHash: "2".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:10:00.000Z`,
    });

    expect(payload).toMatchObject({
      label: "cut",
      raw_label: "cut",
      pre_authority_label: "cut",
      authority_blocker: null,
      blocked_action_type: null,
      authorized_action: "cut",
    });
  });

  it("keeps a confirmed medium-context Cut review-only while high context remains authorized", () => {
    const profile = makeAccountDecisionProfile({
      asOfDate: AS_OF,
      scope: { type: "account", id: "act-1" },
    });
    const adId = "ad-context-cut";
    const stabilityKey = `${BUSINESS_ID}\u0000${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000${adId}\u0000account\u0000act-1`;
    const previousLabels = new Map([
      [
        stabilityKey,
        {
          businessId: BUSINESS_ID,
          providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
          providerAccountId: "act-1",
          decisionEntityType: "ad" as const,
          decisionEntityId: adId,
          sourceSnapshotId: "snapshot-prior-context-cut",
          sourceEvaluationId: "evaluation-prior-context-cut",
          sourceEngineVersion: NATIVE_AD_ENGINE_VERSION,
          sourceAsOfDate: "2026-07-11",
          sourceComputedAt: "2026-07-11T03:15:00.000Z",
          sourceInputHash: "c".repeat(64),
          sourceDecisionHash: "d".repeat(64),
          publishedLabel: "keep" as const,
          rawLabel: "cut" as const,
        },
      ],
    ]);
    const compute = (contextTrust: "medium" | "high") => {
      const computation = computeNativeAdDecisions({
        businessId: BUSINESS_ID,
        profile,
        dataHealth: makeDataHealth(),
        adInputs: [adInput({ adId, campaignId: "campaign-a" })],
        campaignContextMode: "automatic",
        campaignContextById: automaticCampaignContext(contextTrust),
        // D118 — the trusted case names the Ad's own ad set role; the campaign
        // context alone no longer reaches an Ad as authority.
        adsetRoleByKey:
          contextTrust === "high" ? declaredAdsetRoles([adId]) : undefined,
        previousLabels,
        resolveDecision: (resolverInput) =>
          hardCutDecision({ creativeId: resolverInput.creativeId }),
      })[0];
      if (!computation) throw new Error("Expected context Cut computation.");
      return computation;
    };

    const medium = compute("medium");
    expect(medium).toMatchObject({
      rawLabel: "cut",
      hysteresisSuppressed: false,
      decision: {
        label: "cut",
        preAuthorityLabel: "cut",
        authorityBlocker: "campaign_context",
        blockedActionType: "cut",
      },
    });
    expect(
      medium.decision.badges.map((badge) => badge.type),
    ).toEqual(
      expect.arrayContaining([
        "campaign_context_low_confidence",
        "stop_loss_review",
      ]),
    );
    const mediumPayload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000765",
      scope: profile.scope,
      computation: medium,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000766",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "e".repeat(64),
        decisionHash: "f".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:20:00.000Z`,
    });
    expect(mediumPayload).toMatchObject({
      label: "cut",
      raw_label: "cut",
      authority_blocker: "campaign_context",
      blocked_action_type: "cut",
      authorized_action: null,
    });

    const high = compute("high");
    expect(high.decision).toMatchObject({
      label: "cut",
      authorityBlocker: null,
      blockedActionType: null,
    });
    const highPayload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000767",
      scope: profile.scope,
      computation: high,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000768",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "1".repeat(64),
        decisionHash: "2".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:20:00.000Z`,
    });
    expect(highPayload.authorized_action).toBe("cut");
  });

  it("publishes a low-peer commercial stop-loss only after a later-date confirmation", () => {
    const adId = "ad-commercial-stop-loss";
    const baseProfile = makeAccountDecisionProfile({
      asOfDate: AS_OF,
      scope: { type: "account", id: "act-1" },
      thresholds: { bottomQuartileRatio: null },
      hardActionEligibility: {
        scale: false,
        cut: true,
        refresh: false,
        reason: "scale calibration remains below its action floor",
        reasons: {
          scale: "scale calibration remains below its action floor",
          cut: null,
          refresh: "refresh calibration remains below its action floor",
        },
      },
    });
    const profile = {
      ...baseProfile,
      spendUnitEvidence: {
        ...baseProfile.spendUnitEvidence,
        targetRoas: 2,
        breakEvenRoas: 1.5,
      },
    };
    const input = {
      ...adInput({ adId, campaignId: "campaign-a" }),
      spend: 900,
      purchases: 3,
      purchaseValue: 540,
      roas: 0.6,
      cpa: 300,
      linkClicks: 200,
      landingPageViews: 180,
      addToCart: 30,
      initiateCheckout: 9,
      recent7dSpend: 210,
      recent7dPurchases: 1,
      recent7dRoas: 0.55,
      targetRoas: 2,
      breakevenRoas: 1.5,
    };
    const first = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [input],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles([adId]),
      previousLabels: new Map(),
    })[0];
    if (!first) throw new Error("Expected first stop-loss computation.");

    expect(first).toMatchObject({
      rawLabel: "cut",
      hysteresisSuppressed: true,
      decision: {
        label: "keep",
        preAuthorityLabel: "cut",
        authorityBlocker: null,
        blockedActionType: "cut",
      },
    });
    const firstPayload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000761",
      scope: profile.scope,
      computation: first,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000762",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "5".repeat(64),
        decisionHash: "6".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:10:00.000Z`,
    });
    expect(firstPayload).toMatchObject({
      label: "keep",
      raw_label: "cut",
      blocked_action_type: "cut",
      authorized_action: null,
    });

    const stabilityKey = `${BUSINESS_ID}\u0000${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000${adId}\u0000account\u0000act-1`;
    const second = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [input],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles([adId]),
      previousLabels: new Map([
        [
          stabilityKey,
          {
            businessId: BUSINESS_ID,
            providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
            providerAccountId: "act-1",
            decisionEntityType: "ad" as const,
            decisionEntityId: adId,
            sourceSnapshotId: "snapshot-prior-stop-loss",
            sourceEvaluationId: "evaluation-prior-stop-loss",
            sourceEngineVersion: NATIVE_AD_ENGINE_VERSION,
            sourceAsOfDate: "2026-07-11",
            sourceComputedAt: "2026-07-11T03:15:00.000Z",
            sourceInputHash: "7".repeat(64),
            sourceDecisionHash: "8".repeat(64),
            publishedLabel: "keep" as const,
            rawLabel: "cut" as const,
          },
        ],
      ]),
    })[0];
    if (!second) throw new Error("Expected confirmed stop-loss computation.");
    expect(second).toMatchObject({
      rawLabel: "cut",
      hysteresisSuppressed: false,
      decision: {
        label: "cut",
        preAuthorityLabel: "cut",
        authorityBlocker: null,
        blockedActionType: null,
      },
    });
    const secondPayload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000763",
      scope: profile.scope,
      computation: second,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000764",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "9".repeat(64),
        decisionHash: "a".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:20:00.000Z`,
    });
    expect(secondPayload).toMatchObject({
      label: "cut",
      raw_label: "cut",
      blocked_action_type: null,
      authorized_action: "cut",
    });
    expect(READ_PREVIOUS_PUBLISHED_AD_LABELS_QUERY).toContain(
      "snapshot.as_of_date < $4::date",
    );
  });

  it("keeps a present-day dimension-only ad when profile context is incomplete", async () => {
    const groups = await resolveNativeAdDecisionProfileGroups({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      adInputs: [
        adInput({
          adId: "ad-no-profile-context",
          campaignId: "campaign-a",
          metricsObserved: false,
          optimizationGoal: null,
          customEventType: null,
        }),
      ],
      flags: nativeFlags(),
      dataSource: {
        async getNativeAdCalibrationCell() {
          throw new Error("Calibration lookup must not run without context.");
        },
        async getNativeTargetAuthorityAsOf() {
          throw new Error("Target lookup must not run without context.");
        },
        async getNativeCalibrationRowId() {
          throw new Error("Lineage lookup must not run without context.");
        },
      },
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      calibrationRowId: null,
      blocker: "native_ad_profile_context_missing:optimization_context",
      profile: { profileType: "native_ad_soft_only" },
      adInputs: [{ adId: "ad-no-profile-context" }],
    });
  });

  it("classifies non-purchase optimization as out of scope without a calibration lookup", async () => {
    const getNativeAdCalibrationCell = vi.fn(async () => null);
    const groups = await resolveNativeAdDecisionProfileGroups({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      adInputs: [
        adInput({
          adId: "ad-traffic",
          campaignId: "campaign-traffic",
          objective: "OUTCOME_TRAFFIC",
          optimizationGoal: "LINK_CLICKS",
          customEventType: null,
          effectiveCohort: "traffic",
        }),
      ],
      flags: nativeFlags(),
      dataSource: {
        getNativeAdCalibrationCell,
        async getNativeTargetAuthorityAsOf() {
          throw new Error("Target lookup must not run outside purchase scope.");
        },
        async getNativeCalibrationRowId() {
          throw new Error(
            "Lineage lookup must not run outside purchase scope.",
          );
        },
      },
    });
    expect(getNativeAdCalibrationCell).not.toHaveBeenCalled();
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.blocker).toBe(
      "native_ad_profile_unready:native_non_purchase_roas_unsupported",
    );
    const decisions = computeSoftOnlyNativeAdDecisions({
      businessId: BUSINESS_ID,
      blocker: group.blocker!,
      profile: group.profile,
      adInputs: group.adInputs,
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels: new Map(),
      evaluatedAt: `${AS_OF}T03:10:00.000Z`,
    });
    expect(decisions[0]?.decision).toMatchObject({
      label: "out_of_scope",
      preAuthorityLabel: "out_of_scope",
      authorityBlocker: null,
      confidence: 40,
      blockedActionType: null,
      blockers: [
        expect.objectContaining({ predicate: "native_ad_purchase_roas_scope" }),
      ],
    });
  });

  it("persists ready groups while emitting an explicit non-hard row for an unready dimension-only group", async () => {
    const readyCell = readyNativeCalibrationCell();
    const calibrationCalls: string[] = [];
    const profileDataSource = {
      async getNativeAdCalibrationCell(query: { optimizationContext: string }) {
        calibrationCalls.push(query.optimizationContext);
        return query.optimizationContext === readyCell?.key.optimizationContext
          ? readyCell
          : null;
      },
      async getNativeTargetAuthorityAsOf() {
        return TARGET_AUTHORITY;
      },
      async getNativeCalibrationRowId() {
        return NATIVE_CALIBRATION_ROW_ID;
      },
    };
    const inputs = [
      adInput({ adId: "ad-ready", campaignId: "campaign-a" }),
      adInput({
        adId: "ad-unready",
        campaignId: "campaign-b",
        metricsObserved: false,
        optimizationGoal: "VALUE",
      }),
    ];

    const groups = await resolveNativeAdDecisionProfileGroups({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      adInputs: inputs,
      flags: nativeFlags(),
      dataSource: profileDataSource,
    });
    const readyGroup = groups.find((group) => group.blocker === null);
    const softGroup = groups.find((group) => group.blocker !== null);
    expect(readyGroup).toMatchObject({
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      blocker: null,
    });
    expect(softGroup).toMatchObject({
      calibrationRowId: null,
      blocker: "native_ad_profile_unready:native_calibration_missing",
      profile: {
        profileType: "native_ad_soft_only",
        hardActionEligibility: {
          scale: false,
          cut: false,
          refresh: false,
        },
      },
    });
    expect(calibrationCalls).toHaveLength(2);
    if (!readyGroup || "profileType" in readyGroup.profile || !readyCell) {
      throw new Error("Ready native profile fixture did not resolve.");
    }
    if (!softGroup || !("profileType" in softGroup.profile)) {
      throw new Error("Soft-only native profile fixture did not resolve.");
    }
    const previousLabels = new Map<string, never>();
    const readyDecisions = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile: readyGroup.profile,
      dataHealth: buildNativeAdDataHealth({
        calibrationCell: readyGroup.calibrationCell,
        blocker: readyGroup.blocker,
        adInputs: readyGroup.adInputs,
        previousLabels,
        scope: readyGroup.profile.scope,
        evaluatedAt: `${AS_OF}T03:10:00.000Z`,
      }),
      adInputs: readyGroup.adInputs,
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels,
      resolveDecision: (resolverInput) => ({
        ...hardScaleDecision({ creativeId: resolverInput.creativeId }),
        label: "keep",
        preAuthorityLabel: "keep",
        confidence: 60,
      }),
    });
    const siteIssueDecisions = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile: readyGroup.profile,
      dataHealth: buildNativeAdDataHealth({
        calibrationCell: readyGroup.calibrationCell,
        blocker: readyGroup.blocker,
        adInputs: readyGroup.adInputs,
        previousLabels,
        scope: readyGroup.profile.scope,
        evaluatedAt: `${AS_OF}T03:10:00.000Z`,
      }),
      adInputs: readyGroup.adInputs,
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels,
      resolveDecision: (resolverInput) => ({
        ...hardScaleDecision({ creativeId: resolverInput.creativeId }),
        label: "diagnose",
        preAuthorityLabel: "diagnose",
        reason: "Landing page issue: Link-to-LPV collapsed.",
        badges: [
          {
            type: "landing_page_issue",
            label: "Landing page issue",
            severity: "warning",
          },
        ],
      }),
    });
    expect(siteIssueDecisions[0]?.decision).toMatchObject({
      label: "keep",
      preAuthorityLabel: "keep",
      authorityBlocker: null,
      reason:
        "[Keep Ad; investigate landing page] Landing page issue: Link-to-LPV collapsed.",
    });
    const softDecisions = computeSoftOnlyNativeAdDecisions({
      businessId: BUSINESS_ID,
      blocker: softGroup.blocker!,
      profile: softGroup.profile,
      adInputs: softGroup.adInputs,
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels,
      evaluatedAt: `${AS_OF}T03:10:00.000Z`,
    });
    expect(softDecisions).toHaveLength(1);
    expect(softDecisions[0]?.decision).toMatchObject({
      label: "diagnose",
      preAuthorityLabel: "diagnose",
      authorityBlocker: "native_profile_unavailable",
      confidence: 0,
      blockedActionType: null,
      blockers: [
        expect.objectContaining({ predicate: "native_ad_profile_ready" }),
      ],
    });
    expect(softDecisions[0]?.decision.badges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "native_calibration_unavailable" }),
        expect.objectContaining({ type: "ad_metrics_unavailable" }),
      ]),
    );

    const snapshotRows = [
      toNativeSnapshotPayload({
        businessId: BUSINESS_ID,
        asOf: AS_OF,
        jobRunId: "00000000-0000-4000-8000-000000000741",
        scope: readyGroup.profile.scope,
        computation: readyDecisions[0]!,
        stored: {
          evaluationId: "00000000-0000-4000-8000-000000000742",
          providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
          providerAccountId: "act-1",
          decisionEntityId: "ad-ready",
          inputHash: "1".repeat(64),
          decisionHash: "2".repeat(64),
        },
        calibrationRowId: readyGroup.calibrationRowId,
        hardActionEligibility: readyGroup.profile.hardActionEligibility,
        computedAt: `${AS_OF}T03:10:00.000Z`,
      }),
      toNativeSnapshotPayload({
        businessId: BUSINESS_ID,
        asOf: AS_OF,
        jobRunId: "00000000-0000-4000-8000-000000000741",
        scope: softGroup.profile.scope,
        computation: softDecisions[0]!,
        stored: {
          evaluationId: "00000000-0000-4000-8000-000000000743",
          providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
          providerAccountId: "act-1",
          decisionEntityId: "ad-unready",
          inputHash: "3".repeat(64),
          decisionHash: "4".repeat(64),
        },
        calibrationRowId: softGroup.calibrationRowId,
        hardActionEligibility: softGroup.profile.hardActionEligibility,
        computedAt: `${AS_OF}T03:10:00.000Z`,
      }),
    ];
    expect(snapshotRows.map((row) => row.calibration_row_id)).toEqual([
      NATIVE_CALIBRATION_ROW_ID,
      null,
    ]);
    expect(snapshotRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pre_authority_label: "keep",
          authority_blocker: null,
        }),
        expect.objectContaining({
          pre_authority_label: "diagnose",
          authority_blocker: "native_profile_unavailable",
        }),
      ]),
    );
    const persisted = await upsertNativeAdDecisionSnapshots(
      snapshotRows,
      fakeDb([
        {
          id: "snapshot-ready",
          provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
          provider_account_id: "act-1",
          decision_entity_type: "ad",
          decision_entity_id: "ad-ready",
          scope_type: "account",
          scope_id: "act-1",
          label: readyDecisions[0]!.decision.label,
          confidence: readyDecisions[0]!.decision.confidence,
        },
        {
          id: "snapshot-unready",
          provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
          provider_account_id: "act-1",
          decision_entity_type: "ad",
          decision_entity_id: "ad-unready",
          scope_type: "account",
          scope_id: "act-1",
          label: "diagnose",
          confidence: 0,
        },
      ]),
    );
    expect(Array.from(persisted.keys()).sort()).toEqual([
      `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-ready\u0000account\u0000act-1`,
      `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-unready\u0000account\u0000act-1`,
    ]);
  });

  it("keeps shared-creative ads separate across context and hysteresis memory", () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const previousLabels = new Map([
      [
        `${BUSINESS_ID}\u0000${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-a\u0000account\u0000*`,
        {
          businessId: BUSINESS_ID,
          providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
          providerAccountId: "act-1",
          decisionEntityType: "ad" as const,
          decisionEntityId: "ad-a",
          sourceSnapshotId: "snapshot-a",
          sourceEvaluationId: "evaluation-a",
          sourceEngineVersion: NATIVE_AD_ENGINE_VERSION,
          sourceAsOfDate: "2026-07-11",
          sourceComputedAt: "2026-07-11T03:15:00.000Z",
          sourceInputHash: "1".repeat(64),
          sourceDecisionHash: "2".repeat(64),
          publishedLabel: "keep" as const,
          rawLabel: "scale" as const,
        },
      ],
    ]);

    const result = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [
        adInput({ adId: "ad-b", campaignId: "campaign-b" }),
        adInput({ adId: "ad-a", campaignId: "campaign-a" }),
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels,
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });

    expect(result.map((row) => row.input.adId)).toEqual(["ad-a", "ad-b"]);
    expect(result.map((row) => row.input.creativeId)).toEqual([
      "shared-creative",
      "shared-creative",
    ]);
    expect(result[0]).toMatchObject({
      decision: { decisionEntityId: "ad-a", label: "scale" },
      hysteresisSuppressed: false,
      campaignContext: { sourceRecordId: "context-campaign-a" },
      priorHysteresis: {
        source: "persisted_evaluation",
        sourceDecisionEntityId: "ad-a",
      },
    });
    expect(result[1]).toMatchObject({
      decision: {
        decisionEntityId: "ad-b",
        label: "keep",
        blockedActionType: "scale",
      },
      hysteresisSuppressed: true,
      campaignContext: { sourceRecordId: "context-campaign-b" },
      priorHysteresis: { source: "none", sourceDecisionEntityId: "ad-b" },
    });
  });

  it("keeps an ad with no creative grouping and fails missing metrics closed", () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const [result] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [
        adInput({
          adId: "ad-no-creative",
          campaignId: "campaign-a",
          creativeId: null,
          metricsObserved: false,
        }),
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles(["ad-no-creative"]),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });

    expect(result?.input.creativeId).toBeNull();
    expect(result?.decision).toMatchObject({
      decisionEntityId: "ad-no-creative",
      creativeId: null,
      label: "diagnose",
      preAuthorityLabel: "scale",
      authorityBlocker: "native_metrics_unavailable",
      blockedActionType: "scale",
      engineVersion: NATIVE_AD_ENGINE_VERSION,
    });
    expect(result?.decision.badges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "ad_metrics_unavailable" }),
      ]),
    );
    if (!result) throw new Error("Expected missing-metrics computation.");
    const persist = (computation: typeof result) => toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000755",
      scope: profile.scope,
      computation,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000756",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: "ad-no-creative",
        inputHash: "7".repeat(64),
        decisionHash: "8".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:10:00.000Z`,
    });
    // An empty rollup uses resolver zeros to fail closed, but those zeros are
    // not measurements. A finalized Ad row containing measured zero is.
    expect(persist(result)).toMatchObject({ spend: null, purchases: null });
    expect(persist({ ...result, input: { ...result.input,
      spend: 0, purchases: 0,
      metricEvidence: { ...result.input.metricEvidence,
        sourceRowCount: 1, performanceMetricsObserved: true },
    } })).toMatchObject({ spend: 0, purchases: 0 });
  });

  it("preserves the first campaign authority blocker when metrics are also unavailable", () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const [result] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [
        adInput({
          adId: "ad-multi-blocked",
          campaignId: "campaign-unclassified",
          metricsObserved: false,
        }),
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: new Map(),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });

    expect(result?.decision).toMatchObject({
      label: "diagnose",
      preAuthorityLabel: "scale",
      authorityBlocker: "campaign_context",
      blockedActionType: "scale",
    });
  });

  it("does not turn a hard pre-authority label into executable authority", () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const [computation] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [
        adInput({
          adId: "ad-review-only",
          campaignId: "campaign-unclassified",
        }),
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: new Map(),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });
    if (!computation) throw new Error("Expected native Ad computation.");
    const heldHardComputation = {
      ...computation,
      rawLabel: "scale" as const,
      decision: {
        ...computation.decision,
        label: "diagnose" as const,
        preAuthorityLabel: "scale" as const,
        authorityBlocker: "campaign_context" as const,
        blockedActionType: "scale" as const,
      },
    };

    const payload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000741",
      scope: profile.scope,
      computation: heldHardComputation,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000742",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: "ad-review-only",
        inputHash: "1".repeat(64),
        decisionHash: "2".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:10:00.000Z`,
    });

    expect(payload).toMatchObject({
      pre_authority_label: "scale",
      authority_blocker: "campaign_context",
      raw_label: "scale",
      authorized_action: null,
    });
  });

  it("does not authorize a hard raw label while hysteresis publishes keep", () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const [computation] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [adInput({ adId: "ad-pending", campaignId: "campaign-a" })],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles(["ad-pending"]),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });
    if (!computation) throw new Error("Expected native Ad computation.");

    const payload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000751",
      scope: profile.scope,
      computation,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000752",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: "ad-pending",
        inputHash: "3".repeat(64),
        decisionHash: "4".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:10:00.000Z`,
    });

    expect(payload).toMatchObject({
      label: "keep",
      raw_label: "scale",
      authority_blocker: null,
      blocked_action_type: "scale",
      authorized_action: null,
    });
    expect(payload.badges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "pending_transition" }),
      ]),
    );
  });

  it("keeps legacy creative lifecycle and ranking overlays out of resolver authority", () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const base = adInput({ adId: "ad-overlay", campaignId: "campaign-a" });
    // One creative can back many ads, so its fatigue verdict is not this ad's.
    // The overlay is deliberately loud: a "fatigued" creative that has sailed
    // past its peak, on an ad whose own 28d/7d bands show no decay at all.
    const source = {
      ...base,
      fatigueStatus: "fatigued" as const,
      lifecyclePosition: "past_peak_natural" as const,
      creativeEvidence: {
        ...base.creativeEvidence,
        fatigueStatus: "fatigued" as const,
        lifecyclePosition: "past_peak_natural" as const,
        daysSincePeak: 12,
        peakRoas30d: 6.4,
        qualityRanking: "above_average" as const,
        creativeFormat: "carousel" as const,
      },
    };
    const resolveDecision = vi.fn((resolverInput) => {
      expect(resolverInput).toMatchObject({
        // Ad-grain: no 14/14 disjoint bands were materialized for this ad, so
        // the ad-level contract WITHHOLDS a verdict rather than inheriting the
        // creative's. "unknown" is still not "fatigued" — which is the whole
        // point of this test: the loud creative overlay does not bind the ad.
        fatigueStatus: "unknown",
        lifecyclePosition: "insufficient_history",
        daysSincePeak: null,
        peakRoas30d: null,
        qualityRanking: null,
        engagementRateRanking: null,
        conversionRateRanking: null,
        creativeFormat: null,
      });
      return hardScaleDecision({ creativeId: resolverInput.creativeId });
    });
    const dataHealth = buildNativeAdDataHealth({
      calibrationCell: readyNativeCalibrationCell(),
      blocker: null,
      adInputs: [source],
      previousLabels: new Map(),
      scope: { type: "account", id: "act-1" },
      evaluatedAt: `${AS_OF}T03:10:00.000Z`,
    });

    computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth,
      adInputs: [source],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels: new Map(),
      resolveDecision,
    });

    expect(resolveDecision).toHaveBeenCalledOnce();
    expect(dataHealth.lifecycle).toMatchObject({
      fallbackMode: "insufficient",
    });
    expect(dataHealth.lifecycle.note).toContain("explanation-only");
  });

  it("builds independent change events for ads that share one creative", () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const decisions = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [
        adInput({ adId: "ad-a", campaignId: "campaign-a" }),
        adInput({ adId: "ad-b", campaignId: "campaign-b" }),
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });
    const previousSnapshots = new Map([
      [
        `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-a\u0000account\u0000${profile.scope.id}`,
        { id: "old-a", label: "diagnose" as const, confidence: 40 },
      ],
      [
        `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-b\u0000account\u0000${profile.scope.id}`,
        { id: "old-b", label: "diagnose" as const, confidence: 40 },
      ],
    ]);
    const currentSnapshots = new Map([
      [
        `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-a\u0000account\u0000${profile.scope.id}`,
        { id: "new-a", label: "keep" as const, confidence: 80 },
      ],
      [
        `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-b\u0000account\u0000${profile.scope.id}`,
        { id: "new-b", label: "keep" as const, confidence: 80 },
      ],
    ]);

    const events = buildNativeAdDecisionChangeEvents({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "job-1",
      scope: profile.scope,
      decisions,
      previousSnapshots,
      currentSnapshots,
    });

    expect(events.map((event) => event.decision_entity_id)).toEqual([
      "ad-a",
      "ad-b",
    ]);
    expect(events.map((event) => event.creative_id)).toEqual([
      "shared-creative",
      "shared-creative",
    ]);
    expect(new Set(events.map((event) => event.decision_snapshot_id))).toEqual(
      new Set(["new-a", "new-b"]),
    );
  });
});

function snapshotPayload(): NativeSnapshotPayloadRow {
  return {
    business_ref_id: "00000000-0000-4000-8000-000000000001",
    business_id: BUSINESS_ID,
    provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
    provider_account_id: "act-1",
    decision_entity_type: "ad",
    decision_entity_id: "ad-a",
    ad_id: "ad-a",
    creative_id: "shared-creative",
    as_of_date: AS_OF,
    engine_version: NATIVE_AD_ENGINE_VERSION,
    scope_type: "account",
    scope_id: "act-1",
    label: "keep",
    raw_label: "scale",
    pre_authority_label: "scale",
    authority_blocker: null,
    confidence: 70,
    truth_source: "commercial_truth",
    effective_target_roas: 2,
    ratio_to_target: 1.5,
    badges: [],
    reason: "Pending hard action.",
    spend: 100,
    purchases: 4,
    roas: 3,
    recent7d_roas: 3,
    label_transform: null,
    blocked_action_type: "scale",
    authorized_action: null,
    job_run_id: "00000000-0000-4000-8000-000000000002",
    creative_evidence_lifecycle_row_id: null,
    calibration_row_id: "00000000-0000-4000-8000-000000000004",
    evaluation_id: "00000000-0000-4000-8000-000000000003",
    input_hash: "1".repeat(64),
    decision_hash: "2".repeat(64),
    computed_at: `${AS_OF}T03:00:00.000Z`,
  };
}

function fakeDb(rows: Record<string, unknown>[]): DbClient {
  const query = vi.fn(async () => rows);
  return Object.assign(vi.fn(), { query }) as unknown as DbClient;
}

describe("native ad producer persistence contract", () => {
  it("records the selected calibration publication in the terminal decision receipt without changing snapshots", async () => {
    const cell = readyNativeCalibrationCell();
    const jobRunId = "00000000-0000-4000-8000-000000000751";
    const calibrationRunId = "00000000-0000-4000-8000-000000000752";
    const evaluationId = "00000000-0000-4000-8000-000000000753";
    const cutoff = `${AS_OF}T03:10:00.000Z`;
    const sourcePublication = {
      contractVersion: NATIVE_PUBLICATION_OBSERVATION_CONTRACT,
      status: "observed",
      fingerprint: "a".repeat(64),
      surfaces: NATIVE_PUBLICATION_SURFACES.map((surface) => ({
        surface, finalized: 14, absent: 75, provisional: 1, invalid: 0,
      })),
    };
    const calibrationReceipt = {
      provider_account_ref_id: cell.key.providerAccountRefId,
      provider_account_id: cell.key.providerAccountId,
      batch_id: cell.batchId,
      input_manifest_hash: cell.batchInputManifestHash,
      source_manifest_hash: cell.sourceManifestHash,
      cell_set_hash: cell.batchCellSetHash,
      generation_content_hash: "f".repeat(64),
      source_publication: sourcePublication,
    };
    const ad = adInput({ adId: "publication-receipt-ad", campaignId: "campaign-a" });
    const hydration = hydrationReceipt({ adIds: [ad.adId] });
    const schema = vi.spyOn(evaluationStore, "inspectEvaluationStoreSchemaCapability")
      .mockResolvedValue({ ready: true, missing: [] });
    const ready = vi.spyOn(evaluationStore, "assertEvaluationStoreSchemaReady").mockResolvedValue(undefined);
    const persistEvaluations = vi.spyOn(evaluationStore, "persistAdDecisionEvaluations")
      .mockImplementation(async ({ evaluations }) => new Map(evaluations.map(({ identity, inputHash, decisionHash }) => [
        evaluationStore.adDecisionEvaluationIdentityKey(identity), { ...identity, evaluationId, inputHash, decisionHash },
      ])));
    const campaign = vi.spyOn(campaignContextSource, "readCampaignContextMap").mockResolvedValue(new Map());
    const adset = vi.spyOn(campaignContextSource, "readAdsetRoleMap").mockResolvedValue(new Map());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(cutoff));

    async function run(enabled: boolean, calibrationFingerprint = sourcePublication.fingerprint) {
      vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED", enabled ? "true" : undefined);
      let insideTransaction = false;
      let metadata: Record<string, unknown> | undefined;
      let snapshots: NativeSnapshotPayloadRow[] = [];
      const query = vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("INSERT INTO engine_v3_job_runs") || sql.includes("SELECT id FROM engine_v3_job_runs")) return [{ id: jobRunId }];
        if (sql.includes("pg_try_advisory_xact_lock")) return [{ acquired: true }];
        if (sql.includes("ORDER BY finished_at DESC NULLS LAST, started_at DESC")) return [{ id: calibrationRunId }];
        if (sql.includes("'batches' AS batches")) {
          expect(insideTransaction).toBe(true);
          expect(params.slice(0, 4)).toEqual([calibrationRunId, BUSINESS_ID, AS_OF, NATIVE_AD_ENGINE_VERSION]);
          return [{ batches: [{ ...calibrationReceipt, source_publication: { ...sourcePublication, fingerprint: calibrationFingerprint } }] }];
        }
        if (sql === READ_NATIVE_PUBLICATION_OBSERVATION_SQL) {
          expect(insideTransaction).toBe(true);
          expect(params).toEqual([BUSINESS_ID, PROVIDER_ACCOUNT_REF_ID, ad.providerAccountId, AS_OF, cutoff]);
          return [{ fingerprint: sourcePublication.fingerprint, surfaces: sourcePublication.surfaces }];
        }
        if (sql === UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY) {
          snapshots = JSON.parse(String(params[0]));
          return snapshots.map((row) => ({ ...row, id: jobRunId }));
        }
        if (sql.includes("SET status = 'success'")) {
          expect(insideTransaction).toBe(true);
          metadata = JSON.parse(String(params[2])).metadata;
        }
        return [];
      });
      const hydrateAdDecisionInputs = vi.fn(async () => ({ inputs: [ad], receipts: [hydration], accountCoverageComplete: true }));
      const result = await runAdDecisionsJob({ businessId: BUSINESS_ID, asOf: AS_OF }, {
        db: { query } as unknown as DbClient,
        transaction: async (work) => {
          insideTransaction = true;
          try { return await work(); } finally { insideTransaction = false; }
        },
        businessGuard: async () => null,
        resolveFlags: async () => nativeFlags(),
        inspectProfileSchema: async () => ({ ready: true, missing: [] }),
        dataSource: { hydrateAdDecisionInputs },
        profileDataSource: {
          getNativeAdCalibrationCell: async () => cell,
          getNativeTargetAuthorityAsOf: async () => TARGET_AUTHORITY,
          getNativeCalibrationRowId: async () => NATIVE_CALIBRATION_ROW_ID,
        },
      });
      expect(result, result.errorMessage).toMatchObject({ status: "success", snapshotsWritten: 1 });
      expect(hydrateAdDecisionInputs).toHaveBeenCalledWith({ businessId: BUSINESS_ID, asOf: AS_OF, decisionCutoff: cutoff });
      expect(snapshots[0]?.calibration_row_id).toBe(NATIVE_CALIBRATION_ROW_ID);
      expect(query.mock.calls[1]?.[0]).toBe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      return { metadata, snapshots, calls: query.mock.calls };
    }

    try {
      const disabled = await run(false);
      const matched = await run(true);
      const changed = await run(true, "b".repeat(64));
      expect(disabled.calls.some(([sql]) => sql === READ_NATIVE_PUBLICATION_OBSERVATION_SQL)).toBe(false);
      expect(disabled.metadata).not.toHaveProperty("source_publication_receipts");
      expect(matched.metadata?.source_publication_receipts).toEqual([{
        provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
        provider_account_id: ad.providerAccountId,
        calibration_run_id: calibrationRunId,
        calibration_batch_id: cell.batchId,
        status: "matched",
        source_publication: sourcePublication,
      }]);
      expect(changed.metadata?.source_publication_receipts).toMatchObject([{ status: "publication_changed" }]);
      expect(matched.metadata?.hydration_receipts).toEqual(disabled.metadata?.hydration_receipts);
      expect(matched.snapshots).toEqual(disabled.snapshots);
      expect(changed.snapshots).toEqual(disabled.snapshots);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      for (const spy of [schema, ready, persistEvaluations, campaign, adset]) spy.mockRestore();
    }
  });
  it("persists the full hydration authority receipt needed for independent replay", () => {
    const receipt = hydrationReceipt({ adIds: ["ad-b", "ad-a"] });

    expect(persistedAdDecisionHydrationReceipt(receipt)).toEqual({
      contract_version: AD_DECISION_HYDRATION_RECEIPT_CONTRACT_VERSION,
      provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
      provider_account_id: "act-1",
      decision_cutoff: `${AS_OF}T03:10:00.000Z`,
      source_run_id: "00000000-0000-4000-8000-000000000749",
      source_observed_at: `${AS_OF}T02:00:00.000Z`,
      source_captured_at: `${AS_OF}T02:01:00.000Z`,
      source_run_hash: "a".repeat(64),
      source_payload_hash: "b".repeat(64),
      source_expected_row_count: 2,
      source_persisted_row_count: 2,
      expected_ad_count: 2,
      expected_manifest_hash: receipt.expectedManifestHash,
      hydrated_ad_count: 2,
      hydrated_manifest_hash: receipt.hydratedManifestHash,
      source_complete: true,
      hydration_complete: true,
      authoritative_for_prune: true,
      reason: null,
    });
  });

  it("rejects empty hydration unless every assigned account proves an authoritative zero set", () => {
    expect(() =>
      assertEmptyNativeAdHydrationIsAuthoritative({
        inputs: [],
        receipts: [],
        accountCoverageComplete: false,
      }),
    ).toThrow("authoritative zero-ad receipts");
    expect(() =>
      assertEmptyNativeAdHydrationIsAuthoritative({
        inputs: [],
        receipts: [hydrationReceipt({ adIds: [], authoritative: false })],
        accountCoverageComplete: false,
      }),
    ).toThrow("authoritative zero-ad receipts");
    expect(() =>
      assertEmptyNativeAdHydrationIsAuthoritative({
        inputs: [],
        receipts: [hydrationReceipt({ adIds: [] })],
        accountCoverageComplete: true,
      }),
    ).not.toThrow();
  });

  it("never prunes on an unproven receipt and accepts a proven true-empty manifest", async () => {
    const unprovenDb = fakeDb([]);
    await expect(
      pruneStaleNativeAdSnapshots(
        {
          businessId: BUSINESS_ID,
          asOf: AS_OF,
          scope: { type: "account", id: "act-1" },
          currentInputs: [],
          receipt: hydrationReceipt({ adIds: [], authoritative: false }),
        },
        unprovenDb,
      ),
    ).resolves.toMatchObject({
      prunedSnapshots: 0,
      skippedUnprovenReceiptCount: 1,
      authoritativeReceiptCount: 0,
    });
    expect(unprovenDb.query).not.toHaveBeenCalled();

    const completeDb = fakeDb([
      { pruned_snapshot_count: 2, pruned_event_count: 1 },
    ]);
    await expect(
      pruneStaleNativeAdSnapshots(
        {
          businessId: BUSINESS_ID,
          asOf: AS_OF,
          scope: { type: "account", id: "act-1" },
          currentInputs: [],
          receipt: hydrationReceipt({ adIds: [] }),
        },
        completeDb,
      ),
    ).resolves.toMatchObject({
      prunedSnapshots: 2,
      prunedEvents: 1,
      authoritativeReceiptCount: 1,
    });
    expect(completeDb.query).toHaveBeenCalledOnce();
    expect(vi.mocked(completeDb.query).mock.calls[0]?.[1]?.[6]).toBe(
      PROVIDER_ACCOUNT_REF_ID,
    );
  });

  it("reconciles the full same-day identity set even when no change remains", async () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const decisions = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [adInput({ adId: "ad-a", campaignId: "campaign-a" })],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });
    const db = fakeDb([]);
    await expect(
      reconcileNativeAdDecisionChangeEvents(
        {
          businessId: BUSINESS_ID,
          asOf: AS_OF,
          scope: { type: "account", id: "act-1" },
          decisions,
          rows: [],
        },
        db,
      ),
    ).resolves.toBe(0);
    const [, params] = vi.mocked(db.query).mock.calls[0]!;
    expect(params?.[0]).toBe("[]");
    expect(JSON.parse(String(params?.[1]))).toEqual([
      expect.objectContaining({
        provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
        provider_account_id: "act-1",
        decision_entity_id: "ad-a",
        event_date: AS_OF,
      }),
    ]);
    expect(INSERT_NATIVE_AD_DECISION_CHANGE_EVENTS_QUERY).toContain(
      "DELETE FROM engine_v3_ad_decision_events",
    );
  });

  it("reconciles large same-day identity sets in bounded SQL batches", async () => {
    const profile = makeAccountDecisionProfile({ asOfDate: AS_OF });
    const decisions = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: Array.from(
        { length: NATIVE_AD_DB_BATCH_SIZE + 1 },
        (_, index) =>
          adInput({ adId: `ad-${index + 1}`, campaignId: "campaign-a" }),
      ),
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) =>
        hardScaleDecision({ creativeId: resolverInput.creativeId }),
    });
    const previousSnapshots = new Map(
      decisions.map((decision, index) => [
        `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000${decision.input.decisionEntityId}\u0000account\u0000${profile.scope.id}`,
        {
          id: `old-${index + 1}`,
          label: "diagnose" as const,
          confidence: 40,
        },
      ]),
    );
    const currentSnapshots = new Map(
      decisions.map((decision, index) => [
        `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000${decision.input.decisionEntityId}\u0000account\u0000${profile.scope.id}`,
        {
          id: `new-${index + 1}`,
          label: "keep" as const,
          confidence: 80,
        },
      ]),
    );
    const rows = buildNativeAdDecisionChangeEvents({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "job-1",
      scope: profile.scope,
      decisions,
      previousSnapshots,
      currentSnapshots,
    });
    const routedRowIds: string[] = [];
    const query = vi.fn(async (_query: string, params?: unknown[]) => {
      const routedRows = JSON.parse(String(params?.[0])) as Array<{
        decision_entity_id: string;
      }>;
      routedRowIds.push(...routedRows.map((row) => row.decision_entity_id));
      return routedRows.map((row) => ({ id: row.decision_entity_id }));
    });
    const db = Object.assign(vi.fn(), { query }) as unknown as DbClient;

    await expect(
      reconcileNativeAdDecisionChangeEvents(
        {
          businessId: BUSINESS_ID,
          asOf: AS_OF,
          scope: profile.scope,
          decisions,
          rows,
        },
        db,
      ),
    ).resolves.toBe(NATIVE_AD_DB_BATCH_SIZE + 1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(
      query.mock.calls.map(
        ([, params]) => JSON.parse(String(params?.[1])).length,
      ),
    ).toEqual([NATIVE_AD_DB_BATCH_SIZE, 1]);
    expect(routedRowIds).toHaveLength(NATIVE_AD_DB_BATCH_SIZE + 1);
    expect(routedRowIds.at(-1)).toBe(decisions.at(-1)?.input.decisionEntityId);
  });

  it("fails the snapshot materialization when an evaluation link resolves no row", async () => {
    await expect(
      upsertNativeAdDecisionSnapshots([snapshotPayload()], fakeDb([])),
    ).rejects.toThrow(
      "Native ad snapshot linkage incomplete: expected 1, wrote 0.",
    );
  });

  it("materializes large native snapshot sets in bounded SQL batches", async () => {
    const batchSizes: number[] = [];
    const query = vi.fn(async (_sql: string, params?: unknown[]) => {
      const payload = JSON.parse(String(params?.[0])) as Array<
        Record<string, unknown>
      >;
      batchSizes.push(payload.length);
      return payload.map((row) => ({
        id: `snapshot-${String(row.decision_entity_id)}`,
        provider_account_ref_id: row.provider_account_ref_id,
        provider_account_id: row.provider_account_id,
        decision_entity_type: "ad",
        decision_entity_id: row.decision_entity_id,
        scope_type: row.scope_type,
        scope_id: row.scope_id,
        label: row.label,
        confidence: row.confidence,
      }));
    });
    const db = Object.assign(vi.fn(), { query }) as unknown as DbClient;
    const rows = Array.from(
      { length: NATIVE_AD_DB_BATCH_SIZE + 1 },
      (_, index) => ({
        ...snapshotPayload(),
        decision_entity_id: `ad-${index + 1}`,
        ad_id: `ad-${index + 1}`,
      }),
    );

    const stored = await upsertNativeAdDecisionSnapshots(rows, db);

    expect(batchSizes).toEqual([NATIVE_AD_DB_BATCH_SIZE, 1]);
    expect(stored.size).toBe(rows.length);
  });

  it("keeps snapshot identities distinct across provider references", async () => {
    const secondProviderRefId = "00000000-0000-4000-8000-000000000741";
    const rows = [
      snapshotPayload(),
      {
        ...snapshotPayload(),
        provider_account_ref_id: secondProviderRefId,
      },
    ];
    const query = vi.fn(async (_sql: string, params?: unknown[]) => {
      const payload = JSON.parse(String(params?.[0])) as Array<
        Record<string, unknown>
      >;
      return payload.map((row, index) => ({
        id: `snapshot-${index + 1}`,
        provider_account_ref_id: row.provider_account_ref_id,
        provider_account_id: row.provider_account_id,
        decision_entity_type: row.decision_entity_type,
        decision_entity_id: row.decision_entity_id,
        scope_type: row.scope_type,
        scope_id: row.scope_id,
        label: row.label,
        confidence: row.confidence,
      }));
    });
    const db = Object.assign(vi.fn(), { query }) as unknown as DbClient;

    const stored = await upsertNativeAdDecisionSnapshots(rows, db);

    expect(stored.size).toBe(2);
    expect(
      stored.get(
        `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-a\u0000account\u0000act-1`,
      )?.id,
    ).toBe("snapshot-1");
    expect(
      stored.get(
        `${secondProviderRefId}\u0000act-1\u0000ad\u0000ad-a\u0000account\u0000act-1`,
      )?.id,
    ).toBe("snapshot-2");
  });

  it("is same-row idempotent across same-day retry materialization", async () => {
    const db = fakeDb([
      {
        id: "snapshot-a",
        provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
        provider_account_id: "act-1",
        decision_entity_type: "ad",
        decision_entity_id: "ad-a",
        scope_type: "account",
        scope_id: "act-1",
        label: "keep",
        confidence: 70,
      },
    ]);

    const first = await upsertNativeAdDecisionSnapshots(
      [snapshotPayload()],
      db,
    );
    const second = await upsertNativeAdDecisionSnapshots(
      [snapshotPayload()],
      db,
    );

    const key = `${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000ad-a\u0000account\u0000act-1`;
    expect(first.get(key)?.id).toBe("snapshot-a");
    expect(second.get(key)?.id).toBe("snapshot-a");
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  it("round-trips authority provenance through the native snapshot payload", async () => {
    const row = snapshotPayload();
    row.authority_blocker = "campaign_context";
    row.authorized_action = null;
    row.raw_label = "diagnose";
    const db = fakeDb([
      {
        id: "snapshot-a",
        provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
        provider_account_id: "act-1",
        decision_entity_type: "ad",
        decision_entity_id: "ad-a",
        scope_type: "account",
        scope_id: "act-1",
        label: "keep",
        confidence: 70,
      },
    ]);

    await upsertNativeAdDecisionSnapshots([row], db);

    const [, params] = vi.mocked(db.query).mock.calls[0]!;
    expect(JSON.parse(String(params?.[0]))).toEqual([
      expect.objectContaining({
        pre_authority_label: "scale",
        authority_blocker: "campaign_context",
        raw_label: "diagnose",
        authorized_action: null,
      }),
    ]);
  });

  it("uses only parallel native tables and validates full evaluation lineage", () => {
    for (const sql of [
      UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY,
      PRUNE_STALE_NATIVE_AD_DECISION_SNAPSHOTS_QUERY,
      INSERT_NATIVE_AD_DECISION_CHANGE_EVENTS_QUERY,
      READ_PREVIOUS_PUBLISHED_AD_LABELS_QUERY,
    ]) {
      expect(sql).toContain("engine_v3_ad_decision_");
      expect(sql).not.toMatch(
        /engine_v3_decision_(snapshots|evaluations|events)/,
      );
    }
    expect(UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "evaluation.provider_account_id = payload.provider_account_id",
    );
    expect(UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "evaluation.decision_entity_id = payload.decision_entity_id",
    );
    expect(UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "evaluation.input_hash = payload.input_hash",
    );
    expect(UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "evaluation.decision_hash = payload.decision_hash",
    );
    expect(UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "pre_authority_label",
    );
    expect(UPSERT_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "authority_blocker",
    );
    expect(PRUNE_STALE_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).not.toContain(
      "creative_id = ANY",
    );
    expect(PRUNE_STALE_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "SELECT snapshot.id, snapshot.provider_account_ref_id",
    );
    expect(PRUNE_STALE_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "snapshot.provider_account_ref_id = $7::uuid",
    );
    expect(PRUNE_STALE_NATIVE_AD_DECISION_SNAPSHOTS_QUERY).toContain(
      "event.provider_account_ref_id = stale.provider_account_ref_id",
    );
  });

  it("leaves the legacy producer source unchanged and separately callable", () => {
    const legacy = readFileSync(
      "lib/creative-decision-engine/jobs/decisions-job.ts",
      "utf8",
    );
    expect(legacy).not.toContain("runAdDecisionsJob");
    expect(legacy).not.toContain("engine_v3_ad_decision_");
  });

  it("uses only the native account profile resolver and native calibration lineage", () => {
    const native = readFileSync(
      "lib/creative-decision-engine/jobs/ad-decisions-job.ts",
      "utf8",
    );
    expect(native).toContain("resolveNativeAdAccountDecisionProfile");
    expect(native).toContain("WarehouseNativeAdAccountProfileDataSource");
    expect(native).toContain("group.calibrationRowId");
    expect(native).not.toContain("resolveAccountDecisionProfile");
    expect(native).not.toContain("engine_v3_account_calibration_daily");
    expect(native).not.toContain("dataSource.getDataHealth");
  });

  it("uses one evaluatedAt instant for hydration cutoff and snapshot emission", () => {
    const native = readFileSync(
      "lib/creative-decision-engine/jobs/ad-decisions-job.ts",
      "utf8",
    );
    expect(native).toContain("const evaluatedAt = new Date().toISOString()");
    expect(native).toContain("decisionCutoff: evaluatedAt");
    expect(native).toContain("computedAt: evaluatedAt");
  });

  it("persists the attempt before native preflight and rolls work failures to the savepoint", () => {
    const native = readFileSync(
      "lib/creative-decision-engine/jobs/ad-decisions-job.ts",
      "utf8",
    );
    const capability = native.indexOf(
      "inspectEvaluationStoreSchemaCapability(db)",
    );
    const profileCapability = native.indexOf(
      "options.inspectProfileSchema ?? inspectNativeAdProfileSchemaCapability",
    );
    const jobInsert = native.indexOf("const jobRunId = await insertAdJobRun");
    const transaction = native.indexOf("const transaction =", jobInsert);
    const repeatableRead = native.indexOf(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
    );
    const savepoint = native.indexOf(
      "SAVEPOINT engine_v3_ad_decisions_job_work",
    );
    const evaluationWrite = native.indexOf("persistAdDecisionEvaluations(");
    const snapshotWrite = native.indexOf("upsertNativeAdDecisionSnapshots(");
    const rollback = native.indexOf(
      "ROLLBACK TO SAVEPOINT engine_v3_ad_decisions_job_work",
    );

    expect(capability).toBeGreaterThan(-1);
    expect(profileCapability).toBeGreaterThan(-1);
    expect(jobInsert).toBeLessThan(transaction);
    expect(transaction).toBeLessThan(repeatableRead);
    expect(repeatableRead).toBeLessThan(capability);
    expect(transaction).toBeLessThan(capability);
    expect(transaction).toBeLessThan(profileCapability);
    expect(capability).toBeLessThan(savepoint);
    expect(profileCapability).toBeLessThan(savepoint);
    expect(savepoint).toBeLessThan(evaluationWrite);
    expect(evaluationWrite).toBeLessThan(snapshotWrite);
    expect(snapshotWrite).toBeLessThan(rollback);
  });
});

describe("hard-authority source gates at the emission boundary", () => {
  /*
    A hard provider action changes an ad whose objective and optimisation goal
    decide what "better" means. Calibration already refuses a weakly observed
    day a place in its sample; before this gate the decision path could still
    authorise an action on the very same evidence, because the loader hydrated
    those values with no provenance at all.

    WHAT IS REQUIRED is that a complete provider receipt NAMED the values, not
    that the whole day was bracketed. A bracket needs an observation after the
    day ends, so the freshest day of any natural run cannot have one — and
    requiring it would make every hard output review-only, every run, forever.
  */
  const unobservedConfig = (): AdDecisionInput["configAuthority"] => ({
    ...EMPTY_HYDRATED_CONFIG_AUTHORITY,
    observedDate: "2026-07-12",
    evaluationDay: "2026-07-12",
    describesAsOfDay: true,
    observedAgeDays: 0,
    /* No receipt for the evaluation day at all: the gate's own condition. */
    currentConfigDay: null,
    currentValueEvidence: {
      ...EMPTY_HYDRATED_CONFIG_AUTHORITY.currentValueEvidence,
      observed: false,
      bracketed: false,
      weakestTier: "unknown",
    },
  });

  const pendingButObservedConfig = (): AdDecisionInput["configAuthority"] => ({
    ...observedConfigAuthority(),
    currentValueEvidence: {
      ...observedConfigAuthority().currentValueEvidence,
      observed: true,
      bracketed: false,
      weakestTier: "provider_receipt_pending_corroboration",
    },
  });

  function cutPayload(
    configAuthority: AdDecisionInput["configAuthority"],
    mutateInput: (input: AdDecisionInput) => AdDecisionInput = (value) => value,
    mutateComputation: (input: AdDecisionComputation) => AdDecisionComputation = (value) => value,
  ) {
    const adId = "ad-config-gate";
    const profile = makeAccountDecisionProfile({
      asOfDate: AS_OF,
      quality: {
        commercialTruthReady: true,
        commercialTruthFreshness: "fresh",
        calibrationReady: true,
        metaAovQuality: "ready",
        thresholdQuality: "ready",
      },
    });
    const [computation] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [
        mutateInput(
          adInput({ adId, campaignId: "campaign-a", configAuthority }),
        ),
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles([adId]),
      /* A prior published Cut, so hysteresis publishes the hard label rather
         than holding it — the gate under test is the config one, not that. */
      previousLabels: new Map([
        [
          `${BUSINESS_ID}\u0000${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000${adId}\u0000account\u0000*`,
          {
            businessId: BUSINESS_ID,
            providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
            providerAccountId: "act-1",
            decisionEntityType: "ad" as const,
            decisionEntityId: adId,
            sourceSnapshotId: "snapshot-prior-cut",
            sourceEvaluationId: "evaluation-prior-cut",
            sourceEngineVersion: NATIVE_AD_ENGINE_VERSION,
            sourceAsOfDate: "2026-07-11",
            sourceComputedAt: "2026-07-11T03:15:00.000Z",
            sourceInputHash: "a".repeat(64),
            sourceDecisionHash: "b".repeat(64),
            publishedLabel: "keep" as const,
            rawLabel: "cut" as const,
          },
        ],
      ]),
      resolveDecision: (resolverInput) =>
        hardCutDecision({ creativeId: resolverInput.creativeId }),
    });
    if (!computation) throw new Error("Expected native Ad computation.");
    return toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000751",
      scope: profile.scope,
      computation: mutateComputation(computation),
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000752",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "3".repeat(64),
        decisionHash: "4".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:10:00.000Z`,
    });
  }

  it.each([
    {
      name: "a complete-looking old day paired with a fake one-hour age",
      mutate: (value: AdDecisionInput): AdDecisionInput => ({
        ...value,
        dataFreshnessHours: 1,
        metricEvidence: {
          ...value.metricEvidence,
          sourceCoverage: {
            ...value.metricEvidence.sourceCoverage!,
            status: "complete",
            expectedThroughDay: "2026-07-10",
            coverageThroughDay: "2026-07-10",
            sourceCompletedAt: "2026-07-11T01:00:00.000Z",
          },
        },
      }),
    },
    {
      name: "a source completion before the provider-local day closed",
      mutate: (value: AdDecisionInput): AdDecisionInput => ({
        ...value,
        metricEvidence: {
          ...value.metricEvidence,
          sourceCoverage: {
            ...value.metricEvidence.sourceCoverage!,
            sourceCompletedAt: "2026-07-11T20:59:59.000Z",
          },
        },
      }),
    },
    {
      name: "a publication clock after the decision cutoff",
      mutate: (value: AdDecisionInput): AdDecisionInput => ({
        ...value,
        metricEvidence: {
          ...value.metricEvidence,
          sourceCoverage: {
            ...value.metricEvidence.sourceCoverage!,
            publishedAt: "2026-07-12T03:10:00.001Z",
          },
        },
      }),
    },
    {
      name: "a foreign coverage contract version",
      mutate: (value: AdDecisionInput): AdDecisionInput => ({
        ...value,
        metricEvidence: {
          ...value.metricEvidence,
          sourceCoverage: {
            ...value.metricEvidence.sourceCoverage!,
            contractVersion: "meta-ad-source-coverage-freshness.v0",
          } as unknown as AdDecisionInput["metricEvidence"]["sourceCoverage"],
        },
      }),
    },
  ])("NEGATIVE: refuses $name", ({ mutate }) => {
    const payload = cutPayload(observedConfigAuthority(), mutate);
    expect(payload.raw_label).toBe("cut");
    expect(payload.authority_blocker).toBe("source_freshness");
    expect(payload.blocked_action_type).toBe("cut");
    expect(payload.authorized_action).toBeNull();
    expect(payload.reason).toContain(
      "Verified daily source coverage does not authorize a hard action",
    );
  });

  it("reports source coverage first when a role-held Cut has a D101 failure", () => {
    const payload = cutPayload(
      observedConfigAuthority(),
      (input) => ({
        ...input,
        metricEvidence: {
          ...input.metricEvidence,
          sourceCoverage: {
            ...input.metricEvidence.sourceCoverage!,
            status: "partial",
          },
        },
      }),
      (computation) => ({
        ...computation,
        decision: {
          ...computation.decision,
          label: "keep",
          authorityBlocker: "campaign_context",
          blockedActionType: "cut",
        },
      }),
    );
    expect(payload.authority_blocker).toBe("source_freshness");
    expect(payload.blocked_action_type).toBe("cut");
    expect(payload.authorized_action).toBeNull();
    expect(payload.badges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "source_coverage_unverified" }),
      ]),
    );
    expect(payload.reason).toContain("Verified daily source coverage");
  });

  it("reports unverified economic days before campaign-role uncertainty", () => {
    const observed = observedConfigAuthority(AS_OF);
    const payload = cutPayload(
      {
        ...observed,
        decisionEconomics: {
          fullyVerified: false,
          economicDayCount: 7,
          unverifiedEconomicDayCount: 6,
          receiptManifest: null,
        },
      },
      (input) => input,
      (computation) => ({
        ...computation,
        decision: {
          ...computation.decision,
          label: "cut",
          authorityBlocker: "campaign_context",
          blockedActionType: "cut",
        },
      }),
    );
    expect(payload.authority_blocker).toBe("config_source_authority");
    expect(payload.blocked_action_type).toBe("cut");
    expect(payload.authorized_action).toBeNull();
    expect(payload.reason).toContain("6 unverified economic day(s)");
  });

  it("keeps campaign context as the blocker when source and config are proven", () => {
    const payload = cutPayload(
      observedConfigAuthority(),
      (input) => input,
      (computation) => ({
        ...computation,
        decision: {
          ...computation.decision,
          label: "cut",
          authorityBlocker: "campaign_context",
          blockedActionType: "cut",
        },
      }),
    );
    expect(payload.authority_blocker).toBe("campaign_context");
    expect(payload.blocked_action_type).toBe("cut");
    expect(payload.authorized_action).toBeNull();
  });

  it("reports missing purchase observation before campaign-role uncertainty", () => {
    const payload = cutPayload(
      observedConfigAuthority(),
      (input) => ({
        ...input,
        metricEvidence: {
          ...input.metricEvidence,
          purchaseUnverifiedEconomicDays: 1,
        },
      }),
      (computation) => ({
        ...computation,
        decision: {
          ...computation.decision,
          label: "cut",
          authorityBlocker: "campaign_context",
          blockedActionType: "cut",
        },
      }),
    );
    expect(payload.authority_blocker).toBe("native_metrics_unavailable");
    expect(payload.blocked_action_type).toBe("cut");
    expect(payload.authorized_action).toBeNull();
    expect(payload.purchases).toBeNull();
    expect(payload.roas).toBeNull();
  });

  it("NEGATIVE: refuses to authorize a Cut on a configuration no receipt named", () => {
    const payload = cutPayload(unobservedConfig());
    expect(payload.raw_label).toBe("cut");
    expect(payload.authority_blocker).toBe("config_source_authority");
    expect(payload.authorized_action).toBeNull();
    /* The reason names the field and the day, which the enum cannot. */
    expect(payload.reason).toContain(
      "Config source not established for the evaluation day",
    );
    expect(payload.reason).toContain("unknown");
    expect(payload.reason).toContain("no receipt day");
  });

  it("NEGATIVE: refuses a Cut when its own economics include an unverified day", () => {
    const observed = observedConfigAuthority(AS_OF);
    const payload = cutPayload({
      ...observed,
      decisionEconomics: {
        fullyVerified: false,
        economicDayCount: 2,
        unverifiedEconomicDayCount: 1,
        receiptManifest: null,
      },
    });
    expect(payload.raw_label).toBe("cut");
    expect(payload.authority_blocker).toBe("config_source_authority");
    expect(payload.authorized_action).toBeNull();
    expect(payload.reason).toContain("1 unverified economic day");
  });

  it("POSITIVE: authorizes the same Cut when a receipt named the values", () => {
    const payload = cutPayload(observedConfigAuthority(AS_OF));
    expect(payload.raw_label).toBe("cut");
    /*
      THE GATE'S OWN CLAIM. Asserted on the blocker and the reason rather than on
      authorized_action, because authorisation has several other gates — label
      hysteresis, profile eligibility, calibration lineage — and a test that
      asserted the final action would fail whenever one of THOSE changed, which
      is not what this file is about. The negative case below does assert
      authorized_action, because there the gate is what forces it to null.
    */
    expect(payload.authority_blocker).toBeNull();
    expect(payload.reason).not.toContain("Config source not established");
    /*
      THE CONTRAST, which is the whole claim: the same computation, the same
      profile, the same hysteresis — only the config provenance differs, and only
      the blocker moves. Anything else that changed would show up here.
    */
    const blocked = cutPayload(unobservedConfig());
    expect(blocked.raw_label).toBe(payload.raw_label);
    expect(blocked.label).toBe(payload.label);
    expect(blocked.confidence).toBe(payload.confidence);
    expect(blocked.authority_blocker).toBe("config_source_authority");
  });

  it("holds only the Ad whose economic window has unreadable purchase evidence", () => {
    const complete = cutPayload(observedConfigAuthority(AS_OF));
    const unreadable = cutPayload(observedConfigAuthority(AS_OF), (value) => ({
      ...value,
      metricEvidence: {
        ...value.metricEvidence,
        purchaseUnverifiedEconomicDays: 1,
      },
    }));
    expect(complete.raw_label).toBe("cut");
    expect(complete.authority_blocker).toBeNull();
    expect(unreadable.raw_label).toBe("cut");
    expect(unreadable.authorized_action).toBeNull();
    expect(unreadable.authority_blocker).toBe("native_metrics_unavailable");
    expect(unreadable.blocked_action_type).toBe("cut");
    expect(unreadable.purchases).toBeNull();
    expect(unreadable.roas).toBeNull();
    expect(unreadable.reason).toContain("Stored-value model signal (unverified)");
  });

  /*
    A CONFIRMED hard verdict held only by this gate must round-trip as held.

    Every upstream hold sets `decision.blockedActionType`; this gate runs after
    the decision, so the confirmed Cut here arrived with no held action and was
    persisted with `blocked_action_type = NULL`. The served projection keys the
    held state on that column, so the row was presented as an actionable Cut.
  */
  it("NEGATIVE: a config-held confirmed Cut persists its held action", () => {
    for (const payload of [
      cutPayload(unobservedConfig()),
      cutPayload({
        ...observedConfigAuthority(AS_OF),
        decisionEconomics: {
          fullyVerified: false,
          economicDayCount: 2,
          unverifiedEconomicDayCount: 1,
          receiptManifest: null,
        },
      }),
    ]) {
      expect(payload.label).toBe("cut");
      expect(payload.authority_blocker).toBe("config_source_authority");
      expect(payload.blocked_action_type).toBe("cut");
      expect(payload.authorized_action).toBeNull();
    }
  });

  /*
    ADR D107. A run that keeps its older evidence across an unreadable day is
    DIAGNOSABLE, not actionable: the bridged day is an unverified economic day,
    so D098 withholds the Cut exactly as for any other unverified day. The
    resolver still receives the run, so its reason can name the period.
  */
  it("NEGATIVE (D107): a Cut on a run with a bridged unreadable day is held, not executed", () => {
    const bridgedRun = {
      startDate: "2026-06-15",
      endDate: "2026-07-11",
      calendarDaySpan: 27,
      observedDayCount: 27,
      economicDayCount: 27,
      bridgedUnresolvedDayCount: 1,
      lookbackStartDate: "2026-06-15",
      lookbackEndDate: "2026-07-12",
      recentStartDate: "2026-07-06",
      recentEndDate: "2026-07-11",
    };
    let resolverWindow: unknown = "not-called";
    const payload = cutPayload(
      {
        ...observedConfigAuthority(AS_OF),
        decisionEconomics: {
          fullyVerified: false,
          economicDayCount: 27,
          unverifiedEconomicDayCount: 1,
          receiptManifest: null,
        },
      },
      (input) => ({ ...input, decisionWindow: bridgedRun }),
    );
    expect(payload.raw_label).toBe("cut");
    expect(payload.authority_blocker).toBe("config_source_authority");
    expect(payload.blocked_action_type).toBe("cut");
    expect(payload.authorized_action).toBeNull();
    expect(payload.reason).toContain("1 unverified economic day");

    computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile: makeAccountDecisionProfile({ asOfDate: AS_OF }),
      dataHealth: makeDataHealth(),
      adInputs: [
        {
          ...adInput({ adId: "ad-window-pass-through", campaignId: "campaign-a" }),
          decisionWindow: bridgedRun,
        },
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) => {
        resolverWindow = resolverInput.decisionWindow;
        return hardCutDecision({ creativeId: resolverInput.creativeId });
      },
    });
    expect(resolverWindow).toEqual(bridgedRun);
  });

  it("POSITIVE: the same confirmed Cut with a named configuration carries no held action", () => {
    const payload = cutPayload(observedConfigAuthority(AS_OF));
    expect(payload.authority_blocker).toBeNull();
    expect(payload.blocked_action_type).toBeNull();
  });

  /*
    THE NATURAL-RUN CASE, and the one that decides whether this gate is usable.
    Today's receipt is complete and names every field; it simply has no next-day
    corroboration yet. That is a fact about when we looked, not about the
    evidence, and it must not block the action.
  */
  it("POSITIVE: does not block on a freshest-day receipt that cannot be bracketed yet", () => {
    const payload = cutPayload(pendingButObservedConfig());
    expect(payload.authority_blocker).toBeNull();
    expect(payload.reason).not.toContain("Config source not established");
    /* The strict per-day verdict is still review_only; the gate reads the
       weaker, correct question and lets the natural run through. */
    expect(
      pendingButObservedConfig().currentValueEvidence.bracketed,
    ).toBe(false);
  });

  it("leaves a SOFT decision untouched: it was never asking for authority", () => {
    const adId = "ad-config-gate-soft";
    const profile = makeAccountDecisionProfile({
      asOfDate: AS_OF,
      quality: {
        commercialTruthReady: true,
        commercialTruthFreshness: "fresh",
        calibrationReady: true,
        metaAovQuality: "ready",
        thresholdQuality: "ready",
      },
    });
    const [computation] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [
        adInput({
          adId,
          campaignId: "campaign-a",
          configAuthority: unobservedConfig(),
        }),
      ],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles([adId]),
      previousLabels: new Map(),
      resolveDecision: (resolverInput) => ({
        ...hardCutDecision({ creativeId: resolverInput.creativeId }),
        label: "keep" as const,
      }),
    });
    if (!computation) throw new Error("Expected native Ad computation.");
    if (computation.rawLabel === "cut") {
      /* The raw label is what the gate reads; a published soft label with a
         hard RAW label is still an authority question. */
      return;
    }
    const payload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000753",
      scope: profile.scope,
      computation,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000754",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "5".repeat(64),
        decisionHash: "6".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: `${AS_OF}T03:10:00.000Z`,
    });
    expect(payload.authority_blocker).not.toBe("config_source_authority");
  });
});

/*
  meta-native-manual-cut-advisory.v1 through the REAL decision core
  (decideCreative, no resolver override). The profile is the default fixture:
  commercial target 2.2, break-even 1.71, so the peer-free Cut boundary is
  min(0.70, 1.71/2.2) and a sufficiently sampled recent ROAS above 2.2 is a
  recovery hold. Totals are the fixture days' own sums.
*/
describe("native manual Cut advisory through the real decision core", () => {
  const adId = "ad-manual-advisory";
  const COMPUTED_AT = `${AS_OF}T03:10:00.000Z`;
  const DECISION_WINDOW = {
    startDate: "2026-06-15",
    endDate: "2026-07-11",
    calendarDaySpan: 27,
    observedDayCount: 27,
    economicDayCount: 5,
    bridgedUnresolvedDayCount: 0,
    lookbackStartDate: "2026-06-15",
    lookbackEndDate: "2026-07-12",
    recentStartDate: "2026-07-05",
    recentEndDate: "2026-07-11",
  };
  const RECENT = ["2026-07-05", "2026-07-11"] as const;

  function run(
    days: PurchaseIntentFixtureDay[],
    options: {
      authority?: Parameters<typeof purchaseIntentConfigAuthority>[1];
      ad?: Partial<AdDecisionInput>;
      thresholds?: NonNullable<Parameters<typeof makeAccountDecisionProfile>[0]>["thresholds"];
    } = {},
  ) {
    const configAuthority = purchaseIntentConfigAuthority(AS_OF, { days, ...options.authority });
    const sum = (list: PurchaseIntentFixtureDay[], key: "spend" | "revenue" | "conversions") =>
      list.reduce((total, day) => total + (day[key] ?? 0), 0);
    const recentDays = days.filter((day) => day.date >= RECENT[0] && day.date <= RECENT[1]);
    const spend = sum(days, "spend");
    const revenue = sum(days, "revenue");
    const recentSpend = sum(recentDays, "spend");
    const profile = makeAccountDecisionProfile({
      asOfDate: AS_OF,
      quality: {
        commercialTruthReady: true,
        commercialTruthFreshness: "fresh",
        calibrationReady: true,
        metaAovQuality: "ready",
        thresholdQuality: "ready",
      },
      ...(options.thresholds ? { thresholds: options.thresholds } : {}),
    });
    const ad: AdDecisionInput = {
      ...adInput({ adId, campaignId: "campaign-a", configAuthority }),
      optimizationGoal: "OFFSITE_CONVERSIONS",
      spend,
      purchases: sum(days, "conversions"),
      purchaseValue: revenue,
      roas: revenue / spend,
      cpa: spend / Math.max(1, sum(days, "conversions")),
      recent7dSpend: recentSpend,
      recent7dPurchases: sum(recentDays, "conversions"),
      recent7dRoas: recentSpend > 0 ? sum(recentDays, "revenue") / recentSpend : null,
      lastSpendAt: "2026-07-11",
      // No funnel-step readings: the question here is the economic Cut alone.
      outboundClicks: null,
      landingPageViews: null,
      addToCart: null,
      initiateCheckout: null,
      decisionWindow: DECISION_WINDOW,
      adBandEvidence: null,
      ...options.ad,
    };
    const [computation] = computeNativeAdDecisions({
      businessId: BUSINESS_ID,
      profile,
      dataHealth: makeDataHealth(),
      adInputs: [ad],
      campaignContextMode: "legacy_labels",
      campaignContextById: campaignContext(),
      adsetRoleByKey: declaredAdsetRoles([adId]),
      previousLabels: new Map([
        [
          `${BUSINESS_ID}\u0000${PROVIDER_ACCOUNT_REF_ID}\u0000act-1\u0000ad\u0000${adId}\u0000account\u0000*`,
          {
            businessId: BUSINESS_ID,
            providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
            providerAccountId: "act-1",
            decisionEntityType: "ad" as const,
            decisionEntityId: adId,
            sourceSnapshotId: "snapshot-prior-cut",
            sourceEvaluationId: "evaluation-prior-cut",
            sourceEngineVersion: NATIVE_AD_ENGINE_VERSION,
            sourceAsOfDate: "2026-07-11",
            sourceComputedAt: "2026-07-11T03:15:00.000Z",
            sourceInputHash: "a".repeat(64),
            sourceDecisionHash: "b".repeat(64),
            publishedLabel: "keep" as const,
            rawLabel: "cut" as const,
          },
        ],
      ]),
    });
    if (!computation) throw new Error("Expected native Ad computation.");
    const payload = toNativeSnapshotPayload({
      businessId: BUSINESS_ID,
      asOf: AS_OF,
      jobRunId: "00000000-0000-4000-8000-000000000761",
      scope: profile.scope,
      computation,
      stored: {
        evaluationId: "00000000-0000-4000-8000-000000000762",
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: "act-1",
        decisionEntityId: adId,
        inputHash: "5".repeat(64),
        decisionHash: "6".repeat(64),
      },
      calibrationRowId: NATIVE_CALIBRATION_ROW_ID,
      hardActionEligibility: profile.hardActionEligibility,
      computedAt: COMPUTED_AT,
    });
    return {
      computation,
      payload,
      advisory: buildNativeManualCutAdvisory(computation, AS_OF, COMPUTED_AT),
    };
  }

  const day = (
    date: string,
    spend: number,
    revenue: number,
    observation: PurchaseIntentFixtureDay["observation"] = "bracketed",
    extra: Partial<PurchaseIntentFixtureDay> = {},
  ): PurchaseIntentFixtureDay => ({
    date,
    spend,
    revenue,
    conversions: revenue > 0 ? 1 : 0,
    observation,
    ...extra,
  });

  /* The published row is always the unchanged D098 hold. */
  const expectConfigHeld = (payload: NativeSnapshotPayloadRow) => {
    expect(payload.raw_label).toBe("cut");
    expect(payload.authority_blocker).toBe("config_source_authority");
    expect(payload.blocked_action_type).toBe("cut");
    expect(payload.authorized_action).toBeNull();
  };
  const refusal = (result: ReturnType<typeof run>) =>
    result.advisory.status === "refused" ? result.advisory.refusal : "advised";

  // Losing bracketed days; the recent band (Jul 5-11) holds Jul 8 and Jul 10.
  const LOSS = [
    day("2026-06-20", 300, 150),
    day("2026-06-27", 300, 150),
    day("2026-07-04", 280, 150),
    day("2026-07-08", 100, 0),
    day("2026-07-10", 20, 50),
  ];
  const withPoint = (days: PurchaseIntentFixtureDay[], ...dates: string[]) =>
    days.map((entry) =>
      dates.includes(entry.date) ? { ...entry, observation: "point" as const } : entry,
    );

  it("RC-01: a point-observed day that cannot rescue the loss yields a medium manual Cut on a still-held row", () => {
    const result = run(withPoint(LOSS, "2026-06-20"));
    expect(result.computation.decision.label).toBe("cut");
    expectConfigHeld(result.payload);
    expect(result.advisory.status).toBe("advised");
    if (result.advisory.status !== "advised") return;
    const proof = result.advisory.proof;
    expect(proof).toMatchObject({
      contractVersion: META_NATIVE_MANUAL_CUT_ADVISORY_CONTRACT,
      recommendation: "cut",
      basis: "peer_free_commercial_stop_loss",
      confidenceCap: "medium",
      authority: "none",
      heldBy: "config_source_authority",
      commercialTargetRoas: 2.2,
      economicDayCount: 5,
      bracketedDays: 4,
      historicalObjectiveUnverifiedDays: 5,
      pointObservedDays: [
        { date: "2026-06-20", spend: 300, revenue: 150, stressedRevenue: 660 },
      ],
      stress: {
        purchaseValue: { actual: 500, stressed: 1010 },
        roas: { actual: 0.5, stressed: 1.01 },
        recent7dRoas: null,
        bands: [],
      },
    });
    expect(parseNativeManualCutAdvisoryProof(JSON.parse(JSON.stringify(proof)))).toEqual(proof);
    const stress = result.computation.manualCutSensitivity?.stress;
    expect(stress?.status === "evaluated" && stress.verdict.label).toBe("cut");
    expect(stress?.status === "evaluated" && stress.originalProfileVerdict.label).toBe("cut");
    // The advisory reads the computation; it never widens the hydrated window.
    expect(result.computation.input.configAuthority.decisionEconomics.fullyVerified).toBe(false);
  });

  it("RC-02: RECOVERY AFTER STRESS — the same loss with the point day inside the recent band is refused", () => {
    // Raising Jul 8 to target lifts recent ROAS from 50/120 to 270/120 = 2.25 > 2.2.
    const result = run(withPoint(LOSS, "2026-07-08"));
    expect(result.computation.decision.label).toBe("cut");
    expectConfigHeld(result.payload);
    expect(refusal(result)).toBe("stressed_cut_not_confirmed");
    const stress = result.computation.manualCutSensitivity?.stress;
    expect(stress?.status).toBe("evaluated");
    if (stress?.status !== "evaluated") return;
    expect(stress.verdict.label).toBe("keep");
    expect(stress.detail.recent7dRoas?.actual).toBeCloseTo(50 / 120, 10);
    expect(stress.detail.recent7dRoas?.stressed).toBeCloseTo(2.25, 10);
    // Spend, purchases and the window are the original ones.
    expect(result.computation.input.recent7dSpend).toBe(120);
    expect(result.computation.input.roas).toBe(0.5);
  });

  it("RC-03: MIXED point days — a winning day cannot hide another day's shortfall", () => {
    const days = [
      day("2026-06-20", 50, 300, "point"),
      day("2026-06-27", 180, 0, "point"),
      day("2026-07-04", 170, 100),
      day("2026-07-08", 50, 50),
      day("2026-07-10", 50, 50),
    ];
    // An aggregate max(sum actual 300, sum at target 230 x 2.2 = 506) would add
    // only 206 and leave ROAS 1.412 (ratio 0.64), still a Cut. Per day, the
    // winner stays 300 and the loser rises to 396: ROAS 1.792, above break-even.
    const result = run(days);
    expect(result.computation.decision.label).toBe("cut");
    expectConfigHeld(result.payload);
    expect(refusal(result)).toBe("stressed_cut_not_confirmed");
    const stress = result.computation.manualCutSensitivity?.stress;
    if (stress?.status !== "evaluated") throw new Error("expected an evaluated stress");
    const [winner, loser] = stress.detail.days;
    expect(winner?.stressedRevenue).toBe(300);
    expect(loser?.stressedRevenue).toBeCloseTo(396, 10);
    expect(stress.detail.roas.stressed).toBeCloseTo(1.792, 10);
  });

  it("RC-04: point-observed days that decide the loss are refused", () => {
    const result = run(withPoint(LOSS, "2026-06-20", "2026-06-27", "2026-07-04"));
    expect(result.computation.decision.label).toBe("cut");
    expect(refusal(result)).toBe("stressed_cut_not_confirmed");
  });

  it("RC-05: FULL purchase brackets with the historical objective missing get the same manual advice, unstressed", () => {
    const result = run(LOSS);
    expectConfigHeld(result.payload);
    expect(result.computation.input.configAuthority.decisionEconomics).toMatchObject({
      fullyVerified: false,
      unverifiedEconomicDayCount: 5,
    });
    expect(result.computation.manualCutSensitivity?.stress).toEqual({ status: "not_required" });
    expect(result.advisory.status).toBe("advised");
    if (result.advisory.status !== "advised") return;
    expect(result.advisory.proof).toMatchObject({
      bracketedDays: 5,
      pointObservedDays: [],
      stress: null,
      historicalObjectiveUnverifiedDays: 5,
    });
  });

  it.each([
    ["a typed witness only (no receipt) on a day", { observation: "typed" as const }],
    ["an observed-absent event on a day", { observation: "absent" as const }],
    ["an interval-uncertain receipt on a day", { observation: "interval_uncertain" as const }],
    ["a non-purchase event on a day", { eventValue: "ADD_TO_CART" }],
    ["a custom conversion on a day", { customConversionId: "555" }],
  ])("RC-06: MISSING RECEIPT / NON-PURCHASE — %s refuses", (_label, patch) => {
    const days = LOSS.map((entry) =>
      entry.date === "2026-06-27" ? { ...entry, ...patch } : entry,
    );
    const result = run(days);
    expectConfigHeld(result.payload);
    expect(refusal(result)).toBe("purchase_intent_unnamed");
  });

  it.each([
    ["no manifest", { manifest: null }, "receipt_manifest_incoherent"],
    ["a manifest counting another window", { manifest: { economicDayCount: 4 } }, "receipt_manifest_incoherent"],
    ["a manifest with an incoherent day", { manifest: { incoherentDayCount: 1 } }, "receipt_manifest_incoherent"],
    ["a negative manifest count", { manifest: { economicDayCount: -5 } }, "receipt_manifest_incoherent"],
    ["an infinite manifest count", { manifest: { economicDayCount: Infinity } }, "receipt_manifest_incoherent"],
    ["a fractional manifest count", { manifest: { economicDayCount: 4.5 } }, "receipt_manifest_incoherent"],
    ["a malformed manifest hash", { manifest: { hash: "not-a-hash" } }, "receipt_manifest_incoherent"],
    ["no current receipt lineage", { currentEvidenceRefs: null }, "current_receipt_lineage_unverified"],
    [
      "a refused current reference",
      { currentEvidenceRefs: { custom_conversion_id: { field: "custom_conversion_id" } } },
      "current_receipt_lineage_unverified",
    ],
    ["an unobserved current objective", { currentObjectiveReadiness: "none" }, "current_config_unobserved"],
    ["a goal receipt that named another value", { goalReceiptDisagreements: 1 }, "goal_receipt_conflict"],
    [
      "an objective receipt that named another objective",
      { objectiveReceiptDisagreements: 1 },
      "objective_receipt_conflict",
    ],
  ])("RC-07: %s refuses", (_label, authority, expected) => {
    const result = run(withPoint(LOSS, "2026-06-20"), { authority });
    expect(result.computation.decision.label).toBe("cut");
    expect(result.payload.authorized_action).toBeNull();
    expect(result.payload.authority_blocker).toBe("config_source_authority");
    expect(refusal(result)).toBe(expected);
  });

  it("RC-08: a D101 source-coverage gap refuses", () => {
    const base = adInput({ adId, campaignId: "campaign-a" });
    const result = run(withPoint(LOSS, "2026-06-20"), {
      ad: {
        metricEvidence: {
          ...base.metricEvidence,
          sourceCoverage: {
            ...base.metricEvidence.sourceCoverage!,
            publishedAt: "2026-07-12T03:10:00.001Z",
          },
        },
      },
    });
    expect(result.payload.authority_blocker).toBe("source_freshness");
    expect(refusal(result)).toBe("source_coverage_gap");
  });

  it("RC-09: incomplete purchase observation refuses", () => {
    const base = adInput({ adId, campaignId: "campaign-a" });
    const result = run(withPoint(LOSS, "2026-06-20"), {
      ad: { metricEvidence: { ...base.metricEvidence, purchaseUnverifiedEconomicDays: 1 } },
    });
    // The purchase guard already holds the decision itself, so the advisory
    // stops at that engine hold before reaching its own purchase gate.
    expect(result.computation.decision.authorityBlocker).toBe("native_metrics_unavailable");
    expect(result.payload.authorized_action).toBeNull();
    expect(refusal(result)).toBe("engine_validity_hold");
  });

  it("RC-10: a Cut that only the peer P25 boundary makes is refused", () => {
    // Ratio 0.72: below a peer P25 of 0.75, above the peer-free 0.70. Peer-free,
    // the row lands in the break-even strip, where 40 of recent spend is below
    // the 50 floor, so the core holds it rather than cutting.
    const days = [
      day("2026-06-20", 150, 240),
      day("2026-06-27", 150, 240),
      day("2026-07-04", 160, 272),
      day("2026-07-08", 20, 20),
      day("2026-07-10", 20, 20),
    ];
    const result = run(days, { thresholds: { bottomQuartileRatio: 0.75 } });
    expect(result.computation.decision.label).toBe("cut");
    expect(result.computation.manualCutSensitivity?.peerFree.label).not.toBe("cut");
    expect(refusal(result)).toBe("peer_free_cut_not_confirmed");
  });

  /*
    B1 — the peer-free profile is not uniformly stricter. Account P25 0.45,
    target 2.2, break-even 1.71 (ratio 0.777), recent 7d ROAS 1.80 on 100:
    between break-even and target. Actual ratio 0.409 (<0.45, the legacy zone:
    recovery only above target) is a Cut under both profiles. Raising the
    point day Jun 20 (150 spend, 0 revenue) to target adds 330 and gives ratio
    0.559. Peer-free that is still below its 0.70 boundary, so still a Cut; on
    the ORIGINAL profile it is in the break-even strip, where recent ROAS at or
    above break-even is an economic recovery hold.
  */
  const B1_DAYS = [
    day("2026-06-20", 150, 0, "point"),
    day("2026-06-27", 375, 360),
    day("2026-07-04", 375, 360),
    day("2026-07-08", 60, 108),
    day("2026-07-10", 40, 72),
  ];

  it("RC-12: B1 — a stress the original profile would hold for economic recovery is refused", () => {
    const result = run(B1_DAYS, { thresholds: { bottomQuartileRatio: 0.45 } });
    expect(result.computation.decision.label).toBe("cut");
    expect(result.computation.input.recent7dRoas).toBeCloseTo(1.8, 12);
    expectConfigHeld(result.payload);
    const sensitivity = result.computation.manualCutSensitivity;
    expect(sensitivity?.peerFree.label).toBe("cut");
    const stress = sensitivity?.stress;
    if (stress?.status !== "evaluated") throw new Error("expected an evaluated stress");
    expect(stress.detail.roas.stressed / 2.2).toBeCloseTo(0.559, 3);
    expect(stress.detail.recent7dRoas).toBeNull();
    expect(stress.verdict.label).toBe("cut");
    expect(stress.originalProfileVerdict.label).toBe("keep");
    expect(refusal(result)).toBe("stressed_original_cut_not_confirmed");
  });

  it("RC-13: B1 contrast — with the account P25 at the peer-free 0.70 the same evidence is advised", () => {
    const result = run(B1_DAYS);
    expect(result.computation.decision.label).toBe("cut");
    const stress = result.computation.manualCutSensitivity?.stress;
    if (stress?.status !== "evaluated") throw new Error("expected an evaluated stress");
    expect(stress.originalProfileVerdict.label).toBe("cut");
    expect(result.advisory.status).toBe("advised");
  });

  it("RC-11: a Scale on the same evidence never runs the sensitivity or gets advice", () => {
    const days = LOSS.map((entry) => ({ ...entry, revenue: entry.spend * 5, conversions: 3 }));
    const result = run(days);
    expect(result.computation.decision.label).not.toBe("cut");
    expect(result.computation.manualCutSensitivity).toBeUndefined();
    expect(refusal(result)).toBe("not_a_published_cut");
  });

});
