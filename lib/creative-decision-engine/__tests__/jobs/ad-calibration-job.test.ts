import {rawPayloadSchemaStatements} from "@/lib/sync/raw-payload-storage";
import fs from "node:fs";
import { runNativeAdCalibrationSchemaGate } from "@/lib/migrations";
import { WarehouseNativeAdAccountProfileDataSource } from "../../ad-account-decision-profile-store";
import { resolveNativeAdAccountDecisionProfile } from "../../ad-account-decision-profile";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { Pool, type PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";

import type { DbClient } from "@/lib/db";
import {
  AD_CALIBRATION_JOB_NAME,
  ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL,
  COMPLETE_NATIVE_AD_CALIBRATION_BATCH_SQL,
  CREATE_NATIVE_AD_CALIBRATION_BATCH_TABLE_SQL,
  CREATE_NATIVE_AD_CALIBRATION_TABLE_SQL,
  INSERT_NATIVE_AD_CALIBRATION_BATCH_SQL,
  ALTER_NATIVE_AD_CALIBRATION_CONTRACT_VERSION_SQL,
  NATIVE_AD_CALIBRATION_LEGACY_UNKNOWN_CONTRACT,
  nativeAdCalibrationContractVersionCheck,
  NATIVE_AD_CALIBRATION_CONTRACT_VERSION,
  INSERT_NATIVE_AD_CALIBRATION_SQL,
  LIST_NATIVE_AD_PROVIDER_BINDINGS_SQL,
  NATIVE_AD_ACCOUNT_WIDE_OPTIMIZATION_CONTEXT,
  NATIVE_AD_CALIBRATION_POLICY_VERSION,
  NATIVE_AD_CALIBRATION_MIGRATION_SQL,
  NATIVE_AD_CALIBRATION_REQUIRED_SCHEMA,
  NATIVE_AD_CALIBRATION_TABLE,
  NativeAdHistoricalCalibrationUnsafeError,
  READ_EXISTING_NATIVE_AD_CALIBRATION_BATCH_BY_CONTENT_SQL,
  READ_NATIVE_AD_CALIBRATION_BATCH_AT_CUTOFF_SQL,
  READ_NATIVE_AD_CALIBRATION_CELL_SET_PROOF_SQL,
  READ_NATIVE_AD_CALIBRATION_SOURCE_SQL,
  READ_NATIVE_AD_CALIBRATION_SOURCE_BATCH_SQL,
  readNativeAdCalibrationSourceRows,
  READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL,
  READ_NATIVE_AD_TARGET_AUTHORITY_FOR_ACCOUNT_SQL,
  adCalibrationJobAdvisoryLockKey,
  buildNativeAdCalibrationPersistencePayload,
  computeNativeAdCalibrationBatch,
  inspectNativeAdCalibrationSchemaCapability,
  isNativeAdTargetAuthorityCutoffSafe,
  mapNativeAdCalibrationSourceRow,
  replaceNativeAdCalibrationBatch,
  resolveNativeAdCalibrationActionReadiness,
  resolveNativeAdCalibrationCutoff,
  resolveNativeAdCalibrationDate,
  resolveNativeAdTargetAuthority,
  runAdCalibrationJob,
  type NativeAdCalibrationBatch,
  type NativeAdCalibrationSourceRow,
  type NativeAdTargetAuthorityInput,
  type NativeAdTargetAuthorityStatus,
  nativeAdCalibrationBatchGenerationContent,
  nativeAdCalibrationSourceContentSignatureForVersion,
} from "../../jobs/ad-calibration-job";
import { canonicalSha256 } from "../../canonical-evaluation";
import { configFieldEvidenceRefCoherentSql } from "@/lib/meta/config-field-evidence-ref";
import { NATIVE_AD_ENGINE_VERSION } from "../../types";
import { buildMetaAdDayProviderZeroReceiptSql } from "@/lib/meta/ad-day-provider-zero-receipt";
import { buildAdDayAuthoritativePurchasesSql } from "@/lib/meta/purchase-count-parse";
import { buildAdDayAuthoritativeLinkClicksSql } from "@/lib/meta/link-click-parse";
import { buildMetaFunnelStageSql } from "@/lib/meta/funnel-stage-parse";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000701";
const PROVIDER_ACCOUNT_REF_ID = "00000000-0000-4000-8000-000000000702";
const PROVIDER_ACCOUNT_ID = "act-native-1";
const SECOND_PROVIDER_ACCOUNT_REF_ID = "00000000-0000-4000-8000-000000000712";
const SECOND_PROVIDER_ACCOUNT_ID = "act-native-2";
const CROSS_PROVIDER_ACCOUNT_REF_ID = "00000000-0000-4000-8000-000000000722";
const CROSS_PROVIDER_ACCOUNT_ID = "act-cross-provider";
const JOB_RUN_ID = "00000000-0000-4000-8000-000000000703";
const BATCH_ID = "00000000-0000-4000-8000-000000000704";
const SECOND_BATCH_ID = "00000000-0000-4000-8000-000000000714";
const AS_OF = "2026-07-12";
const CUTOFF = "2026-07-12T03:05:00.000Z";
const LATER_CUTOFF = "2026-07-12T03:15:00.000Z";

const FRESH_TARGET: NativeAdTargetAuthorityInput = {
  sourceRowId: "00000000-0000-4000-8000-000000000799",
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
const OLD_TARGET: NativeAdTargetAuthorityInput = {
  ...FRESH_TARGET,
  effectiveAt: "2026-03-01T00:00:00.000Z",
  recordedAt: "2026-03-01T00:00:01.000Z",
};
const AOV_ONLY_TARGET: NativeAdTargetAuthorityInput = {
  ...FRESH_TARGET,
  targetCpa: null,
  operatorAovAssumption: null,
};

function makeRow(
  overrides: Partial<NativeAdCalibrationSourceRow> = {},
): NativeAdCalibrationSourceRow {
  const adId = overrides.adId ?? "ad-1";
  const date = overrides.date ?? "2026-07-11";
  return {
    sourceRowId: overrides.sourceRowId ?? `${adId}-${date}`,
    businessId: BUSINESS_ID,
    providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
    providerAccountId: PROVIDER_ACCOUNT_ID,
    date,
    campaignId: "campaign-1",
    adsetId: "adset-1",
    adId,
    accountTimezone: "Europe/Istanbul",
    accountCurrency: "USD",
    sourceAccountTimezone: "Europe/Istanbul",
    sourceAccountCurrency: "USD",
    metricSchemaVersion: 2,
    objective: "OUTCOME_SALES",
    optimizationGoal: "PURCHASE",
    customEventType: "PURCHASE",
    /*
      PROVENANCE IS STATED, and it has to be.

      These fixtures were written when a config VALUE was all a day needed to
      enter the cell's economics. It now also needs to have been well enough
      observed: the cell's hard sample is the verified suffix, so a row that
      states no provenance contributes nothing to it — absent is not
      authorised. Defaulting to a bracketed provider receipt keeps each test
      measuring the thing it was written to measure; a test about weak or
      missing provenance overrides these explicitly.
    */
    objectiveTier: "provider_receipt_legacy_bracketed",
    objectiveReadiness: "decision_authority",
    optimizationGoalTier: "provider_receipt_legacy_bracketed",
    optimizationGoalReadiness: "decision_authority",
    customEventTypeTier: "provider_receipt_legacy_bracketed",
    customEventTypeReadiness: "decision_authority",
    spend: 100,
    impressions: 10_000,
    clicks: 300,
    linkClicks: 250,
    conversions: 2,
    authoritativePurchases:
      overrides.authoritativePurchases === undefined
        ? (overrides.conversions ?? 2)
        : overrides.authoritativePurchases,
    revenue: 240,
    landingPageViews: 200,
    addToCart: 50,
    initiateCheckout: 20,
    thumbstop: 0.3,
    truthState: "finalized",
    validationStatus: "passed",
    finalizedAt: "2026-07-12T01:00:00.000Z",
    createdAt: "2026-07-12T01:00:00.000Z",
    updatedAt: "2026-07-12T02:00:00.000Z",
    campaignSourceRowId: `campaign-source-${date}`,
    campaignTruthState: "finalized",
    campaignValidationStatus: "passed",
    campaignCreatedAt: "2026-07-12T01:00:00.000Z",
    campaignUpdatedAt: "2026-07-12T02:00:00.000Z",
    adsetSourceRowId: `adset-source-${date}`,
    adsetTruthState: "finalized",
    adsetValidationStatus: "passed",
    adsetCreatedAt: "2026-07-12T01:00:00.000Z",
    adsetUpdatedAt: "2026-07-12T02:00:00.000Z",
    ...overrides,
  };
}

function toDbSourceRow(row: NativeAdCalibrationSourceRow) {
  return {
    source_row_id: row.sourceRowId,
    business_id: row.businessId,
    provider_account_ref_id: row.providerAccountRefId,
    provider_account_id: row.providerAccountId,
    date: row.date,
    campaign_id: row.campaignId,
    adset_id: row.adsetId,
    ad_id: row.adId,
    account_timezone: row.accountTimezone,
    account_currency: row.accountCurrency,
    source_account_timezone: row.sourceAccountTimezone,
    source_account_currency: row.sourceAccountCurrency,
    metric_schema_version: row.metricSchemaVersion,
    objective: row.objective,
    optimization_goal: row.optimizationGoal,
    custom_event_type: row.customEventType,
    /*
      THE PROVENANCE COLUMNS, round-tripped like everything else.

      Omitting them made this helper an unfaithful mirror of the reader: the job
      mapped rows with no provenance while the test's own source rows had it, so
      the two produced different observations and the generation hash mismatched.
      A row shape that drops a column the mapper reads is a silent divergence,
      which is exactly what the hash caught.
    */
    objective_tier: row.objectiveTier ?? null,
    objective_readiness: row.objectiveReadiness ?? null,
    objective_source_class: row.objectiveSourceClass ?? null,
    objective_pit_class: row.objectivePitClass ?? null,
    optimization_goal_tier: row.optimizationGoalTier ?? null,
    optimization_goal_readiness: row.optimizationGoalReadiness ?? null,
    optimization_goal_source_class: row.optimizationGoalSourceClass ?? null,
    custom_event_type_tier: row.customEventTypeTier ?? null,
    custom_event_type_readiness: row.customEventTypeReadiness ?? null,
    custom_conversion_id: row.customConversionId ?? null,
    custom_conversion_id_readiness: row.customConversionIdReadiness ?? null,
    spend: row.spend,
    impressions: row.impressions,
    clicks: row.clicks,
    link_clicks: row.linkClicks,
    conversions: row.conversions,
    authoritative_purchases: row.authoritativePurchases ?? null,
    revenue: row.revenue,
    landing_page_views: row.landingPageViews,
    add_to_cart: row.addToCart,
    initiate_checkout: row.initiateCheckout,
    thumbstop: row.thumbstop,
    truth_state: row.truthState,
    validation_status: row.validationStatus,
    finalized_at: row.finalizedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    campaign_source_row_id: row.campaignSourceRowId,
    campaign_truth_state: row.campaignTruthState,
    campaign_validation_status: row.campaignValidationStatus,
    campaign_created_at: row.campaignCreatedAt,
    campaign_updated_at: row.campaignUpdatedAt,
    adset_source_row_id: row.adsetSourceRowId,
    adset_truth_state: row.adsetTruthState,
    adset_validation_status: row.adsetValidationStatus,
    adset_created_at: row.adsetCreatedAt,
    adset_updated_at: row.adsetUpdatedAt,
  };
}

function compute(
  sourceRows: NativeAdCalibrationSourceRow[],
  options: {
    cutoff?: string;
    target?: NativeAdTargetAuthorityInput | null;
  } = {},
) {
  return computeNativeAdCalibrationBatch({
    businessId: BUSINESS_ID,
    providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
    providerAccountId: PROVIDER_ACCOUNT_ID,
    asOf: AS_OF,
    computationCutoff: options.cutoff ?? CUTOFF,
    sourceRows,
    targetAuthority:
      options.target === undefined ? FRESH_TARGET : options.target,
  });
}

function proofRows(batch: NativeAdCalibrationBatch) {
  return batch.cells.map((cell) => ({
    business_id: cell.key.businessId,
    provider_account_ref_id: cell.key.providerAccountRefId,
    provider_account_id: cell.key.providerAccountId,
    account_timezone: cell.key.accountTimezone,
    account_currency: cell.key.accountCurrency,
    cell_scope: cell.key.cellScope,
    objective: cell.key.objective,
    funnel_cohort: cell.key.cohort,
    optimization_context: cell.key.optimizationContext,
    input_manifest_hash: cell.inputManifestHash,
    source_manifest_hash: cell.sourceManifestHash,
  }));
}

function fakeDb(
  handler: (query: string, params?: unknown[]) => Record<string, unknown>[],
): DbClient {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql === "SET LOCAL work_mem = '16MB'") return [];
    if (sql === READ_NATIVE_AD_CALIBRATION_SOURCE_BATCH_SQL) {
      return handler(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL, params?.slice(0, 5))
        .filter((row) => String(row.date) >= String(params?.[5]) && String(row.date) <= String(params?.[6]));
    }
    return handler(sql, params);
  });
  return Object.assign(vi.fn(), { query }) as unknown as DbClient;
}

function enabledFlags() {
  return {
    businessId: BUSINESS_ID,
    enabled: true,
    surfaceVisible: false,
    shadowOnly: true,
    presetOverride: null,
    source: {
      enabled: "env" as const,
      surfaceVisible: "env" as const,
      shadowOnly: "env" as const,
      presetOverride: null,
    },
    envDefaults: {
      enabled: true,
      surfaceVisible: false,
      shadowOnly: true,
    },
  };
}

function exactSchemaRows(query: string): Record<string, unknown>[] {
  if (query.includes("JOIN pg_attribute")) {
    return Object.entries(
      NATIVE_AD_CALIBRATION_REQUIRED_SCHEMA.columns,
    ).flatMap(([tableName, columns]) =>
      Object.entries(columns).map(([columnName, contract]) => ({
        table_name: tableName,
        column_name: columnName,
        data_type: contract.type,
        not_null: contract.notNull,
        column_default: contract.default,
      })),
    );
  }
  if (query.includes("FROM pg_constraint")) {
    return Object.entries(
      NATIVE_AD_CALIBRATION_REQUIRED_SCHEMA.constraints,
    ).map(([name, definition]) => ({ name, definition }));
  }
  if (query.includes("FROM pg_index")) {
    return Object.entries(NATIVE_AD_CALIBRATION_REQUIRED_SCHEMA.indexes).map(
      ([name, definition]) => ({ name, definition }),
    );
  }
  if (query.includes("FROM pg_trigger")) {
    return Object.entries(NATIVE_AD_CALIBRATION_REQUIRED_SCHEMA.triggers).map(
      ([name, definition]) => ({ name, definition }),
    );
  }
  return [];
}

