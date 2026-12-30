import type { MetaManualCutAdvisory, MetaManualCutRefusal } from "./manual-cut-advisory";
import type { MetaDecisionCalibrationEvidence, MetaDecisionConfidenceBasis, MetaDecisionEvidenceRequirement } from "./decision-evidence-presentation";

export const META_DECISIONS_WORKSPACE_CONTRACT_VERSION =
  "meta-decisions-workspace.read.v5" as const;

export const META_DECISIONS_CLASSIFICATION_OVERLAY_VERSION =
  "meta-decisions-classification-overlay.v8" as const;

export type MetaDecisionsClassificationOverlayVersion =
  | typeof META_DECISIONS_CLASSIFICATION_OVERLAY_VERSION
  | "meta-decisions-classification-overlay.v7"
  | "meta-decisions-classification-overlay.v6"
  | "meta-decisions-classification-overlay.v5";

export const META_DECISIONS_SECTION_SELECTION_VERSION =
  "meta-decisions-section-selection.v1" as const;

export const META_DECISIONS_WORKSPACE_SECTION_LIMIT = 5;
export const META_DECISIONS_AD_CANDIDATE_LIMIT = 60;
export const META_DECISIONS_AD_CANDIDATE_MAX_LIMIT = 300;
export const META_DECISIONS_AD_CANDIDATE_LANE_RESERVE = 10;
export const META_DECISIONS_AD_CANDIDATE_SELECTION_VERSION =
  "meta-decisions-ad-candidate-selection.v3" as const;

/** Maximum age of a retained successful native generation at serve time. */
export const NATIVE_DECISION_LAST_SUCCESS_MAX_AGE_DAYS = 7;

export const META_DECISION_QUEUE_SECTION_KEYS = [
  "integrity_fires",
  "money_moves",
  "creative_rotation",
] as const;

export type MetaDecisionQueueSectionKey =
  (typeof META_DECISION_QUEUE_SECTION_KEYS)[number];

export type MetaDecisionRiskTier = "low" | "medium" | "high";
export type MetaDecisionConfirmationCeremony =
  "standard" | "elevated" | "highest";

export type MetaDecisionBuyerAction =
  | "scale"
  | "cut"
  | "refresh"
  | "protect"
  | "test_more"
  | "watch_launch"
  | "fix_delivery"
  | "fix_policy"
  | "diagnose_data";

export type MetaDecisionServedBuyerAction = Exclude<
  MetaDecisionBuyerAction,
  "diagnose_data"
>;

export type MetaDecisionAuthorityBlocker =
  | "profile_hard_action_ineligible"
  | "source_freshness"
  | "campaign_context"
  | "native_metrics_unavailable"
  | "native_profile_unavailable"
  | "recent_recovery_unverifiable"
  /**
   * The configuration the action would act on was not well enough observed.
   *
   * Mirrors `DECISION_AUTHORITY_BLOCKERS` in the engine; the two unions describe
   * the same persisted column and a value present in one and missing from the
   * other is a served surface that cannot name a blocker the engine writes.
   */
  | "config_source_authority";

export type MetaDecisionState =
  "act" | "monitor" | "blocked" | "not_applicable";

export interface MetaDecisionResolution {
  code: string;
  category:
    | "data"
    | "tracking"
    | "commercial_truth"
    | "campaign_context"
    | "delivery"
    | "policy"
    | "funnel"
    | "system";
  owner: "system" | "operator" | "integration";
  label: string;
  nextStep: string;
}

export type MetaDecisionExecutionAction =
  "promote_to_main" | "scale_budget" | "controlled_scale";

export type MetaDecisionLifecycleRole =
  | "test"
  | "main"
  | "mixed"
  | "role_unresolved"
  /** @deprecated Historical snapshots only; new runtime output uses role_unresolved. */
  | "label_needed";

