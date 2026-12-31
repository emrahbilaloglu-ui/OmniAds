import { getDb, runDbTransaction } from "@/lib/db";
import { SUPPORTED_OBJECTIVES } from "../config";
import {
  computeFatigue,
  type FatigueStatus,
  type HistoricalWindow,
} from "../fatigue";
import { computeFunnelDiagnosis } from "../funnel";
import { resolveAccountDecisionProfile } from "../account-decision-profile";
import { AccountScopedDataSource, WarehouseDataSource } from "../data-source";
import { LIFECYCLE_MATERIALIZATION_VERSION } from "../lifecycle-materialization";
import { resolveEngineV3Flags, type EngineV3Flags } from "../feature-flags";
import {
  ENGINE_VERSION,
  type AccountDecisionProfile,
  type CampaignObjective,
  type CreativeFormat,
  type CreativeInput,
  type FunnelStage,
  type MetaRanking,
} from "../types";
import {
  hashAdvisoryLock,
  JOB_NAME as CALIBRATION_JOB_NAME,
} from "./calibration-job";
import { getBusinessGuardFailure } from "./business-guard";
import { LEGACY_JOB_RUN_OWNER_ADMISSION_SQL, LegacyJobOwnerAdmissionRefused } from "./legacy-job-owner-admission";
import { ENGINE_V3_JOB_TRANSACTION_TIMEOUT_MS } from "./job-runtime";
import {
  buildMetaCreativeDayMetricEvidenceLateralSql,
  type MetaCreativeDayMetricStage,
} from "@/lib/meta/creative-day-metric-evidence";
import { buildMetaCompleteWindowSql } from "@/lib/meta/funnel-stage-parse";
import { creativeDayCompleteWindowSql, creativeDayConfigDecisionAdmissionSql, requireCreativeDayEvaluationCutoffAt } from "@/lib/meta/creative-day-decision-admission";
import { creativeMemberEffectiveStatusLateralSql } from "@/lib/meta/creative-member-effective-status";
import {
  buildMetaCreativePurchaseLateralSql,
  buildMetaCreativePurchaseWindowSql,
} from "@/lib/meta/creative-day-purchase-evidence";

export const JOB_NAME = "engine_v3_lifecycle_job";
export { LIFECYCLE_MATERIALIZATION_VERSION } from "../lifecycle-materialization";
export type LifecycleMaterializationStatus =
  "materialized" | "held_no_admissible_rows";

type JobStatus = "success" | "failed" | "skipped";
type TrajectoryStatus = "rising" | "flat" | "falling" | "volatile" | "unknown";
type LifecyclePosition =
  | "rising"
  | "plateau"
  | "closing"
  | "past_peak_natural"
  | "past_peak_unclear"
  | "volatile"
  | "insufficient_history";

const CAMPAIGN_OBJECTIVES = new Set<CampaignObjective>([
  "OUTCOME_SALES",
  "OUTCOME_ENGAGEMENT",
  "OUTCOME_TRAFFIC",
  "OUTCOME_LEADS",
  "OUTCOME_AWARENESS",
  "OUTCOME_APP_PROMOTION",
]);

const META_RANKINGS = new Set<MetaRanking>([
  "above_average",
  "average",
  "below_average",
  "unknown",
]);

const CREATIVE_FORMATS = new Set<CreativeFormat>([
  "image",
  "video",
  "carousel",
  "catalog",
  "other",
]);

export interface LifecycleJobInput {
  businessId: string;
  asOf: string;
  evaluationCutoffAt: string;
}

export interface LifecycleJobResult {
  jobRunId: string;
  dependencyRunId: string | null;
  status: JobStatus;
  rowsWritten: number;
  durationMs: number;
  /** A successful empty computation is a held creative overlay, not zero fatigue. */
  materializationStatus?: LifecycleMaterializationStatus;
  reason?: "engine_v3_disabled" | "business_not_found" | "invalid_business_id" | "no_admissible_creative_lifecycle_rows";
  errorMessage?: string;
}

type AdvisoryLockRow = Record<string, unknown> & {
  acquired: unknown;
};

type JobRunIdRow = Record<string, unknown> & {
  id: unknown;
};

type UpsertedLifecycleRow = Record<string, unknown> & {
  creative_id: unknown;
};

type LifecycleComputationRow = Record<string, unknown> & {
  business_ref_id: unknown;
  business_id: unknown;
  provider_account_ref_id: unknown;
  provider_account_id: unknown;
  campaign_id: unknown;
  adset_id: unknown;
  ad_id: unknown;
  creative_id: unknown;
  effective_object_story_id: unknown;
  post_id: unknown;
  creative_identity_hash: unknown;
  spend_28d: unknown;
  purchases_28d: unknown;
  purchase_value_28d: unknown;
  impressions_28d: unknown;
  link_clicks_28d: unknown;
  roas_28d: unknown;
  cpa_28d: unknown;
  ctr_28d: unknown;
  frequency_28d: unknown;
  spend_7d: unknown;
  purchases_7d: unknown;
  roas_7d: unknown;
  impressions_7d: unknown;
  first_seen_date: unknown;
  last_active_date: unknown;
  active_days_30d: unknown;
  age_days: unknown;
  peak_roas_30d: unknown;
  peak_roas_date: unknown;
  days_since_peak: unknown;
  peak_confidence: unknown;
  peak_spend_30d: unknown;
  peak_purchases_30d: unknown;
  spend_slope_7d: unknown;
  spend_slope_30d: unknown;
  roas_slope_7d: unknown;
  roas_slope_30d: unknown;
  mean_spend_30d: unknown;
  std_spend_30d: unknown;
  effective_status: unknown;
  objective: unknown;
  target_roas: unknown;
  breakeven_roas: unknown;
  cpm_28d: unknown;
  outbound_clicks_28d: unknown;
  landing_page_views_28d: unknown;
  add_to_cart_28d: unknown;
  initiate_checkout_28d: unknown;
  thumbstop_28d: unknown;
  video25_rate_28d: unknown;
  video50_rate_28d: unknown;
  video75_rate_28d: unknown;
  video100_rate_28d: unknown;
  quality_ranking: unknown;
  engagement_rate_ranking: unknown;
  conversion_rate_ranking: unknown;
  creative_format: unknown;
  source_min_date: unknown;
  source_max_date: unknown;
  source_max_updated_at: unknown;
};

interface FatigueEvidenceJson {
  evidence: string[];
  missingContext: string[];
  decays: {
    ctr: number | null;
    roas: number | null;
    c2p: number | null;
  };
}

interface LifecycleUpsertRow {
  business_ref_id: string;
  business_id: string | null;
  provider_account_ref_id: string | null;
  provider_account_id: string | null;
  campaign_id: string | null;
  adset_id: string | null;
  ad_id: string | null;
  creative_id: string;
  effective_object_story_id: string | null;
  post_id: string | null;
  creative_identity_hash: string | null;
  as_of_date: string;
  engine_version: string;
  spend_28d: number;
  purchases_28d: number | null;
  purchase_value_28d: number | null;
  impressions_28d: number | null;
  link_clicks_28d: number | null;
  roas_28d: number | null;
  cpa_28d: number | null;
  ctr_28d: number | null;
  frequency_28d: number | null;
  spend_7d: number;
  purchases_7d: number | null;
  roas_7d: number | null;
  impressions_7d: number | null;
  first_seen_date: string | null;
  last_active_date: string | null;
  active_days_30d: number;
  age_days: number | null;
  peak_roas_30d: number | null;
  peak_roas_date: string | null;
  days_since_peak: number | null;
  peak_confidence: number | null;
  peak_spend_30d: number | null;
  peak_purchases_30d: number | null;
  spend_slope_7d: number | null;
  spend_slope_30d: number | null;
  roas_slope_7d: number | null;
  roas_slope_30d: number | null;
  spend_trajectory_30d: TrajectoryStatus;
  lifecycle_position: LifecyclePosition;
  fatigue_status: FatigueStatus;
  fatigue_confidence: number;
  fatigue_evidence: FatigueEvidenceJson;
  effective_status: string | null;
  objective: string | null;
  target_roas: number | null;
  breakeven_roas: number | null;
  cpm_28d: number | null;
  outbound_clicks_28d: number | null;
  landing_page_views_28d: number | null;
  add_to_cart_28d: number | null;
  initiate_checkout_28d: number | null;
  thumbstop_28d: number | null;
  video25_rate_28d: number | null;
  video50_rate_28d: number | null;
  video75_rate_28d: number | null;
  video100_rate_28d: number | null;
  quality_ranking: MetaRanking | null;
  engagement_rate_ranking: MetaRanking | null;
  conversion_rate_ranking: MetaRanking | null;
  creative_format: CreativeFormat | null;
  outbound_click_rate_28d: number | null;
  link_to_lpv_rate_28d: number | null;
  link_to_atc_rate_28d: number | null;
  lpv_to_atc_rate_28d: number | null;
  atc_to_ic_rate_28d: number | null;
  ic_to_purchase_rate_28d: number | null;
  atc_to_purchase_rate_28d: number | null;
  click_to_purchase_rate_28d: number | null;
  funnel_primary_weak_stage: FunnelStage;
  funnel_confidence: number | null;
  funnel_evidence: string[];
  creative_responsibility_score: number;
  site_responsibility_score: number;
  checkout_responsibility_score: number;
  tracking_anomaly_score: number | null;
  data_freshness_hours: number | null;
  source_max_date: string | null;
  source_max_updated_at: string | null;
  eligible_for_lifecycle: boolean;
  job_run_id: string;
  input_hash: string | null;
  computed_at: string;
}

interface ComputedLifecycleBatch {
  rows: LifecycleUpsertRow[];
  sourceMinDate: string | null;
  sourceMaxDate: string | null;
  sourceMaxUpdatedAt: string | null;
}