describe("native ad calibration computation", () => {
  it("keeps an unreadable purchase day out of hard economic samples without losing diagnosis", () => {
    const measured = makeRow({ conversions: 0, authoritativePurchases: 0, revenue: 0 });
    const unreadable = { ...measured, authoritativePurchases: null };
    const measuredObservation = compute([measured]).observations[0]!;
    const unreadableObservation = compute([unreadable]).observations[0]!;
    expect(measuredObservation.totalSpend).toBe(100);
    expect(measuredObservation.totalConversions).toBe(0);
    expect(measuredObservation.verifiedSample?.totalConversions).toBe(0);
    expect(unreadableObservation.totalSpend).toBe(100);
    expect(unreadableObservation.totalConversions).toBe(0);
    expect(unreadableObservation.verifiedSample).toBeNull();
    expect(compute([measured]).cells[0]?.zeroConversionAdCount).toBe(1);
    expect(compute([unreadable]).cells[0]?.zeroConversionAdCount).toBe(0);
    const v6 = "engine-v3-native-ad-calibration.v6" as const;
    expect(nativeAdCalibrationSourceContentSignatureForVersion(measured, v6)).toBe(
      nativeAdCalibrationSourceContentSignatureForVersion(unreadable, v6),
    );
    expect(nativeAdCalibrationSourceContentSignatureForVersion(measured, NATIVE_AD_CALIBRATION_CONTRACT_VERSION))
      .not.toBe(nativeAdCalibrationSourceContentSignatureForVersion(unreadable, NATIVE_AD_CALIBRATION_CONTRACT_VERSION));
  });

  it("aggregates at ad grain and never lets creative overlays own identity", () => {
    const batch = compute([
      makeRow({
        sourceRowId: "ad-1-day-1",
        adId: "ad-1",
        date: "2026-07-10",
        creativeId: "creative-shared",
      }),
      makeRow({
        sourceRowId: "ad-1-day-2",
        adId: "ad-1",
        creativeId: "creative-shared",
      }),
      makeRow({
        sourceRowId: "ad-2-day-1",
        adId: "ad-2",
        creativeId: "creative-shared",
      }),
    ]);

    expect(batch.observations.map((row) => row.adId)).toEqual(["ad-1", "ad-2"]);
    expect(batch.observations[0]?.sourceDayCount).toBe(2);
    const payload = buildNativeAdCalibrationPersistencePayload(batch, {
      batchId: BATCH_ID,
      jobRunId: JOB_RUN_ID,
    });
    expect(payload[0]).toMatchObject({
      business_id: BUSINESS_ID,
      provider: "meta",
      provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
      provider_account_id: PROVIDER_ACCOUNT_ID,
    });
    expect(payload[0]).not.toHaveProperty("creative_id");
    expect(payload[0]).not.toHaveProperty("ad_id");
  });

  it("keeps legacy finalized peer facts without finalized_at while excluding them from strict account-AOV authority", () => {
    const rows = Array.from({ length: 20 }, (_, index) =>
      makeRow({
        sourceRowId: `legacy-finalized-${index}`,
        adId: `legacy-finalized-${index}`,
        conversions: 1,
        revenue: 100,
        finalizedAt: index === 0 ? null : "2026-07-12T01:00:00.000Z",
      }),
    );
    const batch = compute(rows, { target: AOV_ONLY_TARGET });
    const exact = batch.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );

    expect(batch.observations).toHaveLength(20);
    expect(batch.qualityCounts).toMatchObject({
      cutoffSafeSourceRowCount: 20,
      eligibleAdObservationCount: 20,
      peerTruthFinalizedAtMissingSourceRowCount: 1,
      peerTruthFinalizedAtMissingAdCount: 1,
      censoredSourceRowExclusionCount: 0,
      censoredAdExclusionCount: 0,
    });
    expect(exact?.accountCalibration).toMatchObject({
      metaAttributedAovPurchaseCount90d: 20,
    });
    expect(batch.spendUnitAuthority).toMatchObject({
      status: "blocked",
      basis: null,
      accountAovEvidence: {
        status: "insufficient_sample",
        observedPurchaseCount: 19,
        requiredPurchaseCount: 20,
      },
    });
  });

  it("keeps an all-legacy null-finalized peer cohort without borrowing strict account authority", () => {
    const rows = Array.from({ length: 20 }, (_, index) =>
      makeRow({
        sourceRowId: `legacy-only-${index}`,
        adId: `legacy-only-${index}`,
        conversions: 1,
        revenue: 100,
        finalizedAt: null,
      }),
    );

    const batch = compute(rows, { target: AOV_ONLY_TARGET });

    expect(batch.observations).toHaveLength(20);
    expect(batch.cells.length).toBeGreaterThan(0);
    expect(batch.qualityCounts).toMatchObject({
      cutoffSafeSourceRowCount: 20,
      eligibleAdObservationCount: 20,
      peerTruthFinalizedAtMissingSourceRowCount: 20,
      peerTruthFinalizedAtMissingAdCount: 20,
      censoredSourceRowExclusionCount: 0,
      censoredAdExclusionCount: 0,
    });
    expect(batch.sourceProvenance).toMatchObject({
      currencyAdmission: {
        status: "unavailable",
        admittedRowCount: 0,
      },
      timezoneAdmission: {
        status: "unavailable",
        admittedRowCount: 0,
      },
    });
    expect(batch.spendUnitAuthority).toMatchObject({
      status: "blocked",
      basis: null,
      accountAovEvidence: {
        status: "unavailable",
        observedPurchaseCount: 0,
        canonicalRowCount: 0,
      },
    });
  });

  it("still censors cutoff-unsafe all-legacy peer facts", () => {
    const batch = compute([
      makeRow({
        sourceRowId: "legacy-future-update",
        adId: "legacy-future-update",
        finalizedAt: null,
        updatedAt: "2026-07-12T04:00:00.000Z",
      }),
    ]);

    expect(batch.observations).toHaveLength(0);
    expect(batch.cells).toHaveLength(0);
    expect(batch.qualityCounts).toMatchObject({
      freshnessSourceRowExclusionCount: 1,
      freshnessAdExclusionCount: 1,
      eligibleAdObservationCount: 0,
    });
  });

  it("fails an all-legacy peer Ad closed when its immutable dimensions are mixed", () => {
    const batch = compute([
      makeRow({
        sourceRowId: "legacy-mixed-usd",
        adId: "legacy-mixed",
        date: "2026-07-10",
        finalizedAt: null,
      }),
      makeRow({
        sourceRowId: "legacy-mixed-eur",
        adId: "legacy-mixed",
        date: "2026-07-11",
        accountCurrency: "EUR",
        sourceAccountCurrency: "EUR",
        finalizedAt: null,
      }),
    ]);

    expect(batch.observations).toHaveLength(0);
    expect(batch.cells).toHaveLength(0);
    expect(batch.qualityCounts).toMatchObject({
      mixedContextAdExclusionCount: 1,
      mixedCurrencyAdExclusionCount: 1,
      eligibleAdObservationCount: 0,
    });
    expect(batch.spendUnitAuthority.status).toBe("blocked");
  });

  it("retains every metric day for a legacy finalized peer fact instead of undercounting the ad", () => {
    const batch = compute([
      makeRow({
        sourceRowId: "legacy-day-1",
        adId: "legacy-ad",
        date: "2026-07-10",
        spend: 125,
        conversions: 1,
        revenue: 175,
      }),
      makeRow({
        sourceRowId: "legacy-day-2",
        adId: "legacy-ad",
        date: "2026-07-11",
        spend: 275,
        conversions: 2,
        revenue: 425,
        finalizedAt: null,
      }),
    ]);

    expect(batch.observations).toHaveLength(1);
    expect(batch.observations[0]).toMatchObject({
      adId: "legacy-ad",
      sourceDayCount: 2,
      totalSpend: 400,
      totalConversions: 3,
      totalRevenue: 600,
    });
    expect(batch.observations[0]?.sourceRowIds).toEqual([
      "legacy-day-1",
      "legacy-day-2",
    ]);
    expect(batch.qualityCounts).toMatchObject({
      cutoffSafeSourceRowCount: 2,
      eligibleAdObservationCount: 1,
      peerTruthFinalizedAtMissingSourceRowCount: 1,
      peerTruthFinalizedAtMissingAdCount: 1,
      censoredSourceRowExclusionCount: 0,
      censoredAdExclusionCount: 0,
    });
  });

  it("still censors the whole ad when a legacy finalized metric day lacks exact same-day hierarchy truth", () => {
    const batch = compute([
      makeRow({
        sourceRowId: "complete-day",
        adId: "hierarchy-gap-ad",
        date: "2026-07-10",
      }),
      makeRow({
        sourceRowId: "hierarchy-gap-day",
        adId: "hierarchy-gap-ad",
        date: "2026-07-11",
        finalizedAt: null,
        campaignSourceRowId: null,
        campaignTruthState: null,
        campaignValidationStatus: null,
        campaignCreatedAt: null,
        campaignUpdatedAt: null,
        adsetSourceRowId: null,
        adsetTruthState: null,
        adsetValidationStatus: null,
        adsetCreatedAt: null,
        adsetUpdatedAt: null,
      }),
    ]);

    expect(batch.observations).toHaveLength(0);
    expect(batch.cells).toHaveLength(0);
    expect(batch.qualityCounts).toMatchObject({
      cutoffSafeSourceRowCount: 0,
      eligibleAdObservationCount: 0,
      peerTruthFinalizedAtMissingSourceRowCount: 0,
      peerTruthFinalizedAtMissingAdCount: 0,
      censoredSourceRowExclusionCount: 1,
      censoredAdExclusionCount: 1,
    });
  });

  it("keeps a non-null finalized_at after the cutoff out of peer calibration", () => {
    const batch = compute([
      makeRow({
        sourceRowId: "cutoff-safe-anchor",
        adId: "cutoff-safe-anchor",
      }),
      makeRow({
        sourceRowId: "future-finalization",
        adId: "future-finalization",
        finalizedAt: "2026-07-12T04:00:00.000Z",
      }),
    ]);

    expect(batch.observations.map((row) => row.adId)).toEqual([
      "cutoff-safe-anchor",
    ]);
    expect(batch.cells.length).toBeGreaterThan(0);
    expect(batch.qualityCounts).toMatchObject({
      cutoffSafeSourceRowCount: 1,
      freshnessSourceRowExclusionCount: 1,
      freshnessAdExclusionCount: 1,
    });
  });

  it("keeps absent optional events unknown and outside every event floor", () => {
    const batch = compute(
      Array.from({ length: 30 }, (_, index) =>
        makeRow({
          sourceRowId: `missing-events-${index}`,
          adId: `missing-events-${index}`,
          landingPageViews: null,
          addToCart: null,
          initiateCheckout: null,
          thumbstop: null,
        }),
      ),
    );
    const exact = batch.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );
    expect(exact?.metricSampleCounts).toMatchObject({
      thumbstop: 0,
      linkToLpv: 0,
      linkToAtc: 0,
      lpvToAtc: 0,
      atcToIc: 0,
      icToPurchase: 0,
    });
    expect(exact?.funnelCalibration.byFormat.overall).toMatchObject({
      thumbstopP25: null,
      linkToLpvP25: null,
      linkToAtcP25: null,
    });
  });

  it("hashes only rows surviving cutoff/exclusion and keeps content identity stable across reruns", () => {
    const eligible = makeRow({ sourceRowId: "eligible" });
    const excludedA = makeRow({
      sourceRowId: "future",
      adId: "future",
      createdAt: "2026-07-12T04:00:00.000Z",
      updatedAt: "2026-07-12T04:00:00.000Z",
    });
    const excludedB = { ...excludedA, spend: 999_999 };
    const first = compute([eligible, excludedA]);
    const changedExcluded = compute([eligible, excludedB]);
    const later = compute([eligible, excludedA], { cutoff: LATER_CUTOFF });

    expect(first.sourceManifestHash).toBe(changedExcluded.sourceManifestHash);
    expect(first.generationContentHash).toBe(later.generationContentHash);
    expect(first.inputManifestHash).not.toBe(later.inputManifestHash);
    expect(first.qualityCounts.freshnessAdExclusionCount).toBe(1);
  });

  it("grants authority per action and makes pooled optimization fallback soft-only", () => {
    const rows = Array.from({ length: 30 }, (_, index) =>
      makeRow({
        sourceRowId: `sample-${index}`,
        adId: `sample-${index}`,
        revenue: 180 + index * 5,
      }),
    );
    const batch = compute(rows);
    const exact = batch.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );
    const pooled = batch.cells.find(
      (cell) =>
        cell.key.optimizationContext ===
        NATIVE_AD_ACCOUNT_WIDE_OPTIMIZATION_CONTEXT,
    );
    expect(exact?.actionReadiness.scale).toMatchObject({
      ready: true,
      authorityBasis: "calibrated_relative",
    });
    expect(exact?.actionReadiness.cut).toMatchObject({
      ready: true,
      authorityBasis: "calibrated_relative_with_economic_stop_loss",
      requiredSampleCount: 20,
    });
    expect(pooled?.actionReadiness).toMatchObject({
      scale: { ready: false, reason: "pooled_optimization_context_soft_only" },
      cut: { ready: false, reason: "pooled_optimization_context_soft_only" },
      refresh: {
        ready: false,
        reason: "pooled_optimization_context_soft_only",
      },
    });
  });

  it("keeps a P25-ready PURCHASE cell Cut-ready when an unrelated VALUE context blocks account AOV", () => {
    const purchaseRows = Array.from({ length: 30 }, (_, index) =>
      makeRow({
        sourceRowId: `purchase-ready-${index}`,
        adId: `purchase-ready-${index}`,
        optimizationGoal: "PURCHASE",
        customEventType: "PURCHASE",
      }),
    );
    const contradictoryValueContext = makeRow({
      sourceRowId: "value-context-contradiction",
      adId: "value-context-contradiction",
      optimizationGoal: "VALUE",
      customEventType: "VALUE",
      conversions: 0,
      revenue: 100,
    });
    const batch = compute([...purchaseRows, contradictoryValueContext], {
      target: AOV_ONLY_TARGET,
    });
    const purchaseExact = batch.cells.find(
      (cell) =>
        cell.key.cellScope === "objective_cohort_context" &&
        cell.key.optimizationContext === "goal=PURCHASE|event=PURCHASE",
    );

    expect(batch.spendUnitAuthority).toMatchObject({
      status: "blocked",
      basis: null,
      accountAovEvidence: {
        status: "contradictory_purchase_truth",
      },
    });
    expect(batch.qualityCounts.censoredAdExclusionCount).toBe(1);
    expect(
      batch.cells.some(
        (cell) => cell.key.optimizationContext === "goal=VALUE|event=VALUE",
      ),
    ).toBe(false);
    expect(purchaseExact?.accountCalibration.roasRatioP25).toBeGreaterThan(0);
    /*
      ── ROUND 8 ITEM 4: THE HOLD IS TOTAL ───────────────────────────────────

      Round 6 left this cell READY with basis `calibrated_relative`: the
      account AOV was blocked, so no economic unit existed, but the
      sample-backed positive P25 was treated as authority on its own and a
      downstream gate was trusted to refuse the action.

      That was the wrong place to stop. `actionReadiness.cut.ready` is
      persisted on the calibration row, read back by the retained profile, and
      part of the cell's identity — so the row asserted an authority the
      account does not have, and asserted it in the hash. And a "ready" cell
      with no economic unit still selects a BOUNDARY: the account-relative P25.
      A percentile of peers is not READY Meta AOV over the Target ROAS, and
      under a positive Target ROAS that is the only admissible spend
      arithmetic.

      So readiness itself now holds, and the reason names the thing that is
      actually missing. The P25 is still measured, still positive, still on the
      cell — it simply is not authority here.
    */
    expect(purchaseExact?.actionReadiness.cut).toEqual({
      ready: false,
      reason: "commercial_spend_unit_authority_missing",
      authorityBasis: null,
      observedSampleCount: 30,
      requiredSampleCount: 20,
    });
    expect(
      purchaseExact?.accountCalibration.accountCpaP50,
      "the account CPA is still OBSERVED on the cell; it simply grants nothing",
    ).toBeGreaterThan(0);
    expect(purchaseExact?.actionReadiness.spendUnitAuthority.status).not.toBe(
      "ready",
    );
    // And the target authority IS the reason: a positive Target ROAS is what
    // makes the missing spend unit fatal rather than merely narrowing.
    expect(purchaseExact?.targetAuthority.targetRoasAuthority).toBe(true);
  });

  /*
    ── ROUND 6 AUDIT ITEM 2: THE PAIRED TARGET-ROAS / NO-TARGET COMPATIBILITY ─
    The SAME rows, the SAME blocked account AOV, and one field different: does
    the target authority carry a positive Target ROAS. That is the whole
    difference between "the account's own CPA is observed evidence" and "the
    account's own CPA is the money-per-purchase anchor", and it is the only
    thing allowed to move the readiness basis.
  */
  it("shows the account-CPA arm was only ever reachable where it is now forbidden", () => {
    /*
      ── ROUND 6 AUDIT ITEM 2: THE OTHER HALF OF THE PAIR ────────────────────
      The governed half is the case above ("keeps a P25-ready PURCHASE cell
      Cut-ready when an unrelated VALUE context blocks account AOV"): same
      rows, same blocked account AOV, a positive Target ROAS, and the basis is
      `calibrated_relative` because the account's own CPA is observed evidence
      there rather than a money-per-purchase anchor.

      This is the SAME fixture with one field different — no Target ROAS — and
      it records something stronger than "the legacy branch still works":
      `roasRatios` is EMPTY without a positive Target ROAS (see the note on
      `hasCommercialTargetAuthority` in ad-calibration-job.ts), so
      `cutUsesCalibratedRelativeBoundary` cannot be true, and
      `calibrated_relative_with_economic_stop_loss` is unreachable. The
      account-CPA arm therefore only ever contributed in the governed case —
      exactly the case the contract forbids it in — so gating it removes no
      legitimate reachable behaviour.

      The refusal that remains is named on the BOUNDARY, not on the account CPA
      having been rejected, which is the distinction this pair holds.
    */
    const purchaseRows = Array.from({ length: 30 }, (_, index) =>
      makeRow({
        sourceRowId: `legacy-purchase-ready-${index}`,
        adId: `legacy-purchase-ready-${index}`,
        optimizationGoal: "PURCHASE",
        customEventType: "PURCHASE",
      }),
    );
    const contradictoryValueContext = makeRow({
      sourceRowId: "legacy-value-context-contradiction",
      adId: "legacy-value-context-contradiction",
      optimizationGoal: "VALUE",
      customEventType: "VALUE",
      conversions: 0,
      revenue: 100,
    });
    const batch = compute([...purchaseRows, contradictoryValueContext], {
      target: { ...AOV_ONLY_TARGET, targetRoas: null },
    });
    const purchaseExact = batch.cells.find(
      (cell) =>
        cell.key.cellScope === "objective_cohort_context" &&
        cell.key.optimizationContext === "goal=PURCHASE|event=PURCHASE",
    );
    expect(purchaseExact?.targetAuthority.targetRoasAuthority).toBe(false);
    // A real, sample-backed account CPA is present — so a reachable branch
    // WOULD have fired here if one existed.
    expect(purchaseExact?.accountCalibration.accountCpaP50).toBeGreaterThan(0);
    // And the relative boundary the strip sits on top of does not exist.
    expect(purchaseExact?.accountCalibration.roasRatioP25).toBeNull();
    expect(purchaseExact?.actionReadiness.cut).toMatchObject({
      ready: false,
      reason: "commercial_spend_unit_authority_missing",
      authorityBasis: null,
    });
  });

  /*
    ── ROUND 8 ITEM 4: ONE CELL, TWO TARGET REGIMES ────────────────────────────

    The pair that decides item 4. Identical rows, identical P25, identical
    BLOCKED spend-unit authority, no account CPA at all — and one field
    different: whether a positive Target ROAS governs.

    Governed: readiness HOLDS. A relative percentile is not READY Meta AOV over
    the Target ROAS, and under a positive Target ROAS that is the only
    admissible spend arithmetic; "ready but a later gate refuses" put an
    authority the account does not have onto a persisted row and into its hash.

    Not governed: `calibrated_relative` survives byte-for-byte. That is the
    legacy compatibility path the item requires be preserved, and it is the
    only place this basis is now reachable.

    Both halves are driven through the real
    `resolveNativeAdCalibrationActionReadiness`, so neither is a restatement of
    the gate expression.
  */
  function relativeOnlyReadinessInputs() {
    const rows = Array.from({ length: 30 }, (_, index) =>
      makeRow({
        sourceRowId: `relative-only-${index}`,
        adId: `relative-only-${index}`,
      }),
    );
    const batch = compute(rows, { target: AOV_ONLY_TARGET });
    const exact = batch.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );
    if (!exact) throw new Error("Expected exact calibration cell.");
    // A real, sample-backed relative boundary — the thing under test.
    expect(exact.accountCalibration.roasRatioP25).toBeGreaterThan(0);
    return {
      key: exact.key,
      matureAdCount: exact.matureAdCount,
      metricSampleCounts: exact.metricSampleCounts,
      targetAuthority: exact.targetAuthority,
      accountCalibration: {
        ...exact.accountCalibration,
        accountCpaP50: null,
        accountCpaSampleCount: 0,
      },
      spendUnitAuthority: {
        ...exact.actionReadiness.spendUnitAuthority,
        status: "blocked" as const,
        basis: null,
        baseSpendUnit: null,
      },
    };
  }

  /*
    ── ROUND 9 ITEM 4: THE BATCH GENERATION CONTENT, NOT A HELPER ─────────────

    `nativeAdCalibrationBatchGenerationContent` digested the RAW
    `ResolvedNativeAdTargetAuthority`, so `targetCpa`, `breakEvenCpa`,
    `operatorAovAssumption`, `sourceRowId`, `effectiveAt` and `recordedAt` keyed
    `generationContentHash` -> `inputManifestHash` -> every cell's
    `batchInputManifestHash` -> every cell's `inputManifestHash` -> `cellSetHash`.
    Round 8 projected the CELL manifest and left this one raw, so the leak was
    fully open through the batch.

    Driven through the real `computeNativeAdCalibrationBatch` — a projection
    helper asserted in isolation cannot see which builders actually call it,
    which is exactly how the batch half stayed unprojected for a round.
  */
  describe("the batch hash family under a governing Target ROAS", () => {
    const rows = () =>
      Array.from({ length: 30 }, (_, index) =>
        makeRow({
          sourceRowId: `hash-permutation-${index}`,
          adId: `hash-permutation-${index}`,
        }),
      );

    /** Everything the canonical rule says cannot change a verdict here. */
    const INERT: Array<[string, Partial<NativeAdTargetAuthorityInput>]> = [
      ["a typed Target CPA", { targetCpa: 31 }],
      ["a cleared Target CPA", { targetCpa: null }],
      ["a typed break-even CPA", { breakEvenCpa: 44 }],
      ["an operator AOV assumption", { operatorAovAssumption: 900 }],
      [
        "a re-saved row identity",
        { sourceRowId: "00000000-0000-4000-8000-000000000999" },
      ],
      [
        "advanced row clocks",
        {
          effectiveAt: "2026-07-02T00:00:00.000Z",
          recordedAt: "2026-07-02T00:00:01.000Z",
        },
      ],
      [
        "all of them at once",
        {
          targetCpa: 31,
          breakEvenCpa: 44,
          operatorAovAssumption: 900,
          sourceRowId: "00000000-0000-4000-8000-000000000999",
          effectiveAt: "2026-07-03T00:00:00.000Z",
          recordedAt: "2026-07-03T00:00:01.000Z",
        },
      ],
    ];

    /** The four hashes the leak travelled through, in order. */
    function hashFamily(batch: ReturnType<typeof compute>) {
      return {
        generationContentHash: batch.generationContentHash,
        inputManifestHash: batch.inputManifestHash,
        cellSetHash: batch.cellSetHash,
        cellBatchInputManifestHashes: batch.cells.map(
          (cell) => cell.batchInputManifestHash,
        ),
        cellInputManifestHashes: batch.cells.map(
          (cell) => cell.inputManifestHash,
        ),
      };
    }

    it.each(INERT)("is unchanged by %s", (_name, over) => {
      const base = compute(rows(), { target: AOV_ONLY_TARGET });
      const changed = compute(rows(), {
        target: { ...AOV_ONLY_TARGET, ...over },
      });
      // The account IS governed, which is the precondition for the rule.
      expect(base.targetAuthority.targetRoasAuthority).toBe(true);
      expect(changed.targetAuthority.targetRoasAuthority).toBe(true);
      expect(hashFamily(changed)).toEqual(hashFamily(base));
    });

    it("still moves when the governing Target ROAS itself moves", () => {
      /*
        The control that stops every case above from passing on a builder that
        had simply stopped hashing the target authority at all.
      */
      const base = compute(rows(), { target: AOV_ONLY_TARGET });
      const movedRatio = compute(rows(), {
        target: { ...AOV_ONLY_TARGET, targetRoas: 3.1 },
      });
      expect(movedRatio.generationContentHash).not.toBe(
        base.generationContentHash,
      );
      expect(movedRatio.cellSetHash).not.toBe(base.cellSetHash);
    });

    it("still moves when the cutoff-safety verdict moves", () => {
      // What the clocks DECIDED is still hashed, even though their raw values
      // are not: a row that is no longer cutoff-safe is a different fact.
      const base = compute(rows(), { target: AOV_ONLY_TARGET });
      const unsafe = compute(rows(), {
        target: {
          ...AOV_ONLY_TARGET,
          effectiveAt: "2027-01-01T00:00:00.000Z",
          recordedAt: "2027-01-01T00:00:01.000Z",
        },
      });
      expect(unsafe.targetAuthority.targetRoasAuthority).toBe(false);
      expect(unsafe.generationContentHash).not.toBe(base.generationContentHash);
    });

    it("KEEPS CPA sensitivity when no Target ROAS governs", () => {
      /*
        THE NEGATIVE CONTROL the audit asked for. With no ratio to divide, the
        typed Target CPA is the anchor: two accounts differing only in it are
        two different calibrations, and blanking it there would make them share
        an identity.
      */
      const legacy = { ...AOV_ONLY_TARGET, targetRoas: null };
      const base = compute(rows(), { target: legacy });
      const withCpa = compute(rows(), { target: { ...legacy, targetCpa: 31 } });
      expect(base.targetAuthority.targetRoasAuthority).toBe(false);
      expect(withCpa.generationContentHash).not.toBe(
        base.generationContentHash,
      );
      expect(withCpa.inputManifestHash).not.toBe(base.inputManifestHash);
      expect(withCpa.cellSetHash).not.toBe(base.cellSetHash);
    });
  });

  /*
    ── ROUND 9 ITEM 3: THE COMPLETE PERSISTED READINESS MATRIX ────────────────
    Round 8 closed CUT and left SCALE and REFRESH open on the same cell, so a
    governed account with no READY Meta AOV still persisted two purchase-budget
    grants it does not have.
  */
  it("holds SCALE, CUT and REFRESH together when the spend unit is not ready", () => {
    const purchaseRows = Array.from({ length: 30 }, (_, index) =>
      makeRow({
        sourceRowId: `total-hold-${index}`,
        adId: `total-hold-${index}`,
        optimizationGoal: "PURCHASE",
        customEventType: "PURCHASE",
      }),
    );
    const contradictoryValueContext = makeRow({
      sourceRowId: "total-hold-value-contradiction",
      adId: "total-hold-value-contradiction",
      optimizationGoal: "VALUE",
      customEventType: "VALUE",
      conversions: 0,
      revenue: 100,
    });
    const batch = compute([...purchaseRows, contradictoryValueContext], {
      target: AOV_ONLY_TARGET,
    });
    const exact = batch.cells.find(
      (cell) =>
        cell.key.cellScope === "objective_cohort_context" &&
        cell.key.optimizationContext === "goal=PURCHASE|event=PURCHASE",
    );

    expect(exact?.targetAuthority.targetRoasAuthority).toBe(true);
    expect(exact?.actionReadiness.spendUnitAuthority.status).not.toBe("ready");
    for (const action of ["scale", "cut", "refresh"] as const) {
      expect(
        exact?.actionReadiness[action],
        `${action} must hold on the missing spend unit`,
      ).toMatchObject({
        ready: false,
        reason: "commercial_spend_unit_authority_missing",
        authorityBasis: null,
      });
    }
  });

  it("leaves the three actions on their OWN gates with no governing Target ROAS", () => {
    /*
      The legacy control. Without a positive Target ROAS the spend-unit
      authority is not the question, and Scale and Refresh must still be
      refused (or granted) by the sample gates that have always decided them —
      never by a commercial blocker that does not apply.
    */
    const rows = Array.from({ length: 30 }, (_, index) =>
      makeRow({
        sourceRowId: `legacy-gate-${index}`,
        adId: `legacy-gate-${index}`,
      }),
    );
    const batch = compute(rows, {
      target: { ...AOV_ONLY_TARGET, targetRoas: null },
    });
    const exact = batch.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );
    expect(exact?.targetAuthority.targetRoasAuthority).toBe(false);
    expect(exact?.actionReadiness.scale.reason).toBe(
      "target_roas_authority_missing",
    );
    expect(exact?.actionReadiness.refresh.reason).not.toBe(
      "commercial_spend_unit_authority_missing",
    );
  });

  it("HOLDS a P25-backed cell outright when a Target ROAS governs and no spend unit is ready", () => {
    const inputs = relativeOnlyReadinessInputs();
    expect(inputs.targetAuthority.targetRoasAuthority).toBe(true);

    const readiness = resolveNativeAdCalibrationActionReadiness(inputs);

    expect(readiness.cut).toEqual({
      ready: false,
      reason: "commercial_spend_unit_authority_missing",
      authorityBasis: null,
      observedSampleCount: 30,
      requiredSampleCount: 20,
    });
  });

  it("keeps the P25-backed cell legacy-only READY when no Target ROAS governs", () => {
    const inputs = relativeOnlyReadinessInputs();
    const readiness = resolveNativeAdCalibrationActionReadiness({
      ...inputs,
      targetAuthority: {
        ...inputs.targetAuthority,
        targetRoas: null,
        // Break-even alone still satisfies `hasCommercialTargetAuthority`, so
        // the cell has a commercial target and simply no operating ratio.
        targetRoasAuthority: false,
      },
    });

    expect(readiness.cut).toEqual({
      ready: true,
      reason: null,
      authorityBasis: "calibrated_relative",
      observedSampleCount: 30,
      requiredSampleCount: 20,
    });
  });

  it("keeps a P25-null PURCHASE cell blocked when an account-wide contradiction invalidates the only spend proof", () => {
    const thinPurchaseRows = Array.from({ length: 5 }, (_, index) =>
      makeRow({
        sourceRowId: `thin-purchase-${index}`,
        adId: `thin-purchase-${index}`,
        optimizationGoal: "PURCHASE",
        customEventType: "PURCHASE",
      }),
    );
    const valueRows = Array.from({ length: 20 }, (_, index) =>
      makeRow({
        sourceRowId: `value-proof-${index}`,
        adId: `value-proof-${index}`,
        optimizationGoal: "VALUE",
        customEventType: "VALUE",
      }),
    );
    const contradiction = makeRow({
      sourceRowId: "value-proof-contradiction",
      adId: "value-proof-contradiction",
      optimizationGoal: "VALUE",
      customEventType: "VALUE",
      conversions: 2,
      revenue: 0,
    });
    const batch = compute([...thinPurchaseRows, ...valueRows, contradiction], {
      target: AOV_ONLY_TARGET,
    });
    const purchaseExact = batch.cells.find(
      (cell) =>
        cell.key.cellScope === "objective_cohort_context" &&
        cell.key.optimizationContext === "goal=PURCHASE|event=PURCHASE",
    );

    expect(batch.spendUnitAuthority).toMatchObject({
      status: "blocked",
      accountAovEvidence: {
        status: "contradictory_purchase_truth",
      },
    });
    expect(purchaseExact?.accountCalibration.roasRatioP25).toBeNull();
    expect(purchaseExact?.actionReadiness.cut).toEqual({
      ready: false,
      reason: "commercial_spend_unit_authority_missing",
      authorityBasis: null,
      observedSampleCount: 5,
      requiredSampleCount: 0,
    });
  });

  it("authorizes only the commercial stop-loss cut path when peer calibration is thin", () => {
    /*
      RE-PINNED: `conversions: 4` (was the fixture default of 2).

      `FRESH_TARGET` carries a Target ROAS, and with one the spend-unit
      authority is the platform AOV over that ratio — so the account needs
      `NATIVE_AD_ACCOUNT_AOV_PURCHASE_SAMPLE_FLOOR` (20) attributed purchases
      before any authority exists. Ten purchases used to be enough here only
      because the pack's legacy Target CPA outranked the platform AOV and
      supplied the unit regardless of the sample; it no longer does.

      Four purchases per row over five rows clears the AOV floor while leaving
      the PEER calibration exactly as thin (still five ads), which is the
      thinness this test is actually about.
    */
    const rows = Array.from({ length: 5 }, (_, index) =>
      makeRow({
        sourceRowId: `thin-stop-loss-${index}`,
        adId: `thin-stop-loss-${index}`,
        conversions: 4,
        revenue: 40 + index,
      }),
    );
    const exact = compute(rows).cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );

    expect(exact?.accountCalibration.roasRatioP25).toBeNull();
    expect(exact?.actionReadiness).toMatchObject({
      scale: {
        ready: false,
        authorityBasis: null,
        reason: "scale_calibration_sample_low",
      },
      cut: {
        ready: true,
        authorityBasis: "commercial_stop_loss",
        requiredSampleCount: 0,
      },
      refresh: {
        ready: false,
        authorityBasis: null,
        reason: "refresh_calibration_sample_low",
      },
    });
  });

  it("uses finalized canonical physical-account AOV for Cut while keeping exact peer calibration thin", () => {
    const exactRows = Array.from({ length: 5 }, (_, index) =>
      makeRow({
        sourceRowId: `exact-aov-${index}`,
        adId: `exact-aov-${index}`,
        conversions: 1,
        revenue: 80,
      }),
    );
    const contextIndependentRows = Array.from({ length: 15 }, (_, index) =>
      makeRow({
        sourceRowId: `account-aov-${index}`,
        adId: `account-aov-${index}`,
        campaignId: null,
        adsetId: null,
        campaignSourceRowId: null,
        campaignTruthState: null,
        campaignValidationStatus: null,
        campaignCreatedAt: null,
        campaignUpdatedAt: null,
        adsetSourceRowId: null,
        adsetTruthState: null,
        adsetValidationStatus: null,
        adsetCreatedAt: null,
        adsetUpdatedAt: null,
        conversions: 1,
        revenue: 100,
      }),
    );
    const batch = compute([...exactRows, ...contextIndependentRows], {
      target: AOV_ONLY_TARGET,
    });
    const exact = batch.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );

    expect(exact?.accountCalibration).toMatchObject({
      metaAttributedAovPurchaseCount90d: 5,
      metaAovQuality: "low_sample",
    });
    expect(batch.spendUnitAuthority).toMatchObject({
      status: "ready",
      basis: "physical_account_purchase_aov_90d",
      accountAovEvidence: {
        status: "ready",
        observedPurchaseCount: 20,
        requiredPurchaseCount: 20,
        totalRevenue: 1900,
        meanAov: 95,
      },
    });
    expect(exact?.actionReadiness.cut).toMatchObject({
      ready: true,
      authorityBasis: "commercial_stop_loss",
      requiredSampleCount: 0,
    });
    expect(exact?.actionReadiness.scale.ready).toBe(false);
    expect(exact?.actionReadiness.refresh.ready).toBe(false);
    expect(batch.qualityCounts.censoredAdExclusionCount).toBe(15);
  });

  it("keeps physical-account AOV fail-closed at 19 purchases and on contradictory or legacy evidence", () => {
    const build = (
      accountOverrides: Partial<NativeAdCalibrationSourceRow> = {},
      accountCount = 14,
    ) =>
      compute(
        [
          ...Array.from({ length: 5 }, (_, index) =>
            makeRow({
              sourceRowId: `floor-exact-${index}`,
              adId: `floor-exact-${index}`,
              conversions: 1,
              revenue: 80,
            }),
          ),
          ...Array.from({ length: accountCount }, (_, index) =>
            makeRow({
              sourceRowId: `floor-account-${index}`,
              adId: `floor-account-${index}`,
              campaignId: null,
              adsetId: null,
              conversions: 1,
              revenue: 100,
              ...accountOverrides,
            }),
          ),
        ],
        { target: AOV_ONLY_TARGET },
      );

    const nineteen = build();
    expect(nineteen.spendUnitAuthority).toMatchObject({
      status: "blocked",
      basis: null,
      accountAovEvidence: {
        status: "insufficient_sample",
        observedPurchaseCount: 19,
      },
    });
    expect(
      nineteen.cells.find(
        (cell) => cell.key.cellScope === "objective_cohort_context",
      )?.actionReadiness.cut,
    ).toMatchObject({
      ready: false,
      reason: "commercial_spend_unit_authority_missing",
    });

    const contradictory = build({ revenue: 0 }, 15);
    expect(contradictory.spendUnitAuthority.accountAovEvidence).toMatchObject({
      status: "contradictory_purchase_truth",
      contradictoryRowCount: 15,
    });
    expect(contradictory.spendUnitAuthority.status).toBe("blocked");

    const legacy = build({ metricSchemaVersion: 1 }, 15);
    expect(legacy.spendUnitAuthority.accountAovEvidence).toMatchObject({
      status: "insufficient_sample",
      observedPurchaseCount: 5,
      legacySchemaRowCount: 15,
    });
    expect(legacy.spendUnitAuthority.status).toBe("blocked");

    const unsupported = build({ metricSchemaVersion: 3 }, 15);
    expect(unsupported.spendUnitAuthority.accountAovEvidence).toMatchObject({
      status: "contradictory_purchase_truth",
      observedPurchaseCount: 5,
      unsupportedSchemaRowCount: 15,
    });
    expect(unsupported.spendUnitAuthority.status).toBe("blocked");

    const malformed = build({ spend: -1 }, 15);
    expect(malformed.spendUnitAuthority.accountAovEvidence).toMatchObject({
      status: "contradictory_purchase_truth",
      observedPurchaseCount: 5,
      contradictoryRowCount: 15,
    });
    expect(malformed.spendUnitAuthority.status).toBe("blocked");
  });

  it("keeps conflicting account-AOV duplicate evidence permutation-invariant", () => {
    const exact = makeRow({
      sourceRowId: "duplicate-exact",
      adId: "duplicate-exact",
      conversions: 5,
      revenue: 400,
    });
    const duplicateA = makeRow({
      sourceRowId: "duplicate-a",
      adId: "duplicate-account",
      campaignId: null,
      adsetId: null,
      conversions: 20,
      revenue: 2_000,
    });
    const duplicateB = {
      ...duplicateA,
      sourceRowId: "duplicate-b",
      conversions: 21,
      revenue: 2_100,
    };
    const duplicateBReplay = {
      ...duplicateB,
      sourceRowId: "duplicate-c",
    };
    const first = compute([exact, duplicateA, duplicateB, duplicateBReplay], {
      target: AOV_ONLY_TARGET,
    });
    const permuted = compute(
      [duplicateBReplay, duplicateB, exact, duplicateA],
      { target: AOV_ONLY_TARGET },
    );

    expect(first.spendUnitAuthority.accountAovEvidence).toMatchObject({
      status: "contradictory_purchase_truth",
      contradictoryRowCount: 3,
      observedPurchaseCount: 5,
      totalRevenue: 400,
    });
    expect(permuted.spendUnitAuthority).toEqual(first.spendUnitAuthority);
    expect(permuted.sourceManifestHash).toBe(first.sourceManifestHash);
    expect(permuted.generationContentHash).toBe(first.generationContentHash);

    const metricConflict = compute(
      [
        exact,
        duplicateA,
        {
          ...duplicateA,
          sourceRowId: "duplicate-spend-conflict",
          spend: duplicateA.spend + 1,
        },
      ],
      { target: AOV_ONLY_TARGET },
    );
    expect(metricConflict.spendUnitAuthority.accountAovEvidence).toMatchObject({
      status: "contradictory_purchase_truth",
      contradictoryRowCount: 2,
      observedPurchaseCount: 5,
    });
    expect(metricConflict.spendUnitAuthority.status).toBe("blocked");
  });

  it("binds account-AOV evidence into manifests and isolates mixed currency or fractional purchase truth", () => {
    const exact = makeRow({
      sourceRowId: "manifest-exact",
      adId: "manifest-exact",
      conversions: 5,
      revenue: 400,
    });
    const accountOnly = makeRow({
      sourceRowId: "manifest-account",
      adId: "manifest-account",
      campaignId: null,
      adsetId: null,
      conversions: 15,
      revenue: 1500,
    });
    const first = compute([exact, accountOnly], { target: AOV_ONLY_TARGET });
    const changed = compute([exact, { ...accountOnly, revenue: 1800 }], {
      target: AOV_ONLY_TARGET,
    });
    expect(first.sourceManifestHash).not.toBe(changed.sourceManifestHash);
    expect(first.generationContentHash).not.toBe(changed.generationContentHash);

    const mixedCurrency = compute([
      exact,
      {
        ...accountOnly,
        sourceRowId: "mixed-currency",
        adId: "mixed-currency",
        accountCurrency: "EUR",
        sourceAccountCurrency: "EUR",
      },
    ]);
    expect(mixedCurrency).toMatchObject({
      expectedCellCount: 0,
      cells: [],
      observations: [],
      sourceProvenance: {
        currencyAdmission: {
          status: "blocked",
          reason: "mixed_source_currency",
          candidateRowCount: 2,
          admittedRowCount: 0,
          anomalyRowCount: 2,
          distinctSourceCurrencyCount: 2,
          distinctResolvedCurrencyCount: 2,
        },
      },
      spendUnitAuthority: {
        status: "blocked",
        basis: null,
        accountAovEvidence: {
          status: "contradictory_purchase_truth",
          contradictoryRowCount: 2,
        },
      },
    });
    expect(
      mixedCurrency.sourceProvenance.currencyAdmission.manifestHash,
    ).toMatch(/^[0-9a-f]{64}$/);

    const fractional = compute(
      [
        exact,
        {
          ...accountOnly,
          sourceRowId: "fractional",
          adId: "fractional",
          conversions: 15.5,
        },
      ],
      { target: AOV_ONLY_TARGET },
    );
    expect(fractional.spendUnitAuthority.accountAovEvidence).toMatchObject({
      status: "contradictory_purchase_truth",
      contradictoryRowCount: 1,
      observedPurchaseCount: 5,
    });
    expect(fractional.observations.map((row) => row.adId)).not.toContain(
      "fractional",
    );

    for (const [label, metrics] of [
      ["negative", { conversions: -1, revenue: 100 }],
      ["non-finite", { conversions: 1, revenue: Number.NaN }],
    ] as const) {
      const malformed = compute(
        [
          exact,
          accountOnly,
          {
            ...accountOnly,
            sourceRowId: `${label}-canonical`,
            adId: `${label}-canonical`,
            ...metrics,
          },
        ],
        { target: AOV_ONLY_TARGET },
      );
      expect(
        malformed.spendUnitAuthority.accountAovEvidence,
        label,
      ).toMatchObject({
        status: "contradictory_purchase_truth",
        contradictoryRowCount: 1,
        observedPurchaseCount: 20,
      });
      expect(malformed.spendUnitAuthority.status, label).toBe("blocked");
      expect(malformed.sourceManifestHash, label).not.toBe(
        first.sourceManifestHash,
      );
    }
  });

  it("hashes missing or mismatched source currency into a complete blocked account generation", () => {
    const missingImmutableSource = compute([
      makeRow({
        sourceRowId: "missing-source-currency",
        sourceAccountCurrency: null,
        accountCurrency: "USD",
      }),
    ]);
    expect(missingImmutableSource).toMatchObject({
      expectedCellCount: 0,
      cells: [],
      observations: [],
      sourceProvenance: {
        currencyAdmission: {
          status: "blocked",
          keyBasis: "bound_provider_fallback",
          accountCurrency: "USD",
          reason: "source_currency_missing",
          candidateRowCount: 1,
          admittedRowCount: 0,
          anomalyRowCount: 1,
          sourceCurrencyMissingRowCount: 1,
        },
      },
      spendUnitAuthority: {
        status: "blocked",
        basis: null,
        baseSpendUnit: null,
        accountAovEvidence: {
          status: "contradictory_purchase_truth",
          accountCurrency: "USD",
          contradictoryRowCount: 1,
        },
      },
    });

    const resolvedSourceMismatch = compute([
      makeRow({
        sourceRowId: "resolved-source-mismatch",
        sourceAccountCurrency: "USD",
        accountCurrency: "EUR",
      }),
    ]);
    expect(resolvedSourceMismatch).toMatchObject({
      expectedCellCount: 0,
      cells: [],
      observations: [],
      sourceProvenance: {
        currencyAdmission: {
          status: "blocked",
          keyBasis: "immutable_source",
          accountCurrency: "USD",
          reason: "resolved_source_currency_mismatch",
          candidateRowCount: 1,
          admittedRowCount: 0,
          anomalyRowCount: 1,
          resolvedSourceMismatchRowCount: 1,
        },
      },
      spendUnitAuthority: {
        status: "blocked",
        basis: null,
        accountAovEvidence: {
          status: "contradictory_purchase_truth",
          accountCurrency: "USD",
          contradictoryRowCount: 1,
        },
      },
    });
    expect(missingImmutableSource.sourceManifestHash).not.toBe(
      resolvedSourceMismatch.sourceManifestHash,
    );
    expect(
      missingImmutableSource.sourceProvenance.currencyAdmission.manifestHash,
    ).not.toBe(
      resolvedSourceMismatch.sourceProvenance.currencyAdmission.manifestHash,
    );
  });

  it("binds the account timezone to the complete singular latest immutable source date", () => {
    const older = makeRow({
      sourceRowId: "timezone-older",
      date: "2026-07-10",
      accountTimezone: "America/Los_Angeles",
      sourceAccountTimezone: "America/Los_Angeles",
    });
    const latest = makeRow({
      sourceRowId: "timezone-latest",
      date: "2026-07-11",
      accountTimezone: "Europe/Istanbul",
      sourceAccountTimezone: "Europe/Istanbul",
    });
    const batch = compute([older, latest]);

    expect(batch.sourceProvenance.timezoneAdmission).toMatchObject({
      contractVersion: "engine-v3-native-ad-timezone-admission.v1",
      status: "ready",
      keyBasis: "immutable_latest_source_date",
      accountTimezone: "Europe/Istanbul",
      reason: null,
      candidateRowCount: 2,
      latestSourceDate: "2026-07-11",
      latestSourceRowCount: 1,
      admittedRowCount: 2,
      anomalyRowCount: 0,
      sourceTimezoneMissingRowCount: 0,
      distinctSourceTimezoneCount: 1,
    });
    expect(batch.sourceProvenance.timezoneAdmission.manifestHash).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(
      new Set(batch.observations.map((row) => row.accountTimezone)),
    ).toEqual(new Set(["Europe/Istanbul"]));
    expect(
      new Set(batch.cells.map((cell) => cell.key.accountTimezone)),
    ).toEqual(new Set(["Europe/Istanbul"]));

    const olderSourceRestated = compute([
      {
        ...older,
        accountTimezone: "UTC",
        sourceAccountTimezone: "UTC",
      },
      latest,
    ]);
    expect(
      olderSourceRestated.sourceProvenance.timezoneAdmission.accountTimezone,
    ).toBe("Europe/Istanbul");
    expect(
      olderSourceRestated.sourceProvenance.timezoneAdmission.manifestHash,
    ).not.toBe(batch.sourceProvenance.timezoneAdmission.manifestHash);
    expect(olderSourceRestated.inputManifestHash).not.toBe(
      batch.inputManifestHash,
    );
  });

  it("hashes missing or mixed latest-date source timezone into a complete blocked account generation", () => {
    const older = makeRow({
      sourceRowId: "timezone-older-valid",
      date: "2026-07-10",
      accountTimezone: "Europe/Istanbul",
      sourceAccountTimezone: "Europe/Istanbul",
    });
    const missing = compute([
      older,
      makeRow({
        sourceRowId: "timezone-latest-missing",
        date: "2026-07-11",
        accountTimezone: "America/Chicago",
        sourceAccountTimezone: null,
      }),
    ]);
    expect(missing).toMatchObject({
      expectedCellCount: 0,
      cells: [],
      observations: [],
      sourceProvenance: {
        timezoneAdmission: {
          status: "blocked",
          keyBasis: null,
          accountTimezone: null,
          reason: "latest_source_timezone_missing",
          candidateRowCount: 2,
          latestSourceDate: "2026-07-11",
          latestSourceRowCount: 1,
          admittedRowCount: 0,
          anomalyRowCount: 1,
          sourceTimezoneMissingRowCount: 1,
          distinctSourceTimezoneCount: 0,
        },
      },
      spendUnitAuthority: {
        status: "blocked",
        basis: null,
        baseSpendUnit: null,
      },
    });

    const mixed = compute([
      older,
      makeRow({
        sourceRowId: "timezone-latest-a",
        adId: "timezone-latest-a",
        date: "2026-07-11",
        accountTimezone: "Europe/Istanbul",
        sourceAccountTimezone: "Europe/Istanbul",
      }),
      makeRow({
        sourceRowId: "timezone-latest-b",
        adId: "timezone-latest-b",
        date: "2026-07-11",
        accountTimezone: "America/Chicago",
        sourceAccountTimezone: "America/Chicago",
      }),
    ]);
    expect(mixed).toMatchObject({
      expectedCellCount: 0,
      cells: [],
      observations: [],
      sourceProvenance: {
        timezoneAdmission: {
          status: "blocked",
          reason: "mixed_latest_source_timezone",
          candidateRowCount: 3,
          latestSourceDate: "2026-07-11",
          latestSourceRowCount: 2,
          admittedRowCount: 0,
          anomalyRowCount: 2,
          sourceTimezoneMissingRowCount: 0,
          distinctSourceTimezoneCount: 2,
        },
      },
      spendUnitAuthority: {
        status: "blocked",
        basis: null,
        baseSpendUnit: null,
      },
    });
    expect(missing.sourceProvenance.timezoneAdmission.manifestHash).not.toBe(
      mixed.sourceProvenance.timezoneAdmission.manifestHash,
    );
    expect(missing.inputManifestHash).not.toBe(mixed.inputManifestHash);
  });

  it("keeps non-finite database purchase truth in the contradiction receipt", () => {
    const exact = makeRow({
      sourceRowId: "mapper-exact",
      adId: "mapper-exact",
      conversions: 5,
      revenue: 400,
    });
    const accountOnly = makeRow({
      sourceRowId: "mapper-account",
      adId: "mapper-account",
      campaignId: null,
      adsetId: null,
      conversions: 15,
      revenue: 1_500,
    });
    const malformed = mapNativeAdCalibrationSourceRow({
      ...toDbSourceRow(accountOnly),
      source_row_id: "mapper-non-finite",
      ad_id: "mapper-non-finite",
      conversions: "1",
      revenue: "NaN",
    });

    expect(Number.isNaN(malformed.revenue)).toBe(true);
    const batch = compute([exact, accountOnly, malformed], {
      target: AOV_ONLY_TARGET,
    });
    expect(batch.spendUnitAuthority).toMatchObject({
      status: "blocked",
      basis: null,
      accountAovEvidence: {
        status: "contradictory_purchase_truth",
        contradictoryRowCount: 1,
        observedPurchaseCount: 20,
      },
    });
    expect(batch.sourceManifestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps thin-cell commercial stop-loss authority closed when NO commercial anchor is configured", () => {
    /*
     * WHAT CHANGED: break-even is no longer a REQUIRED input.
     *
     * This case used to require BOTH a target ROAS and an explicit break-even
     * ROAS, so an account configured with a target ROAS alone had its Cut
     * refused with `break_even_roas_authority_missing` — a refusal on an input
     * nothing on this path consumes. Every lane in
     * `buildNativeAdSpendUnitAuthority` either takes a Target CPA whole or
     * divides an AOV by the Target ROAS, and the relative Cut boundary is a
     * Target-ROAS ratio; break-even reached none of them.
     *
     * The rule is now the one `account-decision-profile.ts` already spells:
     * a commercial ratio of EITHER kind. Break-even is still USED where it is
     * present — it is the better boundary for an economic Cut — it just no
     * longer refuses the action by its absence.
     */
    // RE-PINNED to `conversions: 4` for the same reason as the thin stop-loss
    // case above: the TARGET-ROAS-ONLY branch below now needs the platform AOV
    // sample floor cleared, because the pack's Target CPA no longer outranks it.
    const rows = Array.from({ length: 5 }, (_, index) =>
      makeRow({
        sourceRowId: `thin-missing-anchor-${index}`,
        adId: `thin-missing-anchor-${index}`,
        conversions: 4,
        revenue: 40 + index,
      }),
    );

    // NEITHER anchor: there is no commercial ratio at all, so Cut stays closed.
    // This is the guard against reading the loosening as "no anchor needed".
    const noAnchor = compute(rows, {
      target: { ...FRESH_TARGET, targetRoas: null, breakEvenRoas: null },
    }).cells.find((cell) => cell.key.cellScope === "objective_cohort_context");
    expect(noAnchor?.actionReadiness.cut).toEqual({
      ready: false,
      reason: "target_roas_authority_missing",
      authorityBasis: null,
      observedSampleCount: 0,
      requiredSampleCount: 0,
    });

    // BREAK-EVEN ONLY, no target ROAS. The rule is EITHER anchor, so this
    // authorizes too — and symmetrically, which is the point: the loosening is
    // "a commercial ratio of either kind", not "break-even no longer counts".
    const breakEvenOnly = compute(rows, {
      target: { ...FRESH_TARGET, targetRoas: null },
    }).cells.find((cell) => cell.key.cellScope === "objective_cohort_context");
    expect(breakEvenOnly?.actionReadiness.cut).toEqual({
      ready: true,
      reason: null,
      authorityBasis: "commercial_stop_loss",
      observedSampleCount: 0,
      requiredSampleCount: 0,
    });

    // TARGET ROAS ONLY — the case the canonical rule is about. It used to be
    // refused for a missing break-even; it is now authorized on the commercial
    // stop-loss basis, on this thin cell, with no other input added.
    const targetRoasOnly = compute(rows, {
      target: { ...FRESH_TARGET, breakEvenRoas: null },
    }).cells.find((cell) => cell.key.cellScope === "objective_cohort_context");
    expect(targetRoasOnly?.actionReadiness.cut).toEqual({
      ready: true,
      reason: null,
      authorityBasis: "commercial_stop_loss",
      // All five rows are observed here. They were declared commercially
      // excluded before — `commercialAuthorityAdExclusionCount` counted every
      // purchase observation on a ROAS-only account — which is the second half
      // of the same defect: not only was the action refused, the evidence for
      // it was discarded.
      observedSampleCount: 5,
      requiredSampleCount: 0,
    });
  });

  it("keeps an old but bitemporally valid target authoritative", () => {
    const rows = Array.from({ length: 30 }, (_, index) =>
      makeRow({
        sourceRowId: `old-target-${index}`,
        adId: `old-target-${index}`,
        revenue: 180 + index * 5,
      }),
    );
    const recent = compute(rows, { target: FRESH_TARGET });
    const old = compute(rows, { target: OLD_TARGET });
    const recentExact = recent.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );
    const oldExact = old.cells.find(
      (cell) => cell.key.cellScope === "objective_cohort_context",
    );

    expect(old.targetAuthority).toMatchObject({
      status: "stale",
      targetRoasAuthority: true,
      breakEvenRoasAuthority: true,
    });
    expect(old.qualityCounts.commercialAuthorityAdExclusionCount).toBe(0);
    expect(oldExact?.qualityStatus).toBe(recentExact?.qualityStatus);
    expect(oldExact?.actionReadiness.scale).toEqual(
      recentExact?.actionReadiness.scale,
    );
    expect(oldExact?.actionReadiness.cut).toEqual(
      recentExact?.actionReadiness.cut,
    );
    expect(oldExact?.actionReadiness.refresh).toEqual(
      recentExact?.actionReadiness.refresh,
    );
    /*
      RE-PINNED. `FRESH_TARGET`/`OLD_TARGET` carry a Target ROAS of 2 as well as
      a legacy Target CPA of 50, and with a Target ROAS the basis is the
      platform AOV over that ratio: 60 attributed purchases on 7,575.00 of
      revenue is a mean of 126.25, and 126.25 / 2 = 63.125.

      What this test measures — that an OLD but bitemporally valid target stays
      authoritative, with the same readiness as the fresh one — is unchanged and
      is asserted above. Only the provenance of the unit moved.
    */
    expect(oldExact?.actionReadiness.spendUnitAuthority).toMatchObject({
      status: "ready",
      basis: "physical_account_purchase_aov_90d",
      baseSpendUnit: 63.125,
    });
  });

  it("fails target authority closed for missing, deleted, cutoff-unsafe, and invalid anchors", () => {
    const deleted = resolveNativeAdTargetAuthority(
      { ...FRESH_TARGET, operation: "delete" },
      CUTOFF,
    );
    const futureEffective = resolveNativeAdTargetAuthority(
      {
        ...FRESH_TARGET,
        effectiveAt: "2026-07-12T03:06:00.000Z",
        recordedAt: "2026-07-12T03:06:01.000Z",
      },
      CUTOFF,
    );
    const futureRecorded = resolveNativeAdTargetAuthority(
      {
        ...FRESH_TARGET,
        recordedAt: "2026-07-12T03:06:00.000Z",
      },
      CUTOFF,
    );
    const reversedBitemporalOrder = resolveNativeAdTargetAuthority(
      {
        ...FRESH_TARGET,
        effectiveAt: "2026-07-01T00:00:02.000Z",
        recordedAt: "2026-07-01T00:00:01.000Z",
      },
      CUTOFF,
    );
    const invalidTimestamps = resolveNativeAdTargetAuthority(
      {
        ...FRESH_TARGET,
        effectiveAt: "not-a-date",
        recordedAt: null,
      },
      CUTOFF,
    );

    for (const authority of [
      resolveNativeAdTargetAuthority(null, CUTOFF),
      deleted,
      futureEffective,
      futureRecorded,
      reversedBitemporalOrder,
      invalidTimestamps,
    ]) {
      expect(authority.targetRoasAuthority).toBe(false);
      expect(authority.breakEvenRoasAuthority).toBe(false);
    }
    expect(resolveNativeAdTargetAuthority(null, CUTOFF).status).toBe("missing");
    expect(deleted.status).toBe("missing");
    for (const authority of [
      futureEffective,
      futureRecorded,
      reversedBitemporalOrder,
      invalidTimestamps,
    ]) {
      expect(authority.status).toBe("cutoff_unsafe");
    }

    expect(
      resolveNativeAdTargetAuthority(
        { ...FRESH_TARGET, targetRoas: 0, breakEvenRoas: 1.5 },
        CUTOFF,
      ),
    ).toMatchObject({
      status: "fresh",
      targetRoasAuthority: false,
      breakEvenRoasAuthority: true,
    });
    expect(
      resolveNativeAdTargetAuthority(
        { ...FRESH_TARGET, targetRoas: 2, breakEvenRoas: -1 },
        CUTOFF,
      ),
    ).toMatchObject({
      status: "fresh",
      targetRoasAuthority: true,
      breakEvenRoasAuthority: false,
    });
    expect(
      resolveNativeAdTargetAuthority(
        { ...FRESH_TARGET, targetRoas: Number.NaN, breakEvenRoas: 1.5 },
        CUTOFF,
      ).targetRoasAuthority,
    ).toBe(false);
  });

  it("defines cutoff safety exhaustively for every target authority status", () => {
    const cases: ReadonlyArray<
      readonly [NativeAdTargetAuthorityStatus, boolean]
    > = [
      ["fresh", true],
      ["stale", true],
      ["missing", false],
      ["cutoff_unsafe", false],
    ];

    for (const [status, expected] of cases) {
      expect(isNativeAdTargetAuthorityCutoffSafe(status)).toBe(expected);
    }
  });

  it("hard-disables historical/currently unbound computation", () => {
    expect(() => resolveNativeAdCalibrationDate(`${AS_OF}T03:00:00Z`)).toThrow(
      NativeAdHistoricalCalibrationUnsafeError,
    );
    expect(() => resolveNativeAdCalibrationDate("2026-02-31")).toThrow(
      NativeAdHistoricalCalibrationUnsafeError,
    );
    expect(() =>
      resolveNativeAdCalibrationCutoff("2026-07-11", CUTOFF),
    ).toThrow(NativeAdHistoricalCalibrationUnsafeError);
    expect(() =>
      compute([
        makeRow({
          providerAccountRefId: "00000000-0000-4000-8000-000000000999",
        }),
      ]),
    ).toThrow(/provider binding mismatch/i);
  });
});