export type MetaDecisionCreativeAssessment =
  | "proven_winner"
  | "above_target_not_scale_ready"
  | "fatigued_former_winner"
  | "below_target"
  | "learning"
  | "stable"
  | "refresh_candidate"
  | "funnel_bottleneck"
  | "decision_blocked"
  | "evidence_incomplete"
  | "out_of_scope"
  | "cant_assess";

export interface MetaDecisionProvenance {
  source: string;
  field: string;
  recordId: string | null;
  asOf: string | null;
  version: string | null;
}

export interface MetaDecisionBlocker {
  code: string;
  label: string;
  category:
    "data" | "delivery" | "policy" | "campaign_context" | "assessment" | "risk";
  provenance: MetaDecisionProvenance;
}

/**
 * A statement about THIS pipeline, never a finding about the ad.
 *
 * An advisory is served in the same shape as a blocker and is meant to be read
 * like one: it names something the operator should know before acting. The one
 * thing it must not do is VETO an action the engine already authorized — and
 * that is exactly why it does not live in `classification.blockers`. Every
 * action gate in this codebase asks `blockers.length > 0`
 * (`authorizeMetaNativeAdPause`, `buildMetaLaunchpadHandoffAuthorization`), so
 * a code parked in an array with that name acquires a veto from the field name
 * alone, whatever comment sits beside it. Moving it out is the only form of
 * the demotion that cannot silently regress.
 *
 * `reason` is the producer-side statement of WHY the advisory exists. For
 * `risk_tier_unclassified` it is the same `risk_tier_producer_not_persisted`
 * that the envelope's `riskTierProvenance` already carries.
 */
export interface MetaDecisionAdvisory {
  code: string;
  label: string;
  category: MetaDecisionBlocker["category"];
  reason: string | null;
  provenance: MetaDecisionProvenance;
}

export interface MetaDecisionLifecycleRoleOverlay {
  value: MetaDecisionLifecycleRole;
  confidence: "high" | "medium" | "low" | "unknown" | "conflict";
  trustedForAction: boolean;
  blockerCode: string | null;
  provenance: MetaDecisionProvenance;
}

export interface MetaDecisionAssessmentOverlay {
  value: MetaDecisionCreativeAssessment;
  blockerCode: string | null;
  provenance: MetaDecisionProvenance;
}

export interface MetaDecisionParentRef {
  id: string;
  name: string | null;
}

export interface MetaDecisionParentChain {
  account: MetaDecisionParentRef;
  campaign: MetaDecisionParentRef | null;
  adset: MetaDecisionParentRef | null;
  ad: MetaDecisionParentRef | null;
  creative: MetaDecisionParentRef | null;
  provenance: MetaDecisionProvenance;
}

export interface MetaDecisionMediaEnvelope {
  state: "available" | "missing" | "unavailable";
  missingMedia: boolean | null;
  thumbnail: {
    state: "available" | "missing" | "unavailable";
    url: string | null;
  };
  provenance: MetaDecisionProvenance;
}

/** Current warehouse taxonomy from Meta creative fields; display only. */
export interface MetaDecisionSourceCreativeType {
  value: string;
  source: "meta_creative_dimensions" | "meta_creative_media";
  sourceUpdatedAt: string | null;
}

export type MetaDecisionDeliveryScopeState =
  | "active"
  | "inactive"
  | "unknown";

export interface MetaDecisionDeliveryScope {
  state: MetaDecisionDeliveryScopeState;
  campaignStatus: string | null;
  adsetStatus: string | null;
  adStatus: string | null;
  reason:
    | "active_hierarchy"
    | "hierarchy_not_active"
    | "hierarchy_status_unknown";
  provenance: MetaDecisionProvenance;
}

/**
 * Provider-write authority requires explicit current delivery truth at every
 * native hierarchy level. Effective states such as WITH_ISSUES are visible
 * context, but they are not equivalent to ACTIVE.
 */