/*
  THE CREATIVE-GRAIN FUNNEL IS READ FROM THE MEASUREMENT STAMP, AND NOTHING ELSE.

  This query used to read `meta_creative_daily.link_clicks` and the payload
  scalars `outbound_clicks`, `landing_page_views`, `add_to_cart`,
  `initiate_checkout`, `thumbstop` and `video25..100`, each wrapped in
  `COALESCE(..., 0)` and commented "NULL-SAFETY ONLY". It was not null safety.
  The creative-day writer stores every one of those as a finite number whether
  or not anything was observed (see `lib/meta/creative-day-metric-evidence.ts`
  for the list), so the coalesce turned "the provider never reported this" into
  a measured zero, summed it with real days, and persisted the result as
  `link_clicks_28d` and the funnel counts every rate and diagnosis downstream
  is built on.

  THE RULE NOW:
    - each stage is read per row from the stamp the writer computed out of the
      raw insight (one canonical alias, strict count guard); an unstamped
      legacy row is unmeasured, never 0;
    - a creative-DAY sums its rows only when every decision-bearing row
      measured the stage, and a WINDOW sums its days only when every
      decision-bearing day did (`buildMetaCompleteWindowSql`, applied at both
      levels): zero + missing is NULL, zero + zero is 0, and a malformed value
      is missing rather than an error;
    - thumbstop and the video quartile rates are NULL. The only numerator the
      writer has is video STARTS over all impressions, which is not a
      three-second view, and no verified provider contract exists to replace it.

  The creative membership repair has its own ENGINE_VERSION epoch. Unstamped
  creative-day rows are excluded from that epoch until source-backed repair.
*/
const CREATIVE_DAY_EVIDENCE = buildMetaCreativeDayMetricEvidenceLateralSql({
  payloadExpression: "d.payload_json",
  rowAlias: "d",
  lateralAlias: "creative_day_evidence",
});
const CREATIVE_DAY_PURCHASE_EVIDENCE = buildMetaCreativePurchaseLateralSql({
  rowAlias: "d",
  lateralAlias: "creative_purchase_evidence",
});

/** One creative-day: complete only when every decision-bearing row measured the stage. */
function creativeDayStageSumSql(stage: MetaCreativeDayMetricStage) {
  return buildMetaCompleteWindowSql({
    valueSql: CREATIVE_DAY_EVIDENCE.valueSql(stage),
    missingSql: CREATIVE_DAY_EVIDENCE.missingSql(stage),
    activitySql: CREATIVE_DAY_EVIDENCE.activitySql,
  }).sumSql;
}

const LAST_28_DAYS_SQL = "date >= ($2::date - INTERVAL '27 days')";
const LAST_7_DAYS_SQL = "date >= ($2::date - INTERVAL '6 days')";

/**
 * A window over the per-day rows of the `daily` CTE: complete only when every
 * decision-bearing day in it produced a value for the stage.
 */
function creativeWindowStageSumSql(dailyColumn: string, rowFilterSql: string) {
  return buildMetaCompleteWindowSql({
    valueSql: dailyColumn,
    missingSql: `(${dailyColumn} IS NULL)`,
    activitySql: "decision_bearing_activity",
    rowFilterSql,
  }).sumSql;
}

/** Purchase counts obey the same complete-window rule as each funnel stage. */
const PURCHASES_28D_SQL = creativeWindowStageSumSql("purchases", LAST_28_DAYS_SQL);
const PURCHASES_7D_SQL = creativeWindowStageSumSql("purchases", LAST_7_DAYS_SQL);
const HISTORICAL_PURCHASES_SQL = buildMetaCreativePurchaseWindowSql({
  valueSql: "purchases",
  activitySql: "decision_bearing_activity",
});

/**
 * The persisted count columns are `integer`. A valid count too large for one is
 * reported missing rather than raised: an out-of-range cast would abort the
 * whole business's lifecycle run over a single implausible sum.
 */
function integerOrNullSql(expression: string) {
  return `(CASE WHEN (${expression}) <= 2147483647 THEN ((${expression}))::integer END)`;
}

/** The historical click-to-purchase denominator, under the same window rule. */
const HISTORICAL_LINK_CLICKS_SQL = buildMetaCompleteWindowSql({
  valueSql: "link_clicks",
  missingSql: "(link_clicks IS NULL)",
  activitySql: "decision_bearing_activity",
}).sumSql;

/**
 * Exported so the real-PostgreSQL seam
 * (`lib/creative-decision-engine/creative-day-metric-evidence.db.test.ts`) can
 * read the historical-window columns the job consumes but does not persist.
 * Parameters: $1 business ref id, $2 as-of date, $3 supported objectives.
 */