describe("native ad calibration append-only persistence", () => {
  it("persists and proves an empty generation without retaining stale cells", async () => {
    const batch = compute([]);
    const calls: string[] = [];
    const db = fakeDb((query) => {
      calls.push(query);
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query === ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: PROVIDER_ACCOUNT_ID,
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_BATCH_AT_CUTOFF_SQL) return [];
      if (query === READ_EXISTING_NATIVE_AD_CALIBRATION_BATCH_BY_CONTENT_SQL) {
        return [];
      }
      if (query === INSERT_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        return [{ id: BATCH_ID }];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_CELL_SET_PROOF_SQL) return [];
      if (query === COMPLETE_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        return [{ id: BATCH_ID }];
      }
      throw new Error(`Unexpected SQL: ${query}`);
    });

    await expect(
      replaceNativeAdCalibrationBatch(
        { batch, jobRunId: JOB_RUN_ID },
        { db, transaction: async (operation) => operation() },
      ),
    ).resolves.toMatchObject({
      batchId: BATCH_ID,
      rowsWritten: 0,
      expectedCellCount: 0,
      idempotentReplay: false,
      generationContentHash: batch.generationContentHash,
    });
    expect(calls).not.toContain(INSERT_NATIVE_AD_CALIBRATION_SQL);
    expect(calls.some((query) => /^DELETE\s/i.test(query.trim()))).toBe(false);
  });

  it("reuses a verified earlier batch when a later transaction sees identical content", async () => {
    const existingBatch = compute([makeRow()]);
    const rerun = compute([makeRow()], { cutoff: LATER_CUTOFF });
    const db = fakeDb((query) => {
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: LATER_CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query === ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: PROVIDER_ACCOUNT_ID,
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_BATCH_AT_CUTOFF_SQL) return [];
      if (query === READ_EXISTING_NATIVE_AD_CALIBRATION_BATCH_BY_CONTENT_SQL) {
        return [
          {
            id: BATCH_ID,
            as_of_cutoff: CUTOFF,
            generation_content_hash: existingBatch.generationContentHash,
            input_manifest_hash: existingBatch.inputManifestHash,
            source_manifest_hash: existingBatch.sourceManifestHash,
            cell_set_hash: existingBatch.cellSetHash,
            expected_cell_count: existingBatch.expectedCellCount,
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_CELL_SET_PROOF_SQL) {
        return proofRows(existingBatch);
      }
      throw new Error(`Unexpected SQL: ${query}`);
    });

    const result = await replaceNativeAdCalibrationBatch(
      { batch: rerun, jobRunId: JOB_RUN_ID },
      { db, transaction: async (operation) => operation() },
    );
    expect(result).toMatchObject({
      batchId: BATCH_ID,
      rowsWritten: 0,
      idempotentReplay: true,
      generationContentHash: existingBatch.generationContentHash,
      inputManifestHash: existingBatch.inputManifestHash,
    });
  });

  it("rejects same-cutoff contradictory content and a forged transaction receipt", async () => {
    const batch = compute([makeRow()]);
    const binding = {
      provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
      provider_account_id: PROVIDER_ACCOUNT_ID,
    };
    const conflictDb = fakeDb((query) => {
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query === ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL) return [binding];
      if (query === READ_NATIVE_AD_CALIBRATION_BATCH_AT_CUTOFF_SQL) {
        return [
          {
            id: BATCH_ID,
            completeness_status: "complete",
            generation_content_hash: "f".repeat(64),
          },
        ];
      }
      throw new Error(`Unexpected SQL: ${query}`);
    });
    await expect(
      replaceNativeAdCalibrationBatch(
        { batch, jobRunId: JOB_RUN_ID },
        { db: conflictDb, transaction: async (operation) => operation() },
      ),
    ).rejects.toThrow(/same_cutoff_generation_conflict/);

    const forgedDb = fakeDb((query) =>
      query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL
        ? [
            {
              computation_cutoff: LATER_CUTOFF,
              transaction_isolation: "repeatable read",
            },
          ]
        : [],
    );
    await expect(
      replaceNativeAdCalibrationBatch(
        { batch, jobRunId: JOB_RUN_ID },
        { db: forgedDb, transaction: async (operation) => operation() },
      ),
    ).rejects.toThrow(/transaction receipt does not match/i);

    const tamperedCurrencyReceipt: NativeAdCalibrationBatch = {
      ...batch,
      sourceProvenance: {
        ...batch.sourceProvenance,
        currencyAdmission: {
          ...batch.sourceProvenance.currencyAdmission,
          manifestHash: "not-a-hash",
        },
      },
    };
    await expect(
      replaceNativeAdCalibrationBatch(
        { batch: tamperedCurrencyReceipt, jobRunId: JOB_RUN_ID },
        {
          db: fakeDb(() => {
            throw new Error("Persistence must not run for a forged receipt.");
          }),
          transaction: async (operation) => operation(),
        },
      ),
    ).rejects.toThrow(/currency admission receipt is malformed/i);

    const tamperedTimezoneReceipt: NativeAdCalibrationBatch = {
      ...batch,
      sourceProvenance: {
        ...batch.sourceProvenance,
        timezoneAdmission: {
          ...batch.sourceProvenance.timezoneAdmission,
          manifestHash: "not-a-hash",
        },
      },
    };
    await expect(
      replaceNativeAdCalibrationBatch(
        { batch: tamperedTimezoneReceipt, jobRunId: JOB_RUN_ID },
        {
          db: fakeDb(() => {
            throw new Error("Persistence must not run for a forged receipt.");
          }),
          transaction: async (operation) => operation(),
        },
      ),
    ).rejects.toThrow(/timezone admission receipt is malformed/i);
  });
});