export function isExactActiveMetaDecisionDeliveryScope(
  scope: MetaDecisionDeliveryScope | null | undefined,
): boolean {
  const isActive = (status: string | null | undefined) =>
    status?.trim().toUpperCase() === "ACTIVE";
  return Boolean(
    scope?.state === "active" &&
      isActive(scope.campaignStatus) &&
      isActive(scope.adsetStatus) &&
      isActive(scope.adStatus),
  );
}

export interface MetaDecisionExposure {
  kind: "exposure_proxy";
  amount: number;
  currency: string;
  attribution: "meta_attributed";
  grain: "ad" | "creative";
  provenance: MetaDecisionProvenance;
}

export interface MetaDecisionHistoryEvent {
  id: string;
  eventType:
    | "decision_changed"
    | "operator_action"
    | "data_disabled"
    | "manual_override";
  eventDate: string;
  previousLabel: string | null;
  currentLabel: string | null;
  operatorActionType: string | null;
  notes: string | null;
  actor: null;
  actorAttributionStatus: "unavailable";
}

export interface MetaDecisionOutcome {
  id: string;
  outcomeWindowDays: 3 | 7 | 14;
  evaluationDate: string;
  realizedOutcome: "positive" | "negative" | "neutral" | "unknown";
  severity: "critical" | "high" | "medium" | "low";
  classifierVersion: string;
}

export interface MetaDecisionHistoryEnvelope {
  events: {
    status: "available" | "unavailable";
    reason: string | null;
    preCapCount: number;
    items: MetaDecisionHistoryEvent[];
  };
  outcomes: {
    status: "available" | "unavailable";
    reason: string | null;
    items: MetaDecisionOutcome[];
  };
  responses: {
    status: "available" | "unavailable";
    reason: string | null;
    items?: Array<{
      id: string;
      observationStatus:
        "observed_response" | "observed_no_response" | "unknown_incomplete";
      responseType: string;
      detectedAt: string | null;
      responseCutoff: string;
    }>;
  };
  providerWrites: {
    status: "available" | "unavailable";
    reason: string | null;
  };
}

export interface MetaDecisionSourceAuthority {
  status:
    | "native_exact"
    | "legacy_review_only"
    | "demo_synthetic_review_only";
  actionEligible: boolean;
  reviewOnlyReason: string | null;
  snapshotId: string;
  evaluationId: string | null;
  inputHash: string | null;
  decisionHash: string | null;
  providerAccountRefId: string | null;
  engineVersion: string;
  realAdId: string | null;
  authorizedAction: "scale" | "cut" | "refresh" | null;
  jobRunId: string | null;
  /**
   * Additive deterministic execution posture. Older payloads omit it and must
   * therefore remain review-only; absence is never interpreted as ready.
   */
  executionReadiness?:
    | "decision_not_authorized"
    | "stale_decision"
    | "engine_version_drift"
    | "kill_switched"
    | "governance_unavailable"
    | "source_pipeline_unready"
    | "live_preflight_required";
  /** Server-evaluated exact-decision clock. The recommendation-lane clock is
   * a different fact and may not substitute for this one. */
  decisionFreshness?: {
    status: "fresh" | "stale" | "future" | "unavailable";
    computedAt: string | null;
    ageHours: number | null;
    maxAgeHours: number;
  };
}

/**
 * One config field's receipt, as the native engine recorded it in the hashed
 * evaluation input (ConfigFieldEvidenceRef, lib/meta/config-field-evidence-ref.ts).
 * READ-ONLY evidence: it explains a decision and grants nothing.
 */
export interface MetaDecisionConfigEvidenceRef {
  refContractVersion: string;
  field: string;
  sourceContractVersion: string;
  normalizationVersion: number | null;
  tier: string;
  readiness: string;
  sourceClass: string;
  pitClass: string | null;
  sourceSnapshotId: string | null;
  observationId: string | null;
  observedAt: string | null;
  fieldScopeHash: string | null;
  corroboratingSnapshotId: string | null;
  corroboratingObservationId: string | null;
  corroboratingObservedAt: string | null;
}