export const COMPUTE_LIFECYCLE_ROWS_QUERY = `
WITH selected_creatives AS (
  SELECT d.creative_id
  FROM meta_creative_daily d
  WHERE d.business_ref_id = $1::uuid
    AND ${creativeDayConfigDecisionAdmissionSql("d", "$2", "$4")}
    AND ${creativeDayCompleteWindowSql("d", "$2", "$4", 90, undefined, "$1")}
    AND d.date BETWEEN ($2::date - INTERVAL '89 days') AND $2::date
    AND d.objective = ANY($3::text[])
  GROUP BY d.creative_id
  HAVING SUM(d.spend) > 0
),
daily AS (
  SELECT
    d.business_ref_id,
    d.creative_id,
    d.date,
    SUM(d.spend)::double precision AS spend,
    ${buildMetaCreativePurchaseWindowSql({
      valueSql: CREATIVE_DAY_PURCHASE_EVIDENCE.valueSql,
      activitySql: CREATIVE_DAY_PURCHASE_EVIDENCE.activitySql,
    })}::double precision AS purchases,
    SUM(d.revenue)::double precision AS revenue,
    SUM(d.impressions)::bigint AS impressions,
    SUM(d.clicks)::bigint AS clicks,
    -- Stamped measurements only, complete-or-NULL per creative-day. Neither
    -- the link_clicks column nor any payload display scalar is read here: the
    -- writer fills those whether or not the provider reported anything.
    ${creativeDayStageSumSql("link_click")} AS link_clicks,
    ${creativeDayStageSumSql("outbound_click")} AS outbound_clicks,
    ${creativeDayStageSumSql("landing_page_view")} AS landing_page_views,
    ${creativeDayStageSumSql("add_to_cart")} AS add_to_cart,
    ${creativeDayStageSumSql("initiate_checkout")} AS initiate_checkout,
    BOOL_OR(${CREATIVE_DAY_EVIDENCE.activitySql}) AS decision_bearing_activity,
    CASE WHEN COUNT(DISTINCT d.provider_account_id) = 1
      AND COALESCE(BOOL_AND(
        d.payload_json->>'reach_aggregation' = 'single_ad_provider_reach'
        AND d.frequency IS NOT NULL AND d.frequency > 0
      ) FILTER (WHERE d.impressions > 0), FALSE)
      THEN AVG(NULLIF(d.frequency, 0))
    END AS frequency
  FROM meta_creative_daily d
  INNER JOIN selected_creatives s ON s.creative_id = d.creative_id
  ${CREATIVE_DAY_EVIDENCE.lateralSql}
  ${CREATIVE_DAY_PURCHASE_EVIDENCE.lateralSql}
  WHERE d.business_ref_id = $1::uuid
    AND ${creativeDayConfigDecisionAdmissionSql("d", "$2", "$4")}
    AND d.date BETWEEN ($2::date - INTERVAL '89 days') AND $2::date
    AND d.objective = ANY($3::text[])
  GROUP BY d.business_ref_id, d.creative_id, d.date
),
daily_with_roas AS (
  SELECT
    daily.*,
    CASE WHEN daily.spend > 0 THEN daily.revenue / daily.spend END AS daily_roas
  FROM daily
),
source_bounds AS (
  SELECT
    MIN(d.date) AS source_min_date,
    MAX(d.date) AS source_max_date,
    MAX(d.updated_at) AS source_max_updated_at
  FROM meta_creative_daily d
  WHERE d.business_ref_id = $1::uuid
    AND ${creativeDayConfigDecisionAdmissionSql("d", "$2", "$4")}
    AND d.date BETWEEN ($2::date - INTERVAL '89 days') AND $2::date
    AND d.objective = ANY($3::text[])
),
all_history_bounds AS (
  SELECT
    d.creative_id,
    MIN(d.date) AS first_seen_date
  FROM meta_creative_daily d
  INNER JOIN selected_creatives s ON s.creative_id = d.creative_id
  WHERE d.business_ref_id = $1::uuid
    AND ${creativeDayConfigDecisionAdmissionSql("d", "$2", "$4")}
    AND d.date <= $2::date
    AND d.objective = ANY($3::text[])
  GROUP BY d.creative_id
),
windows AS (
  SELECT
    creative_id,
    COALESCE(SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')), 0)::double precision AS spend_28d,
    (${PURCHASES_28D_SQL})::double precision AS purchases_28d,
    SUM(revenue) FILTER (WHERE date >= ($2::date - INTERVAL '27 days'))::double precision AS purchase_value_28d,
    SUM(impressions) FILTER (WHERE date >= ($2::date - INTERVAL '27 days'))::bigint AS impressions_28d,
    (${creativeWindowStageSumSql("link_clicks", LAST_28_DAYS_SQL)})::bigint AS link_clicks_28d,
    CASE
      WHEN SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')) > 0
      THEN SUM(revenue) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')) /
        NULLIF(SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')), 0)
    END AS roas_28d,
    CASE
      WHEN (${PURCHASES_28D_SQL}) > 0
      THEN SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')) /
        NULLIF((${PURCHASES_28D_SQL}), 0)
    END AS cpa_28d,
    CASE
      WHEN SUM(impressions) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')) > 0
      THEN SUM(clicks) FILTER (WHERE date >= ($2::date - INTERVAL '27 days'))::numeric /
        NULLIF(SUM(impressions) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')), 0) * 100
    END AS ctr_28d,
    CASE WHEN COALESCE(BOOL_AND(frequency IS NOT NULL) FILTER (
      WHERE date >= ($2::date - INTERVAL '27 days') AND impressions > 0
    ), FALSE) THEN AVG(frequency) FILTER (
      WHERE date >= ($2::date - INTERVAL '27 days') AND frequency > 0
    ) END AS frequency_28d,
    CASE
      WHEN SUM(impressions) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')) > 0
      THEN SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')) /
        NULLIF(SUM(impressions) FILTER (WHERE date >= ($2::date - INTERVAL '27 days')), 0) * 1000
    END AS cpm_28d,
    ${integerOrNullSql(creativeWindowStageSumSql("outbound_clicks", LAST_28_DAYS_SQL))} AS outbound_clicks_28d,
    ${integerOrNullSql(creativeWindowStageSumSql("landing_page_views", LAST_28_DAYS_SQL))} AS landing_page_views_28d,
    ${integerOrNullSql(creativeWindowStageSumSql("add_to_cart", LAST_28_DAYS_SQL))} AS add_to_cart_28d,
    ${integerOrNullSql(creativeWindowStageSumSql("initiate_checkout", LAST_28_DAYS_SQL))} AS initiate_checkout_28d,
    -- No verified provider contract: the writer's "thumbstop" is video starts
    -- over all impressions and its quartile rates share that denominator.
    NULL::double precision AS thumbstop_28d,
    NULL::double precision AS video25_rate_28d,
    NULL::double precision AS video50_rate_28d,
    NULL::double precision AS video75_rate_28d,
    NULL::double precision AS video100_rate_28d,
    COALESCE(SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '6 days')), 0)::double precision AS spend_7d,
    (${PURCHASES_7D_SQL})::double precision AS purchases_7d,
    CASE
      WHEN SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '6 days')) > 0
      THEN SUM(revenue) FILTER (WHERE date >= ($2::date - INTERVAL '6 days')) /
        NULLIF(SUM(spend) FILTER (WHERE date >= ($2::date - INTERVAL '6 days')), 0)
    END AS roas_7d,
    SUM(impressions) FILTER (WHERE date >= ($2::date - INTERVAL '6 days'))::bigint AS impressions_7d,
    MAX(date) FILTER (WHERE spend > 0) AS last_active_date,
    COUNT(DISTINCT date) FILTER (WHERE date >= ($2::date - INTERVAL '29 days') AND spend > 0)::integer AS active_days_30d,
    AVG(spend) FILTER (WHERE date >= ($2::date - INTERVAL '29 days')) AS mean_spend_30d,
    STDDEV_SAMP(spend) FILTER (WHERE date >= ($2::date - INTERVAL '29 days')) AS std_spend_30d
  FROM daily_with_roas
  GROUP BY creative_id
),
rolling AS (
  SELECT
    creative_id,
    date,
    CASE
      WHEN SUM(spend) OVER rolling_window > 0
      THEN SUM(revenue) OVER rolling_window / SUM(spend) OVER rolling_window
    END AS rolling_3d_roas,
    SUM(spend) OVER rolling_window AS rolling_3d_spend,
    CASE WHEN COUNT(*) FILTER (
      WHERE purchases IS NULL AND COALESCE(decision_bearing_activity, TRUE)
    ) OVER rolling_window = 0
      THEN SUM(purchases) OVER rolling_window END AS rolling_3d_purchases
  FROM daily_with_roas
  WHERE date >= ($2::date - INTERVAL '29 days')
  WINDOW rolling_window AS (
    PARTITION BY creative_id
    ORDER BY date
    ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
  )
),
peak_ranked AS (
  SELECT DISTINCT ON (creative_id)
    creative_id,
    date AS peak_roas_date,
    rolling_3d_roas AS peak_roas_30d,
    rolling_3d_spend AS peak_spend_30d,
    rolling_3d_purchases AS peak_purchases_30d
  FROM rolling
  WHERE rolling_3d_roas IS NOT NULL
  ORDER BY creative_id, rolling_3d_roas DESC NULLS LAST, date ASC
),
peak_confidence AS (
  SELECT
    peak_ranked.creative_id,
    CASE
      WHEN peak_ranked.peak_roas_30d > 0
        AND COUNT(rolling.rolling_3d_roas) > 0
      THEN COUNT(*) FILTER (
        WHERE rolling.rolling_3d_roas >= peak_ranked.peak_roas_30d * 0.8
      )::double precision / COUNT(rolling.rolling_3d_roas)
    END AS peak_confidence
  FROM peak_ranked
  LEFT JOIN rolling
    ON rolling.creative_id = peak_ranked.creative_id
   AND rolling.date BETWEEN (peak_ranked.peak_roas_date - 3) AND (peak_ranked.peak_roas_date + 3)
   AND rolling.rolling_3d_roas IS NOT NULL
  GROUP BY peak_ranked.creative_id, peak_ranked.peak_roas_30d
),
slopes AS (
  SELECT
    creative_id,
    regr_slope(spend, EXTRACT(EPOCH FROM date::timestamp) / 86400.0)
      FILTER (WHERE date >= ($2::date - INTERVAL '6 days')) AS spend_slope_7d,
    regr_slope(spend, EXTRACT(EPOCH FROM date::timestamp) / 86400.0)
      FILTER (WHERE date >= ($2::date - INTERVAL '29 days')) AS spend_slope_30d,
    regr_slope(daily_roas, EXTRACT(EPOCH FROM date::timestamp) / 86400.0)
      FILTER (WHERE date >= ($2::date - INTERVAL '6 days')) AS roas_slope_7d,
    regr_slope(daily_roas, EXTRACT(EPOCH FROM date::timestamp) / 86400.0)
      FILTER (WHERE date >= ($2::date - INTERVAL '29 days')) AS roas_slope_30d
  FROM daily_with_roas
  GROUP BY creative_id
),
-- Resolve member state only for the latest admissible day of each creative.
latest_meta_source AS MATERIALIZED (
  SELECT DISTINCT ON (d.creative_id)
    d.business_ref_id, d.business_id, d.provider_account_ref_id,
    d.provider_account_id, d.creative_id, d.campaign_id, d.adset_id, d.ad_id,
    d.payload_json, d.objective, d.quality_ranking,
    d.engagement_rate_ranking, d.conversion_rate_ranking,
    d.creative_visual_format, d.creative_primary_type
  FROM meta_creative_daily d
  INNER JOIN selected_creatives s ON s.creative_id = d.creative_id
  WHERE d.business_ref_id = $1::uuid
    AND ${creativeDayConfigDecisionAdmissionSql("d", "$2", "$4")}
    AND d.date <= $2::date
    AND d.objective = ANY($3::text[])
  ORDER BY d.creative_id, d.date DESC, d.updated_at DESC
),
latest_meta AS (
  SELECT
    d.creative_id,
    d.business_id,
    d.provider_account_id,
    d.provider_account_ref_id,
    d.campaign_id,
    d.adset_id,
    d.ad_id,
    creative_member_status.effective_status,
    d.objective,
    d.quality_ranking,
    d.engagement_rate_ranking,
    d.conversion_rate_ranking,
    COALESCE(
      NULLIF(d.payload_json->>'format', ''),
      NULLIF(d.payload_json->>'creative_format', ''),
      d.creative_visual_format,
      d.creative_primary_type
    ) AS creative_format,
    NULLIF(d.payload_json->>'effective_object_story_id', '') AS effective_object_story_id,
    NULLIF(d.payload_json->>'post_id', '') AS post_id,
    NULLIF(d.payload_json->>'creative_identity_hash', '') AS creative_identity_hash
  FROM latest_meta_source d
  ${creativeMemberEffectiveStatusLateralSql("d", "$4")}
),
target_pack AS (
  SELECT target_roas, break_even_roas
  FROM business_target_packs
  WHERE business_id = $1::uuid
  ORDER BY updated_at DESC
  LIMIT 1
),
historical_source AS (
  SELECT
    d.creative_id,
    windows.window_key,
    d.spend,
    d.impressions,
    d.clicks,
    ${CREATIVE_DAY_PURCHASE_EVIDENCE.valueSql} AS purchases,
    d.revenue,
    -- The stamped link-click measurement, NULL when this row did not measure
    -- it. The historical click-to-purchase rate below divides by it only when
    -- the whole window measured it; a coalesced 0 here used to let a window
    -- with one measured day and thirteen unreported ones divide by that day.
    ${CREATIVE_DAY_EVIDENCE.valueSql("link_click")} AS link_clicks,
    ${CREATIVE_DAY_EVIDENCE.activitySql} AS decision_bearing_activity
  FROM meta_creative_daily d
  INNER JOIN selected_creatives s ON s.creative_id = d.creative_id
  ${CREATIVE_DAY_EVIDENCE.lateralSql}
  ${CREATIVE_DAY_PURCHASE_EVIDENCE.lateralSql}
  CROSS JOIN LATERAL (
    VALUES
      ('last14', d.date BETWEEN ($2::date - INTERVAL '13 days') AND $2::date),
      ('last30', d.date BETWEEN ($2::date - INTERVAL '29 days') AND $2::date),
      ('last90', d.date BETWEEN ($2::date - INTERVAL '89 days') AND $2::date),
      ('allHistory', d.date <= $2::date)
  ) AS windows(window_key, in_window)
  WHERE d.business_ref_id = $1::uuid
    AND ${creativeDayConfigDecisionAdmissionSql("d", "$2", "$4")}
    AND d.date <= $2::date
    AND d.objective = ANY($3::text[])
    AND windows.in_window
),
historical_aggregates AS (
  SELECT
    creative_id,
    window_key,
    COUNT(*) AS row_count,
    SUM(spend) AS spend,
    CASE
      WHEN SUM(impressions) > 0
      THEN SUM(clicks)::numeric / NULLIF(SUM(impressions), 0) * 100
    END AS ctr,
    CASE WHEN SUM(spend) > 0 THEN SUM(revenue) / SUM(spend) END AS roas,
    CASE
      WHEN ${HISTORICAL_LINK_CLICKS_SQL} > 0
      THEN (${HISTORICAL_PURCHASES_SQL})::double precision / NULLIF(${HISTORICAL_LINK_CLICKS_SQL}, 0)
    END AS click_to_purchase_rate,
    (${HISTORICAL_PURCHASES_SQL})::double precision AS purchases
  FROM historical_source
  GROUP BY creative_id, window_key
),
historical AS (
  SELECT
    creative_id,
    MAX(row_count) FILTER (WHERE window_key = 'last14') AS last14_row_count,
    MAX(spend) FILTER (WHERE window_key = 'last14') AS last14_spend,
    MAX(ctr) FILTER (WHERE window_key = 'last14') AS last14_ctr,
    MAX(roas) FILTER (WHERE window_key = 'last14') AS last14_roas,
    MAX(click_to_purchase_rate) FILTER (WHERE window_key = 'last14') AS last14_click_to_purchase_rate,
    MAX(purchases) FILTER (WHERE window_key = 'last14') AS last14_purchases,
    MAX(row_count) FILTER (WHERE window_key = 'last30') AS last30_row_count,
    MAX(spend) FILTER (WHERE window_key = 'last30') AS last30_spend,
    MAX(ctr) FILTER (WHERE window_key = 'last30') AS last30_ctr,
    MAX(roas) FILTER (WHERE window_key = 'last30') AS last30_roas,
    MAX(click_to_purchase_rate) FILTER (WHERE window_key = 'last30') AS last30_click_to_purchase_rate,
    MAX(purchases) FILTER (WHERE window_key = 'last30') AS last30_purchases,
    MAX(row_count) FILTER (WHERE window_key = 'last90') AS last90_row_count,
    MAX(spend) FILTER (WHERE window_key = 'last90') AS last90_spend,
    MAX(ctr) FILTER (WHERE window_key = 'last90') AS last90_ctr,
    MAX(roas) FILTER (WHERE window_key = 'last90') AS last90_roas,
    MAX(click_to_purchase_rate) FILTER (WHERE window_key = 'last90') AS last90_click_to_purchase_rate,
    MAX(purchases) FILTER (WHERE window_key = 'last90') AS last90_purchases,
    MAX(row_count) FILTER (WHERE window_key = 'allHistory') AS all_history_row_count,
    MAX(spend) FILTER (WHERE window_key = 'allHistory') AS all_history_spend,
    MAX(ctr) FILTER (WHERE window_key = 'allHistory') AS all_history_ctr,
    MAX(roas) FILTER (WHERE window_key = 'allHistory') AS all_history_roas,
    MAX(click_to_purchase_rate) FILTER (WHERE window_key = 'allHistory') AS all_history_click_to_purchase_rate,
    MAX(purchases) FILTER (WHERE window_key = 'allHistory') AS all_history_purchases
  FROM historical_aggregates
  GROUP BY creative_id
)
SELECT
  $1::uuid AS business_ref_id,
  latest_meta.business_id,
  latest_meta.provider_account_ref_id,
  latest_meta.provider_account_id,
  latest_meta.campaign_id,
  latest_meta.adset_id,
  latest_meta.ad_id,
  selected_creatives.creative_id,
  latest_meta.effective_object_story_id,
  latest_meta.post_id,
  latest_meta.creative_identity_hash,
  windows.spend_28d,
  windows.purchases_28d,
  windows.purchase_value_28d,
  windows.impressions_28d,
  windows.link_clicks_28d,
  windows.roas_28d,
  windows.cpa_28d,
  windows.ctr_28d,
  windows.frequency_28d,
  windows.spend_7d,
  windows.purchases_7d,
  windows.roas_7d,
  windows.impressions_7d,
  all_history_bounds.first_seen_date,
  windows.last_active_date,
  windows.active_days_30d,
  CASE
    WHEN all_history_bounds.first_seen_date IS NOT NULL
    THEN ($2::date - all_history_bounds.first_seen_date)
  END AS age_days,
  peak_ranked.peak_roas_30d,
  peak_ranked.peak_roas_date,
  CASE
    WHEN peak_ranked.peak_roas_date IS NOT NULL
    THEN ($2::date - peak_ranked.peak_roas_date)
  END AS days_since_peak,
  peak_confidence.peak_confidence,
  peak_ranked.peak_spend_30d,
  peak_ranked.peak_purchases_30d,
  slopes.spend_slope_7d,
  slopes.spend_slope_30d,
  slopes.roas_slope_7d,
  slopes.roas_slope_30d,
  windows.mean_spend_30d,
  windows.std_spend_30d,
  latest_meta.effective_status,
  latest_meta.objective,
  target_pack.target_roas,
  target_pack.break_even_roas AS breakeven_roas,
  windows.cpm_28d,
  windows.outbound_clicks_28d,
  windows.landing_page_views_28d,
  windows.add_to_cart_28d,
  windows.initiate_checkout_28d,
  windows.thumbstop_28d,
  windows.video25_rate_28d,
  windows.video50_rate_28d,
  windows.video75_rate_28d,
  windows.video100_rate_28d,
  latest_meta.quality_ranking,
  latest_meta.engagement_rate_ranking,
  latest_meta.conversion_rate_ranking,
  latest_meta.creative_format,
  source_bounds.source_min_date,
  source_bounds.source_max_date,
  source_bounds.source_max_updated_at,
  historical.last14_row_count,
  historical.last14_spend,
  historical.last14_ctr,
  historical.last14_roas,
  historical.last14_click_to_purchase_rate,
  historical.last14_purchases,
  historical.last30_row_count,
  historical.last30_spend,
  historical.last30_ctr,
  historical.last30_roas,
  historical.last30_click_to_purchase_rate,
  historical.last30_purchases,
  historical.last90_row_count,
  historical.last90_spend,
  historical.last90_ctr,
  historical.last90_roas,
  historical.last90_click_to_purchase_rate,
  historical.last90_purchases,
  historical.all_history_row_count,
  historical.all_history_spend,
  historical.all_history_ctr,
  historical.all_history_roas,
  historical.all_history_click_to_purchase_rate,
  historical.all_history_purchases
FROM selected_creatives
LEFT JOIN windows USING (creative_id)
LEFT JOIN all_history_bounds USING (creative_id)
LEFT JOIN peak_ranked USING (creative_id)
LEFT JOIN peak_confidence USING (creative_id)
LEFT JOIN slopes USING (creative_id)
LEFT JOIN latest_meta USING (creative_id)
LEFT JOIN historical USING (creative_id)
CROSS JOIN source_bounds
LEFT JOIN target_pack ON true
ORDER BY COALESCE(windows.spend_28d, 0) DESC, selected_creatives.creative_id ASC
`;