describe("native ad calibration producer and SQL contract", () => {
  it("uses only physical account refs, current transaction receipt, and native epoch", () => {
    for (const fragment of [
      "d.provider_account_ref_id = $3::uuid",
      "d.provider_account_id = $4",
      "d.updated_at <= $5::timestamptz",
      "binding.provider_account_ref_id = d.provider_account_ref_id",
      "NULLIF(BTRIM(account.currency), '')",
      "NULLIF(BTRIM(d.account_timezone), '') AS source_account_timezone",
      "NULLIF(BTRIM(d.account_currency), '') AS source_account_currency",
    ]) {
      expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL).toContain(fragment);
    }
    expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL).toContain(
      "NULLIF(BTRIM(d.account_timezone), '') AS account_timezone",
    );
    expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL).not.toContain(
      "NULLIF(BTRIM(account.timezone), '')",
    );
    expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL).toMatch(
      /COALESCE\(\s*NULLIF\(BTRIM\(d\.account_currency\), ''\),\s*NULLIF\(BTRIM\(account\.currency\), ''\)\s*\) AS account_currency/,
    );
    expect(READ_NATIVE_AD_TARGET_AUTHORITY_FOR_ACCOUNT_SQL).toContain(
      "binding.provider_account_ref_id = $2::uuid",
    );
    expect(READ_NATIVE_AD_TARGET_AUTHORITY_FOR_ACCOUNT_SQL).toContain(
      "history.recorded_at <= $4::timestamptz",
    );
    for (const query of [
      LIST_NATIVE_AD_PROVIDER_BINDINGS_SQL,
      ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL,
    ]) {
      expect(query).toContain("JOIN provider_accounts account");
      expect(query).toContain("account.provider = binding.provider");
      expect(query).toContain(
        "account.external_account_id = binding.provider_account_id",
      );
      expect(query).toContain("AND binding.is_selected");
    }
    expect(INSERT_NATIVE_AD_CALIBRATION_BATCH_SQL).toContain(
      "generation_content_hash",
    );
    expect(CREATE_NATIVE_AD_CALIBRATION_BATCH_TABLE_SQL).toContain(
      "ON DELETE RESTRICT",
    );
    expect(CREATE_NATIVE_AD_CALIBRATION_BATCH_TABLE_SQL).not.toContain(
      "immutable_generation",
    );
    expect(CREATE_NATIVE_AD_CALIBRATION_TABLE_SQL).toContain(
      "provider_account_ref_id UUID NOT NULL",
    );
    expect(
      NATIVE_AD_CALIBRATION_MIGRATION_SQL.indexOf(
        "idx_provider_accounts_physical_identity",
      ),
    ).toBeLessThan(
      NATIVE_AD_CALIBRATION_MIGRATION_SQL.indexOf(
        "CREATE TABLE IF NOT EXISTS engine_v3_ad_account_calibration_batches",
      ),
    );
    expect(NATIVE_AD_CALIBRATION_POLICY_VERSION).toContain(
      NATIVE_AD_ENGINE_VERSION,
    );
    expect(
      adCalibrationJobAdvisoryLockKey({ businessId: BUSINESS_ID, asOf: AS_OF }),
    ).toBeTypeOf("bigint");
  });

  it("fails the exact schema gate on type/nullability/constraint/index/trigger drift", async () => {
    const readyDb = fakeDb((query) => exactSchemaRows(query));
    await expect(
      inspectNativeAdCalibrationSchemaCapability(readyDb),
    ).resolves.toEqual({ ready: true, missing: [], mismatched: [] });

    const driftedDb = fakeDb((query) => {
      const rows = exactSchemaRows(query);
      if (query.includes("JOIN pg_attribute")) {
        return rows.map((row) =>
          row.column_name === "provider_account_ref_id" &&
          row.table_name === NATIVE_AD_CALIBRATION_TABLE
            ? { ...row, not_null: false }
            : row,
        );
      }
      return rows.filter(
        (row) => row.name !== "engine_v3_ad_calibration_daily_binding_fk",
      );
    });
    await expect(
      inspectNativeAdCalibrationSchemaCapability(driftedDb),
    ).resolves.toMatchObject({
      ready: false,
      missing: ["constraint:engine_v3_ad_calibration_daily_binding_fk"],
      mismatched: [
        `${NATIVE_AD_CALIBRATION_TABLE}.provider_account_ref_id:column_contract`,
      ],
    });
  });

  it("runs the scheduled account loop through a complete empty-source generation", async () => {
    let sourceParams: unknown[] | undefined;
    const db = fakeDb((query, params) => {
      if (query === "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        return [];
      if (query.includes("pg_try_advisory_xact_lock")) {
        return [{ acquired: true }];
      }
      if (query.includes("INSERT INTO engine_v3_job_runs")) {
        return [{ id: JOB_RUN_ID }];
      }
      if (query.startsWith("SAVEPOINT")) return [];
      const schema = exactSchemaRows(query);
      if (schema.length > 0 || query.includes("FROM pg_trigger")) return schema;
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query === LIST_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: PROVIDER_ACCOUNT_ID,
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_SOURCE_SQL) {
        sourceParams = params;
        return [];
      }
      if (query === READ_NATIVE_AD_TARGET_AUTHORITY_FOR_ACCOUNT_SQL) return [];
      if (query === ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: PROVIDER_ACCOUNT_ID,
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_BATCH_AT_CUTOFF_SQL) return [];
      if (query === READ_EXISTING_NATIVE_AD_CALIBRATION_BATCH_BY_CONTENT_SQL) {
        return [];
      }
      if (query === INSERT_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        return [{ id: BATCH_ID }];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_CELL_SET_PROOF_SQL) return [];
      if (query === COMPLETE_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        return [{ id: BATCH_ID }];
      }
      if (query.includes("SET status = 'success'")) return [{ id: JOB_RUN_ID }];
      throw new Error(`Unexpected SQL: ${query}`);
    });

    const result = await runAdCalibrationJob(
      { businessId: BUSINESS_ID, asOf: AS_OF },
      {
        /*
        The store was NEVER CONSULTED for these cases, which is what
        `undefined` means in the authority contract.

        This block is about the calibration SQL contract and its persisted
        generation hashes. Returning `null` would say "we asked the store and
        it had nothing", which is a different fact, enters the generation
        content, and changes every pinned hash here for a reason that has
        nothing to do with what these cases measure. The store's own wiring is
        proven in `shopify-anchor-wiring` and in the ephemeral-database seam.
      */
        resolveObservedAov: async () => undefined,
        db,
        transaction: async (operation) => operation(),
        businessGuard: async () => null,
        resolveFlags: async () => enabledFlags(),
      },
    );
    expect(result).toMatchObject({
      status: "success",
      rowsWritten: 0,
      expectedCellCount: 0,
      idempotentReplay: false,
      batches: [
        {
          providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
          providerAccountId: PROVIDER_ACCOUNT_ID,
          batchId: BATCH_ID,
          expectedCellCount: 0,
        },
      ],
    });
    expect(sourceParams).toEqual([
      BUSINESS_ID,
      AS_OF,
      PROVIDER_ACCOUNT_REF_ID,
      PROVIDER_ACCOUNT_ID,
      CUTOFF,
    ]);
  });

  it("keeps a healthy account and a dimension-blocked account in one atomic successful business receipt", async () => {
    const healthySource = makeRow({
      sourceRowId: "healthy-account-source",
      adId: "healthy-account-ad",
    });
    const blockedSource = makeRow({
      sourceRowId: "blocked-account-source",
      providerAccountRefId: SECOND_PROVIDER_ACCOUNT_REF_ID,
      providerAccountId: SECOND_PROVIDER_ACCOUNT_ID,
      adId: "blocked-account-ad",
      sourceAccountCurrency: null,
      accountCurrency: "USD",
      sourceAccountTimezone: null,
      accountTimezone: "America/Chicago",
    });
    const healthyBatch = computeNativeAdCalibrationBatch({
      businessId: BUSINESS_ID,
      providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
      providerAccountId: PROVIDER_ACCOUNT_ID,
      asOf: AS_OF,
      computationCutoff: CUTOFF,
      sourceRows: [healthySource],
      targetAuthority: null,
    });
    const blockedBatch = computeNativeAdCalibrationBatch({
      businessId: BUSINESS_ID,
      providerAccountRefId: SECOND_PROVIDER_ACCOUNT_REF_ID,
      providerAccountId: SECOND_PROVIDER_ACCOUNT_ID,
      asOf: AS_OF,
      computationCutoff: CUTOFF,
      sourceRows: [blockedSource],
      targetAuthority: null,
    });
    expect(healthyBatch.expectedCellCount).toBeGreaterThan(0);
    expect(blockedBatch).toMatchObject({
      expectedCellCount: 0,
      sourceProvenance: {
        currencyAdmission: {
          status: "blocked",
          reason: "source_currency_missing",
        },
        timezoneAdmission: {
          status: "blocked",
          reason: "latest_source_timezone_missing",
        },
      },
    });

    let successReceipt: Record<string, unknown> | null = null;
    let rolledBack = false;
    const db = fakeDb((query, params) => {
      if (query === "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        return [];
      if (query.includes("pg_try_advisory_xact_lock")) {
        return [{ acquired: true }];
      }
      if (query.includes("INSERT INTO engine_v3_job_runs")) {
        return [{ id: JOB_RUN_ID }];
      }
      if (query.startsWith("ROLLBACK TO SAVEPOINT")) {
        rolledBack = true;
        return [];
      }
      if (query.startsWith("SAVEPOINT")) return [];
      const schema = exactSchemaRows(query);
      if (schema.length > 0 || query.includes("FROM pg_trigger")) return schema;
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query === LIST_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: PROVIDER_ACCOUNT_ID,
          },
          {
            provider_account_ref_id: SECOND_PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: SECOND_PROVIDER_ACCOUNT_ID,
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_SOURCE_SQL) {
        return params?.[3] === SECOND_PROVIDER_ACCOUNT_ID
          ? [toDbSourceRow(blockedSource)]
          : [toDbSourceRow(healthySource)];
      }
      if (query === READ_NATIVE_AD_TARGET_AUTHORITY_FOR_ACCOUNT_SQL) return [];
      if (query === ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: params?.[1],
            provider_account_id: params?.[2],
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_BATCH_AT_CUTOFF_SQL) return [];
      if (query === READ_EXISTING_NATIVE_AD_CALIBRATION_BATCH_BY_CONTENT_SQL) {
        return [];
      }
      if (query === INSERT_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        return [
          {
            id:
              params?.[3] === SECOND_PROVIDER_ACCOUNT_ID
                ? SECOND_BATCH_ID
                : BATCH_ID,
          },
        ];
      }
      if (query === INSERT_NATIVE_AD_CALIBRATION_SQL) return [];
      if (query === READ_NATIVE_AD_CALIBRATION_CELL_SET_PROOF_SQL) {
        return params?.[0] === SECOND_BATCH_ID ? [] : proofRows(healthyBatch);
      }
      if (query === COMPLETE_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        return [{ id: params?.[0] }];
      }
      if (query.includes("SET status = 'success'")) {
        successReceipt = JSON.parse(String(params?.[5] ?? "{}")) as Record<
          string,
          unknown
        >;
        return [{ id: JOB_RUN_ID }];
      }
      throw new Error(`Unexpected SQL: ${query}`);
    });

    const result = await runAdCalibrationJob(
      { businessId: BUSINESS_ID, asOf: AS_OF },
      {
        /*
        The store was NEVER CONSULTED for these cases, which is what
        `undefined` means in the authority contract.

        This block is about the calibration SQL contract and its persisted
        generation hashes. Returning `null` would say "we asked the store and
        it had nothing", which is a different fact, enters the generation
        content, and changes every pinned hash here for a reason that has
        nothing to do with what these cases measure. The store's own wiring is
        proven in `shopify-anchor-wiring` and in the ephemeral-database seam.
      */
        resolveObservedAov: async () => undefined,
        db,
        transaction: async (operation) => operation(),
        businessGuard: async () => null,
        resolveFlags: async () => enabledFlags(),
      },
    );
    expect(result.status).toBe("success");
    expect(result.batches).toHaveLength(2);
    expect(result.batches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerAccountId: PROVIDER_ACCOUNT_ID,
          expectedCellCount: healthyBatch.expectedCellCount,
          currencyAdmission: expect.objectContaining({ status: "ready" }),
          timezoneAdmission: expect.objectContaining({ status: "ready" }),
        }),
        expect.objectContaining({
          providerAccountId: SECOND_PROVIDER_ACCOUNT_ID,
          expectedCellCount: 0,
          currencyAdmission: expect.objectContaining({
            status: "blocked",
            reason: "source_currency_missing",
          }),
          timezoneAdmission: expect.objectContaining({
            status: "blocked",
            reason: "latest_source_timezone_missing",
          }),
        }),
      ]),
    );
    expect(rolledBack).toBe(false);
    expect(successReceipt).toMatchObject({
      metadata: {
        provider_account_count: 2,
        batches: expect.arrayContaining([
          expect.objectContaining({
            provider_account_id: SECOND_PROVIDER_ACCOUNT_ID,
            currency_admission: expect.objectContaining({
              status: "blocked",
              reason: "source_currency_missing",
            }),
            timezone_admission: expect.objectContaining({
              status: "blocked",
              reason: "latest_source_timezone_missing",
            }),
          }),
        ]),
      },
    });
  });

  it("keeps a cross-provider source identity mismatch transaction-fatal for the whole business", async () => {
    const forgedSecondAccountSource = makeRow({
      sourceRowId: "forged-second-account-source",
      providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
      providerAccountId: PROVIDER_ACCOUNT_ID,
    });
    let rolledBack = false;
    let completedFirstBatch = false;
    const db = fakeDb((query, params) => {
      if (query === "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        return [];
      if (query.includes("pg_try_advisory_xact_lock")) {
        return [{ acquired: true }];
      }
      if (query.includes("INSERT INTO engine_v3_job_runs")) {
        return [{ id: JOB_RUN_ID }];
      }
      if (query.startsWith("ROLLBACK TO SAVEPOINT")) {
        rolledBack = true;
        return [];
      }
      if (query.startsWith("SAVEPOINT")) return [];
      const schema = exactSchemaRows(query);
      if (schema.length > 0 || query.includes("FROM pg_trigger")) return schema;
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query === LIST_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: PROVIDER_ACCOUNT_ID,
          },
          {
            provider_account_ref_id: SECOND_PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: SECOND_PROVIDER_ACCOUNT_ID,
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_SOURCE_SQL) {
        return params?.[3] === SECOND_PROVIDER_ACCOUNT_ID
          ? [toDbSourceRow(forgedSecondAccountSource)]
          : [];
      }
      if (query === READ_NATIVE_AD_TARGET_AUTHORITY_FOR_ACCOUNT_SQL) return [];
      if (query === ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL) {
        return [
          {
            provider_account_ref_id: params?.[1],
            provider_account_id: params?.[2],
          },
        ];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_BATCH_AT_CUTOFF_SQL) return [];
      if (query === READ_EXISTING_NATIVE_AD_CALIBRATION_BATCH_BY_CONTENT_SQL) {
        return [];
      }
      if (query === INSERT_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        return [{ id: BATCH_ID }];
      }
      if (query === READ_NATIVE_AD_CALIBRATION_CELL_SET_PROOF_SQL) return [];
      if (query === COMPLETE_NATIVE_AD_CALIBRATION_BATCH_SQL) {
        completedFirstBatch = true;
        return [{ id: BATCH_ID }];
      }
      if (query.includes("SET status = 'failed'")) return [{ id: JOB_RUN_ID }];
      throw new Error(`Unexpected SQL: ${query}`);
    });

    const result = await runAdCalibrationJob(
      { businessId: BUSINESS_ID, asOf: AS_OF },
      {
        /*
        The store was NEVER CONSULTED for these cases, which is what
        `undefined` means in the authority contract.

        This block is about the calibration SQL contract and its persisted
        generation hashes. Returning `null` would say "we asked the store and
        it had nothing", which is a different fact, enters the generation
        content, and changes every pinned hash here for a reason that has
        nothing to do with what these cases measure. The store's own wiring is
        proven in `shopify-anchor-wiring` and in the ephemeral-database seam.
      */
        resolveObservedAov: async () => undefined,
        db,
        transaction: async (operation) => operation(),
        businessGuard: async () => null,
        resolveFlags: async () => enabledFlags(),
      },
    );
    expect(result).toMatchObject({
      status: "failed",
      rowsWritten: 0,
      batches: [],
      errorMessage: expect.stringMatching(/provider binding mismatch/i),
    });
    expect(completedFirstBatch).toBe(true);
    expect(rolledBack).toBe(true);
  });

  it("asserts terminal job UPDATE RETURNING exactly one running row", async () => {
    const db = fakeDb((query) => {
      if (query === "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        return [];
      if (query.includes("pg_try_advisory_xact_lock")) {
        return [{ acquired: true }];
      }
      if (query.includes("INSERT INTO engine_v3_job_runs")) {
        return [{ id: JOB_RUN_ID }];
      }
      if (query.startsWith("SAVEPOINT")) return [];
      if (query.startsWith("ROLLBACK TO SAVEPOINT")) return [];
      const schema = exactSchemaRows(query);
      if (schema.length > 0 || query.includes("FROM pg_trigger")) return schema;
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query === LIST_NATIVE_AD_PROVIDER_BINDINGS_SQL) return [];
      if (query.includes("SET status = 'success'")) return [];
      if (query.includes("SET status = 'failed'")) return [{ id: JOB_RUN_ID }];
      throw new Error(`Unexpected SQL: ${query}`);
    });

    const result = await runAdCalibrationJob(
      { businessId: BUSINESS_ID, asOf: AS_OF },
      {
        /*
        The store was NEVER CONSULTED for these cases, which is what
        `undefined` means in the authority contract.

        This block is about the calibration SQL contract and its persisted
        generation hashes. Returning `null` would say "we asked the store and
        it had nothing", which is a different fact, enters the generation
        content, and changes every pinned hash here for a reason that has
        nothing to do with what these cases measure. The store's own wiring is
        proven in `shopify-anchor-wiring` and in the ephemeral-database seam.
      */
        resolveObservedAov: async () => undefined,
        db,
        transaction: async (operation) => operation(),
        businessGuard: async () => null,
        resolveFlags: async () => enabledFlags(),
      },
    );
    expect(result).toMatchObject({
      status: "failed",
      errorMessage:
        "Native ad calibration success terminal update did not affect exactly its running job row.",
      batches: [],
    });
  });

  it("records an old date as historical_as_of_unsafe before any warehouse read", async () => {
    const calls: string[] = [];
    const db = fakeDb((query) => {
      calls.push(query);
      if (query === "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        return [];
      if (query.includes("pg_try_advisory_xact_lock")) {
        return [{ acquired: true }];
      }
      if (query.includes("INSERT INTO engine_v3_job_runs")) {
        return [{ id: JOB_RUN_ID }];
      }
      if (query.startsWith("SAVEPOINT")) return [];
      if (query.startsWith("ROLLBACK TO SAVEPOINT")) return [];
      const schema = exactSchemaRows(query);
      if (schema.length > 0 || query.includes("FROM pg_trigger")) return schema;
      if (query === READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL) {
        return [
          {
            computation_cutoff: CUTOFF,
            transaction_isolation: "repeatable read",
          },
        ];
      }
      if (query.includes("SET status = 'failed'")) return [{ id: JOB_RUN_ID }];
      throw new Error(`Unexpected SQL: ${query}`);
    });

    const result = await runAdCalibrationJob(
      { businessId: BUSINESS_ID, asOf: "2026-07-11" },
      {
        /*
        The store was NEVER CONSULTED for these cases, which is what
        `undefined` means in the authority contract.

        This block is about the calibration SQL contract and its persisted
        generation hashes. Returning `null` would say "we asked the store and
        it had nothing", which is a different fact, enters the generation
        content, and changes every pinned hash here for a reason that has
        nothing to do with what these cases measure. The store's own wiring is
        proven in `shopify-anchor-wiring` and in the ephemeral-database seam.
      */
        resolveObservedAov: async () => undefined,
        db,
        transaction: async (operation) => operation(),
        businessGuard: async () => null,
        resolveFlags: async () => enabledFlags(),
      },
    );
    expect(result).toMatchObject({
      status: "failed",
      reason: "historical_as_of_unsafe",
      batches: [],
    });
    expect(calls).not.toContain(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL);
  });

  it("exposes the scheduled-chain job contract", () => {
    expect(AD_CALIBRATION_JOB_NAME).toBe(
      "engine_v3_native_ad_calibration_shadow_job",
    );
    expect(runAdCalibrationJob).toBeTypeOf("function");
  });
});

/*
  ── ROUND 9 ITEM 5: THE DURABLE LINEAGE, PROVEN AGAINST REAL POSTGRESQL ──────

  Everything else about the contract-version work can be asserted in memory. Two
  things cannot:

    1. That the migration is SAFE on a table that already has rows. Both
       calibration tables carry BEFORE UPDATE triggers that raise
       unconditionally, so a backfill written as `UPDATE ... SET
       contract_version` aborts on the first existing row. `ADD COLUMN ...
       DEFAULT ... NOT NULL` is metadata-only on PostgreSQL 11+ and fires no row
       trigger — a claim about the database, provable only in one.
    2. That the PRODUCTION reader hydrates the stamp and refuses a superseded
       row end to end, through the real SQL rather than through a mapper called
       with a hand-built object.
*/
const postgresCandidates = [
  process.env.EPHEMERAL_PG_BIN_DIR
    ? `${process.env.EPHEMERAL_PG_BIN_DIR}/initdb`
    : "",
  "/opt/homebrew/opt/postgresql@16/bin/initdb",
  "/opt/homebrew/bin/initdb",
  "/usr/local/opt/postgresql@16/bin/initdb",
  "/usr/bin/initdb",
].filter(Boolean);
const postgresAvailable = postgresCandidates.some((candidate) =>
  fs.existsSync(candidate),
);

describe.runIf(postgresAvailable)(
  "native ad calibration PostgreSQL seam",
  () => {
    it("PRODUCTION GATE: a pre-.v6 table gains the counts column and keeps old rows silent", async () => {
      /*
        THE BUG THIS EXISTS FOR, verified read-only against the live catalog
        before the fix (the table had `contract_version` and no
        `config_authority_counts_json`): the column was declared only in
        `CREATE TABLE IF NOT EXISTS`. On a fresh database that IS the schema and
        every check passed; on the live table the CREATE is a no-op, so the
        column never appeared and the first `.v6` INSERT would have failed with
        `undefined_column`. A migration-from-zero run cannot see it — it never
        has an old table — so the old table is built here on purpose.
      */
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const db = poolDb(pool);

        /*
          A row written by THIS build, i.e. stamped `.v6` with the counts already
          in its manifest. It is not a `.v5` row and this test does not claim to
          be one: the column is dropped afterwards to reproduce the SCHEMA the
          live database has, not the row. What this proves is the DDL upgrade
          path and that a row without the column reads back as null.

          `.v5` MANIFEST compatibility — that a row minted under the old formula
          still recomputes to its stored hash — is a different claim, proved
          separately and hermetically in
          `native-ad-historical-calibration-formulas.test.ts`. Neither test
          stands in for the other.
        */
        const legacy = await inRepeatableRead(pool, async (client, receipt) => {
          const row = makeRowForReceipt(receipt, "v6-upgrade");
          const batch = computeForReceipt([row], receipt, null);
          return replaceNativeAdCalibrationBatch(
            { batch, jobRunId: JOB_RUN_ID },
            {
              db: clientDb(client),
              transaction: async (operation) => operation(),
            },
          );
        });
        expect(legacy.rowsWritten).toBeGreaterThan(0);

        // THE PRIOR SHAPE — of the SCHEMA. Dropping the column reproduces the
        // live table's shape; it does not turn the row above into a `.v5` row.
        await pool.query(`
          ALTER TABLE engine_v3_ad_account_calibration_daily
            DROP COLUMN config_authority_counts_json;
        `);
        const before = await inspectNativeAdCalibrationSchemaCapability(db);
        expect(before.ready).toBe(false);
        expect(before.missing).toEqual(
          expect.arrayContaining([
            "engine_v3_ad_account_calibration_daily.config_authority_counts_json",
          ]),
        );

        // Proof the gap is real and not merely reported: the column is gone.
        await expect(
          pool.query(
            "SELECT config_authority_counts_json FROM engine_v3_ad_account_calibration_daily LIMIT 1",
          ),
        ).rejects.toThrow(/config_authority_counts_json/);

        const after = await runNativeAdCalibrationSchemaGate({
          db,
          inspectorDb: db,
        });
        expect(after.ready).toBe(true);

        /*
          The column is back, NULLABLE and without a default — and the row that
          predates it reads back NULL rather than zeros. Zeros would say the cell
          measured its sample and found nothing authoritative, which is a much
          stronger claim than that it never measured.
        */
        const column = await pool.query(
          `SELECT is_nullable, column_default, data_type
             FROM information_schema.columns
            WHERE table_name = 'engine_v3_ad_account_calibration_daily'
              AND column_name = 'config_authority_counts_json'`,
        );
        expect(column.rows[0]).toEqual({
          is_nullable: "YES",
          column_default: null,
          data_type: "jsonb",
        });
        const restored = await pool.query(
          "SELECT config_authority_counts_json AS counts FROM engine_v3_ad_account_calibration_daily LIMIT 1",
        );
        expect(restored.rows[0]?.counts).toBeNull();
      });
    }, 240_000);

    it("PRODUCTION GATE: a pre-Round-9 schema is not ready, migrates, and then is", async () => {
      /*
        ── ROUND 10 ITEM 1 ─────────────────────────────────────────────────────

        `lib/migrations.ts` runs the calibration migration ONLY when capability
        reports `ready: false`. The capability contract omitted
        `contract_version` and both CHECK constraints, so a database that had
        every OTHER column reported ready, the ALTER was skipped, and the first
        `SELECT batch.contract_version` — which the production profile reader
        does on every read — crashed against a column that was never added.

        This drives `runNativeAdCalibrationSchemaGate`, the real exported gate,
        NOT `NATIVE_AD_CALIBRATION_MIGRATION_SQL`. Calling the migration
        directly would apply the ALTER unconditionally and could therefore never
        observe the skip, which is the entire defect.
      */
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const db = poolDb(pool);

        // A legacy row, written by whatever writer this database once had.
        const legacy = await inRepeatableRead(pool, async (client, receipt) => {
          const row = makeRowForReceipt(receipt, "gate-legacy");
          const batch = computeForReceipt([row], receipt, null);
          const result = await replaceNativeAdCalibrationBatch(
            { batch, jobRunId: JOB_RUN_ID },
            {
              db: clientDb(client),
              transaction: async (operation) => operation(),
            },
          );
          return { batch, result };
        });
        expect(legacy.result.rowsWritten).toBeGreaterThan(0);

        /*
          THE PRIOR SCHEMA: exactly these columns and constraints absent, and
          nothing else touched. Dropping the column drops its CHECK with it.
        */
        await pool.query(`
          ALTER TABLE engine_v3_ad_account_calibration_batches
            DROP COLUMN contract_version;
          ALTER TABLE engine_v3_ad_account_calibration_daily
            DROP COLUMN contract_version;
        `);

        const before = await inspectNativeAdCalibrationSchemaCapability(db);
        expect(before.ready).toBe(false);
        // And it is missing for the RIGHT reason, not incidentally.
        expect(before.missing).toEqual(
          expect.arrayContaining([
            "engine_v3_ad_account_calibration_batches.contract_version",
            "engine_v3_ad_account_calibration_daily.contract_version",
            "constraint:engine_v3_ad_calibration_batches_contract_version_check",
            "constraint:engine_v3_ad_calibration_cells_contract_version_check",
          ]),
        );

        // THE PRODUCTION GATE.
        const after = await runNativeAdCalibrationSchemaGate({
          db,
          inspectorDb: db,
        });
        expect(after.ready).toBe(true);

        // Legacy rows are stamped truthfully, not guessed at.
        const stamped = await pool.query(`
          SELECT batch.contract_version AS batch_version,
                 cell.contract_version AS cell_version
          FROM engine_v3_ad_account_calibration_batches batch
          JOIN engine_v3_ad_account_calibration_daily cell
            ON cell.batch_id = batch.id
          LIMIT 1
        `);
        expect(stamped.rows[0]).toEqual({
          batch_version: NATIVE_AD_CALIBRATION_LEGACY_UNKNOWN_CONTRACT,
          cell_version: NATIVE_AD_CALIBRATION_LEGACY_UNKNOWN_CONTRACT,
        });

        // Both constraints exist and carry the exact body the contract names.
        const constraints = await pool.query(
          `
          SELECT conname AS name, pg_get_constraintdef(oid, true) AS definition
          FROM pg_constraint
          WHERE conname = ANY($1::text[])
          `,
          [
            [
              "engine_v3_ad_calibration_batches_contract_version_check",
              "engine_v3_ad_calibration_cells_contract_version_check",
            ],
          ],
        );
        expect(constraints.rows).toHaveLength(2);
        for (const row of constraints.rows) {
          expect(row.definition).toBe(
            nativeAdCalibrationContractVersionCheck(),
          );
        }

        // An UNSTAMPED insert now fails, so no future writer can reintroduce
        // an unversioned row.
        await expect(
          pool.query(`
            INSERT INTO engine_v3_ad_account_calibration_batches (
              business_ref_id, business_id, provider, provider_account_ref_id,
              provider_account_id, as_of_date, as_of_cutoff,
              transaction_isolation, engine_version, policy_version,
              source_mode, source_provenance_json, expected_cell_count,
              generation_content_hash, input_manifest_hash,
              source_manifest_hash, cell_set_hash, completeness_status,
              job_run_id, computed_at
            )
            SELECT business_ref_id, business_id, provider,
              provider_account_ref_id, provider_account_id, as_of_date,
              as_of_cutoff + interval '5 seconds', transaction_isolation,
              engine_version, policy_version, source_mode,
              source_provenance_json, expected_cell_count,
              repeat('a', 64), repeat('b', 64), repeat('c', 64), repeat('d', 64),
              'writing', job_run_id, as_of_cutoff + interval '5 seconds'
            FROM engine_v3_ad_account_calibration_batches LIMIT 1
          `),
        ).rejects.toThrow(/contract_version/);

        // And a correctly stamped current insert succeeds.
        const stampedInsert = await inRepeatableRead(
          pool,
          async (client, receipt) => {
            const row = makeRowForReceipt(receipt, "gate-current");
            const batch = computeForReceipt([row], receipt, null);
            return replaceNativeAdCalibrationBatch(
              { batch, jobRunId: JOB_RUN_ID },
              {
                db: clientDb(client),
                transaction: async (operation) => operation(),
              },
            );
          },
        );
        expect(stampedInsert.rowsWritten).toBeGreaterThan(0);
        const current = await pool.query(
          `SELECT contract_version FROM engine_v3_ad_account_calibration_batches
           WHERE id = $1::uuid`,
          [stampedInsert.batchId],
        );
        expect(current.rows[0]?.contract_version).toBe(
          NATIVE_AD_CALIBRATION_CONTRACT_VERSION,
        );

        expect(
          (await inspectNativeAdCalibrationSchemaCapability(db)).ready,
        ).toBe(true);
      });
    });

    it("migrates pre-existing rows to legacy_unknown and refuses them as superseded", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const db = poolDb(pool);

        /*
          A row written BEFORE the column existed. Simulated by dropping the
          column, which is exactly the schema such a writer saw, and then
          re-running the additive migration over a table that already has rows —
          the case the trigger would have blocked had this been an UPDATE.
        */
        const written = await inRepeatableRead(
          pool,
          async (client, receipt) => {
            const row = makeRowForReceipt(receipt, "legacy-lineage");
            const batch = computeForReceipt([row], receipt, null);
            const result = await replaceNativeAdCalibrationBatch(
              { batch, jobRunId: JOB_RUN_ID },
              {
                db: clientDb(client),
                transaction: async (operation) => operation(),
              },
            );
            return { batch, result };
          },
        );
        expect(written.result.rowsWritten).toBeGreaterThan(0);

        await pool.query(`
          ALTER TABLE engine_v3_ad_account_calibration_batches
            DROP COLUMN contract_version;
          ALTER TABLE engine_v3_ad_account_calibration_daily
            DROP COLUMN contract_version;
        `);

        // THE MIGRATION, over a table that already holds rows.
        await pool.query(ALTER_NATIVE_AD_CALIBRATION_CONTRACT_VERSION_SQL);

        const stamped = await pool.query(`
          SELECT batch.contract_version AS batch_version,
                 cell.contract_version AS cell_version
          FROM engine_v3_ad_account_calibration_batches batch
          JOIN engine_v3_ad_account_calibration_daily cell
            ON cell.batch_id = batch.id
          LIMIT 1
        `);
        // Not `.v3`, not `.v4`, not the current one: the writer of these rows is
        // genuinely unknown, and the migration says so rather than guessing.
        expect(stamped.rows[0]).toEqual({
          batch_version: NATIVE_AD_CALIBRATION_LEGACY_UNKNOWN_CONTRACT,
          cell_version: NATIVE_AD_CALIBRATION_LEGACY_UNKNOWN_CONTRACT,
        });

        // The default is dropped, so a future writer cannot inherit it.
        const columnDefault = await pool.query(`
          SELECT column_default
          FROM information_schema.columns
          WHERE table_name = 'engine_v3_ad_account_calibration_batches'
            AND column_name = 'contract_version'
        `);
        expect(columnDefault.rows[0]?.column_default).toBeNull();

        /*
          THROUGH THE PRODUCTION READER, not a hand-built object. The mapper
          hydrates the durable stamp and enforces batch/cell agreement.
        */
        const cellKey = written.batch.cells.find(
          (cell) => cell.key.cellScope === "objective_cohort_context",
        )!.key;
        const source = new WarehouseNativeAdAccountProfileDataSource(db);
        const hydrated = await source.getNativeAdCalibrationCell({
          businessId: cellKey.businessId,
          providerAccountId: cellKey.providerAccountId,
          accountTimezone: cellKey.accountTimezone,
          accountCurrency: cellKey.accountCurrency,
          cellScope: cellKey.cellScope,
          objective: cellKey.objective,
          cohort: cellKey.cohort,
          optimizationContext: cellKey.optimizationContext,
          asOfDate: written.batch.asOfDate,
          engineVersion: NATIVE_AD_ENGINE_VERSION,
          policyVersion: NATIVE_AD_CALIBRATION_POLICY_VERSION,
        } as never);
        expect(hydrated?.contractVersion).toBe(
          NATIVE_AD_CALIBRATION_LEGACY_UNKNOWN_CONTRACT,
        );

        /*
          AND THE REFUSAL IS THE SPECIFIC ONE. Not "invalid" — the row is not
          broken — and not silently accepted under today's formula, which is what
          happened before the column existed.
        */
        const profile = await resolveNativeAdAccountDecisionProfile({
          businessId: cellKey.businessId,
          providerAccountId: cellKey.providerAccountId,
          accountTimezone: cellKey.accountTimezone,
          accountCurrency: cellKey.accountCurrency,
          objective: cellKey.objective,
          optimizationGoal: "PURCHASE",
          customEventType: "PURCHASE",
          cohort: "purchase",
          asOf: written.batch.asOfDate,
          dataSource: source as never,
          flags: {
            businessId: cellKey.businessId,
            enabled: true,
            surfaceVisible: false,
            shadowOnly: false,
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
              shadowOnly: false,
            },
          } as never,
        });
        expect(profile.status).toBe("fail_closed");
        expect(profile.reason).toBe("native_calibration_contract_superseded");
        expect(profile.profile).toBeNull();
      });
    });

    it("proves empty replacement, append-only generations, RR late-row isolation, savepoints, FK binding, and tamper rejection", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const db = poolDb(pool);
        await expect(
          inspectNativeAdCalibrationSchemaCapability(db),
        ).resolves.toEqual({ ready: true, missing: [], mismatched: [] });

        await pool.query(
          `INSERT INTO provider_accounts (
             id, provider, external_account_id, timezone, currency
           ) VALUES ($1::uuid, 'meta', $2, 'Europe/Istanbul', 'USD')`,
          [SECOND_PROVIDER_ACCOUNT_REF_ID, SECOND_PROVIDER_ACCOUNT_ID],
        );
        await pool.query(
          `INSERT INTO business_provider_accounts (
             business_id, provider, provider_account_ref_id,
             provider_account_id, is_selected
           ) VALUES ($1, 'meta', $2::uuid, $3, FALSE)`,
          [
            BUSINESS_ID,
            SECOND_PROVIDER_ACCOUNT_REF_ID,
            SECOND_PROVIDER_ACCOUNT_ID,
          ],
        );
        // A binding row can carry `provider = meta` while its referenced
        // account belongs to another provider because the legacy binding table
        // has no composite provider/ref/external FK. Exact physical identity
        // therefore has to be a read predicate, not an assumption.
        await pool.query(
          `INSERT INTO provider_accounts (
             id, provider, external_account_id, timezone, currency
           ) VALUES ($1::uuid, 'google', $2, 'Europe/Istanbul', 'USD')`,
          [CROSS_PROVIDER_ACCOUNT_REF_ID, CROSS_PROVIDER_ACCOUNT_ID],
        );
        await pool.query(
          `INSERT INTO business_provider_accounts (
             business_id, provider, provider_account_ref_id,
             provider_account_id, is_selected
           ) VALUES ($1, 'meta', $2::uuid, $3, TRUE)`,
          [
            BUSINESS_ID,
            CROSS_PROVIDER_ACCOUNT_REF_ID,
            CROSS_PROVIDER_ACCOUNT_ID,
          ],
        );

        const providerBindings = await pool.query(
          LIST_NATIVE_AD_PROVIDER_BINDINGS_SQL,
          [BUSINESS_ID],
        );
        expect(providerBindings.rows).toEqual([
          {
            // The account's own currency travels with the binding now, so the
            // caller can resolve a store benchmark in the SAME currency. No
            // conversion is ever performed, which is why it has to be read
            // here rather than assumed later.
            account_currency: "USD",
            provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
            provider_account_id: PROVIDER_ACCOUNT_ID,
          },
        ]);
        await expect(
          pool.query(ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL, [
            BUSINESS_ID,
            SECOND_PROVIDER_ACCOUNT_REF_ID,
            SECOND_PROVIDER_ACCOUNT_ID,
          ]),
        ).resolves.toMatchObject({ rowCount: 0 });
        await expect(
          pool.query(ASSERT_NATIVE_AD_PROVIDER_BINDINGS_SQL, [
            BUSINESS_ID,
            CROSS_PROVIDER_ACCOUNT_REF_ID,
            CROSS_PROVIDER_ACCOUNT_ID,
          ]),
        ).resolves.toMatchObject({ rowCount: 0 });

        const empty = await inRepeatableRead(pool, async (client, receipt) => {
          const batch = computeForReceipt([], receipt, null);
          const result = await replaceNativeAdCalibrationBatch(
            { batch, jobRunId: JOB_RUN_ID },
            {
              db: clientDb(client),
              transaction: async (operation) => operation(),
            },
          );
          return { batch, result };
        });
        expect(empty.result).toMatchObject({
          rowsWritten: 0,
          expectedCellCount: 0,
          idempotentReplay: false,
        });

        const replay = await inRepeatableRead(pool, async (client, receipt) => {
          const batch = computeForReceipt([], receipt, null);
          return replaceNativeAdCalibrationBatch(
            { batch, jobRunId: JOB_RUN_ID },
            {
              db: clientDb(client),
              transaction: async (operation) => operation(),
            },
          );
        });
        expect(replay).toMatchObject({
          batchId: empty.result.batchId,
          idempotentReplay: true,
        });

        await proveLateSourceRowIsolation(pool);

        const changed = await inRepeatableRead(
          pool,
          async (client, receipt) => {
            const row = makeRowForReceipt(receipt, "changed-content");
            const batch = computeForReceipt([row], receipt, null);
            return replaceNativeAdCalibrationBatch(
              { batch, jobRunId: JOB_RUN_ID },
              {
                db: clientDb(client),
                transaction: async (operation) => operation(),
              },
            );
          },
        );
        expect(changed.idempotentReplay).toBe(false);
        const batchCount = await pool.query(
          "SELECT count(*)::integer AS count FROM engine_v3_ad_account_calibration_batches WHERE completeness_status = 'complete'",
        );
        expect(batchCount.rows[0]?.count).toBe(2);

        await inRepeatableRead(pool, async (client, receipt) => {
          const dbInTransaction = clientDb(client);
          const first = computeForReceipt([], receipt, {
            ...FRESH_TARGET,
            effectiveAt: new Date(
              Date.parse(receipt) - 86_400_000,
            ).toISOString(),
            recordedAt: new Date(
              Date.parse(receipt) - 86_399_000,
            ).toISOString(),
          });
          const persisted = await replaceNativeAdCalibrationBatch(
            { batch: first, jobRunId: JOB_RUN_ID },
            {
              db: dbInTransaction,
              transaction: async (operation) => operation(),
            },
          );
          await client.query("SAVEPOINT contradictory_generation");
          const contradictory = computeForReceipt(
            [makeRowForReceipt(receipt, "same-cutoff-conflict")],
            receipt,
            first.targetAuthority.status === "fresh" ? FRESH_TARGET : null,
          );
          await expect(
            replaceNativeAdCalibrationBatch(
              { batch: contradictory, jobRunId: JOB_RUN_ID },
              {
                db: dbInTransaction,
                transaction: async (operation) => operation(),
              },
            ),
          ).rejects.toThrow(/same_cutoff_generation_conflict/);
          await client.query("ROLLBACK TO SAVEPOINT contradictory_generation");
          const proof = await client.query(
            "SELECT completeness_status FROM engine_v3_ad_account_calibration_batches WHERE id = $1::uuid",
            [persisted.batchId],
          );
          expect(proof.rows[0]?.completeness_status).toBe("complete");
        });

        const completeBatch = await pool.query(
          "SELECT id::text AS id FROM engine_v3_ad_account_calibration_batches WHERE expected_cell_count > 0 ORDER BY created_at DESC LIMIT 1",
        );
        const completeBatchId = String(completeBatch.rows[0]?.id);
        await expectPgError(
          () =>
            pool.query(
              "UPDATE engine_v3_ad_account_calibration_batches SET expected_cell_count = expected_cell_count + 1 WHERE id = $1::uuid",
              [completeBatchId],
            ),
          ["P0001"],
          "completed batch tamper",
        );
        await expectPgError(
          () =>
            pool.query(
              "DELETE FROM engine_v3_ad_account_calibration_daily WHERE batch_id = $1::uuid",
              [completeBatchId],
            ),
          ["P0001"],
          "cell tamper",
        );
        await expectPgError(
          () =>
            pool.query(
              `INSERT INTO engine_v3_ad_account_calibration_daily
             SELECT (
               jsonb_populate_record(
                 NULL::engine_v3_ad_account_calibration_daily,
                 to_jsonb(cell) || jsonb_build_object(
                   'id', gen_random_uuid(),
                   'objective', 'TAMPER_OBJECTIVE',
                   'input_manifest_hash', repeat('e', 64)
                 )
               )
             ).*
             FROM engine_v3_ad_account_calibration_daily cell
             WHERE cell.batch_id = $1::uuid
             LIMIT 1`,
              [completeBatchId],
            ),
          ["P0001"],
          "post-completion cell insert",
        );
        await expectPgError(
          () =>
            pool.query(
              `WITH candidate AS (
                SELECT batch.*, gen_random_uuid() AS wrong_ref,
                  batch.as_of_cutoff + interval '1 second' AS new_cutoff
                FROM engine_v3_ad_account_calibration_batches batch
                WHERE batch.id = $1::uuid
              )
              INSERT INTO engine_v3_ad_account_calibration_batches (
              contract_version,
              business_ref_id, business_id, provider, provider_account_ref_id,
              provider_account_id, as_of_date, as_of_cutoff,
              transaction_isolation, engine_version, policy_version,
              source_mode, source_provenance_json, expected_cell_count,
              generation_content_hash, input_manifest_hash,
              source_manifest_hash, cell_set_hash, completeness_status,
              job_run_id, computed_at
            ) SELECT contract_version, business_ref_id, business_id, provider, wrong_ref,
              provider_account_id, as_of_date, new_cutoff,
              transaction_isolation, engine_version, policy_version,
              source_mode,
              jsonb_set(
                jsonb_set(
                  source_provenance_json,
                  '{providerAccountRefId}',
                  to_jsonb(wrong_ref::text)
                ),
                '{transactionCutoff}',
                to_jsonb(new_cutoff::text)
              ),
              expected_cell_count,
              repeat('a', 64), repeat('b', 64), repeat('c', 64), repeat('d', 64),
              'writing', job_run_id, new_cutoff
            FROM candidate`,
              [completeBatchId],
            ),
          ["23503"],
          "foreign account binding",
        );
        const incomplete = await pool.query(
          `WITH candidate AS (
            SELECT batch.*,
              batch.as_of_cutoff + interval '2 seconds' AS new_cutoff
            FROM engine_v3_ad_account_calibration_batches batch
            WHERE batch.id = $1::uuid
          )
          INSERT INTO engine_v3_ad_account_calibration_batches (
            contract_version,
            business_ref_id, business_id, provider, provider_account_ref_id,
            provider_account_id, as_of_date, as_of_cutoff,
            transaction_isolation, engine_version, policy_version,
            source_mode, source_provenance_json, expected_cell_count,
            generation_content_hash, input_manifest_hash,
            source_manifest_hash, cell_set_hash, completeness_status,
            job_run_id, computed_at
          ) SELECT contract_version, business_ref_id, business_id, provider,
            provider_account_ref_id, provider_account_id, as_of_date,
            new_cutoff, transaction_isolation, engine_version, policy_version,
            source_mode,
            jsonb_set(
              source_provenance_json,
              '{transactionCutoff}',
              to_jsonb(new_cutoff::text)
            ),
            1, repeat('1', 64), repeat('2', 64), repeat('3', 64),
            repeat('4', 64), 'writing', job_run_id, new_cutoff
          FROM candidate
          RETURNING id::text AS id`,
          [completeBatchId],
        );
        await expectPgError(
          () =>
            pool.query(
              `UPDATE engine_v3_ad_account_calibration_batches
               SET completeness_status = 'complete', completed_at = now()
               WHERE id = $1::uuid`,
              [incomplete.rows[0]?.id],
            ),
          ["P0001"],
          "cardinality-free completion",
        );

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SAVEPOINT schema_drift");
          await client.query(
            "DROP INDEX idx_engine_v3_ad_account_calibration_lookup",
          );
          await expect(
            inspectNativeAdCalibrationSchemaCapability(clientDb(client)),
          ).resolves.toMatchObject({ ready: false });
          await client.query("ROLLBACK TO SAVEPOINT schema_drift");
          await expect(
            inspectNativeAdCalibrationSchemaCapability(clientDb(client)),
          ).resolves.toEqual({ ready: true, missing: [], mismatched: [] });
          await client.query("COMMIT");
        } finally {
          client.release();
        }
      });
    }, 120_000);
  },
);