/**
 * WHICH RECEIPTS a native ad decision's configuration rests on (ADR D098 plus
 * receipt lineage), served read-only for the evidence window. The surface
 * prints it; it never computes an action from it. Null for rows written before
 * the evaluation input carried receipt lineage — never inferred.
 */
export interface MetaDecisionConfigEvidence {
  /** The evaluation contract the evidence was hashed under. */
  evaluationContractVersion: string;
  /** D098's verdict: a receipt named the current config AND every economic day had authority. */
  verified: boolean | null;
  /** Whether the evaluation day's values were named by admissible receipts. */
  currentObserved?: boolean | null;
  /** False when the engine had no receipt lineage to record (explicit, never inferred). */
  lineageSupplied: boolean;
  /** The provider-local day the current receipts describe. */
  currentConfigDay: string | null;
  /** The current day's coherent receipts, one per field that has one. */
  refs: MetaDecisionConfigEvidenceRef[];
  /** Fields whose reference was refused, as "field:reason". A refused field grants nothing. */
  refusedFields: string[];
  /** The economic window's receipts, as a compact manifest. */
  economicWindow: {
    manifestVersion: string;
    refContractVersion: string;
    manifestHash: string;
    economicDayCount: number;
    nullObservationIdCount: number;
    incoherentDayCount: number;
  } | null;
  /** Recorded sample only. No current configuration is backfilled into history. */
  historyCoverage?: {
    economicDayCount: number | null;
    unverifiedEconomicDayCount: number | null;
    unverifiedSpend: number | null;
    unverifiedDates: string[] | null;
  };
  /** The metric parsing rules the inputs were read under, joined for display. */
  metricContract: string | null;
}