const UPSERT_LIFECYCLE_ROWS_QUERY = `
WITH payload AS (
  SELECT *
  FROM jsonb_to_recordset($1::jsonb) AS row(
    business_ref_id uuid,
    business_id text,
    provider_account_ref_id uuid,
    provider_account_id text,
    campaign_id text,
    adset_id text,
    ad_id text,
    creative_id text,
    effective_object_story_id text,
    post_id text,
    creative_identity_hash text,
    as_of_date date,
    engine_version text,
    spend_28d double precision,
    purchases_28d double precision,
    purchase_value_28d double precision,
    impressions_28d bigint,
    link_clicks_28d bigint,
    roas_28d double precision,
    cpa_28d double precision,
    ctr_28d double precision,
    frequency_28d double precision,
    spend_7d double precision,
    purchases_7d double precision,
    roas_7d double precision,
    impressions_7d bigint,
    first_seen_date date,
    last_active_date date,
    active_days_30d integer,
    age_days integer,
    peak_roas_30d double precision,
    peak_roas_date date,
    days_since_peak integer,
    peak_confidence double precision,
    peak_spend_30d double precision,
    peak_purchases_30d double precision,
    spend_slope_7d double precision,
    spend_slope_30d double precision,
    roas_slope_7d double precision,
    roas_slope_30d double precision,
    spend_trajectory_30d text,
    lifecycle_position text,
    fatigue_status text,
    fatigue_confidence double precision,
    fatigue_evidence jsonb,
    effective_status text,
    objective text,
    target_roas double precision,
    breakeven_roas double precision,
    cpm_28d double precision,
    outbound_clicks_28d integer,
    landing_page_views_28d integer,
    add_to_cart_28d integer,
    initiate_checkout_28d integer,
    thumbstop_28d double precision,
    video25_rate_28d double precision,
    video50_rate_28d double precision,
    video75_rate_28d double precision,
    video100_rate_28d double precision,
    quality_ranking text,
    engagement_rate_ranking text,
    conversion_rate_ranking text,
    creative_format text,
    outbound_click_rate_28d double precision,
    link_to_lpv_rate_28d double precision,
    link_to_atc_rate_28d double precision,
    lpv_to_atc_rate_28d double precision,
    atc_to_ic_rate_28d double precision,
    ic_to_purchase_rate_28d double precision,
    atc_to_purchase_rate_28d double precision,
    click_to_purchase_rate_28d double precision,
    funnel_primary_weak_stage text,
    funnel_confidence double precision,
    funnel_evidence jsonb,
    creative_responsibility_score double precision,
    site_responsibility_score double precision,
    checkout_responsibility_score double precision,
    tracking_anomaly_score double precision,
    data_freshness_hours integer,
    source_max_date date,
    source_max_updated_at timestamptz,
    eligible_for_lifecycle boolean,
    job_run_id uuid,
    input_hash text,
    computed_at timestamptz
  )
)
INSERT INTO engine_v3_creative_lifecycle_daily (
  business_ref_id,
  business_id,
  provider_account_ref_id,
  provider_account_id,
  campaign_id,
  adset_id,
  ad_id,
  creative_id,
  effective_object_story_id,
  post_id,
  creative_identity_hash,
  as_of_date,
  engine_version,
  spend_28d,
  purchases_28d,
  purchase_value_28d,
  impressions_28d,
  link_clicks_28d,
  roas_28d,
  cpa_28d,
  ctr_28d,
  frequency_28d,
  spend_7d,
  purchases_7d,
  roas_7d,
  impressions_7d,
  first_seen_date,
  last_active_date,
  active_days_30d,
  age_days,
  peak_roas_30d,
  peak_roas_date,
  days_since_peak,
  peak_confidence,
  peak_spend_30d,
  peak_purchases_30d,
  spend_slope_7d,
  spend_slope_30d,
  roas_slope_7d,
  roas_slope_30d,
  spend_trajectory_30d,
  lifecycle_position,
  fatigue_status,
  fatigue_confidence,
  fatigue_evidence,
  decision_recommended_at,
  operator_response_detected_at,
  operator_response_type,
  effective_status,
  objective,
  target_roas,
  breakeven_roas,
  cpm_28d,
  outbound_clicks_28d,
  landing_page_views_28d,
  add_to_cart_28d,
  initiate_checkout_28d,
  thumbstop_28d,
  video25_rate_28d,
  video50_rate_28d,
  video75_rate_28d,
  video100_rate_28d,
  quality_ranking,
  engagement_rate_ranking,
  conversion_rate_ranking,
  creative_format,
  outbound_click_rate_28d,
  link_to_lpv_rate_28d,
  link_to_atc_rate_28d,
  lpv_to_atc_rate_28d,
  atc_to_ic_rate_28d,
  ic_to_purchase_rate_28d,
  atc_to_purchase_rate_28d,
  click_to_purchase_rate_28d,
  funnel_primary_weak_stage,
  funnel_confidence,
  funnel_evidence,
  creative_responsibility_score,
  site_responsibility_score,
  checkout_responsibility_score,
  tracking_anomaly_score,
  data_freshness_hours,
  source_max_date,
  source_max_updated_at,
  eligible_for_lifecycle,
  job_run_id,
  input_hash,
  computed_at
)
SELECT
  business_ref_id,
  business_id,
  provider_account_ref_id,
  provider_account_id,
  campaign_id,
  adset_id,
  ad_id,
  creative_id,
  effective_object_story_id,
  post_id,
  creative_identity_hash,
  as_of_date,
  engine_version,
  spend_28d,
  purchases_28d,
  purchase_value_28d,
  impressions_28d,
  link_clicks_28d,
  roas_28d,
  cpa_28d,
  ctr_28d,
  frequency_28d,
  spend_7d,
  purchases_7d,
  roas_7d,
  impressions_7d,
  first_seen_date,
  last_active_date,
  active_days_30d,
  age_days,
  peak_roas_30d,
  peak_roas_date,
  days_since_peak,
  peak_confidence,
  peak_spend_30d,
  peak_purchases_30d,
  spend_slope_7d,
  spend_slope_30d,
  roas_slope_7d,
  roas_slope_30d,
  spend_trajectory_30d,
  lifecycle_position,
  fatigue_status,
  fatigue_confidence,
  fatigue_evidence,
  NULL,
  NULL,
  NULL,
  effective_status,
  objective,
  target_roas,
  breakeven_roas,
  cpm_28d,
  outbound_clicks_28d,
  landing_page_views_28d,
  add_to_cart_28d,
  initiate_checkout_28d,
  thumbstop_28d,
  video25_rate_28d,
  video50_rate_28d,
  video75_rate_28d,
  video100_rate_28d,
  quality_ranking,
  engagement_rate_ranking,
  conversion_rate_ranking,
  creative_format,
  outbound_click_rate_28d,
  link_to_lpv_rate_28d,
  link_to_atc_rate_28d,
  lpv_to_atc_rate_28d,
  atc_to_ic_rate_28d,
  ic_to_purchase_rate_28d,
  atc_to_purchase_rate_28d,
  click_to_purchase_rate_28d,
  funnel_primary_weak_stage,
  funnel_confidence,
  funnel_evidence,
  creative_responsibility_score,
  site_responsibility_score,
  checkout_responsibility_score,
  tracking_anomaly_score,
  data_freshness_hours,
  source_max_date,
  source_max_updated_at,
  eligible_for_lifecycle,
  job_run_id,
  input_hash,
  computed_at
FROM payload
ON CONFLICT (business_ref_id, creative_id, as_of_date, engine_version)
DO UPDATE SET
  business_id = EXCLUDED.business_id,
  provider_account_ref_id = EXCLUDED.provider_account_ref_id,
  provider_account_id = EXCLUDED.provider_account_id,
  campaign_id = EXCLUDED.campaign_id,
  adset_id = EXCLUDED.adset_id,
  ad_id = EXCLUDED.ad_id,
  effective_object_story_id = EXCLUDED.effective_object_story_id,
  post_id = EXCLUDED.post_id,
  creative_identity_hash = EXCLUDED.creative_identity_hash,
  spend_28d = EXCLUDED.spend_28d,
  purchases_28d = EXCLUDED.purchases_28d,
  purchase_value_28d = EXCLUDED.purchase_value_28d,
  impressions_28d = EXCLUDED.impressions_28d,
  link_clicks_28d = EXCLUDED.link_clicks_28d,
  roas_28d = EXCLUDED.roas_28d,
  cpa_28d = EXCLUDED.cpa_28d,
  ctr_28d = EXCLUDED.ctr_28d,
  frequency_28d = EXCLUDED.frequency_28d,
  spend_7d = EXCLUDED.spend_7d,
  purchases_7d = EXCLUDED.purchases_7d,
  roas_7d = EXCLUDED.roas_7d,
  impressions_7d = EXCLUDED.impressions_7d,
  first_seen_date = EXCLUDED.first_seen_date,
  last_active_date = EXCLUDED.last_active_date,
  active_days_30d = EXCLUDED.active_days_30d,
  age_days = EXCLUDED.age_days,
  peak_roas_30d = EXCLUDED.peak_roas_30d,
  peak_roas_date = EXCLUDED.peak_roas_date,
  days_since_peak = EXCLUDED.days_since_peak,
  peak_confidence = EXCLUDED.peak_confidence,
  peak_spend_30d = EXCLUDED.peak_spend_30d,
  peak_purchases_30d = EXCLUDED.peak_purchases_30d,
  spend_slope_7d = EXCLUDED.spend_slope_7d,
  spend_slope_30d = EXCLUDED.spend_slope_30d,
  roas_slope_7d = EXCLUDED.roas_slope_7d,
  roas_slope_30d = EXCLUDED.roas_slope_30d,
  spend_trajectory_30d = EXCLUDED.spend_trajectory_30d,
  lifecycle_position = EXCLUDED.lifecycle_position,
  fatigue_status = EXCLUDED.fatigue_status,
  fatigue_confidence = EXCLUDED.fatigue_confidence,
  fatigue_evidence = EXCLUDED.fatigue_evidence,
  -- Preserve Phase 3.8 operator response columns on rerun; lifecycle owns analytical fields only.
  effective_status = EXCLUDED.effective_status,
  objective = EXCLUDED.objective,
  target_roas = EXCLUDED.target_roas,
  breakeven_roas = EXCLUDED.breakeven_roas,
  cpm_28d = EXCLUDED.cpm_28d,
  outbound_clicks_28d = EXCLUDED.outbound_clicks_28d,
  landing_page_views_28d = EXCLUDED.landing_page_views_28d,
  add_to_cart_28d = EXCLUDED.add_to_cart_28d,
  initiate_checkout_28d = EXCLUDED.initiate_checkout_28d,
  thumbstop_28d = EXCLUDED.thumbstop_28d,
  video25_rate_28d = EXCLUDED.video25_rate_28d,
  video50_rate_28d = EXCLUDED.video50_rate_28d,
  video75_rate_28d = EXCLUDED.video75_rate_28d,
  video100_rate_28d = EXCLUDED.video100_rate_28d,
  quality_ranking = EXCLUDED.quality_ranking,
  engagement_rate_ranking = EXCLUDED.engagement_rate_ranking,
  conversion_rate_ranking = EXCLUDED.conversion_rate_ranking,
  creative_format = EXCLUDED.creative_format,
  outbound_click_rate_28d = EXCLUDED.outbound_click_rate_28d,
  link_to_lpv_rate_28d = EXCLUDED.link_to_lpv_rate_28d,
  link_to_atc_rate_28d = EXCLUDED.link_to_atc_rate_28d,
  lpv_to_atc_rate_28d = EXCLUDED.lpv_to_atc_rate_28d,
  atc_to_ic_rate_28d = EXCLUDED.atc_to_ic_rate_28d,
  ic_to_purchase_rate_28d = EXCLUDED.ic_to_purchase_rate_28d,
  atc_to_purchase_rate_28d = EXCLUDED.atc_to_purchase_rate_28d,
  click_to_purchase_rate_28d = EXCLUDED.click_to_purchase_rate_28d,
  funnel_primary_weak_stage = EXCLUDED.funnel_primary_weak_stage,
  funnel_confidence = EXCLUDED.funnel_confidence,
  funnel_evidence = EXCLUDED.funnel_evidence,
  creative_responsibility_score = EXCLUDED.creative_responsibility_score,
  site_responsibility_score = EXCLUDED.site_responsibility_score,
  checkout_responsibility_score = EXCLUDED.checkout_responsibility_score,
  tracking_anomaly_score = EXCLUDED.tracking_anomaly_score,
  data_freshness_hours = EXCLUDED.data_freshness_hours,
  source_max_date = EXCLUDED.source_max_date,
  source_max_updated_at = EXCLUDED.source_max_updated_at,
  eligible_for_lifecycle = EXCLUDED.eligible_for_lifecycle,
  job_run_id = EXCLUDED.job_run_id,
  input_hash = EXCLUDED.input_hash,
  computed_at = EXCLUDED.computed_at,
  updated_at = now()
RETURNING creative_id
`;