function computeForReceipt(
  rows: NativeAdCalibrationSourceRow[],
  receipt: string,
  target: NativeAdTargetAuthorityInput | null,
) {
  return computeNativeAdCalibrationBatch({
    businessId: BUSINESS_ID,
    providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
    providerAccountId: PROVIDER_ACCOUNT_ID,
    asOf: receipt.slice(0, 10),
    computationCutoff: receipt,
    sourceRows: rows,
    targetAuthority: target,
  });
}

function makeRowForReceipt(
  receipt: string,
  id: string,
): NativeAdCalibrationSourceRow {
  const before = new Date(Date.parse(receipt) - 1_000).toISOString();
  return makeRow({
    sourceRowId: id,
    adId: id,
    date: receipt.slice(0, 10),
    finalizedAt: before,
    createdAt: before,
    updatedAt: before,
    campaignCreatedAt: before,
    campaignUpdatedAt: before,
    adsetCreatedAt: before,
    adsetUpdatedAt: before,
  });
}

/**
 * Give every seeded ad-day a real provider receipt.
 *
 * The source query no longer reads config off the daily warehouse tables: it
 * reads the retained raw receipts, because a derived column has no provider
 * statement behind it. A fixture that seeds only meta_campaign_daily therefore
 * produces NULL objective and no exact contexts at all — which is the correct
 * answer for data with no receipt, and useless as a fixture for everything else.
 *
 * So this mirrors what production holds: one complete, single-page,
 * natural-end receipt per campaign-day and adset-day, observed inside the day,
 * carrying the same values the daily rows carry. It also gives the calibration
 * seam an end-to-end exercise of the contract rather than a stubbed value.
 */
async function seedConfigReceipts(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  businessId: string,
  providerAccountId: string,
  options: { corroborated?: boolean } = {},
): Promise<void> {
  await client.query(
    `WITH days AS (
       SELECT DISTINCT d.business_id, d.provider_account_id, d.campaign_id,
              d.adset_id, d.date, d.account_timezone
       FROM meta_ad_daily d
       WHERE d.business_id = $1 AND d.provider_account_id = $2
         AND d.campaign_id IS NOT NULL AND d.adset_id IS NOT NULL
     ),
     shaped AS (
       SELECT days.*, cfg.objective, cfg.optimization_goal, cfg.custom_event_type
       FROM days
       LEFT JOIN meta_campaign_daily cfg
         ON cfg.provider_account_id = days.provider_account_id
        AND cfg.campaign_id = days.campaign_id
        AND cfg.date = days.date
     ),
     ins_campaign AS (
       INSERT INTO meta_raw_snapshots (
         business_id, provider_account_id, endpoint_name, entity_scope, status,
         provider_http_status, start_date, end_date, payload_hash,
         request_context, payload_json, fetched_at
       )
       SELECT s.business_id, s.provider_account_id, 'campaign_configs', 'campaign',
              'fetched', 200, s.date, s.date,
              'seam-c-' || s.campaign_id || '-' || s.date::text || '-' || receipt.day_offset::text,
              '{"fields":"id,objective,updated_time","pagination":{"complete":true,"termination":"natural_end","pageCount":1}}'::jsonb,
              jsonb_build_array(jsonb_build_object(
                'id', s.campaign_id,
                'objective', COALESCE(s.objective, 'OUTCOME_SALES'),
                'updated_time', '2020-01-01T00:00:00+0000')),
              (s.date::timestamp AT TIME ZONE COALESCE(NULLIF(BTRIM(s.account_timezone), ''), 'UTC'))
                + INTERVAL '6 hours' + make_interval(days => receipt.day_offset)
       FROM shaped s
       CROSS JOIN generate_series(
         0,
         CASE WHEN $3::boolean THEN 1 ELSE 0 END
       ) AS receipt(day_offset)
       RETURNING id, business_id, provider_account_id, endpoint_name, entity_scope,
                 request_context, fetched_at
     ),
     ins_adset AS (
       INSERT INTO meta_raw_snapshots (
         business_id, provider_account_id, endpoint_name, entity_scope, status,
         provider_http_status, start_date, end_date, payload_hash,
         request_context, payload_json, fetched_at
       )
       SELECT s.business_id, s.provider_account_id, 'adset_configs', 'adset',
              'fetched', 200, s.date, s.date,
              'seam-a-' || s.adset_id || '-' || s.date::text || '-' || receipt.day_offset::text,
              '{"fields":"id,optimization_goal,promoted_object,updated_time","pagination":{"complete":true,"termination":"natural_end","pageCount":1}}'::jsonb,
              jsonb_build_array(jsonb_build_object(
                'id', s.adset_id,
                'optimization_goal', COALESCE(s.optimization_goal, 'OFFSITE_CONVERSIONS'),
                'updated_time', '2020-01-01T00:00:00+0000',
                'promoted_object', jsonb_build_object(
                  'custom_event_type', COALESCE(s.custom_event_type, 'PURCHASE')))),
              (s.date::timestamp AT TIME ZONE COALESCE(NULLIF(BTRIM(s.account_timezone), ''), 'UTC'))
                + INTERVAL '6 hours' + make_interval(days => receipt.day_offset)
       FROM shaped s
       CROSS JOIN generate_series(
         0,
         CASE WHEN $3::boolean THEN 1 ELSE 0 END
       ) AS receipt(day_offset)
       RETURNING id, business_id, provider_account_id, endpoint_name, entity_scope,
                 request_context, fetched_at
     ),
     all_snaps AS (
       SELECT * FROM ins_campaign UNION ALL SELECT * FROM ins_adset
     )
     INSERT INTO meta_raw_snapshot_observations (
       snapshot_id, business_id, provider_account_id, endpoint_name, entity_scope,
       status, provider_http_status, run_id, request_context, observed_at
     )
     SELECT id, business_id, provider_account_id, endpoint_name, entity_scope,
            'fetched', 200, NULL, request_context, fetched_at
     FROM all_snaps`,
    [businessId, providerAccountId, options.corroborated === true],
  );
}

async function proveLateSourceRowIsolation(pool: Pool) {
  const reader = await pool.connect();
  try {
    await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const receiptResult = await reader.query(
      READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL,
    );
    const receipt = new Date(
      receiptResult.rows[0]?.computation_cutoff,
    ).toISOString();
    const params = [
      BUSINESS_ID,
      receipt.slice(0, 10),
      PROVIDER_ACCOUNT_REF_ID,
      PROVIDER_ACCOUNT_ID,
      receipt,
    ];
    const before = await reader.query(
      READ_NATIVE_AD_CALIBRATION_SOURCE_SQL,
      params,
    );
    expect(before.rowCount).toBe(0);

    const lateSourceDate = new Date(Date.parse(receipt) - 4 * 86_400_000)
      .toISOString()
      .slice(0, 10);

    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      const observedAt = new Date().toISOString();
      // Keep the fixture old enough that its after-day receipt can exist at the
      // next transaction cutoff. A same-day row cannot truthfully be bracketed
      // by tomorrow's receipt yet, so it is review-only and must produce no
      // decision cell under the production provenance contract.
      const date = lateSourceDate;
      await writer.query(
        `INSERT INTO meta_campaign_daily (
          business_ref_id, provider_account_ref_id, provider_account_id, date,
          campaign_id, objective, optimization_goal, custom_event_type,
          truth_state, validation_status, created_at, updated_at
        ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'late-campaign',
          'OUTCOME_SALES', 'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
        [
          BUSINESS_ID,
          PROVIDER_ACCOUNT_REF_ID,
          PROVIDER_ACCOUNT_ID,
          date,
          observedAt,
        ],
      );
      await writer.query(
        `INSERT INTO meta_adset_daily (
          business_ref_id, provider_account_ref_id, provider_account_id, date,
          adset_id, optimization_goal, custom_event_type,
          truth_state, validation_status, created_at, updated_at
        ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'late-adset',
          'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
        [
          BUSINESS_ID,
          PROVIDER_ACCOUNT_REF_ID,
          PROVIDER_ACCOUNT_ID,
          date,
          observedAt,
        ],
      );
      await writer.query(
        `INSERT INTO meta_ad_daily (
          business_ref_id, business_id, provider_account_ref_id, provider_account_id, date,
          campaign_id, adset_id, ad_id, account_timezone, account_currency,
          spend, impressions, clicks, link_clicks, conversions, revenue,
          payload_json, truth_state, validation_status, finalized_at,
          created_at, updated_at
        ) VALUES ($1::uuid, $1::text, $2::uuid, $3, $4::date, 'late-campaign',
          'late-adset', 'late-ad', 'UTC', 'USD', 10, 1000, 20, 15, 1, 30,
          '{}'::jsonb, 'finalized', 'passed', $5, $5, $5)`,
        [
          BUSINESS_ID,
          PROVIDER_ACCOUNT_REF_ID,
          PROVIDER_ACCOUNT_ID,
          date,
          observedAt,
        ],
      );
      await writer.query("COMMIT");
    } finally {
      writer.release();
    }

    const during = await reader.query(
      READ_NATIVE_AD_CALIBRATION_SOURCE_SQL,
      params,
    );
    expect(during.rowCount).toBe(0);
    await reader.query("COMMIT");

    /*
      The narrowest point that can work. Config now comes from retained provider
      receipts, so the ad-day needs one — but the ad-day itself only exists after
      the writer above committed, and the receipts have to predate the snapshot
      the visible read opens below. Seeding earlier inserts nothing (there is no
      ad-day yet); seeding inside that snapshot leaves them invisible to it. The
      isolation this test proves is untouched: the reader's own transaction has
      already committed, and receipts add no ad-day rows, so `during` stays empty
      whatever happens here.
    */
    await seedConfigReceipts(pool, BUSINESS_ID, PROVIDER_ACCOUNT_ID, {
      corroborated: true,
    });

    await pool.query(
      "UPDATE provider_accounts SET timezone = 'Pacific/Honolulu' WHERE id = $1::uuid",
      [PROVIDER_ACCOUNT_REF_ID],
    );
    await inRepeatableRead(pool, async (client, nextReceipt) => {
      const visible = await client.query(
        READ_NATIVE_AD_CALIBRATION_SOURCE_SQL,
        [
          BUSINESS_ID,
          nextReceipt.slice(0, 10),
          PROVIDER_ACCOUNT_REF_ID,
          PROVIDER_ACCOUNT_ID,
          nextReceipt,
        ],
      );
      expect(visible.rowCount).toBe(1);
      const chunked = await readNativeAdCalibrationSourceRows({
        query: async (query: string, params?: unknown[]) => (await client.query(query, params)).rows,
      } as unknown as DbClient, {
        businessId: BUSINESS_ID, asOf: nextReceipt.slice(0, 10),
        providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
        providerAccountId: PROVIDER_ACCOUNT_ID, computationCutoff: nextReceipt,
      });
      expect(chunked).toEqual(visible.rows);
      expect(computeForReceipt(chunked.map(mapNativeAdCalibrationSourceRow), nextReceipt, null))
        .toEqual(computeForReceipt(visible.rows.map(mapNativeAdCalibrationSourceRow), nextReceipt, null));
      expect(visible.rows[0]).toMatchObject({
        account_timezone: "UTC",
        source_account_timezone: "UTC",
        account_currency: "USD",
        source_account_currency: "USD",
      });
      const currentProvider = await client.query(
        "SELECT timezone FROM provider_accounts WHERE id = $1::uuid",
        [PROVIDER_ACCOUNT_REF_ID],
      );
      expect(currentProvider.rows[0]?.timezone).toBe("Pacific/Honolulu");

      const batch = computeForReceipt(
        visible.rows.map(mapNativeAdCalibrationSourceRow),
        nextReceipt,
        null,
      );
      expect(batch.sourceProvenance.timezoneAdmission).toMatchObject({
        status: "ready",
        keyBasis: "immutable_latest_source_date",
        accountTimezone: "UTC",
        latestSourceDate: lateSourceDate,
      });
      expect(
        new Set(batch.cells.map((cell) => cell.key.accountTimezone)),
      ).toEqual(new Set(["UTC"]));
    });
  } catch (error) {
    await reader.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    reader.release();
  }
}

/**
 * THE ENGINE EQUIVALENCE SEAM — the load-bearing proof of the link_clicks
 * null-versus-zero change.
 *
 * THE CLAIM UNDER TEST. `meta_ad_daily.link_clicks` used to be
 * `BIGINT NOT NULL DEFAULT 0`, and the only production writer of it typed a
 * literal `0` because the sync holds no link-click value at all. Storage was
 * widened so an unsupplied count can be stored as NULL instead of that
 * fabricated zero. The engine must not notice: every number it produced from a
 * row storing 0 it must still produce from the same row storing NULL.
 *
 * WHY THIS TEST AND NOT A SMALLER ONE. `mapNativeAdCalibrationSourceRow` read
 * this column through `dbRequiredNumber`, which THROWS on NULL — so the first
 * unsupplied ad-day would have aborted the whole native ad calibration job, and
 * a unit test over a hand-built row object could not show it because the row
 * never came from a database that could hold a NULL. Both worlds here are read
 * out of a REAL PostgreSQL through the REAL exported query
 * (`READ_NATIVE_AD_CALIBRATION_SOURCE_SQL`), mapped by the REAL mapper and
 * folded by the REAL `computeNativeAdCalibrationBatch`.
 *
 * HOW EQUIVALENCE IS ESTABLISHED. One fixture, written once. It is read as the
 * ZERO world, then the single column is flipped 0 -> NULL by an UPDATE that
 * touches nothing else, and it is read again as the NULL world. Every other
 * byte of every row is identical by construction, so any difference in the two
 * batches can only come from this column. The comparison is a deep equality on
 * the whole computed batch — every cell, every count, every ratio, every
 * provenance field — not a spot-check of the metrics someone remembered to
 * name.
 *
 * WHAT THIS TEST IS NOT. It is not a test that link clicks are being supplied.
 * Supplying a real count from the provider payload would CHANGE these numbers
 * and is a different change with a different proof; this file asserts the
 * opposite — that nothing moved.
 */