export interface MetaCanonicalDecision {
  /** Optional display-only evidence; absent on older serialized snapshots. */
  evidenceRequirements?: MetaDecisionEvidenceRequirement[];
  calibrationEvidence?: MetaDecisionCalibrationEvidence | null;
  decisionId: string;
  episodeId: string;
  episodeStartedAt: string;
  providerAccountId: string;
  identityGrain: "ad" | "creative";
  sourceSnapshotId: string;
  sourceAuthority?: MetaDecisionSourceAuthority;
  /** @see MetaDecisionConfigEvidence. Native ad rows only; absent elsewhere. */
  configEvidence?: MetaDecisionConfigEvidence | null;
  /** Hash-bound, medium-confidence manual recommendation. Never write authority. */
  manualCutAdvisory?: MetaManualCutAdvisory | null;
  manualCutRefusal?: MetaManualCutRefusal | null;
  /** The admitted native Ad economic period, read from its hashed evaluation.
   * Older creative and Ad snapshots omit it; absence is never a full 28 days. */
  decisionWindow?: MetaDecisionAdmittedWindow | null;
  sourceDecision: {
    label: string;
    /** Persisted mathematical/semantic verdict before the first authority gate.
     * Null means the historical snapshot predates this provenance contract. */
    preAuthorityLabel: string | null;
    /** First effective authority gate only. This is evidence and never grants
     * execution authority. */
    authorityBlocker: MetaDecisionAuthorityBlocker | null;
    rawLabel: string | null;
    reason: string;
    confidence: number;
    confidenceBand: "high" | "medium" | "low";
    confidenceBasis?: MetaDecisionConfidenceBasis;
    truthSource: string;
    engineVersion: string;
    snapshotAsOf: string;
    computedAt: string;
    badges: string[];
    provenance: MetaDecisionProvenance;
  };
  parentChain: MetaDecisionParentChain;
  identityResolution?: {
    basis:
      | "native_ad_exact"
      | "single_ad_creative_equivalent"
      | "creative_ambiguous"
      | "unresolved";
    candidateAdCount: number;
    metricsEquivalent: boolean;
    adActionEligible: boolean;
  };
  media: MetaDecisionMediaEnvelope;
  /** Current provider delivery truth. Provider-write authority requires the
   * campaign, ad set, and ad to each be exactly ACTIVE. WITH_ISSUES,
   * closed, or unknown assets remain visible as advisory-only context. */
  deliveryScope?: MetaDecisionDeliveryScope;
  classification: {
    overlayVersion: MetaDecisionsClassificationOverlayVersion;
    queueSection: MetaDecisionQueueSectionKey;
    lifecycleRole: MetaDecisionLifecycleRoleOverlay;
    assessment: MetaDecisionAssessmentOverlay;
    decisionState: MetaDecisionState;
    heldAction: "scale" | "cut" | "refresh" | null;
    legacyBuyerAction: MetaDecisionBuyerAction;
    buyerAction: MetaDecisionServedBuyerAction | null;
    buyerLabel: string;
    executionAction: MetaDecisionExecutionAction | null;
    resolution: MetaDecisionResolution | null;
    /**
     * Gates. Every entry here withholds provider authority, and callers are
     * entitled to read `blockers.length > 0` as "do not offer an action".
     */
    blockers: MetaDecisionBlocker[];
    /**
     * Statements that inform without gating. Optional because a payload
     * serialized before this field existed carries none, and an absent
     * envelope must read as "nothing was served", never as a measured empty
     * list. Readers default it to `[]`.
     */
    advisories?: MetaDecisionAdvisory[];
    provenance: MetaDecisionProvenance;
  };
  riskTier: MetaDecisionRiskTier | null;
  confirmationCeremony: MetaDecisionConfirmationCeremony;
  riskTierProvenance: {
    status: "proposed";
    reason: "risk_tier_producer_not_persisted";
  };
  promotionBasis: {
    status: "proposed";
    value: null;
    reason: "promotion_basis_not_persisted";
  };
  metrics: {
    spend: number | null;
    purchases: number | null;
    roas: number | null;
    recent7dRoas: number | null;
    recent7dSpend?: number | null;
    recent7dPurchases?: number | null;
    /**
     * 28-day CTR and frequency read back from the lifecycle row the engine
     * decided from. Optional because payloads serialized before the lineage
     * join must stay renderable; absent means unknown, never zero.
     */
    ctr?: number | null;
    frequency?: number | null;
    effectiveTargetRoas: number | null;
    ratioToTarget: number | null;
    currency: string | null;
    attribution: "meta_attributed";
    provenance: MetaDecisionProvenance;
  };
  /** `image` | `video` | `catalog` from the decided-from lifecycle row. */
  creativeFormat?: string | null;
  /** Current, account-scoped creative type. May postdate the decision snapshot. */
  sourceCreativeType?: MetaDecisionSourceCreativeType | null;
  /** `none` | `watch` | `fatigued` | `unknown` from the same row. */
  fatigueStatus?: string | null;
  exposure: MetaDecisionExposure | null;
  exposureUnavailableReason:
    "spend_unavailable" | "currency_unavailable" | null;
  history: MetaDecisionHistoryEnvelope;
}

/** Display-only projection of the period actually summed for a native Ad. */
export const META_DECISION_ADMITTED_WINDOW_PRESENTATION_VERSION =
  "meta-decision-admitted-window.presentation.v1" as const;

export interface MetaDecisionAdmittedWindow {
  contractVersion: typeof META_DECISION_ADMITTED_WINDOW_PRESENTATION_VERSION;
  startDate: string;
  endDate: string;
  calendarDaySpan: number;
  observedDayCount: number;
  economicDayCount: number;
  bridgedUnresolvedDayCount: number;
  /**
   * The recent band the engine summed for `metrics.recent7dRoas`: the last
   * seven lookback days clipped to this admitted run (`DecisionEvidenceWindow`
   * in lib/creative-decision-engine/types.ts). Present only when both days were
   * recorded and fall inside the window; absent means the band is not known,
   * and a recent figure must then not be shown under any period label.
   */
  recentStartDate?: string;
  recentEndDate?: string;
}