export function lifecycleJobAdvisoryLockKey(input: LifecycleJobInput): bigint {
  return hashAdvisoryLock(`${JOB_NAME}:${input.businessId}:${input.asOf}`);
}

export async function runLifecycleJob(
  input: LifecycleJobInput,
): Promise<LifecycleJobResult> {
  const startedAt = Date.now();
  try {
    return await runLifecycleJobAdmitted(input);
  } catch (error) {
    if (!(error instanceof LegacyJobOwnerAdmissionRefused)) throw error;
    return {
      jobRunId: "",
      dependencyRunId: null,
      status: "failed",
      rowsWritten: 0,
      durationMs: Date.now() - startedAt,
      reason: "business_not_found",
      errorMessage: error.message,
    };
  }
}

async function runLifecycleJobAdmitted(
  input: LifecycleJobInput,
): Promise<LifecycleJobResult> {
  requireCreativeDayEvaluationCutoffAt(input.evaluationCutoffAt);
  const startedAt = Date.now();
  const businessGuardFailure = await getBusinessGuardFailure(input.businessId);
  if (businessGuardFailure) {
    return {
      jobRunId: "",
      dependencyRunId: null,
      status: "failed",
      rowsWritten: 0,
      durationMs: Date.now() - startedAt,
      reason: businessGuardFailure.reason,
      errorMessage: businessGuardFailure.message,
    };
  }

  const flags = await resolveEngineV3Flags(input.businessId);
  if (!flags.enabled) {
    const durationMs = Date.now() - startedAt;
    const jobRunId = await insertJobRun({
      businessId: input.businessId,
      asOf: input.asOf,
      status: "skipped",
      dependencyRunId: null,
      durationMs,
      rowCount: 0,
      errorMessage: "engine_v3_disabled",
      errorJson: {
        name: "engine_v3_disabled",
        businessId: input.businessId,
      },
    });
    return {
      jobRunId,
      dependencyRunId: null,
      status: "skipped",
      rowsWritten: 0,
      durationMs,
      reason: "engine_v3_disabled",
    };
  }

  const lockKey = lifecycleJobAdvisoryLockKey(input);

  return runDbTransaction(
    async () => {
      const db = getDb();
      // A batched source read must see the same membership and history in
      // every statement, including a late commit with an older capture stamp.
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      // No LLVM JIT for this job's very large lifecycle statement, the same
      // measured reason as the calibration job (316 ms vs 7.3 s per statement
      // on the production PostgreSQL build). SET LOCAL ends with the
      // transaction; the data-source reads made inside it are scoped too.
      await db.query("SET LOCAL jit = off");
      const [lockRow] = await db.query<AdvisoryLockRow>(
        "SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",
        [lockKey.toString()],
      );
      const dependencyRunId = await findLatestSuccessfulCalibrationRun(input);

      if (lockRow?.acquired !== true) {
        const durationMs = Date.now() - startedAt;
        const jobRunId = await insertJobRun({
          businessId: input.businessId,
          asOf: input.asOf,
          status: "skipped",
          dependencyRunId,
          durationMs,
          rowCount: 0,
          errorMessage:
            "Advisory lock not acquired (job may already be running)",
        });
        return {
          jobRunId,
          dependencyRunId,
          status: "skipped",
          rowsWritten: 0,
          durationMs,
          errorMessage:
            "Advisory lock not acquired (job may already be running)",
        };
      }

      const jobRunId = await insertJobRun({
        businessId: input.businessId,
        asOf: input.asOf,
        status: "running",
        dependencyRunId,
      });

      await db.query("SAVEPOINT engine_v3_lifecycle_job_work");
      try {
        const batch = await computeLifecycleRows({
          businessId: input.businessId,
          asOf: input.asOf,
          evaluationCutoffAt: input.evaluationCutoffAt,
          jobRunId,
          flags,
        });
        const rowsWritten = await upsertLifecycleRows(batch.rows);
        const materializationStatus: LifecycleMaterializationStatus =
          rowsWritten > 0 ? "materialized" : "held_no_admissible_rows";
        const durationMs = Date.now() - startedAt;

        await db.query(
          `
        UPDATE engine_v3_job_runs
        SET
          status = 'success',
          finished_at = now(),
          duration_ms = $1::integer,
          row_count = $2::integer,
          source_min_date = $3::date,
          source_max_date = $4::date,
          source_max_updated_at = $5::timestamptz,
          error_json = $6::jsonb,
          updated_at = now()
        WHERE id = $7::uuid
        `,
          [
            durationMs,
            rowsWritten,
            batch.sourceMinDate,
            batch.sourceMaxDate,
            batch.sourceMaxUpdatedAt,
            JSON.stringify({
              metadata: {
                evaluation_cutoff_at: input.evaluationCutoffAt,
                lifecycle_materialization: {
                  contract_version: LIFECYCLE_MATERIALIZATION_VERSION,
                  status: materializationStatus,
                  lookback_days: 90,
                  rows_written: rowsWritten,
                },
              },
            }),
            jobRunId,
          ],
        );

        return {
          jobRunId,
          dependencyRunId,
          status: "success",
          rowsWritten,
          materializationStatus,
          ...(rowsWritten === 0
            ? { reason: "no_admissible_creative_lifecycle_rows" as const }
            : {}),
          durationMs,
        };
      } catch (error) {
        await db
          .query("ROLLBACK TO SAVEPOINT engine_v3_lifecycle_job_work")
          .catch(() => undefined);
        const durationMs = Date.now() - startedAt;
        const message = error instanceof Error ? error.message : String(error);
        await db
          .query(
            `
          UPDATE engine_v3_job_runs
          SET
            status = 'failed',
            finished_at = now(),
            duration_ms = $1::integer,
            row_count = 0,
            error_message = $2,
            error_json = $3::jsonb,
            updated_at = now()
          WHERE id = $4::uuid
          `,
            [durationMs, message, JSON.stringify(errorToJson(error)), jobRunId],
          )
          .catch(() => undefined);

        return {
          jobRunId,
          dependencyRunId,
          status: "failed",
          rowsWritten: 0,
          durationMs,
          errorMessage: message,
        };
      }
    },
    { timeoutMs: ENGINE_V3_JOB_TRANSACTION_TIMEOUT_MS },
  );
}