describe.runIf(postgresAvailable)(
  "native ad provider-zero receipt (real PostgreSQL)",
  () => {
    it("retains only D113 v2 proved legacy zero across a later pointer rebind", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const day = "2026-07-20";
        const run = "run-rebound-legacy-zero";
        const oldPublishedAt = "2026-07-21T02:00:00Z";
        const rawUpdatedAt = "2026-07-21T02:30:00Z";
        const raw = { ad_id: "rebound-legacy-zero-ad", spend: "4.00" };
        const partition = await pool.query<{ id: string }>(`
          INSERT INTO meta_sync_partitions
            (business_id, provider_account_id, lane, scope, partition_date)
          VALUES ($1, $2, 'core', 'account_daily', $3::date)
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day]);
        const partitionId = partition.rows[0]!.id;
        const source = await pool.query<{ id: string }>(`
          INSERT INTO meta_raw_snapshots (
            business_id, provider_account_id, partition_id, run_id,
            endpoint_name, entity_scope, status, provider_http_status,
            start_date, end_date, request_context, payload_json,
            fetched_at, created_at, updated_at
          ) VALUES ($1, $2, $3::uuid, $4,
            'ad_insights_bulk', 'ad', 'superseded', 200,
            $5::date, $5::date,
            '{"source":"bulk_core_sync","level":"ad"}'::jsonb,
            $6::jsonb, '2026-07-21T01:00:00Z',
            '2026-07-21T01:00:00Z', $7::timestamptz)
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, partitionId,
          run, day, JSON.stringify([raw]), rawUpdatedAt]);
        const sourceId = source.rows[0]!.id;
        await pool.query(`INSERT INTO meta_ad_daily (
          business_ref_id, business_id, provider_account_ref_id,
          provider_account_id, date, ad_id, account_timezone,
          account_currency, spend, impressions, clicks, link_clicks,
          conversions, revenue, payload_json, source_snapshot_id,
          source_run_id, truth_state, validation_status, finalized_at,
          created_at, updated_at
        ) VALUES ($1::uuid, $1::text, $2::uuid, $3, $4::date,
          'rebound-legacy-zero-ad', 'Europe/Istanbul', 'USD', 4, 100, 1,
          NULL, 0, 0, $5::jsonb, $6::uuid, $7,
          'finalized', 'passed', '2026-07-21T01:10:00Z',
          '2026-07-21T01:10:00Z', '2026-07-21T01:10:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_REF_ID, PROVIDER_ACCOUNT_ID,
          day, JSON.stringify(raw), sourceId, run]);
        const target = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_source_manifests
            (business_id, provider_account_id, day, surface, run_id,
             fetch_status, fresh_start_applied, checkpoint_reset_applied,
             raw_snapshot_watermark, meta_json, started_at,
             completed_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'account_daily', $4,
            'completed', true, true, $5, $6::jsonb,
            '2026-07-21T00:59:00Z', '2026-07-21T01:30:00Z',
            '2026-07-21T01:30:00.012Z', '2026-07-21T01:30:00.012Z')
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, run,
          sourceId, JSON.stringify({ partitionId })]);
        const targetId = target.rows[0]!.id;
        const stale = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_source_manifests
            (business_id, provider_account_id, day, surface, run_id,
             fetch_status, fresh_start_applied, checkpoint_reset_applied,
             completed_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'account_daily', $4,
            'completed', true, true, '2026-07-21T01:20:00Z',
            '2026-07-21T01:20:00.012Z', '2026-07-21T01:20:00.012Z')
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, run]);
        const staleId = stale.rows[0]!.id;
        const oldSlice = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_slice_versions
            (business_id, provider_account_id, day, surface, manifest_id,
             source_run_id, state, truth_state, validation_status, status,
             published_at, superseded_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'ad_daily', $4::uuid,
            $5, 'superseded', 'finalized', 'passed', 'superseded',
            '2026-07-21T01:59:59.997Z', '2026-07-21T03:00:00Z',
            '2026-07-21T01:59:59.997Z', '2026-07-21T03:00:00Z')
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, staleId, run]);
        const oldSliceId = oldSlice.rows[0]!.id;
        const summary = {
          repairContract: "meta-historical-source-slice-repair.v2",
          reviewedPlanHash: "a".repeat(64),
          receiptKind: "legacy_run_bound_raw",
          sourceSnapshotId: sourceId,
          targetManifestId: targetId,
          sourcePartitionId: partitionId,
          rawUpdatedAt,
          oldPointerId: "",
          oldSliceId,
          oldManifestId: staleId,
          oldPublishedAt,
          oldRunId: run,
        };
        const newSlice = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_slice_versions
            (business_id, provider_account_id, day, surface, manifest_id,
             source_run_id, state, truth_state, validation_status, status,
             validation_summary, published_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'ad_daily', $4::uuid,
            $5, 'finalized_verified', 'finalized', 'passed', 'published',
            '{}'::jsonb, '2026-07-21T03:00:00Z',
            '2026-07-21T03:00:00Z', '2026-07-21T03:00:00Z')
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, targetId, run]);
        const newSliceId = newSlice.rows[0]!.id;
        const pointer = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_publication_pointers
            (business_id, provider_account_id, day, surface,
             active_slice_version_id, published_by_run_id,
             publication_reason, published_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'ad_daily', $4::uuid, $5,
            'manifest_rebind_repair', '2026-07-21T03:05:00Z',
            $6::timestamptz, '2026-07-21T03:05:00Z')
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day,
          newSliceId, run, oldPublishedAt]);
        summary.oldPointerId = pointer.rows[0]!.id;
        const setSummary = async (value: Record<string, unknown>) => {
          await pool.query(`UPDATE meta_authoritative_slice_versions
            SET validation_summary=$2::jsonb WHERE id=$1::uuid`,
            [newSliceId, JSON.stringify(value)]);
        };
        await pool.query(`INSERT INTO meta_authoritative_reconciliation_events
          (business_id, provider_account_id, day, surface,
           manifest_id, event_kind, result, created_at)
          VALUES ($1, $2, $3::date, 'account_daily', $4::uuid,
            'validation_passed', 'passed', '2026-07-21T01:55:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, targetId]);
        const proof = buildMetaAdDayProviderZeroReceiptSql({
          qualifier: "d", cutoffSql: "$1::timestamptz",
        });
        const purchase = buildAdDayAuthoritativePurchasesSql({
          qualifier: "d", providerZeroProofSql: "receipt.verified",
        });
        const read = async () => (await pool.query(`
          SELECT receipt.verified, ${purchase} AS purchases
          FROM meta_ad_daily d
          LEFT JOIN LATERAL (SELECT ${proof} AS verified OFFSET 0) receipt ON TRUE
          WHERE d.ad_id='rebound-legacy-zero-ad'`,
          ["2026-07-21T04:00:00Z"])).rows[0];
        expect(await read()).toMatchObject({ verified: false, purchases: null });
        await setSummary(summary);
        expect(await read()).toMatchObject({ verified: true, purchases: 0 });
        for (const [key, value] of [
          ["oldPointerId", "00000000-0000-4000-8000-000000000001"],
          ["oldSliceId", "00000000-0000-4000-8000-000000000002"],
          ["oldManifestId", targetId],
          ["targetManifestId", staleId],
          ["oldRunId", "wrong-run"],
          ["sourceSnapshotId", "00000000-0000-4000-8000-000000000004"],
          ["sourcePartitionId", "00000000-0000-4000-8000-000000000003"],
          ["oldPublishedAt", "2026-07-21T01:54:00Z"],
          ["oldPublishedAt", "not-a-date"],
          ["rawUpdatedAt", "2026-07-21T02:31:00Z"],
          ["rawUpdatedAt", "not-a-date"],
          ["reviewedPlanHash", "not-a-review-hash"],
          ["repairContract", "meta-historical-source-slice-repair.v1"],
          ["receiptKind", "run_observation"],
        ] as const) {
          await setSummary({ ...summary, [key]: value });
          expect(await read(), key).toMatchObject({ verified: false, purchases: null });
        }
        await setSummary(summary);
        await pool.query(`UPDATE meta_raw_snapshots SET run_id='wrong-run'
          WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({ verified: false, purchases: null });
        await pool.query(`UPDATE meta_raw_snapshots SET run_id=$2
          WHERE id=$1::uuid`, [sourceId, run]);
        await pool.query(`UPDATE meta_authoritative_source_manifests
          SET raw_snapshot_watermark='wrong-page' WHERE id=$1::uuid`, [targetId]);
        expect(await read()).toMatchObject({ verified: false, purchases: null });
        await pool.query(`UPDATE meta_authoritative_source_manifests
          SET raw_snapshot_watermark=$2 WHERE id=$1::uuid`, [targetId, sourceId]);
        await pool.query(`UPDATE meta_authoritative_slice_versions
          SET status='published' WHERE id=$1::uuid`, [oldSliceId]);
        expect(await read()).toMatchObject({ verified: false, purchases: null });
        await pool.query(`UPDATE meta_authoritative_slice_versions
          SET status='superseded', superseded_at='2026-07-21T01:59:00Z'
          WHERE id=$1::uuid`, [oldSliceId]);
        expect(await read()).toMatchObject({ verified: false, purchases: null });
      });
    }, 120_000);

    it("uses only an exact run-bound legacy page, including post-publication supersession", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const day = "2026-07-11";
        const raw = { ad_id: "legacy-provider-zero-ad", spend: "4.00" };
        const partition = await pool.query<{ id: string }>(`
          INSERT INTO meta_sync_partitions
            (business_id, provider_account_id, lane, scope, partition_date)
          VALUES ($1, $2, 'core', 'account_daily', $3::date)
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day]);
        const snapshot = await pool.query<{ id: string }>(`
          INSERT INTO meta_raw_snapshots (
            business_id, provider_account_id, partition_id, run_id,
            endpoint_name, entity_scope, status, provider_http_status,
            start_date, end_date, request_context, payload_json,
            fetched_at, created_at, updated_at
          ) VALUES ($1, $2, $3::uuid, 'run-legacy-zero',
            'ad_insights_bulk', 'ad', 'fetched', 200,
            $4::date, $4::date,
            '{"source":"bulk_core_sync","level":"ad"}'::jsonb,
            $5::jsonb, '2026-07-12T01:00:00Z',
            '2026-07-12T01:00:00Z', '2026-07-12T01:00:00Z')
          RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, partition.rows[0]!.id,
            day, JSON.stringify([raw])]);
        await pool.query(`INSERT INTO meta_ad_daily (
          business_ref_id, business_id, provider_account_ref_id,
          provider_account_id, date, ad_id, account_timezone,
          account_currency, spend, impressions, clicks, link_clicks,
          conversions, revenue, payload_json, source_snapshot_id,
          source_run_id, truth_state, validation_status, finalized_at,
          created_at, updated_at
        ) VALUES ($1::uuid, $1::text, $2::uuid, $3, $4::date,
          'legacy-provider-zero-ad', 'Europe/Istanbul', 'USD', 4, 100, 1,
          NULL, 0, 0, $5::jsonb, $6::uuid, 'run-legacy-zero',
          'finalized', 'passed', '2026-07-12T01:10:00Z',
          '2026-07-12T01:10:00Z', '2026-07-12T01:10:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_REF_ID, PROVIDER_ACCOUNT_ID,
            day, JSON.stringify(raw), snapshot.rows[0]!.id]);
        const manifest = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_source_manifests
            (business_id, provider_account_id, day, surface, run_id,
             fetch_status, fresh_start_applied, checkpoint_reset_applied,
             completed_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'account_daily', 'run-legacy-zero',
            'completed', true, true, '2026-07-12T01:30:00Z',
            '2026-07-12T01:30:00.012Z', '2026-07-12T01:30:00.012Z')
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day]);
        const slice = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_slice_versions
            (business_id, provider_account_id, day, surface, manifest_id,
             source_run_id, state, truth_state, validation_status, status,
             published_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'ad_daily', $4::uuid,
            'run-legacy-zero', 'finalized_verified', 'finalized', 'passed',
            'published', '2026-07-12T01:45:00Z',
            '2026-07-12T01:45:00Z', '2026-07-12T01:45:00Z')
          RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        await pool.query(`INSERT INTO meta_authoritative_publication_pointers
          (business_id, provider_account_id, day, surface,
           active_slice_version_id, published_by_run_id, published_at,
           created_at, updated_at)
          VALUES ($1, $2, $3::date, 'ad_daily', $4::uuid,
            'run-legacy-zero', '2026-07-12T02:00:00Z',
            '2026-07-12T02:00:00Z', '2026-07-12T02:00:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, slice.rows[0]!.id]);
        const proof = buildMetaAdDayProviderZeroReceiptSql({
          qualifier: "d", cutoffSql: "$1::timestamptz",
        });
        const purchase = buildAdDayAuthoritativePurchasesSql({
          qualifier: "d", providerZeroProofSql: "receipt.verified",
        });
        const read = async () => (await pool.query(`
          SELECT receipt.verified, ${purchase} AS purchases
          FROM meta_ad_daily d
          LEFT JOIN LATERAL (SELECT ${proof} AS verified OFFSET 0) receipt ON TRUE
          WHERE d.ad_id='legacy-provider-zero-ad'`,
          ["2026-07-12T03:00:00Z"])).rows[0];
        expect(await read()).toMatchObject({verified: false, purchases: null});
        const validation = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_reconciliation_events
            (business_id, provider_account_id, day, surface,
             manifest_id, event_kind, result, created_at)
          VALUES ($1, $2, $3::date, 'account_daily', $4::uuid,
            'validation_passed', 'passed', '2026-07-12T01:55:00Z')
          RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        expect(await read()).toMatchObject({verified: true, purchases: 0});

        const sourceId = snapshot.rows[0]!.id;
        const siblingManifest = await pool.query<{ id: string }>(`
          INSERT INTO meta_authoritative_source_manifests
            (business_id, provider_account_id, day, surface, run_id,
             fetch_status, fresh_start_applied, checkpoint_reset_applied,
             completed_at, created_at, updated_at)
          VALUES ($1, $2, $3::date, 'account_daily', 'run-legacy-zero',
            'completed', true, true, '2026-07-12T01:35:00Z',
            '2026-07-12T01:35:00Z', '2026-07-12T01:35:00Z')
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day]);
        // Same run and day are insufficient; only the active slice's exact
        // manifest can supply its validation.
        await pool.query(`UPDATE meta_authoritative_slice_versions
          SET manifest_id=$2::uuid WHERE id=$1::uuid`,
          [slice.rows[0]!.id, siblingManifest.rows[0]!.id]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_authoritative_slice_versions
          SET manifest_id=$2::uuid WHERE id=$1::uuid`,
          [slice.rows[0]!.id, manifest.rows[0]!.id]);
        await pool.query(`UPDATE meta_raw_snapshots SET run_id='other-run' WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots SET run_id='run-legacy-zero' WHERE id=$1::uuid`, [sourceId]);
        const wrongDayPartition = await pool.query<{ id: string }>(`
          INSERT INTO meta_sync_partitions
            (business_id, provider_account_id, lane, scope, partition_date)
          VALUES ($1, $2, 'core', 'account_daily', '2026-07-10'::date)
          RETURNING id`, [BUSINESS_ID, PROVIDER_ACCOUNT_ID]);
        await pool.query(`UPDATE meta_raw_snapshots SET partition_id=$2::uuid WHERE id=$1::uuid`,
          [sourceId, wrongDayPartition.rows[0]!.id]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots SET partition_id=$2::uuid WHERE id=$1::uuid`,
          [sourceId, partition.rows[0]!.id]);
        await pool.query(`UPDATE meta_raw_snapshots SET fetched_at='2026-07-12T01:31:00Z' WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots SET fetched_at='2026-07-12T01:00:00Z' WHERE id=$1::uuid`, [sourceId]);
        await pool.query(`UPDATE meta_raw_snapshots SET payload_json='[]'::jsonb WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots SET payload_json=$2::jsonb WHERE id=$1::uuid`,
          [sourceId, JSON.stringify([raw])]);
        await pool.query(`UPDATE meta_raw_snapshots SET request_context='{"source":"bulk_core_sync","level":"ad","fields":"spend,clicks"}'::jsonb WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots SET request_context='{"source":"bulk_core_sync","level":"ad","fields":"spend,actions"}'::jsonb WHERE id=$1::uuid`, [sourceId]);
        await pool.query(`UPDATE meta_raw_snapshots SET request_context='{"source":"other","level":"ad","fields":"spend,actions"}'::jsonb WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots SET request_context='{"source":"bulk_core_sync","level":"ad","fields":"spend,actions"}'::jsonb WHERE id=$1::uuid`, [sourceId]);
        await pool.query(`UPDATE meta_raw_snapshots SET status='partial' WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots SET status='fetched' WHERE id=$1::uuid`, [sourceId]);
        await pool.query(`DELETE FROM meta_authoritative_reconciliation_events WHERE id=$1::uuid`,
          [validation.rows[0]!.id]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`INSERT INTO meta_authoritative_reconciliation_events
          (business_id, provider_account_id, day, surface,
           manifest_id, event_kind, result, created_at)
          VALUES ($1, $2, $3::date, 'account_daily', $4::uuid,
            'validation_passed', 'passed', '2026-07-12T01:55:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        await pool.query(`UPDATE meta_raw_snapshots
          SET status='superseded', updated_at='2026-07-12T02:30:00Z'
          WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: true, purchases: 0});
        await pool.query(`UPDATE meta_raw_snapshots
          SET updated_at='2026-07-12T01:59:00Z' WHERE id=$1::uuid`, [sourceId]);
        expect(await read()).toMatchObject({verified: false, purchases: null});
        await pool.query(`UPDATE meta_raw_snapshots
          SET status='fetched', updated_at='2026-07-12T01:00:00Z'
          WHERE id=$1::uuid`, [sourceId]);
        await pool.query(`INSERT INTO meta_raw_snapshot_observations (
          snapshot_id, business_id, provider_account_id, endpoint_name,
          entity_scope, status, provider_http_status, run_id,
          request_context, observed_at, created_at
        ) VALUES ($1::uuid,$2,$3,'ad_insights_bulk','ad','fetched',200,
          'run-legacy-zero','{"source":"bulk_core_sync","level":"ad"}'::jsonb,
          '2026-07-12T01:40:00Z','2026-07-12T01:40:00Z')`,
          [sourceId, BUSINESS_ID, PROVIDER_ACCOUNT_ID]);
        // A late or invalid receipt cannot be bypassed by the legacy arm.
        expect(await read()).toMatchObject({verified: false, purchases: null});
      });
    }, 120_000);

    it("admits an omitted actions key only after the exact source run publishes", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const day = "2026-07-11";
        const raw = { ad_id: "provider-zero-ad", spend: "4.00" };
        const snapshot = await pool.query<{ id: string }>(`
          INSERT INTO meta_raw_snapshots (
            business_id, provider_account_id, endpoint_name, entity_scope,
            status, provider_http_status, start_date, end_date,
            request_context, payload_json, fetched_at, created_at
          ) VALUES ($1, $2, 'ad_insights_bulk', 'ad', 'fetched', 200,
            $3::date, $3::date,
            '{"source":"bulk_core_sync","level":"ad"}'::jsonb,
            $4::jsonb, '2026-07-12T01:00:00Z',
            '2026-07-12T01:00:00Z') RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, JSON.stringify([raw])],
        );
        await pool.query(`INSERT INTO meta_raw_snapshot_observations (
          snapshot_id, business_id, provider_account_id, endpoint_name,
          entity_scope, status, provider_http_status, run_id,
          request_context, observed_at, created_at
        ) VALUES ($1::uuid,$2,$3,'ad_insights_bulk','ad','fetched',200,
          'run-provider-zero','{"source":"bulk_core_sync","level":"ad"}'::jsonb,
          '2026-07-12T01:00:00Z','2026-07-12T01:00:00Z')`,
        [snapshot.rows[0]!.id, BUSINESS_ID, PROVIDER_ACCOUNT_ID]);
        await pool.query(`
          INSERT INTO meta_ad_daily (
            business_ref_id, business_id, provider_account_ref_id,
            provider_account_id, date, ad_id, account_timezone,
            account_currency, spend, impressions, clicks, link_clicks,
            conversions, revenue, payload_json, source_snapshot_id,
            source_run_id, truth_state, validation_status, finalized_at,
            created_at, updated_at
          ) VALUES ($1::uuid, $1::text, $2::uuid, $3, $4::date,
            'provider-zero-ad', 'Europe/Istanbul', 'USD', 4, 100, 1,
            NULL, 0, 0, $5::jsonb, $6::uuid, 'run-provider-zero',
            'finalized', 'passed', '2026-07-12T01:10:00Z',
            '2026-07-12T01:10:00Z', '2026-07-12T01:10:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_REF_ID, PROVIDER_ACCOUNT_ID,
            day, JSON.stringify(raw), snapshot.rows[0]!.id],
        );
        const proof = buildMetaAdDayProviderZeroReceiptSql({
          qualifier: "d", cutoffSql: "$1::timestamptz",
        });
        const purchase = buildAdDayAuthoritativePurchasesSql({
          qualifier: "d", providerZeroProofSql: "receipt.verified",
        });
        const link = buildAdDayAuthoritativeLinkClicksSql({
          qualifier: "d", providerZeroProofSql: "receipt.verified",
        });
        const funnel = buildMetaFunnelStageSql({
          payloadExpression: "d.payload_json", lateralAlias: "fa",
          stages: ["landing_page_view"],
          providerZeroProofSql: "receipt.verified",
        });
        const read = async (cutoff: string) => (await pool.query(`
          SELECT receipt.verified, ${purchase} AS purchases,
            ${link} AS link_clicks,
            ${funnel.valueSql("landing_page_view")} AS lpv
          FROM meta_ad_daily d
          LEFT JOIN LATERAL (SELECT ${proof} AS verified OFFSET 0) receipt ON TRUE
          ${funnel.lateralSql}
          WHERE d.ad_id='provider-zero-ad'`, [cutoff])).rows[0];
        const cutoff = "2026-07-12T03:00:00Z";
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        const manifest = await pool.query<{ id: string }>(`INSERT INTO meta_authoritative_source_manifests
          (business_id, provider_account_id, day, surface, run_id, fetch_status,
           fresh_start_applied, checkpoint_reset_applied, completed_at,
           created_at, updated_at)
          VALUES ($1,$2,$3::date,'account_daily','run-provider-zero',
            'completed',true,true,'2026-07-12T01:30:00Z',
            '2026-07-12T01:30:00.012Z','2026-07-12T01:30:00.012Z') RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day]);
        const slice = await pool.query<{ id: string }>(`INSERT INTO meta_authoritative_slice_versions
          (business_id, provider_account_id, day, surface, manifest_id,
           source_run_id, state, truth_state, validation_status, status,
           published_at, created_at, updated_at)
          VALUES ($1,$2,$3::date,'ad_daily',$4::uuid,
            'run-provider-zero','finalized_verified','finalized','passed',
            'published','2026-07-12T01:45:00Z',
            '2026-07-12T01:45:00Z','2026-07-12T01:45:00Z') RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        await pool.query(`INSERT INTO meta_authoritative_publication_pointers
          (business_id, provider_account_id, day, surface,
           active_slice_version_id, published_by_run_id, published_at,
           created_at, updated_at)
          VALUES ($1,$2,$3::date,'ad_daily',$4::uuid,
            'run-provider-zero','2026-07-12T02:00:00Z',
            '2026-07-12T02:00:00Z','2026-07-12T02:00:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, slice.rows[0]!.id]);
        expect(await read("2026-07-12T01:59:59Z")).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`INSERT INTO meta_authoritative_reconciliation_events
          (business_id, provider_account_id, day, surface, manifest_id,
           event_kind, result, created_at)
          VALUES ($1,$2,$3::date,'account_daily',gen_random_uuid(),
            'validation_passed','passed','2026-07-12T01:50:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`INSERT INTO meta_authoritative_reconciliation_events
          (business_id, provider_account_id, day, surface, manifest_id,
           event_kind, result, created_at)
          VALUES ($1,$2,$3::date,'account_daily',$4::uuid,
            'validation_passed','passed','2026-07-12T01:25:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        // The Ad slice can be marked passed even when the run-level account
        // totals require repair; only an exact manifest validation grants zero.
        await pool.query(`INSERT INTO meta_authoritative_reconciliation_events
          (business_id, provider_account_id, day, surface, manifest_id,
           event_kind, result, created_at)
          VALUES ($1,$2,$3::date,'account_daily',$4::uuid,
            'totals_mismatch','repair_required','2026-07-12T01:50:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        const validation = await pool.query<{ id: string }>(`INSERT INTO meta_authoritative_reconciliation_events
          (business_id, provider_account_id, day, surface, manifest_id,
           event_kind, result, created_at)
          VALUES ($1,$2,$3::date,'account_daily',$4::uuid,
            'validation_passed','passed','2026-07-12T02:01:00Z') RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`UPDATE meta_authoritative_reconciliation_events
          SET created_at='2026-07-12T01:55:00Z' WHERE id=$1::uuid`,
          [validation.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: true, purchases: 0, link_clicks: 0, lpv: 0,
        });
        // A later failure on the same manifest cannot borrow the earlier pass.
        const laterFailure = await pool.query<{ id: string }>(`INSERT INTO meta_authoritative_reconciliation_events
          (business_id, provider_account_id, day, surface, manifest_id,
           event_kind, result, created_at)
          VALUES ($1,$2,$3::date,'account_daily',$4::uuid,
            'totals_mismatch','repair_required','2026-07-12T01:56:00Z') RETURNING id`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day, manifest.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`DELETE FROM meta_authoritative_reconciliation_events WHERE id=$1::uuid`,
          [laterFailure.rows[0]!.id]);
        // The Ad-day fact must have been materialized before this Ad slice
        // was published, not attached to an earlier pointer on a later retry.
        await pool.query(`UPDATE meta_ad_daily
          SET updated_at='2026-07-12T02:01:00Z'
          WHERE ad_id='provider-zero-ad'`);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`UPDATE meta_ad_daily
          SET updated_at='2026-07-12T01:10:00Z'
          WHERE ad_id='provider-zero-ad'`);
        // Canonical raw content was first fetched before completion, but its
        // same-run observation can arrive after the published slice's manifest.
        await pool.query(`UPDATE meta_raw_snapshot_observations
          SET observed_at='2026-07-12T01:40:00Z'
          WHERE snapshot_id=$1::uuid`, [snapshot.rows[0]!.id]);
        await pool.query(`INSERT INTO meta_authoritative_source_manifests
          (business_id, provider_account_id, day, surface, run_id, fetch_status,
           fresh_start_applied, checkpoint_reset_applied, completed_at,
           created_at, updated_at)
          VALUES ($1,$2,$3::date,'account_daily','run-provider-zero',
            'completed',true,true,'2026-07-12T01:50:00Z',
            '2026-07-12T01:50:00Z','2026-07-12T01:50:00Z')`,
          [BUSINESS_ID, PROVIDER_ACCOUNT_ID, day]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`UPDATE meta_raw_snapshot_observations
          SET observed_at='2026-07-12T01:00:00Z'
          WHERE snapshot_id=$1::uuid`, [snapshot.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: true, purchases: 0, link_clicks: 0, lpv: 0,
        });
        await pool.query(`UPDATE meta_raw_snapshots
          SET fetched_at='2026-07-12T02:30:00Z' WHERE id=$1::uuid`,
          [snapshot.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`UPDATE meta_raw_snapshots
          SET fetched_at='2026-07-12T01:00:00Z' WHERE id=$1::uuid`,
          [snapshot.rows[0]!.id]);
        await pool.query(`UPDATE meta_raw_snapshots
          SET request_context='{"source":"bulk_core_sync","level":"ad","fields":"spend,clicks"}'::jsonb
          WHERE id=$1::uuid`, [snapshot.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`UPDATE meta_raw_snapshots
          SET request_context='{"source":"bulk_core_sync","level":"ad","fields":"spend,actions"}'::jsonb
          WHERE id=$1::uuid`, [snapshot.rows[0]!.id]);
        await pool.query(`UPDATE meta_raw_snapshot_observations
          SET request_context='{"source":"bulk_core_sync","level":"ad","fields":"spend,clicks"}'::jsonb
          WHERE snapshot_id=$1::uuid`, [snapshot.rows[0]!.id]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
        await pool.query(`UPDATE meta_raw_snapshot_observations
          SET request_context='{"source":"bulk_core_sync","level":"ad","fields":"spend,actions"}'::jsonb
          WHERE snapshot_id=$1::uuid`, [snapshot.rows[0]!.id]);
        // JSONB containment alone also matches a provider row with extra
        // actions. The stored row must equal one exact response element.
        await pool.query(`UPDATE meta_raw_snapshots SET payload_json=$2::jsonb
          WHERE id=$1::uuid`, [snapshot.rows[0]!.id, JSON.stringify([{
          ...raw, actions: [{ action_type: "purchase", value: "1" }],
        }])]);
        expect(await read(cutoff)).toMatchObject({
          verified: false, purchases: null, link_clicks: null, lpv: null,
        });
      });
    }, 120_000);
  },
);

describe.runIf(postgresAvailable)(
  "native ad calibration link_clicks: absence is not a measured zero",
  () => {
    it("separates an unsupplied link_clicks from a stored zero, end to end", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);

        // A spread of shapes, because equivalence has to hold for all of them:
        // an ad with spend and impressions, an ad that delivered nothing, and
        // an ad with conversions and revenue. Every one of them stores
        // link_clicks = 0 to begin with, which is exactly what production
        // stores for all 192,464 of its zero rows.
        const day = "2026-08-10";
        const observedAt = "2026-08-11T00:00:00.000Z";
        const fixture = [
          {
            adId: "eq-ad-spending",
            spend: 120.5,
            impressions: 5000,
            clicks: 90,
            conversions: 3,
            revenue: 410.25,
          },
          {
            adId: "eq-ad-silent",
            spend: 0,
            impressions: 0,
            clicks: 0,
            conversions: 0,
            revenue: 0,
          },
          {
            adId: "eq-ad-converting",
            spend: 88.75,
            impressions: 2400,
            clicks: 61,
            conversions: 7,
            revenue: 933.4,
          },
        ];

        await pool.query(
          `INSERT INTO meta_campaign_daily (
             business_ref_id, provider_account_ref_id, provider_account_id, date,
             campaign_id, objective, optimization_goal, custom_event_type,
             truth_state, validation_status, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'eq-campaign',
             'OUTCOME_SALES', 'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
          [
            BUSINESS_ID,
            PROVIDER_ACCOUNT_REF_ID,
            PROVIDER_ACCOUNT_ID,
            day,
            observedAt,
          ],
        );
        await pool.query(
          `INSERT INTO meta_adset_daily (
             business_ref_id, provider_account_ref_id, provider_account_id, date,
             adset_id, optimization_goal, custom_event_type,
             truth_state, validation_status, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'eq-adset',
             'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
          [
            BUSINESS_ID,
            PROVIDER_ACCOUNT_REF_ID,
            PROVIDER_ACCOUNT_ID,
            day,
            observedAt,
          ],
        );
        for (const row of fixture) {
          await pool.query(
            `INSERT INTO meta_ad_daily (
               business_ref_id, business_id, provider_account_ref_id, provider_account_id, date,
               campaign_id, adset_id, ad_id, account_timezone, account_currency,
               spend, impressions, clicks, link_clicks, conversions, revenue,
               payload_json, truth_state, validation_status, finalized_at,
               created_at, updated_at
             ) VALUES ($1::uuid, $1::text, $2::uuid, $3, $4::date, 'eq-campaign', 'eq-adset',
               $5, 'UTC', 'USD', $6, $7, $8, 0, $9, $10,
               /* Meta's measured-zero encoding (D095): an actions array with
                  no link_click entry. Without it a stored 0 is unproven. */
               '{"actions":[]}'::jsonb, 'finalized', 'passed', $11, $11, $11)`,
            [
              BUSINESS_ID,
              PROVIDER_ACCOUNT_REF_ID,
              PROVIDER_ACCOUNT_ID,
              day,
              row.adId,
              row.spend,
              row.impressions,
              row.clicks,
              row.conversions,
              row.revenue,
              observedAt,
            ],
          );
        }

        const readWorld = async () =>
          inRepeatableRead(pool, async (client, receipt) => {
            const source = await client.query(
              READ_NATIVE_AD_CALIBRATION_SOURCE_SQL,
              [
                BUSINESS_ID,
                day,
                PROVIDER_ACCOUNT_REF_ID,
                PROVIDER_ACCOUNT_ID,
                receipt,
              ],
            );
            const mapped = source.rows.map(mapNativeAdCalibrationSourceRow);
            // The receipt is a wall-clock value and differs between the two
            // reads, so the batch is computed against ONE fixed receipt. Any
            // difference that survives is attributable to link_clicks alone.
            return {
              linkClicks: mapped.map((mappedRow) => mappedRow.linkClicks),
              rows: mapped,
              rowCount: source.rowCount,
              batch: computeForReceipt(mapped, `${day}T12:00:00.000Z`, null),
            };
          });

        const zeroWorld = await readWorld();
        expect(zeroWorld.rowCount).toBe(fixture.length);
        expect(zeroWorld.linkClicks).toEqual([0, 0, 0]);

        /*
          THE LEGACY ZERO (D095). The same stored 0 WITHOUT payload proof — no
          actions array at all, which is what the old NOT NULL DEFAULT 0 writer
          left behind — is not a measurement. The calibration read used to take
          the raw column and count it as a click-free day; it now goes through
          the shared classifier and reads as unknown, exactly as the decision
          loader reads the same row. Then the proof is restored, so the NULL
          world below starts from the same measured zeros as before.
        */
        await pool.query(
          `UPDATE meta_ad_daily SET payload_json = '{}'::jsonb WHERE business_ref_id = $1::uuid`,
          [BUSINESS_ID],
        );
        const legacyZeroWorld = await readWorld();
        expect(legacyZeroWorld.rowCount).toBe(fixture.length);
        expect(legacyZeroWorld.linkClicks).toEqual([null, null, null]);
        // A contradicting entry is not proof either, and neither is junk.
        await pool.query(
          `UPDATE meta_ad_daily
              SET payload_json = CASE ad_id
                WHEN 'eq-ad-spending'
                  THEN '{"actions":[{"action_type":"link_click","value":"3"}]}'::jsonb
                WHEN 'eq-ad-silent'
                  THEN '{"actions":[{"action_type":"link_click","value":"zero"}]}'::jsonb
                ELSE '{"actions":[{"action_type":"link_click","value":"0"}]}'::jsonb
              END
            WHERE business_ref_id = $1::uuid`,
          [BUSINESS_ID],
        );
        const provedWorld = await readWorld();
        const provedByAd = new Map(
          provedWorld.rows.map((row) => [row.adId, row.linkClicks]),
        );
        expect(provedByAd.get("eq-ad-spending")).toBeNull();
        expect(provedByAd.get("eq-ad-silent")).toBeNull();
        expect(provedByAd.get("eq-ad-converting")).toBe(0);
        await pool.query(
          `UPDATE meta_ad_daily SET payload_json = '{"actions":[]}'::jsonb WHERE business_ref_id = $1::uuid`,
          [BUSINESS_ID],
        );

        // The ONLY mutation: the stored zero becomes an unsupplied absence.
        const flipped = await pool.query(
          `UPDATE meta_ad_daily SET link_clicks = NULL WHERE business_ref_id = $1::uuid`,
          [BUSINESS_ID],
        );
        expect(flipped.rowCount).toBe(fixture.length);
        const remainingZeros = await pool.query(
          `SELECT count(*)::int AS count FROM meta_ad_daily WHERE link_clicks IS NOT NULL`,
        );
        expect(remainingZeros.rows[0]?.count).toBe(0);

        const nullWorld = await readWorld();

        // 1. The mapper survives the NULL at all. Before the null-safety change
        //    this line threw `link_clicks must be finite.` and took the entire
        //    calibration job with it.
        expect(nullWorld.rowCount).toBe(fixture.length);

        /*
          2. RE-PINNED, IN THE OPPOSITE DIRECTION (Codex B10).

          This asserted the two worlds were EQUIVALENT — that an unsupplied
          link-click day yields the same 0 a measured zero yields, and that the
          whole batch is byte-identical. That equivalence WAS the defect. The
          mapper coerced NULL to 0, so "the provider reported nothing" entered
          the account's link-click rate as "the provider measured zero", and a
          rate was computed over a population that had never been measured.

          Absence and a measured zero are now different answers. The NULL world
          reports no link-click reading at all, and the rates derived from it
          are absent rather than computed from fabricated zeros.
        */
        expect(zeroWorld.linkClicks).toEqual([0, 0, 0]);
        expect(nullWorld.linkClicks).toEqual([null, null, null]);
        expect(nullWorld.linkClicks).not.toEqual(zeroWorld.linkClicks);

        /*
          3. AND THE BATCH IS UNCHANGED HERE, honestly — because this fixture's
             measured value is ZERO. A zero link-click total is not a usable
             denominator either, so every rate derived from it is already null
             in the measured world; absence and zero therefore produce the same
             DERIVED output on this population even though they are now
             different observations. Asserting a difference here would have
             been asserting something untrue of these rows.

             The case where the distinction actually changes an answer needs a
             POSITIVE population, and it is the next test.
        */
        expect(nullWorld.batch).toEqual(zeroWorld.batch);
      });
    }, 120_000);

    /*
      THE CASE THAT CHANGES AN ANSWER (Codex B10).

      With a POSITIVE measured population the link-click total is a real
      denominator and `clickToPurchaseRate` is a real number. Blank one
      contributing day and the population is no longer measured — the old
      mapper coerced that day to 0, quietly shrinking the denominator and
      RAISING the rate; the rate now goes absent instead.
    */
    it("computes a link-click rate only from complete evidence", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const day = "2026-08-10";
        const observedAt = "2026-08-11T00:00:00.000Z";
        const fixture = [
          {
            adId: "lc-ad-a",
            spend: 120.5,
            impressions: 5000,
            clicks: 90,
            conversions: 3,
            revenue: 410.25,
          },
          {
            adId: "lc-ad-b",
            spend: 88.75,
            impressions: 2400,
            clicks: 61,
            conversions: 7,
            revenue: 933.4,
          },
        ];
        await pool.query(
          `INSERT INTO meta_campaign_daily (
             business_ref_id, provider_account_ref_id, provider_account_id, date,
             campaign_id, objective, optimization_goal, custom_event_type,
             truth_state, validation_status, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'eq-campaign',
             'OUTCOME_SALES', 'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
          [
            BUSINESS_ID,
            PROVIDER_ACCOUNT_REF_ID,
            PROVIDER_ACCOUNT_ID,
            day,
            observedAt,
          ],
        );
        await pool.query(
          `INSERT INTO meta_adset_daily (
             business_ref_id, provider_account_ref_id, provider_account_id, date,
             adset_id, optimization_goal, custom_event_type,
             truth_state, validation_status, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'eq-adset',
             'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
          [
            BUSINESS_ID,
            PROVIDER_ACCOUNT_REF_ID,
            PROVIDER_ACCOUNT_ID,
            day,
            observedAt,
          ],
        );
        for (const row of fixture) {
          await pool.query(
            `INSERT INTO meta_ad_daily (
               business_ref_id, business_id, provider_account_ref_id, provider_account_id, date,
               campaign_id, adset_id, ad_id, account_timezone, account_currency,
               spend, impressions, clicks, link_clicks, conversions, revenue,
               payload_json, truth_state, validation_status, finalized_at,
               created_at, updated_at
             ) VALUES ($1::uuid, $1::text, $2::uuid, $3, $4::date, 'eq-campaign', 'eq-adset',
               $5, 'UTC', 'USD', $6, $7, $8, 40, $9, $10,
               '{}'::jsonb, 'finalized', 'passed', $11, $11, $11)`,
            [
              BUSINESS_ID,
              PROVIDER_ACCOUNT_REF_ID,
              PROVIDER_ACCOUNT_ID,
              day,
              row.adId,
              row.spend,
              row.impressions,
              row.clicks,
              row.conversions,
              row.revenue,
              observedAt,
            ],
          );
        }

        const readWorld = async () =>
          inRepeatableRead(pool, async (client, receipt) => {
            const source = await client.query(
              READ_NATIVE_AD_CALIBRATION_SOURCE_SQL,
              [
                BUSINESS_ID,
                day,
                PROVIDER_ACCOUNT_REF_ID,
                PROVIDER_ACCOUNT_ID,
                receipt,
              ],
            );
            const mapped = source.rows.map(mapNativeAdCalibrationSourceRow);
            const batch = computeForReceipt(
              mapped,
              `${day}T12:00:00.000Z`,
              null,
            );
            return {
              linkClicks: mapped.map((mappedRow) => mappedRow.linkClicks),
              // The observable consequence: how many ads contributed a
              // click-to-purchase reading to the account's calibration.
              clickToPurchaseSamples: batch.cells.map(
                (cell) => cell.metricSampleCounts.clickToPurchase,
              ),
              batch,
            };
          });

        // COMPLETE POSITIVE: every contributing row measured 40 link clicks.
        const complete = await readWorld();
        expect(complete.linkClicks).toEqual([40, 40]);

        // MIXED INCOMPLETE: one day goes unreported. The remaining day still
        // measured 40, so the old coercion would have produced a denominator
        // of 40 and a rate — from half the population.
        await pool.query(
          `UPDATE meta_ad_daily SET link_clicks = NULL WHERE ad_id = 'lc-ad-a'`,
        );
        const mixed = await readWorld();
        expect(mixed.linkClicks).toEqual(expect.arrayContaining([null, 40]));

        /*
          THE OBSERVABLE IS THE MAPPED VALUE, and deliberately not the batch.

          This population is two ads, which is far below the sample floor that
          produces calibration cells, so `batch.cells` is empty in BOTH worlds
          and comparing batches here would assert nothing — it would be exactly
          the kind of green this review round exists to remove. What the
          fixture can prove is what the coercion actually did: the unreported
          day now reaches the engine as `null` instead of as a fabricated `0`,
          so it contributes no denominator rather than a false one. The
          rate-level consequence of that null is covered by the shared window
          rule (`resolveMetaCompleteWindowSum`), which every link-click rate now
          goes through.
        */
        expect(complete.linkClicks).not.toContain(null);
        expect(mixed.linkClicks).toContain(null);
        expect(mixed.linkClicks).not.toEqual(complete.linkClicks);
        // And specifically NOT the pre-fix answer, which was a measured zero.
        expect(mixed.linkClicks).not.toContain(0);
      });
    }, 120_000);

    /**
     * The SQL half, on the exact expressions that were changed.
     *
     * PostgreSQL SUM IGNORES nulls, so `SUM(link_clicks)` over an all-null
     * window returns NULL where it returns 0 today — a real behaviour change,
     * and the one thing the widening could genuinely have broken. The fix is
     * `SUM(COALESCE(link_clicks, 0))`, and the coalesce is INSIDE the SUM on
     * purpose: `COALESCE(SUM(x), 0)` would ALSO turn "no rows matched this
     * window" from NULL into 0, which is a different answer than today's.
     *
     * All three window shapes are checked against real PostgreSQL, because this
     * is a claim about the aggregate's null semantics and no amount of reading
     * settles it:
     *   - rows present, all unsupplied  -> 0    (matches today's stored zeros)
     *   - rows present, mixed           -> sum  (unchanged)
     *   - no rows at all                -> NULL (unchanged; NOT coerced to 0)
     */
    it("keeps every changed aggregate identical to the pre-change expression over stored zeros", async () => {
      await withEphemeralPostgres(async (pool) => {
        await pool.query(`
          CREATE TABLE eq_zero  (bucket TEXT NOT NULL, link_clicks BIGINT NOT NULL);
          CREATE TABLE eq_null  (bucket TEXT NOT NULL, link_clicks BIGINT);
          INSERT INTO eq_zero VALUES ('all', 0), ('all', 0), ('mixed', 0), ('mixed', 7);
          INSERT INTO eq_null VALUES ('all', NULL), ('all', NULL), ('mixed', NULL), ('mixed', 7);
        `);

        // Pre-change expression over the zero world vs post-change expression
        // over the null world. Same rows, same grouping, same everything else.
        const before = await pool.query(
          `SELECT bucket, SUM(link_clicks)::text AS total FROM eq_zero GROUP BY bucket ORDER BY bucket`,
        );
        const after = await pool.query(
          `SELECT bucket, SUM(COALESCE(link_clicks, 0))::text AS total FROM eq_null GROUP BY bucket ORDER BY bucket`,
        );
        expect(after.rows).toEqual(before.rows);
        expect(before.rows).toEqual([
          { bucket: "all", total: "0" },
          { bucket: "mixed", total: "7" },
        ]);

        // The empty window must stay NULL on both sides. This is the assertion
        // that rules out `COALESCE(SUM(x), 0)`, which would answer 0 here and
        // silently invent a measured zero for a window with no rows in it.
        const emptyBefore = await pool.query(
          `SELECT SUM(link_clicks) AS total FROM eq_zero WHERE bucket = 'absent'`,
        );
        const emptyAfter = await pool.query(
          `SELECT SUM(COALESCE(link_clicks, 0)) AS total FROM eq_null WHERE bucket = 'absent'`,
        );
        expect(emptyBefore.rows[0]?.total).toBeNull();
        expect(emptyAfter.rows[0]?.total).toBeNull();

        // The row-level coalesce used where the raw column leaves the table
        // (historical_source in data-source.ts and lifecycle-job.ts) so the
        // guarded ratio below it stays textually and numerically identical.
        const ratioBefore = await pool.query(
          `SELECT CASE WHEN SUM(link_clicks) > 0
                       THEN 100::numeric / NULLIF(SUM(link_clicks), 0) END AS rate
             FROM eq_zero WHERE bucket = 'all'`,
        );
        const ratioAfter = await pool.query(
          `SELECT CASE WHEN SUM(link_clicks) > 0
                       THEN 100::numeric / NULLIF(SUM(link_clicks), 0) END AS rate
             FROM (SELECT COALESCE(link_clicks, 0) AS link_clicks
                     FROM eq_null WHERE bucket = 'all') coalesced`,
        );
        expect(ratioAfter.rows[0]?.rate).toEqual(ratioBefore.rows[0]?.rate);
        expect(ratioBefore.rows[0]?.rate).toBeNull();
      });
    }, 120_000);
  },
);