export interface MetaDecisionSuppressionReason {
  code: string;
  count: number;
}

export interface MetaDecisionSuppressionReceipt {
  receiptId: string;
  selectionVersion: typeof META_DECISIONS_SECTION_SELECTION_VERSION;
  topN: number;
  preCapCount: number;
  selectedCount: number;
  suppressedCount: number;
  reasons: MetaDecisionSuppressionReason[];
}

export interface MetaDecisionExposureDigest {
  basis: "pre_cap";
  byCurrency: Array<{
    currency: string;
    amount: number;
    decisionCount: number;
  }>;
  unavailableCount: number;
  crossCurrencyTotal: null;
}

export interface MetaDecisionQueueSection {
  key: MetaDecisionQueueSectionKey;
  label: string;
  topN: number;
  preCapCount: number;
  selectedCount: number;
  rankablePreCapCount: number;
  unrankablePreCapCount: number;
  items: MetaCanonicalDecision[];
  exposureDigest: MetaDecisionExposureDigest;
  suppressionReceipt: MetaDecisionSuppressionReceipt;
}

export interface MetaDecisionCapabilityState {
  status: "available" | "unavailable" | "proposed";
  reason: string | null;
}

/**
 * The one code that means "the latest native run did not succeed and the last
 * good generation is being served instead".
 *
 * It lives here rather than beside the reader that raises it because both the
 * reader (`lib/meta/decisions-workspace-read-model.ts`, re-exported there as
 * `NATIVE_DECISION_LAST_SUCCESS_FALLBACK_REASON`) and this served contract have
 * to name the same literal, and two declarations of one token are two tokens
 * waiting to drift. INVARIANTS forbids the UI inferring staleness from prose,
 * so this is a value to switch on, never a sentence to parse.
 */
export type MetaDecisionSourceDegradedReason =
  | "native_latest_job_failed_serving_last_successful_generation"
  | "native_engine_update_reconfirmation_pending"
  | "native_latest_account_manifest_incomplete_serving_last_successful_generation"
  | "native_publication_unavailable"
  | "native_publication_unverified"
  | "native_publication_changed";

export function isMetaDecisionPublicationRefusal(reason: string | null | undefined): boolean {
  return reason === "native_publication_unavailable" ||
    reason === "native_publication_unverified" || reason === "native_publication_changed";
}

/**
 * The literal is written twice -- once as the type above, once as the value
 * here -- because `served-field-probe.ts` resolves a served leaf's domain by
 * reading this file's type declarations, and it cannot follow a
 * `typeof SOME_CONST` back to a value it has no rule for. The two cannot drift:
 * the annotation makes a mismatch a compile error rather than a silent one.
 */
export const META_DECISION_SOURCE_DEGRADED_REASON: MetaDecisionSourceDegradedReason =
  "native_latest_job_failed_serving_last_successful_generation";

/**
 * BOTH HALVES OF A DEGRADED WINDOW, IN ONE BLOCK.
 *
 * A consumer must be able to say "showing 2026-09-04's decisions; the
 * 2026-09-06 run failed" without inferring either half. Before this block the
 * envelope stated only `source.fallbackReason`: the served generation's own
 * identity was reachable (`source.generation`, `source.snapshotAsOf`) but the
 * run that FAILED -- the newest fact in the window, and the one an operator
 * acts on -- reached no consumer at all.
 *
 * The two identities are carried TOGETHER, in one optional block, so a reader
 * cannot pair a served generation with a failed run it never sat behind. The
 * served half is repeated here rather than referenced across fields for the
 * same reason; `source.generation.jobRunId` and `source.snapshotAsOf` carry the
 * same two values for a degraded envelope, and the read model pins that they
 * agree.
 *
 * ADDITIVE AND OPTIONAL. Payloads serialized before this block existed stay
 * readable under the same `contractVersion`: absent means "not degraded",
 * which is what every previously stored payload meant.
 */