async function findLatestSuccessfulCalibrationRun(input: LifecycleJobInput) {
  const [row] = await getDb().query<JobRunIdRow>(
    `
    SELECT id
    FROM engine_v3_job_runs
    WHERE job_name = $1
      AND business_ref_id = $2::uuid
      AND as_of_date <= $3::date
      AND engine_version = $4
      AND status = 'success'
      AND error_json#>>'{metadata,evaluation_cutoff_at}' <= $5::text
    ORDER BY as_of_date DESC, finished_at DESC NULLS LAST, started_at DESC
    LIMIT 1
    `,
    [CALIBRATION_JOB_NAME, input.businessId, input.asOf, ENGINE_VERSION,
      input.evaluationCutoffAt],
  );

  return toStringOrNull(row?.id);
}

async function insertJobRun(input: {
  businessId: string;
  asOf: string;
  status: JobStatus | "running";
  dependencyRunId: string | null;
  durationMs?: number;
  rowCount?: number;
  errorMessage?: string;
  errorJson?: unknown;
}) {
  const [row] = await getDb().query<JobRunIdRow>(
    `
    INSERT INTO engine_v3_job_runs (
      job_name, business_ref_id, business_id, as_of_date, engine_version,
      status, dependency_run_id, finished_at, duration_ms, row_count,
      error_message, error_json
    )
    SELECT
      $1, $2::uuid, $3, $4::date, $5,
      $6, $7::uuid, CASE WHEN $6 = 'running' THEN NULL ELSE now() END,
      $8::integer, $9::integer, $10, $11::jsonb
    ${LEGACY_JOB_RUN_OWNER_ADMISSION_SQL}
    RETURNING id
    `,
    [
      JOB_NAME,
      input.businessId,
      input.businessId,
      input.asOf,
      ENGINE_VERSION,
      input.status,
      input.dependencyRunId,
      input.durationMs ?? null,
      input.rowCount ?? null,
      input.errorMessage ?? null,
      input.errorJson === undefined ? null : JSON.stringify(input.errorJson),
    ],
  );

  const id = toStringOrNull(row?.id);
  if (id === null) {
    throw new LegacyJobOwnerAdmissionRefused();
  }
  return id;
}

/**
 * One account decision profile per distinct physical ad account these lifecycle
 * rows belong to, each resolved with its MEASURED reads scoped to that account.
 *
 * WHY. Every row this job writes carries a `provider_account_id`, and the
 * profile decides two things stored on it: the winner-memory spend and purchase
 * floors that `computeFatigue` reads, and the account funnel pack
 * `computeFunnelDiagnosis` compares the creative's own rates against. Every
 * measured read `resolveAccountDecisionProfile` makes defaults to the
 * business's whole Meta footprint, so one profile for the business means a
 * second ad account's creatives set these floors and baselines.
 *
 * Driven before this change against a migrated database, on a business holding
 * account P (six creatives) and account Q (thirty-two), moving ONLY Q's funnel
 * counts moved P's RETAINED row:
 *
 *   funnel_primary_weak_stage   "none"  ->  "landing_page"
 *   funnel_confidence            1      ->  0.8
 *   site_responsibility_score    0      ->  1
 *   funnel_evidence  ["funnel rates are not below account weak thresholds"]
 *                 -> ["Link-to-ATC 25.00% vs account baseline 43.75%"]
 *
 * P's own funnel counts were untouched, and the 43.75% is Q's — P's own
 * link-to-ATC of 25.00% IS P's account baseline.
 *
 * `AccountScopedDataSource` is the same wrapper the served commercial-anchor
 * panel uses in `app/api/meta/decisions-workspace/route.ts`. It scopes only the
 * measured reads: the target pack, the decision calibration profile and the
 * engine flags stay business-level, because a target ROAS is one commercial
 * policy for the business rather than a per-account setting.
 *
 * `null`, blank and whitespace-only account ids are not accounts and are not
 * resolved here; the caller answers those rows with the business-wide profile,
 * which is the only honest reading when a row names no physical account.
 */
async function resolveProfilesByProviderAccount(input: {
  businessId: string;
  asOf: string;
  evaluationCutoffAt: string;
  flags: EngineV3Flags;
  providerAccountIds: ReadonlyArray<string | null | undefined>;
}): Promise<Map<string, AccountDecisionProfile>> {
  const accounts = [
    ...new Set(
      input.providerAccountIds.flatMap((account) => {
        const trimmed = account?.trim();
        return trimmed ? [trimmed] : [];
      }),
    ),
  ];
  // runLifecycleJob holds one transaction client while resolving these. If a
  // profile fails, Promise.all rejects before sibling profiles finish their
  // queued pg queries and can race the savepoint rollback on that same client.
  const resolved: Array<readonly [string, AccountDecisionProfile]> = [];
  for (const account of accounts) {
    resolved.push([
      account,
      await resolveAccountDecisionProfile({
        businessId: input.businessId,
        asOf: input.asOf,
        dataSource: new AccountScopedDataSource(
              new WarehouseDataSource(input.evaluationCutoffAt),
          account,
        ),
        flags: input.flags,
      }),
    ]);
  }
  return new Map(resolved);
}

async function computeLifecycleRows(input: {
  businessId: string;
  asOf: string;
  evaluationCutoffAt: string;
  jobRunId: string;
  flags: EngineV3Flags;
}): Promise<ComputedLifecycleBatch> {
  const rows = await getDb().query<LifecycleComputationRow>(
    COMPUTE_LIFECYCLE_ROWS_QUERY,
    [input.businessId, input.asOf, Array.from(SUPPORTED_OBJECTIVES), input.evaluationCutoffAt],
  );
  /*
    The rows come first now, because which accounts to resolve is a fact about
    them. Nothing between the two reads depends on the order, and the profile is
    used only to map rows that already exist.
  */
  const profileByAccount = await resolveProfilesByProviderAccount({
    businessId: input.businessId,
    asOf: input.asOf,
    evaluationCutoffAt: input.evaluationCutoffAt,
    flags: input.flags,
    providerAccountIds: rows.map((row) =>
      toStringOrNull(row.provider_account_id),
    ),
  });
  /*
    Resolved only when a row actually needs it: a row that names no physical
    account has nothing to scope to, so it keeps the business-wide reading it
    has always had, and a business whose every row names an account it already
    has a profile for never pays for this read.
  */
  const needsBusinessProfile = rows.some((row) => {
    const account = toStringOrNull(row.provider_account_id)?.trim();
    return !account || !profileByAccount.has(account);
  });
  const businessProfile = needsBusinessProfile
    ? await resolveAccountDecisionProfile({
        businessId: input.businessId,
        asOf: input.asOf,
        dataSource: new WarehouseDataSource(input.evaluationCutoffAt),
        flags: input.flags,
      })
    : null;
  const profileFor = (row: LifecycleComputationRow): AccountDecisionProfile => {
    const account = toStringOrNull(row.provider_account_id)?.trim();
    const scoped = account ? profileByAccount.get(account) : undefined;
    if (scoped) return scoped;
    if (businessProfile === null) {
      // Unreachable: `needsBusinessProfile` above is exactly this condition,
      // computed over the same rows. Named rather than asserted away, because a
      // silent `!` here would be a lie the day the two drift apart.
      throw new Error(
        "Lifecycle job has no decision profile for a row it must map.",
      );
    }
    return businessProfile;
  };
  const computedAt = input.evaluationCutoffAt;
  const firstRow = rows[0];
  const sourceMinDate = toIsoDateOrNull(firstRow?.source_min_date);
  const sourceMaxDate = toIsoDateOrNull(firstRow?.source_max_date);
  const sourceMaxUpdatedAt = toIsoTimestampOrNull(
    firstRow?.source_max_updated_at,
  );

  return {
    rows: rows
      .map((row) =>
        mapLifecycleComputationRow({
          row,
          businessId: input.businessId,
          asOf: input.asOf,
          jobRunId: input.jobRunId,
          computedAt,
          evaluationCutoffAt: input.evaluationCutoffAt,
          profile: profileFor(row),
        }),
      )
      .filter((row): row is LifecycleUpsertRow => row !== null),
    sourceMinDate,
    sourceMaxDate,
    sourceMaxUpdatedAt,
  };
}