async function createEphemeralSchema(pool: Pool) {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE businesses (id UUID PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE provider_accounts (
      id UUID PRIMARY KEY,
      provider TEXT NOT NULL,
      external_account_id TEXT NOT NULL,
      timezone TEXT,
      currency TEXT
    );
    CREATE TABLE business_provider_accounts (
      business_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_account_ref_id UUID NOT NULL,
      provider_account_id TEXT NOT NULL,
      is_selected BOOLEAN NOT NULL DEFAULT FALSE
    );
    CREATE TABLE engine_v3_job_runs (
      id UUID PRIMARY KEY,
      job_name TEXT NOT NULL,
      business_ref_id UUID,
      business_id TEXT,
      as_of_date DATE,
      engine_version TEXT,
      status TEXT,
      finished_at TIMESTAMPTZ,
      duration_ms INTEGER,
      row_count INTEGER,
      source_min_date DATE,
      source_max_date DATE,
      source_max_updated_at TIMESTAMPTZ,
      error_message TEXT,
      error_json JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE business_target_pack_history (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id UUID NOT NULL,
      operation TEXT NOT NULL,
      target_cpa DOUBLE PRECISION,
      target_roas DOUBLE PRECISION,
      break_even_cpa DOUBLE PRECISION,
      break_even_roas DOUBLE PRECISION,
      aov_assumption DOUBLE PRECISION,
      default_risk_posture TEXT,
      effective_at TIMESTAMPTZ NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE meta_campaign_daily (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_ref_id UUID NOT NULL,
      provider_account_ref_id UUID NOT NULL,
      provider_account_id TEXT NOT NULL,
      date DATE NOT NULL,
      campaign_id TEXT NOT NULL,
      objective TEXT,
      optimization_goal TEXT,
      custom_event_type TEXT,
      truth_state TEXT,
      validation_status TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE meta_adset_daily (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_ref_id UUID NOT NULL,
      provider_account_ref_id UUID NOT NULL,
      provider_account_id TEXT NOT NULL,
      date DATE NOT NULL,
      adset_id TEXT NOT NULL,
      optimization_goal TEXT,
      custom_event_type TEXT,
      truth_state TEXT,
      validation_status TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );
    /*
      The raw receipt tables the config-field source contract reads. Left EMPTY on
      purpose: a fixture with no provider receipt must come back with no
      authoritative config, and that is the honest answer rather than a derived
      warehouse value standing in for one. Tests that need a real objective seed
      a receipt of their own.
    */
    /* The contemporaneous typed witness the contract consults; empty here. */
    CREATE TABLE meta_creative_daily (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id TEXT,
      provider_account_id TEXT,
      campaign_id TEXT,
      date DATE,
      creative_id TEXT,
      objective TEXT,
      spend DOUBLE PRECISION,
      created_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ,
      account_timezone TEXT,
      account_currency TEXT,
      payload_json JSONB
    );
    CREATE TABLE meta_raw_snapshots (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id TEXT,
      provider_account_id TEXT,
      partition_id UUID,
      run_id TEXT,
      content_key TEXT,
      endpoint_name TEXT,
      entity_scope TEXT,
      status TEXT,
      provider_http_status INTEGER,
      start_date DATE,
      end_date DATE,
      payload_hash TEXT,
      request_context JSONB,
      payload_json JSONB,
      fetched_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ
    );
    ${rawPayloadSchemaStatements("meta_raw_snapshots").join("; ")};
    CREATE TABLE meta_sync_partitions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id TEXT,
      provider_account_id TEXT,
      lane TEXT,
      scope TEXT,
      partition_date DATE
    );
    CREATE TABLE meta_raw_snapshot_observations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      snapshot_id UUID,
      business_id TEXT,
      provider_account_id TEXT,
      endpoint_name TEXT,
      entity_scope TEXT,
      status TEXT,
      provider_http_status INTEGER,
      run_id TEXT,
      request_context JSONB,
      observed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ
    );

    CREATE TABLE meta_ad_daily (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_ref_id UUID NOT NULL,
      /*
        The production table carries BOTH identities, and the source query asserts
        they agree — nothing in the schema enforces it, so the query makes the
        assumption a predicate and fails closed if they ever diverge. The fixture
        has to carry both or that assertion has nothing to test against.
      */
      business_id TEXT NOT NULL,
      provider_account_ref_id UUID NOT NULL,
      provider_account_id TEXT NOT NULL,
      date DATE NOT NULL,
      campaign_id TEXT,
      adset_id TEXT,
      ad_id TEXT NOT NULL,
      account_timezone TEXT,
      account_currency TEXT,
      metric_schema_version INTEGER NOT NULL DEFAULT 2,
      spend DOUBLE PRECISION NOT NULL,
      impressions DOUBLE PRECISION NOT NULL,
      clicks DOUBLE PRECISION NOT NULL,
      -- NULLABLE, mirroring the production column after the 2026-08-19
      -- widening. It was NOT NULL here, which meant the "unsupplied link
      -- clicks" case could not even be expressed in this harness -- the exact
      -- blind spot that let the engine's per-row read keep a dbRequiredNumber
      -- that throws on NULL. See the equivalence seam below.
      link_clicks DOUBLE PRECISION,
      conversions DOUBLE PRECISION NOT NULL,
      revenue DOUBLE PRECISION NOT NULL,
      source_snapshot_id UUID,
      source_run_id TEXT,
      payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      truth_state TEXT,
      validation_status TEXT,
      finalized_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE meta_authoritative_source_manifests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id TEXT, provider_account_id TEXT, day DATE, surface TEXT,
      run_id TEXT, fetch_status TEXT, fresh_start_applied BOOLEAN,
      checkpoint_reset_applied BOOLEAN, raw_snapshot_watermark TEXT,
      meta_json JSONB, started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
    );
    CREATE TABLE meta_authoritative_slice_versions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id TEXT, provider_account_id TEXT, day DATE, surface TEXT,
      manifest_id UUID, source_run_id TEXT, state TEXT, truth_state TEXT,
      validation_status TEXT, status TEXT, published_at TIMESTAMPTZ,
      superseded_at TIMESTAMPTZ, validation_summary JSONB,
      created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
    );
    CREATE TABLE meta_authoritative_publication_pointers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id TEXT, provider_account_id TEXT, day DATE, surface TEXT,
      active_slice_version_id UUID, published_by_run_id TEXT,
      publication_reason TEXT,
      published_at TIMESTAMPTZ, created_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ
    );
    CREATE TABLE meta_authoritative_reconciliation_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id TEXT, provider_account_id TEXT, day DATE, surface TEXT,
      manifest_id UUID, event_kind TEXT, result TEXT, created_at TIMESTAMPTZ
    );
    INSERT INTO businesses (id, name) VALUES ('${BUSINESS_ID}', 'Test');
    INSERT INTO provider_accounts (
      id, provider, external_account_id, timezone, currency
    ) VALUES (
      '${PROVIDER_ACCOUNT_REF_ID}', 'meta', '${PROVIDER_ACCOUNT_ID}',
      'Europe/Istanbul', 'USD'
    );
    INSERT INTO business_provider_accounts (
      business_id, provider, provider_account_ref_id, provider_account_id,
      is_selected
    ) VALUES (
      '${BUSINESS_ID}', 'meta', '${PROVIDER_ACCOUNT_REF_ID}',
      '${PROVIDER_ACCOUNT_ID}', TRUE
    );
    INSERT INTO engine_v3_job_runs (
      id, job_name, business_ref_id, business_id, as_of_date,
      engine_version, status
    ) VALUES (
      '${JOB_RUN_ID}', '${AD_CALIBRATION_JOB_NAME}', '${BUSINESS_ID}',
      '${BUSINESS_ID}', CURRENT_DATE, '${NATIVE_AD_ENGINE_VERSION}', 'running'
    );
  `);
  await pool.query(NATIVE_AD_CALIBRATION_MIGRATION_SQL);
}

function clientDb(client: PoolClient): DbClient {
  const query = async <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => (await client.query<TRow>(sql, params)).rows;
  return Object.assign(vi.fn(), { query }) as unknown as DbClient;
}

function poolDb(pool: Pool): DbClient {
  const query = async <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => (await pool.query<TRow>(sql, params)).rows;
  return Object.assign(vi.fn(), { query }) as unknown as DbClient;
}

async function inRepeatableRead<T>(
  pool: Pool,
  operation: (client: PoolClient, receipt: string) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const receipt = await client.query(
      READ_NATIVE_AD_CALIBRATION_TRANSACTION_RECEIPT_SQL,
    );
    const cutoff = new Date(receipt.rows[0]?.computation_cutoff).toISOString();
    const result = await operation(client, cutoff);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function expectPgError(
  operation: () => Promise<unknown>,
  codes: readonly string[],
  label: string,
) {
  try {
    await operation();
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
    if (codes.includes(code)) return;
    throw error;
  }
  throw new Error(`${label} unexpectedly succeeded.`);
}

function postgresBin(name: string) {
  const candidates = [
    process.env.EPHEMERAL_PG_BIN_DIR
      ? path.join(process.env.EPHEMERAL_PG_BIN_DIR, name)
      : "",
    `/opt/homebrew/opt/postgresql@16/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/opt/postgresql@16/bin/${name}`,
    `/usr/bin/${name}`,
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`PostgreSQL binary not found: ${name}`);
  return found;
}

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

/**
 * A shell with no locale set is enough to make this seam unrunnable, and the
 * failure does not name itself: `pg_ctl` reports only "could not start server",
 * and the reason is in the cluster log --
 * "postmaster became multithreaded during startup", hinting at LC_ALL. On
 * macOS an empty LC_ALL sends the postmaster's locale lookup through a
 * thread-spawning path, and PostgreSQL refuses to run multithreaded.
 *
 * `initdb --no-locale` is not enough: it fixes the cluster's own collation but
 * not the environment the postmaster then starts in. So the locale is pinned
 * for the child processes rather than inherited, which also keeps the seam
 * reading identical bytes on every machine.
 */
const POSTGRES_ENV = { ...process.env, LC_ALL: "C", LANG: "C" };

function run(command: string, args: string[], logFile?: string) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: POSTGRES_ENV,
  });
  if (result.status !== 0) {
    const serverLog =
      logFile && fs.existsSync(logFile) ? `\n${fs.readFileSync(logFile, "utf8")}` : "";
    throw new Error(
      `${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}${serverLog}`,
    );
  }
}

async function withEphemeralPostgres(operation: (pool: Pool) => Promise<void>) {
  const initdb = postgresBin("initdb");
  const pgCtl = postgresBin("pg_ctl");
  const createdb = postgresBin("createdb");
  const port = await freePort();
  if (port === 5432 || port === 15432) {
    throw new Error(`Refusing forbidden PostgreSQL port ${port}.`);
  }
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "adsecute-native-calibration-"),
  );
  const dataDir = path.join(tempDir, "data");
  const logFile = path.join(tempDir, "postgres.log");
  let started = false;
  let pool: Pool | null = null;
  try {
    run(initdb, [
      "-D",
      dataDir,
      "-U",
      "postgres",
      "-A",
      "trust",
      "--no-locale",
      "--encoding=UTF8",
    ]);
    run(
      pgCtl,
      [
        "-D",
        dataDir,
        "-l",
        logFile,
        "-o",
        `-F -h 127.0.0.1 -p ${port} -c unix_socket_directories=''`,
        "-w",
        "start",
      ],
      logFile,
    );
    started = true;
    run(createdb, [
      "-h",
      "127.0.0.1",
      "-p",
      String(port),
      "-U",
      "postgres",
      "adsecute_native_calibration",
    ]);
    pool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/adsecute_native_calibration`,
      max: 4,
    });
    await operation(pool);
  } finally {
    await pool?.end().catch(() => undefined);
    if (started) {
      spawnSync(pgCtl, ["-D", dataDir, "-m", "fast", "-w", "stop"], {
        encoding: "utf8",
      });
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("an old provenance gap must not kill an ad with a verified recent run", () => {
  /** A day whose config VALUES are present but whose provenance is stated per case. */
  const day = (
    adId: string,
    date: string,
    provenance: Partial<NativeAdCalibrationSourceRow>,
    metrics: Partial<NativeAdCalibrationSourceRow> = {},
  ) =>
    makeRow({
      adId,
      date,
      sourceRowId: `${adId}-${date}`,
      finalizedAt: null,
      ...provenance,
      ...metrics,
    });

  /** No receipt at all for the config: value present, provenance unknown. */
  const UNPROVENANCED = {
    objectiveTier: "unknown",
    objectiveReadiness: "none",
    optimizationGoalTier: "unknown",
    optimizationGoalReadiness: "none",
    customEventTypeTier: "unknown",
    customEventTypeReadiness: "none",
  } satisfies Partial<NativeAdCalibrationSourceRow>;

  const VERIFIED = {
    objectiveTier: "provider_receipt_legacy_bracketed",
    objectiveReadiness: "decision_authority",
    optimizationGoalTier: "provider_receipt_legacy_bracketed",
    optimizationGoalReadiness: "decision_authority",
    customEventTypeTier: "provider_receipt_legacy_bracketed",
    customEventTypeReadiness: "decision_authority",
  } satisfies Partial<NativeAdCalibrationSourceRow>;

  /** Today's receipt: fine, but tomorrow has not happened. */
  const PENDING = {
    ...VERIFIED,
    optimizationGoalTier: "provider_receipt_pending_corroboration",
    optimizationGoalReadiness: "review_only",
  } satisfies Partial<NativeAdCalibrationSourceRow>;

  const dates = (from: string, count: number) =>
    Array.from({ length: count }, (_, i) => {
      const d = new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000);
      return d.toISOString().slice(0, 10);
    });

  it("uses the provider-local evaluation day for pending config corroboration", () => {
    const batch = computeNativeAdCalibrationBatch({
      businessId: BUSINESS_ID,
      providerAccountRefId: PROVIDER_ACCOUNT_REF_ID,
      providerAccountId: PROVIDER_ACCOUNT_ID,
      asOf: "2026-09-21",
      computationCutoff: "2026-09-21T03:00:00.000Z",
      sourceRows: [
        day("west-of-utc", "2026-09-17", PENDING, {
          accountTimezone: "America/Los_Angeles",
          sourceAccountTimezone: "America/Los_Angeles",
        }),
      ],
      targetAuthority: FRESH_TARGET,
    });
    expect(batch.observations).toHaveLength(1);
    expect(batch.observations[0]?.configAuthorityCounts).toMatchObject({
      reviewOnlyPendingDays: 1,
      reviewOnlySettledDays: 0,
    });
  });

  /*
    CODEX CASE 1. The all-or-nothing rule discarded an ad because of a day two
    months earlier that nobody will ever observe again. With a recent verified
    run the ad has real, current evidence and must reach the candidate sample —
    judged by the SAME 20/30 floors, not by a relaxed one.
  */
  it("admits an ad whose old days are unprovenanced and whose recent 30 are verified", () => {
    const rows = [
      ...dates("2026-04-14", 60).map((d) => day("recovered", d, UNPROVENANCED)),
      ...dates("2026-06-13", 30).map((d) => day("recovered", d, VERIFIED)),
    ];
    const batch = compute(rows);

    expect(batch.qualityCounts.missingContextAdExclusionCount).toBe(0);
    expect(batch.observations).toHaveLength(1);
    const observation = batch.observations[0]!;
    /*
      THE TWO LEVELS, and the distinction is the design. Those old days state
      their config VALUES, so they resolve a context and stay in the observation
      — the ad is not discarded and its full history is still visible. What they
      do not state is PROVENANCE, so they are outside the verified run and
      contribute nothing to the hard economy.
    */
    expect(observation.sourceMinDate).toBe("2026-04-14");
    expect(observation.sourceDayCount).toBe(90);
    /* Not `none`: the ad DOES have authoritative days. Not `decision_authority`
       either, because sixty of its ninety days have no provenance at all. */
    expect(observation.configAuthority).toBe("review_only");
    expect(observation.configAuthorityCounts).toMatchObject({
      decisionAuthorityDays: 30,
      noneDays: 60,
    });
    expect(observation.configAuthoritySuffix).toMatchObject({
      startDate: "2026-06-13",
      dayCount: 30,
      reason: "verified",
    });
    /* The verified run is what reaches the cell, and it is enough to count. */
    expect(observation.verifiedSample).not.toBeNull();
    expect(observation.verifiedSample?.sourceDayCount).toBe(30);
    const cell = batch.cells.find(
      (c) => c.key.cellScope === "objective_cohort_context",
    )!;
    expect(cell.configAuthorityCounts?.verifiedSuffixAds).toBe(1);
    expect(cell.matureAdCount).toBe(1);
  });

  /*
    CODEX CASE 2. The trailing day is uncorroborated and carries almost all the
    money. Its spend must not reach the hard economy the cell's percentiles and
    the account's attributed AOV are built from.
  */
  it("keeps a trailing high-spend pending day OUT of the hard economy", () => {
    const rows = [
      ...dates("2026-06-13", 29).map((d) =>
        day("pending-tail", d, VERIFIED, { spend: 10, revenue: 24 }),
      ),
      day("pending-tail", "2026-07-12", PENDING, {
        spend: 9_000,
        revenue: 90_000,
        conversions: 300,
      }),
    ];
    const batch = compute(rows);
    const observation = batch.observations[0]!;

    /* The full observation still sees every day — nothing is hidden. */
    expect(observation.totalSpend).toBeCloseTo(29 * 10 + 9_000, 6);
    /* The verified projection stops before the pending day. */
    expect(observation.configAuthoritySuffix).toMatchObject({
      dayCount: 29,
      pendingTrailingDays: 1,
    });
    expect(observation.verifiedSample?.totalSpend).toBeCloseTo(290, 6);
    expect(observation.verifiedSample?.totalRevenue).toBeCloseTo(29 * 24, 6);
    /* And the cell's economics are built from the projection, not the whole. */
    const cell = batch.cells.find(
      (c) => c.key.cellScope === "objective_cohort_context",
    )!;
    expect(cell.accountCalibration.metaAttributedRevenue90d).toBeCloseTo(
      29 * 24,
      6,
    );
    expect(cell.accountCalibration.metaAttributedRevenue90d).not.toBeCloseTo(
      90_000,
      0,
    );
    expect(cell.configAuthorityCounts?.reviewOnlyPendingSpend).toBeCloseTo(
      9_000,
      6,
    );
  });

  /*
    CODEX CASE 3. A real configuration change is not a gap and not an anomaly:
    it ends the run where it happened, and the ad keeps the post-change days.
  */
  it("splits the window at a genuine objective change instead of discarding the ad", () => {
    const rows = [
      ...dates("2026-06-13", 15).map((d) =>
        day("changed", d, VERIFIED, { objective: "OUTCOME_TRAFFIC" }),
      ),
      ...dates("2026-06-28", 15).map((d) => day("changed", d, VERIFIED)),
    ];
    const batch = compute(rows);

    expect(batch.qualityCounts.mixedContextAdExclusionCount).toBe(0);
    expect(batch.qualityCounts.contextChangeTruncatedAdCount).toBe(1);
    expect(batch.qualityCounts.contextGapTruncatedAdCount).toBe(0);
    expect(batch.observations).toHaveLength(1);
    const observation = batch.observations[0]!;
    expect(observation.objective).toBe("OUTCOME_SALES");
    expect(observation.sourceMinDate).toBe("2026-06-28");
    expect(observation.sourceDayCount).toBe(15);
  });

  /*
    ADR D107. An unreadable day is a gap in what we could read, not evidence
    that the configuration changed. With the same context observed on both
    sides of it, the run stays whole — but the bridged day stays OUT of the
    verified run the hard cells are built from.
  */
  it("bridges an unreadable interior day but keeps it out of the verified run (D107)", () => {
    const rows = [
      ...dates("2026-06-13", 20).map((d) => day("bridged", d, VERIFIED)),
      day("bridged", "2026-07-03", UNPROVENANCED, { objective: "" }),
      ...dates("2026-07-04", 5).map((d) => day("bridged", d, VERIFIED)),
    ];
    const batch = compute(rows);

    expect(batch.qualityCounts.contextWindowTruncatedAdCount).toBe(0);
    expect(batch.qualityCounts.contextGapTruncatedAdCount).toBe(0);
    expect(batch.qualityCounts.contextChangeTruncatedAdCount).toBe(0);
    expect(batch.observations).toHaveLength(1);
    const observation = batch.observations[0]!;
    /* The whole observed run, not the five days after the gap. */
    expect(observation.sourceMinDate).toBe("2026-06-13");
    expect(observation.sourceDayCount).toBe(26);
    expect(observation.configAuthorityCounts).toMatchObject({
      decisionAuthorityDays: 25,
      noneDays: 1,
    });
    /* The verified run stops at the bridged day: exactly what it was before. */
    expect(observation.configAuthoritySuffix).toMatchObject({
      startDate: "2026-07-04",
      dayCount: 5,
      reason: "verified",
    });
    expect(observation.verifiedSample?.sourceDayCount).toBe(5);
  });

  it("never lets a bridged day join the verified run, whatever its fields read (D107)", () => {
    const rows = [
      ...dates("2026-06-13", 20).map((d) => day("null-currency", d, VERIFIED)),
      /* Receipt-backed config, but the account currency is missing, so the
         day's own context does not resolve. Its fields still READ as
         decision_authority; it must be classified `none` all the same. */
      day("null-currency", "2026-07-03", VERIFIED, {
        accountCurrency: null,
        sourceAccountCurrency: null,
      }),
      ...dates("2026-07-04", 5).map((d) => day("null-currency", d, VERIFIED)),
    ];
    const observation = compute(rows).observations[0]!;
    expect(observation.sourceDayCount).toBe(26);
    expect(observation.configAuthorityCounts).toMatchObject({
      decisionAuthorityDays: 25,
      noneDays: 1,
    });
    expect(observation.configAuthoritySuffix).toMatchObject({
      startDate: "2026-07-04",
      dayCount: 5,
    });
  });

  it("excludes an ad whose unreadable day observed another currency (D107)", () => {
    // The day lacks an objective, so its context does not resolve — but it
    // DID observe TRY between USD days. Checking resolved days only would let
    // the walk end the run there and admit the USD tail with the anomaly left
    // outside it.
    const rows = [
      ...dates("2026-06-13", 20).map((d) => day("currency-anomaly", d, VERIFIED)),
      day("currency-anomaly", "2026-07-03", UNPROVENANCED, {
        objective: "",
        accountCurrency: "TRY",
        sourceAccountCurrency: "TRY",
      }),
      ...dates("2026-07-04", 5).map((d) => day("currency-anomaly", d, VERIFIED)),
    ];
    const batch = compute(rows);
    expect(batch.observations).toHaveLength(0);
    expect(batch.qualityCounts.mixedContextAdExclusionCount).toBe(1);
    expect(batch.qualityCounts.mixedCurrencyAdExclusionCount).toBe(1);
  });

  it("ends the run at an unreadable day that observed a contradicting goal (D107)", () => {
    const rows = [
      ...dates("2026-06-13", 20).map((d) => day("contradicted", d, VERIFIED)),
      day("contradicted", "2026-07-03", UNPROVENANCED, {
        objective: "",
        optimizationGoal: "VALUE",
      }),
      ...dates("2026-07-04", 5).map((d) => day("contradicted", d, VERIFIED)),
    ];
    const batch = compute(rows);
    expect(batch.qualityCounts.contextChangeTruncatedAdCount).toBe(1);
    const observation = batch.observations[0]!;
    expect(observation.sourceMinDate).toBe("2026-07-04");
    expect(observation.sourceDayCount).toBe(5);
  });

  it("still refuses an ad whose every day is unprovenanced of any context", () => {
    const rows = dates("2026-06-13", 20).map((d) =>
      day("no-context", d, UNPROVENANCED, { objective: "" }),
    );
    const batch = compute(rows);
    expect(batch.observations).toHaveLength(0);
    expect(batch.qualityCounts.missingContextAdExclusionCount).toBe(1);
  });

  /*
    Two ad sets, same goal and same event, DIFFERENT custom conversions. Live
    `adset_configs` has exactly this: 21 ad sets on one account under
    `OFFSITE_CONVERSIONS` + `OTHER` across 6 distinct conversion ids. Pooling
    them averages six unrelated conversion definitions into one economy.
  */
  it("keeps two custom conversions in separate cells", () => {
    const withConversion = (adId: string, adsetId: string, cc: string) =>
      dates("2026-06-13", 10).map((d) =>
        day(adId, d, {
          ...VERIFIED,
          adsetId,
          optimizationGoal: "OFFSITE_CONVERSIONS",
          customEventType: "PURCHASE",
          customConversionId: cc,
          customConversionIdReadiness: "decision_authority",
          customConversionIdTier: "provider_receipt_legacy_bracketed",
        } as Partial<NativeAdCalibrationSourceRow>),
      );
    const batch = compute([
      ...withConversion("cc-a", "adset-a", "687098670133221"),
      ...withConversion("cc-b", "adset-b", "918975106895502"),
    ]);

    const contexts = batch.cells
      .map((cell) => cell.key.optimizationContext)
      .filter((value) => value !== "*");
    expect(new Set(contexts).size).toBe(2);
    expect(contexts.some((value) => value.includes("cc=687098670133221"))).toBe(
      true,
    );
    expect(contexts.some((value) => value.includes("cc=918975106895502"))).toBe(
      true,
    );
  });

  /*
    And the placeholder case, end to end: `OTHER` names no purchase, so however
    well the receipt was observed the day is review-only and lends nothing to a
    hard economy. Reading the CustomConversion object does not rescue it — a
    live GET of all six ids on the measured account returned
    `custom_event_type = OTHER` for every one.
  */
  it("gives an OTHER-event purchase ad no verified sample at all", () => {
    const rows = dates("2026-06-13", 30).map((d) =>
      day("other-event", d, {
        ...VERIFIED,
        optimizationGoal: "OFFSITE_CONVERSIONS",
        customEventType: "OTHER",
        customConversionId: "687098670133221",
        customConversionIdReadiness: "decision_authority",
      } as Partial<NativeAdCalibrationSourceRow>),
    );
    const batch = compute(rows);
    const observation = batch.observations[0]!;

    /* The cohort still reads purchase — that comes from the goal, and this
       change does not touch the shared cohort mapping. */
    expect(observation.cohort).toBe("purchase");
    expect(observation.configAuthority).toBe("none");
    expect(observation.configAuthoritySuffix.dayCount).toBe(0);
    expect(observation.verifiedSample).toBeNull();
    const cell = batch.cells.find((c) => c.key.cohort === "purchase")!;
    expect(cell.matureAdCount).toBe(0);
    expect(cell.configAuthorityCounts?.verifiedSuffixAds).toBe(0);
  });
});

describe("the batch hash can tell two verified selections apart", () => {
  /*
    CODEX'S ADVERSARIAL HASH CASE. Two source sets with the SAME rows — same
    ids, same dates, same spend, same conversions, same revenue — differing only
    in how well each day's config was observed. The economics are identical by
    construction, so before provenance entered the digest the two were
    indistinguishable: the observation entry hashed totals and row ids, and both
    matched. They nevertheless build DIFFERENT hard samples, and a hash that
    cannot separate them cannot authenticate the sample a decision rested on.
  */
  const VERIFIED = {
    objectiveTier: "provider_receipt_legacy_bracketed",
    objectiveReadiness: "decision_authority",
    optimizationGoalTier: "provider_receipt_legacy_bracketed",
    optimizationGoalReadiness: "decision_authority",
    customEventTypeTier: "provider_receipt_legacy_bracketed",
    customEventTypeReadiness: "decision_authority",
  } satisfies Partial<NativeAdCalibrationSourceRow>;
  const WEAK = {
    ...VERIFIED,
    optimizationGoalTier: "provider_receipt_legacy_interval_uncertain",
    optimizationGoalReadiness: "review_only",
  } satisfies Partial<NativeAdCalibrationSourceRow>;

  const window = Array.from({ length: 30 }, (_, i) =>
    new Date(Date.parse("2026-06-13T00:00:00Z") + i * 86_400_000)
      .toISOString()
      .slice(0, 10),
  );
  /** Identical rows; only the trailing VERIFIED run length differs. */
  const build = (verifiedTail: number) =>
    window.map((date, index) =>
      makeRow({
        adId: "hash-probe",
        date,
        sourceRowId: `hash-probe-${date}`,
        finalizedAt: null,
        ...(index >= window.length - verifiedTail ? VERIFIED : WEAK),
      }),
    );

  const tenVerified = compute(build(10));
  const twentyVerified = compute(build(20));

  it("produces identical economics, so nothing else could separate them", () => {
    expect(tenVerified.observations[0]!.totalSpend).toBe(
      twentyVerified.observations[0]!.totalSpend,
    );
    expect(tenVerified.observations[0]!.totalRevenue).toBe(
      twentyVerified.observations[0]!.totalRevenue,
    );
    expect(tenVerified.observations[0]!.sourceRowIds).toEqual(
      twentyVerified.observations[0]!.sourceRowIds,
    );
  });

  it("selects genuinely different hard samples", () => {
    expect(tenVerified.observations[0]!.configAuthoritySuffix.dayCount).toBe(
      10,
    );
    expect(twentyVerified.observations[0]!.configAuthoritySuffix.dayCount).toBe(
      20,
    );
    expect(
      tenVerified.observations[0]!.verifiedSample?.sourceRowIds,
    ).not.toEqual(twentyVerified.observations[0]!.verifiedSample?.sourceRowIds);
  });

  it("gives them DIFFERENT generation and input manifest hashes", () => {
    expect(tenVerified.generationContentHash).not.toBe(
      twentyVerified.generationContentHash,
    );
    expect(tenVerified.inputManifestHash).not.toBe(
      twentyVerified.inputManifestHash,
    );
    expect(tenVerified.cellSetHash).not.toBe(twentyVerified.cellSetHash);
  });

  it("separates them at the SOURCE signature too, so a duplicate day conflicts", () => {
    /*
      The same ad-day supplied twice with different provenance is a real
      conflict, not a duplicate to be deduped by sort order.
    */
    const conflicting = compute([
      makeRow({
        adId: "dup",
        date: "2026-07-11",
        sourceRowId: "dup-a",
        finalizedAt: null,
        ...VERIFIED,
      }),
      makeRow({
        adId: "dup",
        date: "2026-07-11",
        sourceRowId: "dup-b",
        finalizedAt: null,
        ...WEAK,
      }),
    ]);
    expect(conflicting.qualityCounts.duplicateConflictAdExclusionCount).toBe(1);
    expect(conflicting.observations).toHaveLength(0);
  });

  it("isolates the OBSERVATION entry as the thing that changed", () => {
    /*
      Holding everything else equal, because the rest of the batch is no longer
      equal: the hard economy now depends on provenance, so the cells and the
      spend-unit authority legitimately differ between these two runs. The claim
      under test is narrower and is the one Codex raised — that the observation
      ENTRY itself could not tell two verified selections apart.

      So: one batch, its observations swapped for the other's, everything else
      byte-identical. Under `.v6` the digest moves. Under `.v5` it does not,
      because `.v5` omits the authority block — which is the version boundary
      stated rather than assumed, and the reason `.v6` had to be minted at all.
      The 1,855 `.v5` rows on disk were written without any of this.
    */
    const digest = (
      observations: typeof tenVerified.observations,
      contractVersion: string,
    ) =>
      canonicalSha256(
        nativeAdCalibrationBatchGenerationContent({
          ...tenVerified,
          contractVersion,
          observations,
        } as never),
      );
    const current = NATIVE_AD_CALIBRATION_CONTRACT_VERSION;
    expect(digest(tenVerified.observations, current)).not.toBe(
      digest(twentyVerified.observations, current),
    );
    const v5 = "engine-v3-native-ad-calibration.v5";
    expect(digest(tenVerified.observations, v5)).toBe(
      digest(twentyVerified.observations, v5),
    );
  });
});

/*
  CONFIG RECEIPT LINEAGE IN THE SOURCE MANIFEST.

  A source row said how WELL each config field was observed (tier, readiness)
  and never by WHAT. Two cohorts resting on different provider receipts with
  the same tiers produced the same source content, so the same source manifest,
  input manifest and cell set hashes. `.v6` (unshipped, amended in place) binds
  a per-row digest of the ad-day's receipt manifest line; `.v5` must not move.
*/
describe("native ad calibration binds each ad-day's config receipts (.v6 only)", () => {
  const V5 = "engine-v3-native-ad-calibration.v5" as const;
  const V6 = NATIVE_AD_CALIBRATION_CONTRACT_VERSION;
  const digestOf = (label: string) =>
    canonicalSha256({ receiptManifestLineFixture: label });
  const signature = (
    row: NativeAdCalibrationSourceRow,
    version: typeof V5 | typeof V6,
  ) => nativeAdCalibrationSourceContentSignatureForVersion(row, version);

  it("keeps the .v5 source content signature byte-identical to the pre-lineage formula", () => {
    /*
      PINNED from this exact fixture BEFORE the digest existed, through the same
      function. If `.v5` ever starts seeing the digest, or any other key, this
      literal stops matching.
    */
    expect(signature(makeRow(), V5)).toBe(
      "6a443672634a6f88ebc1359955a8b3ef276d72cf545bb26423ff6553bd6afdab",
    );
    /* ...and a digest attached to the row is invisible to it. */
    expect(signature(makeRow({ configReceiptDigest: digestOf("a") }), V5)).toBe(
      signature(makeRow(), V5),
    );
  });

  it("moves the .v6 signature when ONLY the receipt identity changes", () => {
    const onA = makeRow({ configReceiptDigest: digestOf("a") });
    const onB = makeRow({ configReceiptDigest: digestOf("b") });
    expect(signature(onA, V6)).not.toBe(signature(onB, V6));
    expect(signature(onA, V5)).toBe(signature(onB, V5));
    /* An unstated receipt is an explicit null, not the same as any receipt. */
    expect(signature(makeRow(), V6)).not.toBe(signature(onA, V6));
    /* The key is bound even when null, so .v6 differs from .v5 on a bare row. */
    expect(signature(makeRow(), V6)).not.toBe(signature(makeRow(), V5));
    /* Something that is not a sha256 is not an identity: it reads as absent. */
    expect(
      signature(makeRow({ configReceiptDigest: "not-a-digest" }), V6),
    ).toBe(signature(makeRow(), V6));
  });

  it("moves the batch source manifest when only the receipts behind the same tiers differ", () => {
    const rows = (label: string) => [
      makeRow({ adId: "ad-1", configReceiptDigest: digestOf(`${label}-1`) }),
      makeRow({ adId: "ad-2", configReceiptDigest: digestOf(`${label}-2`) }),
    ];
    const first = compute(rows("a"));
    const second = compute(rows("b"));
    const again = compute(rows("a"));
    expect(first.sourceManifestHash).not.toBe(second.sourceManifestHash);
    expect(first.sourceManifestHash).toBe(again.sourceManifestHash);
    /* Nothing else about the economics moved: same observations, same totals. */
    expect(second.observations.map((row) => row.totalSpend)).toEqual(
      first.observations.map((row) => row.totalSpend),
    );
  });

  it("maps the digest through the reader, and gates every readiness on reference coherence", () => {
    expect(
      mapNativeAdCalibrationSourceRow({
        ...toDbSourceRow(makeRow()),
        config_receipt_digest: digestOf("mapped"),
      }).configReceiptDigest,
    ).toBe(digestOf("mapped"));
    expect(
      mapNativeAdCalibrationSourceRow(toDbSourceRow(makeRow()))
        .configReceiptDigest,
    ).toBeNull();

    for (const field of [
      "objective",
      "optimization_goal",
      "custom_event_type",
      "custom_conversion_id",
    ] as const) {
      expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL, field).toContain(
        `(CASE WHEN ${configFieldEvidenceRefCoherentSql(`calib_cfg_evidence.${field}_ref`, field)}
      THEN (calib_cfg_evidence.${field}_ref->>'readiness') ELSE 'none' END) AS ${field}_readiness`,
      );
    }
    /* Computed once per row behind a planner fence, then read by name. */
    expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL).toMatch(
      /OFFSET 0\s*\) calib_cfg_evidence/,
    );
    expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL).toContain(
      "'hex') AS config_receipt_digest",
    );
    /* Per row, never an aggregate text blob. */
    expect(READ_NATIVE_AD_CALIBRATION_SOURCE_SQL).not.toContain("string_agg(");
  });
});