export interface MetaDecisionSourceDegradation {
  reason: MetaDecisionSourceDegradedReason;
  /** The retained generation these rows actually come from. */
  servedGeneration: {
    jobRunId: string;
    asOfDate: string;
  };
  /** The newest terminal run. A publication refusal can concern the served run itself. */
  latestTerminalRun: {
    jobRunId: string;
    status: string;
    asOfDate: string;
  };
}

export type MetaDecisionsReadModelUnavailableCode =
  | "provider_account_required"
  | "provider_account_scope_unverified"
  | "snapshot_unavailable"
  | "source_read_failed";

export interface MetaDecisionsWorkspaceReadModel {
  contractVersion: typeof META_DECISIONS_WORKSPACE_CONTRACT_VERSION | "meta-decisions-workspace.read.v4";
  status: "available" | "unavailable";
  generatedAt: string;
  scope: {
    businessId: string;
    providerAccountId: string | null;
    decisionMode: "current";
    metricsRangeAffectsDecisionSnapshot: false;
  };
  unavailable: {
    code: MetaDecisionsReadModelUnavailableCode;
    message: string;
  } | null;
  source: {
    status: "available" | "unavailable";
    authority: "native_ad" | "legacy_creative" | "unavailable";
    table:
      | "engine_v3_ad_decision_snapshots_daily"
      | "engine_v3_decision_snapshots_daily";
    snapshotAsOf: string | null;
    computedAt: string | null;
    engineVersion: string | null;
    fallbackReason: string | null;
    generation: {
      jobRunId: string;
      providerAccountRefId: string;
      manifestHash: string;
      expectedAdCount: number;
    } | null;
    /**
     * Present only while the last good generation is being served in place of
     * a failed latest run. @see MetaDecisionSourceDegradation
     */
    degraded?: MetaDecisionSourceDegradation;
  };
  queue: {
    deduplicationGrain: "ad" | "creative";
    sourcePreCapCount: number;
    queuedPreCapCount: number;
    sections: Record<MetaDecisionQueueSectionKey, MetaDecisionQueueSection>;
    /**
     * Exact provider-ad identities are selected independently from the compact
     * operator queue. A section top-N must never make a valid Ad disappear.
     * Optional preserves compatibility with previously serialized v1 payloads.
     */
    adCandidates?: {
      // Old, already-served envelopes remain readable across a release.
      selectionVersion:
        | typeof META_DECISIONS_AD_CANDIDATE_SELECTION_VERSION
        | "meta-decisions-ad-candidate-selection.v2";
      limit: number;
      /** Page position within the same source-bound ordered population. */
      offset?: number;
      selectionKey?: string;
      preCapCount: number;
      eligiblePreCapCount: number;
      selectedCount: number;
      stateCounts: Record<
        Exclude<MetaDecisionState, "not_applicable">,
        { preCapCount: number; selectedCount: number }
      >;
      omittedAmbiguousIdentity: number;
      omittedWithoutVerifiedAdId: number;
      omittedNotApplicable: number;
      items: MetaCanonicalDecision[];
    };
    /** Advisory-only rows withheld from the live decision queues because at
     * least one current campaign/ad-set/ad status is closed or unknown. */
    inactiveAssets?: {
      preCapCount: number;
      inactiveCount: number;
      unknownCount: number;
      items: MetaCanonicalDecision[];
    };
    omittedFromQueue: {
      count: number;
      reasons: MetaDecisionSuppressionReason[];
    };
  };
  capabilities: {
    providerAccountScope: MetaDecisionCapabilityState;
    stableDecisionIdentity: MetaDecisionCapabilityState;
    stableEpisodeIdentity: MetaDecisionCapabilityState;
    classificationOverlay: MetaDecisionCapabilityState;
    riskTierProducer: MetaDecisionCapabilityState;
    promotionBasisProducer: MetaDecisionCapabilityState;
    responseAttribution: MetaDecisionCapabilityState;
    providerWriteLinkage: MetaDecisionCapabilityState;
  };
}