async function upsertLifecycleRows(rows: LifecycleUpsertRow[]) {
  if (rows.length === 0) return 0;

  const upserted = await getDb().query<UpsertedLifecycleRow>(
    UPSERT_LIFECYCLE_ROWS_QUERY,
    [JSON.stringify(rows)],
  );
  return upserted.length;
}

function mapLifecycleComputationRow(input: {
  row: LifecycleComputationRow;
  businessId: string;
  asOf: string;
  jobRunId: string;
  computedAt: string;
  evaluationCutoffAt: string;
  profile: AccountDecisionProfile;
}): LifecycleUpsertRow | null {
  const creativeId = toStringOrNull(input.row.creative_id);
  if (creativeId === null) return null;

  const spend28d = toNumberOrNull(input.row.spend_28d) ?? 0;
  const purchases28d = toNumberOrNull(input.row.purchases_28d);
  const purchases7d = toNumberOrNull(input.row.purchases_7d);
  const purchases90d = toNumberOrNull(input.row.last90_purchases);
  const purchaseEvidenceStatus =
    purchases28d !== null && purchases7d !== null && purchases90d !== null
      ? "verified" : "unverified";
  const purchaseValue28d = toNumberOrNull(input.row.purchase_value_28d);
  const impressions28d = toIntegerOrNull(input.row.impressions_28d);
  const linkClicks28d = toIntegerOrNull(input.row.link_clicks_28d);
  const ctr28d = toNumberOrNull(input.row.ctr_28d);
  const roas28d = toNumberOrNull(input.row.roas_28d);
  const cpa28d = toNumberOrNull(input.row.cpa_28d);
  const frequency28d = toNumberOrNull(input.row.frequency_28d);
  const targetRoas = toNumberOrNull(input.row.target_roas);
  const breakevenRoas = toNumberOrNull(input.row.breakeven_roas);
  const cpm28d = toNumberOrNull(input.row.cpm_28d);
  const outboundClicks28d = toIntegerOrNull(input.row.outbound_clicks_28d);
  const landingPageViews28d = toIntegerOrNull(input.row.landing_page_views_28d);
  const addToCart28d = toIntegerOrNull(input.row.add_to_cart_28d);
  const initiateCheckout28d = toIntegerOrNull(input.row.initiate_checkout_28d);
  const thumbstop28d = toNumberOrNull(input.row.thumbstop_28d);
  const video25Rate28d = toNumberOrNull(input.row.video25_rate_28d);
  const video50Rate28d = toNumberOrNull(input.row.video50_rate_28d);
  const video75Rate28d = toNumberOrNull(input.row.video75_rate_28d);
  const video100Rate28d = toNumberOrNull(input.row.video100_rate_28d);
  const qualityRanking = toMetaRanking(input.row.quality_ranking);
  const engagementRateRanking = toMetaRanking(
    input.row.engagement_rate_ranking,
  );
  const conversionRateRanking = toMetaRanking(
    input.row.conversion_rate_ranking,
  );
  const creativeFormat = toCreativeFormat(input.row.creative_format);
  const ageDays = toIntegerOrNull(input.row.age_days);
  const activeDays30d = toIntegerOrNull(input.row.active_days_30d) ?? 0;
  const eligibleForLifecycle =
    ageDays !== null && ageDays >= 7 && activeDays30d >= 5;
  const sourceMaxUpdatedAt = toIsoTimestampOrNull(
    input.row.source_max_updated_at,
  );
  const spendTrajectory30d = eligibleForLifecycle
    ? classifyTrajectory({
        slope30d: toNumberOrNull(input.row.spend_slope_30d),
        meanSpend30d: toNumberOrNull(input.row.mean_spend_30d),
        stdSpend30d: toNumberOrNull(input.row.std_spend_30d),
      })
    : "unknown";

  const peakRoas30d = eligibleForLifecycle
    ? toNumberOrNull(input.row.peak_roas_30d)
    : null;
  const peakRoasDate = eligibleForLifecycle
    ? toIsoDateOrNull(input.row.peak_roas_date)
    : null;
  const daysSincePeak = eligibleForLifecycle
    ? toIntegerOrNull(input.row.days_since_peak)
    : null;
  const peakConfidence = eligibleForLifecycle
    ? clamp01(toNumberOrNull(input.row.peak_confidence))
    : null;
  const recent7dRoas = toNumberOrNull(input.row.roas_7d);
  const lifecyclePosition = eligibleForLifecycle
    ? classifyLifecyclePosition({
        ageDays,
        activeDays30d,
        peakRoas30d,
        daysSincePeak,
        peakConfidence,
        spendTrajectory30d,
        roas28d,
        recent7dRoas,
      })
    : "insufficient_history";
  const computedFatigue = computeFatigue({
    ctr: ctr28d,
    roas: roas28d,
    clickToPurchaseRate:
      purchaseEvidenceStatus === "verified" && purchases28d !== null &&
      purchases28d > 0 && linkClicks28d !== null && linkClicks28d > 0
        ? purchases28d / linkClicks28d
        : null,
    effectiveTargetRoas: targetRoas,
    breakevenRoas,
    // Winner-memory floors from the account profile: without them the
    // decay baseline accepted $0-spend windows and the review-flagged
    // lucky-window defect persisted (the computeFatigue defaults are 0/1).
    winnerMemoryMinSpend: input.profile.thresholds.winnerMemoryMinSpend,
    winnerMemoryMinPurchases: input.profile.thresholds.winnerMemoryMinPurchases,
    historicalWindows: purchaseEvidenceStatus === "verified" ? {
      last14: toHistoricalWindow(input.row, "last14"),
      last30: toHistoricalWindow(input.row, "last30"),
      last90: toHistoricalWindow(input.row, "last90"),
      // D103 closes 90 days. An older day has no complete membership/config
      // proof, so all-history cannot establish a second winner-memory band.
      allHistory: null,
    } : { last14: null, last30: null, last90: null, allHistory: null },
    spendConcentration: null,
    frequency: frequency28d,
    benchmarkRoasStatus: null,
    benchmarkClickToPurchaseStatus: null,
  });
  const fatigue = purchaseEvidenceStatus === "unverified"
    ? {
        ...computedFatigue,
        status: "unknown" as const,
        missingContext: [
          ...computedFatigue.missingContext,
          "Purchase evidence is incomplete in a required lifecycle window",
        ],
      }
    : computedFatigue;
  const funnelCreativeInput: CreativeInput = {
    creativeId,
    creativeName: null,
    businessId: input.businessId,
    campaignId: toStringOrNull(input.row.campaign_id),
    objective: toCampaignObjective(input.row.objective),
    spend: spend28d,
    purchases: purchases28d ?? 0,
    purchaseEvidenceStatus,
    purchaseValue: purchaseValue28d,
    impressions: impressions28d,
    linkClicks: linkClicks28d,
    roas: roas28d,
    cpa: cpa28d,
    ctr: ctr28d,
    frequency: frequency28d,
    recent7dSpend: toNumberOrNull(input.row.spend_7d),
    recent7dPurchases: purchases7d,
    recent7dRoas,
    recent7dImpressions: toIntegerOrNull(input.row.impressions_7d),
    effectiveStatus: null,
    ageDays,
    lastSpendAt: toIsoDateOrNull(input.row.last_active_date),
    policyReason: null,
    dataFreshnessHours: freshnessHours(sourceMaxUpdatedAt, input.evaluationCutoffAt),
    fatigueStatus: fatigue.status,
    targetRoas,
    breakevenRoas,
    lifecyclePosition,
    daysSincePeak,
    peakRoas30d,
    peakConfidence,
    spendTrajectory30d,
    spendSlope7d: eligibleForLifecycle
      ? toNumberOrNull(input.row.spend_slope_7d)
      : null,
    spendSlope30d: eligibleForLifecycle
      ? toNumberOrNull(input.row.spend_slope_30d)
      : null,
    roasSlope7d: eligibleForLifecycle
      ? toNumberOrNull(input.row.roas_slope_7d)
      : null,
    roasSlope30d: eligibleForLifecycle
      ? toNumberOrNull(input.row.roas_slope_30d)
      : null,
    cpm: cpm28d,
    outboundClicks: outboundClicks28d,
    landingPageViews: landingPageViews28d,
    addToCart: addToCart28d,
    initiateCheckout: initiateCheckout28d,
    thumbstop: thumbstop28d,
    video25Rate: video25Rate28d,
    video50Rate: video50Rate28d,
    video75Rate: video75Rate28d,
    video100Rate: video100Rate28d,
    qualityRanking,
    engagementRateRanking,
    conversionRateRanking,
    creativeFormat,
  };
  const funnelDiagnosis = computeFunnelDiagnosis({
    creative: funnelCreativeInput,
    funnelCalibration: input.profile.funnelCalibration,
    profile: input.profile,
  });

  return {
    business_ref_id: input.businessId,
    business_id: toStringOrNull(input.row.business_id) ?? input.businessId,
    provider_account_ref_id: toStringOrNull(input.row.provider_account_ref_id),
    provider_account_id: toStringOrNull(input.row.provider_account_id),
    campaign_id: toStringOrNull(input.row.campaign_id),
    adset_id: toStringOrNull(input.row.adset_id),
    ad_id: toStringOrNull(input.row.ad_id),
    creative_id: creativeId,
    effective_object_story_id: toStringOrNull(
      input.row.effective_object_story_id,
    ),
    post_id: toStringOrNull(input.row.post_id),
    creative_identity_hash: toStringOrNull(input.row.creative_identity_hash),
    as_of_date: input.asOf,
    engine_version: ENGINE_VERSION,
    spend_28d: spend28d,
    purchases_28d: purchases28d,
    purchase_value_28d: purchaseValue28d,
    impressions_28d: impressions28d,
    link_clicks_28d: linkClicks28d,
    roas_28d: roas28d,
    cpa_28d: cpa28d,
    ctr_28d: ctr28d,
    frequency_28d: frequency28d,
    spend_7d: toNumberOrNull(input.row.spend_7d) ?? 0,
    purchases_7d: purchases7d,
    roas_7d: recent7dRoas,
    impressions_7d: toIntegerOrNull(input.row.impressions_7d),
    first_seen_date: toIsoDateOrNull(input.row.first_seen_date),
    last_active_date: toIsoDateOrNull(input.row.last_active_date),
    active_days_30d: activeDays30d,
    age_days: ageDays,
    peak_roas_30d: peakRoas30d,
    peak_roas_date: peakRoasDate,
    days_since_peak: daysSincePeak,
    peak_confidence: peakConfidence,
    // Peak spend/purchases use the same 3-day sum as rolling ROAS, not a single-day value.
    peak_spend_30d: eligibleForLifecycle
      ? toNumberOrNull(input.row.peak_spend_30d)
      : null,
    peak_purchases_30d: eligibleForLifecycle
      ? toNumberOrNull(input.row.peak_purchases_30d)
      : null,
    spend_slope_7d: eligibleForLifecycle
      ? toNumberOrNull(input.row.spend_slope_7d)
      : null,
    spend_slope_30d: eligibleForLifecycle
      ? toNumberOrNull(input.row.spend_slope_30d)
      : null,
    roas_slope_7d: eligibleForLifecycle
      ? toNumberOrNull(input.row.roas_slope_7d)
      : null,
    roas_slope_30d: eligibleForLifecycle
      ? toNumberOrNull(input.row.roas_slope_30d)
      : null,
    spend_trajectory_30d: spendTrajectory30d,
    lifecycle_position: lifecyclePosition,
    fatigue_status: fatigue.status,
    fatigue_confidence: fatigue.confidence,
    fatigue_evidence: {
      evidence: fatigue.evidence,
      missingContext: fatigue.missingContext,
      decays: {
        ctr: fatigue.ctrDecay,
        roas: fatigue.roasDecay,
        c2p: fatigue.clickToPurchaseDecay,
      },
    },
    effective_status: toStringOrNull(input.row.effective_status),
    objective: toStringOrNull(input.row.objective),
    target_roas: targetRoas,
    breakeven_roas: breakevenRoas,
    cpm_28d: cpm28d,
    outbound_clicks_28d: outboundClicks28d,
    landing_page_views_28d: landingPageViews28d,
    add_to_cart_28d: addToCart28d,
    initiate_checkout_28d: initiateCheckout28d,
    thumbstop_28d: thumbstop28d,
    video25_rate_28d: video25Rate28d,
    video50_rate_28d: video50Rate28d,
    video75_rate_28d: video75Rate28d,
    video100_rate_28d: video100Rate28d,
    quality_ranking: qualityRanking,
    engagement_rate_ranking: engagementRateRanking,
    conversion_rate_ranking: conversionRateRanking,
    creative_format: creativeFormat,
    outbound_click_rate_28d: funnelDiagnosis.rates.outboundClickRate,
    link_to_lpv_rate_28d: funnelDiagnosis.rates.linkToLpvRate,
    link_to_atc_rate_28d: funnelDiagnosis.rates.linkToAtcRate,
    lpv_to_atc_rate_28d: funnelDiagnosis.rates.lpvToAtcRate,
    atc_to_ic_rate_28d: funnelDiagnosis.rates.atcToIcRate,
    ic_to_purchase_rate_28d: funnelDiagnosis.rates.icToPurchaseRate,
    atc_to_purchase_rate_28d: funnelDiagnosis.rates.atcToPurchaseRate,
    click_to_purchase_rate_28d: funnelDiagnosis.rates.clickToPurchaseRate,
    funnel_primary_weak_stage: funnelDiagnosis.primaryWeakStage,
    funnel_confidence: funnelDiagnosis.confidence,
    funnel_evidence: funnelDiagnosis.evidence,
    creative_responsibility_score:
      funnelDiagnosis.primaryWeakStage === "upper_funnel" &&
      funnelDiagnosis.creativeResponsible
        ? 1
        : 0,
    site_responsibility_score:
      funnelDiagnosis.primaryWeakStage === "landing_page" ? 1 : 0,
    checkout_responsibility_score:
      funnelDiagnosis.primaryWeakStage === "checkout" ? 1 : 0,
    tracking_anomaly_score:
      funnelDiagnosis.primaryWeakStage === "tracking" ? 1 : null,
    data_freshness_hours: freshnessHours(sourceMaxUpdatedAt, input.evaluationCutoffAt),
    source_max_date: toIsoDateOrNull(input.row.source_max_date),
    source_max_updated_at: sourceMaxUpdatedAt,
    eligible_for_lifecycle: eligibleForLifecycle,
    job_run_id: input.jobRunId,
    input_hash: null,
    computed_at: input.computedAt,
  };
}