describe.runIf(postgresAvailable)(
  "native ad calibration config receipt lineage (real PostgreSQL)",
  () => {
    it("carries a receipt digest per ad-day and moves it when only the observation changes", async () => {
      await withEphemeralPostgres(async (pool) => {
        await createEphemeralSchema(pool);
        const day = "2026-08-10";
        const observedAt = "2026-08-11T00:00:00.000Z";
        await pool.query(
          `INSERT INTO meta_campaign_daily (
             business_ref_id, provider_account_ref_id, provider_account_id, date,
             campaign_id, objective, optimization_goal, custom_event_type,
             truth_state, validation_status, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'lineage-campaign',
             'OUTCOME_SALES', 'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
          [
            BUSINESS_ID,
            PROVIDER_ACCOUNT_REF_ID,
            PROVIDER_ACCOUNT_ID,
            day,
            observedAt,
          ],
        );
        await pool.query(
          `INSERT INTO meta_adset_daily (
             business_ref_id, provider_account_ref_id, provider_account_id, date,
             adset_id, optimization_goal, custom_event_type,
             truth_state, validation_status, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4::date, 'lineage-adset',
             'PURCHASE', 'PURCHASE', 'finalized', 'passed', $5, $5)`,
          [
            BUSINESS_ID,
            PROVIDER_ACCOUNT_REF_ID,
            PROVIDER_ACCOUNT_ID,
            day,
            observedAt,
          ],
        );
        for (const adId of ["lineage-ad-a", "lineage-ad-b"]) {
          await pool.query(
            `INSERT INTO meta_ad_daily (
               business_ref_id, business_id, provider_account_ref_id, provider_account_id, date,
               campaign_id, adset_id, ad_id, account_timezone, account_currency,
               spend, impressions, clicks, link_clicks, conversions, revenue,
               payload_json, truth_state, validation_status, finalized_at,
               created_at, updated_at
             ) VALUES ($1::uuid, $1::text, $2::uuid, $3, $4::date,
               'lineage-campaign', 'lineage-adset', $5, 'UTC', 'USD',
               50, 1000, 30, 20, 1, 80,
               '{"actions":[{"action_type":"link_click","value":"20"}]}'::jsonb,
               'finalized', 'passed', $6, $6, $6)`,
            [
              BUSINESS_ID,
              PROVIDER_ACCOUNT_REF_ID,
              PROVIDER_ACCOUNT_ID,
              day,
              adId,
              observedAt,
            ],
          );
        }
        await seedConfigReceipts(pool, BUSINESS_ID, PROVIDER_ACCOUNT_ID);

        const readWorld = (receipt?: string) =>
          inRepeatableRead(pool, async (client, cutoff) => {
            const source = await client.query(
              READ_NATIVE_AD_CALIBRATION_SOURCE_SQL,
              [
                BUSINESS_ID,
                day,
                PROVIDER_ACCOUNT_REF_ID,
                PROVIDER_ACCOUNT_ID,
                cutoff,
              ],
            );
            const mapped = source.rows.map(mapNativeAdCalibrationSourceRow);
            return {
              raw: source.rows as Record<string, unknown>[],
              mapped,
              /* After every fixture clock, so the rows are cutoff-safe and
                 actually enter the source manifest being compared. */
              batch: computeForReceipt(
                mapped,
                receipt ?? "2026-08-12T00:00:00.000Z",
                null,
              ),
            };
          });

        const before = await readWorld();
        expect(before.raw).toHaveLength(2);
        for (const row of before.raw) {
          expect(row.config_receipt_digest).toMatch(/^[0-9a-f]{64}$/);
          /*
            Every reference the source read built was coherent, so every
            readiness is exactly the contract readiness of its tier: one
            unbracketed legacy receipt per field is review only, and the
            custom conversion the payload never carried is an observed absence.
          */
          expect(row.objective_tier).toBe(
            "provider_receipt_legacy_single_page",
          );
          expect(row.objective_readiness).toBe("review_only");
          expect(row.optimization_goal_readiness).toBe("review_only");
          expect(row.custom_event_type_readiness).toBe("review_only");
          expect(row.custom_conversion_id_readiness).toBe("none");
          expect(row.link_clicks).not.toBeNull();
        }
        /* One campaign, one ad set, one day: the same receipts, the same digest. */
        expect(before.raw[0]?.config_receipt_digest).toBe(
          before.raw[1]?.config_receipt_digest,
        );
        expect(before.mapped.map((row) => row.configReceiptDigest)).toEqual(
          before.raw.map((row) => row.config_receipt_digest),
        );

        // A warehouse row with a foreign TEXT business identity must never
        // borrow the valid rows' context, even when account/campaign/day match.
        await pool.query("UPDATE meta_ad_daily SET business_id='foreign-business' WHERE ad_id='lineage-ad-b'");
        const divergent = await readWorld();
        expect(divergent.raw.map((row) => row.ad_id)).toEqual(["lineage-ad-a"]);
        const repeated = await readWorld();
        expect(repeated.batch.sourceManifestHash).toBe(divergent.batch.sourceManifestHash);
        await pool.query("UPDATE meta_ad_daily SET business_id=$1 WHERE ad_id='lineage-ad-b'", [BUSINESS_ID]);

        /*
          THE ONLY MUTATION: every receipt gets a new observation id. Same
          snapshots, same clocks, same scope, same values — so the same tiers
          and readiness. Only the identity of the receipts moved.
        */
        await pool.query(
          `UPDATE meta_raw_snapshot_observations SET id = gen_random_uuid()`,
        );
        const after = await readWorld();
        const strip = (rows: Record<string, unknown>[]) =>
          rows.map(({ config_receipt_digest: _digest, ...rest }) => rest);
        expect(strip(after.raw)).toEqual(strip(before.raw));
        for (const [index, row] of after.raw.entries()) {
          expect(row.config_receipt_digest).not.toBe(
            before.raw[index]?.config_receipt_digest,
          );
        }
        /* `.v6` sees it in the source manifest; `.v5` cannot. */
        expect(after.batch.sourceManifestHash).not.toBe(
          before.batch.sourceManifestHash,
        );
        for (const [index, row] of after.mapped.entries()) {
          const prior = before.mapped[index]!;
          expect(
            nativeAdCalibrationSourceContentSignatureForVersion(
              row,
              "engine-v3-native-ad-calibration.v5",
            ),
          ).toBe(
            nativeAdCalibrationSourceContentSignatureForVersion(
              prior,
              "engine-v3-native-ad-calibration.v5",
            ),
          );
        }
      });
    }, 120_000);
  },
);

// Exercise the emitted generation SQL against PostgreSQL, using the existing
// isolated native-job harness; mocks alone cannot prove the candidate CTE.
describe.runIf(postgresAvailable)("native generation review continuity SQL", () => {
  it("selects an older complete account receipt only on opt-in, then returns atomically to a complete latest run", async () => {
    const { READ_NATIVE_DECISION_GENERATION_QUERY, NATIVE_AD_REVIEW_ONLY_PRIOR_ENGINE_VERSION } =
      await import("@/lib/meta/decisions-workspace-read-model");
    await withEphemeralPostgres(async (pool) => {
      await createEphemeralSchema(pool);
      await pool.query("ALTER TABLE engine_v3_job_runs ADD COLUMN started_at timestamptz");
      // The generation reader's strict reuse branch references the already
      // deployed native lineage schema even when this fixture has no reuse.
      await pool.query(`
        ALTER TABLE engine_v3_job_runs ADD COLUMN dependency_run_id UUID;
        CREATE TABLE engine_v3_ad_decision_evaluations (
          id UUID PRIMARY KEY, job_run_id UUID, contract_version TEXT
        );
        CREATE TABLE engine_v3_ad_decision_snapshots_daily (
          business_ref_id UUID, business_id TEXT, as_of_date DATE,
          engine_version TEXT, evaluation_id UUID, job_run_id UUID
        );
      `);
      const receipt = { provider_account_id: PROVIDER_ACCOUNT_ID, provider_account_ref_id: PROVIDER_ACCOUNT_REF_ID,
        expected_ad_count: 1, hydrated_ad_count: 1, expected_manifest_hash: "a".repeat(64),
        hydrated_manifest_hash: "a".repeat(64), authoritative_for_prune: true };
      const oldId = "00000000-0000-4000-8000-000000000781";
      const newId = "00000000-0000-4000-8000-000000000782";
      const metadata = (entries: unknown[]) => JSON.stringify({ metadata: { hydration_receipts: entries } });
      for (const [id, day, receipts] of [[oldId, "2026-09-25", [receipt]], [newId, "2026-09-26", []]] as const) {
        await pool.query(`INSERT INTO engine_v3_job_runs(id, job_name, business_id, business_ref_id,
          as_of_date, engine_version, status, started_at, finished_at, error_json)
          VALUES ($1, 'reader-test', $2::text, $2::uuid, $3::date, $4, 'success', $3::date, $3::date + interval '1 hour', $5)`,
          [id, BUSINESS_ID, day, NATIVE_AD_ENGINE_VERSION, metadata([...receipts])]);
      }
      const read = async (allow: boolean) => (await pool.query(READ_NATIVE_DECISION_GENERATION_QUERY,
        [BUSINESS_ID, PROVIDER_ACCOUNT_ID, "reader-test", "2026-09-26", NATIVE_AD_ENGINE_VERSION,
          "2026-09-26", 7, allow, NATIVE_AD_REVIEW_ONLY_PRIOR_ENGINE_VERSION])).rows;
      expect((await read(false)).map((row) => row.selection)).toEqual(["latest"]);
      expect((await read(true)).map((row) => [row.selection, row.job_run_id])).toEqual([["last_success", oldId], ["latest", newId]]);
      await pool.query("UPDATE engine_v3_job_runs SET error_json=$1 WHERE id=$2", [metadata([receipt]), newId]);
      expect((await read(true)).map((row) => [row.selection, row.job_run_id])).toEqual([["latest", newId]]);
      await pool.query("UPDATE engine_v3_job_runs SET error_json=$1 WHERE id=$2", [metadata([{ ...receipt, provider_account_id: "act_other" }]), newId]);
      expect((await read(true)).filter((row) => row.selection === "last_success")).toHaveLength(1);
      await pool.query("UPDATE engine_v3_job_runs SET error_json=$1 WHERE id=$2", [metadata([{ ...receipt, authoritative_for_prune: false }]), oldId]);
      expect((await read(true)).filter((row) => row.selection === "last_success")).toHaveLength(0);
    });
  }, 120_000);
});