function classifyTrajectory(input: {
  slope30d: number | null;
  meanSpend30d: number | null;
  stdSpend30d: number | null;
}): TrajectoryStatus {
  if (input.meanSpend30d === null || input.meanSpend30d <= 0) return "unknown";

  const cv = (input.stdSpend30d ?? 0) / input.meanSpend30d;
  if (cv > 1.5) return "volatile";

  if (input.slope30d === null) return "unknown";
  const significanceThreshold = input.meanSpend30d * 0.05;
  if (input.slope30d > significanceThreshold) return "rising";
  if (input.slope30d < -significanceThreshold) return "falling";
  return "flat";
}

function classifyLifecyclePosition(input: {
  ageDays: number | null;
  activeDays30d: number;
  peakRoas30d: number | null;
  daysSincePeak: number | null;
  peakConfidence: number | null;
  spendTrajectory30d: TrajectoryStatus;
  roas28d: number | null;
  recent7dRoas: number | null;
}): LifecyclePosition {
  if (input.ageDays === null || input.ageDays < 7 || input.activeDays30d < 5) {
    return "insufficient_history";
  }

  if (input.peakRoas30d === null || input.daysSincePeak === null) {
    return "insufficient_history";
  }

  if (input.spendTrajectory30d === "volatile") {
    return "volatile";
  }

  if (
    input.daysSincePeak <= 3 &&
    input.recent7dRoas !== null &&
    input.peakRoas30d > 0 &&
    input.recent7dRoas >= input.peakRoas30d * 0.9
  ) {
    return "rising";
  }

  if (
    input.daysSincePeak <= 7 &&
    input.recent7dRoas !== null &&
    input.peakRoas30d > 0 &&
    input.recent7dRoas >= input.peakRoas30d * 0.85 &&
    input.recent7dRoas <= input.peakRoas30d * 1.1
  ) {
    return "plateau";
  }

  if (
    input.daysSincePeak <= 14 &&
    input.recent7dRoas !== null &&
    input.peakRoas30d > 0 &&
    input.recent7dRoas >= input.peakRoas30d * 0.7
  ) {
    return "closing";
  }

  if (input.daysSincePeak > 14) {
    if (input.spendTrajectory30d === "rising") {
      return "past_peak_natural";
    }
    return "past_peak_unclear";
  }

  return "past_peak_unclear";
}

function toHistoricalWindow(
  row: LifecycleComputationRow,
  prefix: string,
): HistoricalWindow | null {
  const rowCount = toNumberOrNull(row[`${prefix}_row_count`]) ?? 0;
  if (rowCount <= 0) return null;
  const purchases = toNumberOrNull(row[`${prefix}_purchases`]);
  if (purchases === null) return null;

  return {
    spend: toNumberOrNull(row[`${prefix}_spend`]) ?? 0,
    ctr: toNumberOrNull(row[`${prefix}_ctr`]) ?? 0,
    roas: toNumberOrNull(row[`${prefix}_roas`]) ?? 0,
    // The SQL rate is NULL when the window did not measure link clicks
    // completely, and it stays NULL: `HistoricalWindow.clickToPurchaseRate`
    // is `number | null`, and a 0 here would read as a 100% decay wherever a
    // prior14 baseline is supplied.
    clickToPurchaseRate: toNumberOrNull(row[`${prefix}_click_to_purchase_rate`]),
    purchases,
  };
}

function normalizeToken(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
}

function toCampaignObjective(value: unknown): CampaignObjective | null {
  const text = toStringOrNull(value);
  if (text === null) return null;
  return CAMPAIGN_OBJECTIVES.has(text as CampaignObjective)
    ? (text as CampaignObjective)
    : null;
}

function toMetaRanking(value: unknown): MetaRanking | null {
  const text = toStringOrNull(value);
  if (text === null) return null;
  const normalized = normalizeToken(text);
  if (normalized.startsWith("above_average")) return "above_average";
  if (normalized.startsWith("below_average")) return "below_average";
  return META_RANKINGS.has(normalized as MetaRanking)
    ? (normalized as MetaRanking)
    : null;
}

function toCreativeFormat(value: unknown): CreativeFormat | null {
  const text = toStringOrNull(value);
  if (text === null) return null;
  const normalized = normalizeToken(text);
  if (CREATIVE_FORMATS.has(normalized as CreativeFormat)) {
    return normalized as CreativeFormat;
  }
  if (normalized.includes("carousel")) return "carousel";
  if (normalized.includes("catalog")) return "catalog";
  if (normalized.includes("video")) return "video";
  if (normalized.includes("image") || normalized.includes("photo")) {
    return "image";
  }
  return "other";
}

function freshnessHours(timestamp: string | null, evaluationCutoffAt: string) {
  if (timestamp === null) return null;
  const parsed = new Date(timestamp).getTime();
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.floor((Date.parse(evaluationCutoffAt) - parsed) / 3_600_000));
}

function clamp01(value: number | null) {
  if (value === null) return null;
  return Math.max(0, Math.min(1, value));
}

function errorToJson(error: unknown) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return {
    message: String(error),
  };
}

function toNumberOrNull(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toIntegerOrNull(value: unknown): number | null {
  const number = toNumberOrNull(value);
  return number === null ? null : Math.floor(number);
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function toIsoDateOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return formatDateOnly(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const isoDatePrefix = /^\d{4}-\d{2}-\d{2}/.exec(trimmed)?.[0] ?? null;
    if (isoDatePrefix) return isoDatePrefix;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime())
      ? null
      : parsed.toISOString().slice(0, 10);
  }
  return null;
}

function formatDateOnly(value: Date) {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function toIsoTimestampOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}
