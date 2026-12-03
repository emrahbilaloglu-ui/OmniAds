import type {
  SharePayload,
  SharePayloadCreative,
} from "@/components/creatives/shareCreativeTypes";
import { galleryDayNumber, GALLERY_MAX_DAYS } from "@/lib/creative-client-gallery-dates";
import { normalizeCreativeShareToken } from "@/lib/creative-share-link";
import { getDbWithTimeout } from "@/lib/db";
import { runWithDbJitDisabled } from "@/lib/db-jit-scope";
import { buildMetaCreativeDayPurchasesSql } from "@/lib/meta/creative-day-purchase-evidence";
import { META_CREATIVE_DAY_SOURCE_IDENTITY_VERSION } from "@/lib/meta/creatives-types";
import { isSupportedIanaTimeZone } from "@/lib/meta/provider-local-day";

const READ_TIMEOUT_MS = 4_500;
const MAX_SHARED_CREATIVES = 20;
const MIN_REFERENCE_PURCHASES = 10;
const MIN_REFERENCE_DELIVERY_DAYS = 3;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const PROVIDER_CREATIVE_ID = /^\d{1,32}$/;
const ACCOUNT_CURRENCY = /^[A-Z]{3}$/;

export type CreativeClientPerformanceStatus =
  | "meets_target"
  | "below_target"
  | "insufficient_data"
  | "partial_data"
  | "no_target";

export interface CreativeClientPerformance {
  name: string;
  accountName: string | null;
  currency: string | null;
  coverage: { coveredDays: number; requestedDays: number };
  creatives: Array<{
    id: string;
    name: string;
    format: string | null;
    thumbnailUrl: string | null;
    videoUrl: string | null;
    impressions: number | null;
    spend: number | null;
    purchases: number | null;
    cpa: number | null;
    roas: number | null;
    deliveryDays: number;
    firstDeliveryDate: string | null;
    status: CreativeClientPerformanceStatus;
    target: { metric: "cpa" | "roas"; value: number } | null;
  }>;
}

const SELECTED_ACCOUNT_SQL = `
  SELECT business.id, binding.provider_account_id, account.account_name, account.timezone
    FROM businesses business
    JOIN business_provider_accounts binding
      ON binding.business_id = business.id::text
     AND binding.provider = 'meta' AND binding.is_selected
    JOIN provider_accounts account
      ON account.id = binding.provider_account_ref_id AND account.provider = 'meta'
     AND account.external_account_id = binding.provider_account_id
   WHERE business.id = $1::uuid AND binding.provider_account_id = $2::text
     AND NOT EXISTS (
       SELECT 1 FROM business_deletion_jobs removal
        WHERE removal.business_ref_id = business.id AND removal.hidden_at IS NOT NULL
     )
`;

export async function getCreativeClientAccountContext(input: {
  businessId: string;
  providerAccountId: string;
}): Promise<{ timeZone: string; accountName: string | null } | null> {
  if (!UUID.test(input.businessId) || !input.providerAccountId) return null;
  const sql = getDbWithTimeout(READ_TIMEOUT_MS);
  const rows = await sql.query<{ account_name: string | null; timezone: unknown }>(
    SELECTED_ACCOUNT_SQL,
    [input.businessId, input.providerAccountId],
  );
  const row = rows[0];
  if (rows.length !== 1 || !isSupportedIanaTimeZone(row?.timezone)) return null;
  return { timeZone: row.timezone.trim(), accountName: row.account_name?.trim() || null };
}

function requestedDays(startDate: string, endDate: string): number | null {
  const start = galleryDayNumber(startDate);
  const end = galleryDayNumber(endDate);
  if (start === null || end === null) return null;
  const days = end - start + 1;
  return days > 0 && days <= GALLERY_MAX_DAYS ? days : null;
}

function sharedCreativeSelections(share: SharePayload) {
  const gallery = share.gallery;
  if (gallery?.version !== 1 || !Array.isArray(gallery.creativeScopes) ||
      share.creatives.length === 0 || share.creatives.length > MAX_SHARED_CREATIVES ||
      gallery.creativeScopes.length !== share.creatives.length) return null;
  const scopes = new Map(gallery.creativeScopes.map((item) => [item.shareCreativeId, item.providerCreativeIds]));
  if (scopes.size !== share.creatives.length) return null;
  const seen = new Set<string>();
  const providerIds: string[] = [];
  for (const creative of share.creatives) {
    const ids = scopes.get(creative.id);
    if (!Array.isArray(ids) || ids.length !== 1) return null;
    const id = ids[0];
    if (typeof id !== "string" || !PROVIDER_CREATIVE_ID.test(id) || seen.has(id)) return null;
    scopes.delete(creative.id);
    seen.add(id);
    providerIds.push(id);
  }
  return { gallery, providerIds };
}

const PURCHASES_SQL = buildMetaCreativeDayPurchasesSql({
  payloadExpression: "fact.payload_json",
  conversionsExpression: "fact.conversions",
});

const READ_PERFORMANCE_SQL = `
  WITH selected_account AS MATERIALIZED (${SELECTED_ACCOUNT_SQL}),
  authorized AS MATERIALIZED (
    SELECT account.*
      FROM selected_account account
      JOIN creative_share_snapshots share
        ON share.business_id = account.id
       AND share.provider_account_id = account.provider_account_id
     WHERE share.token = $3 AND share.revoked_at IS NULL AND share.expires_at > now()
       AND share.payload->>'audience' = 'buyer'
       AND share.payload->'gallery' = $7::jsonb
       AND (SELECT count(*) FROM selected_account) = 1
  ),
  account_days AS MATERIALIZED (
    SELECT daily.date, daily.account_currency,
           (daily.spend <> 0 OR daily.impressions <> 0 OR daily.clicks <> 0
             OR daily.conversions <> 0 OR daily.revenue <> 0) AS has_reporting_activity
      FROM authorized
      JOIN meta_account_daily daily
        ON daily.business_id = $1::text AND daily.provider_account_id = $2::text
     WHERE daily.date BETWEEN $4::date AND $5::date
       AND daily.truth_state = 'finalized' AND daily.validation_status = 'passed'
  ),
  selections AS (
    SELECT (position - 1)::int AS card_index, creative_id
      FROM unnest($6::text[]) WITH ORDINALITY AS item(creative_id, position)
  ),
  facts AS MATERIALIZED (
    SELECT selection.card_index, fact.date, fact.account_currency, fact.spend, fact.impressions,
           fact.revenue, ${PURCHASES_SQL} AS purchases,
           COALESCE(account_days.has_reporting_activity, false) AS active_account_day,
           (fact.spend > 0 OR fact.impressions > 0) AS has_delivery,
           (fact.spend <> 0 OR fact.impressions <> 0 OR fact.clicks <> 0
             OR fact.conversions <> 0 OR fact.revenue <> 0) AS has_reporting_activity,
           COALESCE(
             fact.payload_json->>'source_identity_version' = $8
             AND fact.payload_json->>'source_membership_scope' = 'all_provider_ad_days'
             AND fact.payload_json->>'source_economics_provenance' = 'finalized_meta_ad_daily'
             AND fact.payload_json->'source_ad_ids_complete' = 'true'::jsonb
             AND CASE WHEN jsonb_typeof(fact.payload_json->'source_ad_ids') = 'array'
                 THEN jsonb_array_length(fact.payload_json->'source_ad_ids') > 0
                   AND jsonb_array_length(fact.payload_json->'source_ad_ids')::text =
                       fact.payload_json->>'associated_ads_count'
                 ELSE false END
             AND fact.payload_json->'source_creative_ids' = jsonb_build_array(fact.creative_id),
             false
           ) AS verified
      FROM selections selection
      CROSS JOIN authorized
      JOIN meta_creative_daily fact
        ON fact.business_id = $1::text AND fact.provider_account_id = $2::text
       AND fact.creative_id = selection.creative_id
      LEFT JOIN account_days ON account_days.date = fact.date
     WHERE fact.date BETWEEN $4::date AND $5::date
  ),
  confirmed_zero_days AS (
    SELECT date FROM account_days account_day WHERE NOT account_day.has_reporting_activity
      AND NOT EXISTS (SELECT 1 FROM facts WHERE facts.date = account_day.date AND facts.has_reporting_activity)
  ),
  covered_days AS (
    SELECT date FROM facts WHERE verified
    UNION
    SELECT date FROM confirmed_zero_days
  ),
  coverage AS (
    SELECT (SELECT count(*) FROM covered_days) AS covered_days,
           (SELECT count(*) FROM confirmed_zero_days) AS zero_account_days,
           (SELECT count(*) FROM account_days WHERE has_reporting_activity) AS active_account_days
  ),
  currencies AS (
    SELECT CASE WHEN count(DISTINCT code) = 1 AND bool_and(code ~ '^[A-Z]{3}$')
                THEN min(code) END AS currency
      FROM (
        SELECT upper(btrim(account_currency)) AS code FROM account_days
        UNION ALL
        SELECT upper(btrim(account_currency)) FROM facts WHERE verified
      ) currency_source
  ),
  totals AS (
    SELECT card_index,
           count(*) FILTER (WHERE verified) AS verified_facts,
           count(*) FILTER (WHERE NOT verified AND has_reporting_activity) AS unverified_facts,
           count(DISTINCT facts.date) FILTER (WHERE verified AND active_account_day) AS observed_active_days,
           count(DISTINCT facts.date) FILTER (WHERE verified AND zero_day.date IS NULL) AS verified_nonzero_days,
           count(DISTINCT facts.date) FILTER (WHERE verified AND has_delivery) AS delivery_days,
           min(facts.date) FILTER (WHERE verified AND has_delivery)::text AS first_delivery_date,
           sum(impressions) FILTER (WHERE verified) AS impressions,
           sum(spend) FILTER (WHERE verified) AS spend,
           CASE WHEN count(*) FILTER (WHERE verified AND has_reporting_activity AND purchases IS NULL) = 0
                THEN sum(purchases) FILTER (WHERE verified) END AS purchases,
           CASE WHEN count(*) FILTER (WHERE verified AND has_reporting_activity AND purchases IS NULL) = 0
                THEN sum(revenue) FILTER (WHERE verified) END AS revenue
      FROM facts LEFT JOIN confirmed_zero_days zero_day ON zero_day.date = facts.date
     GROUP BY card_index
  )
  SELECT authorized.account_name, coverage.*, currencies.currency, totals.*
    FROM authorized CROSS JOIN coverage CROSS JOIN currencies
    LEFT JOIN totals ON true
`;

type AggregateRow = {
  account_name: string | null;
  covered_days: string | number;
  zero_account_days: string | number;
  active_account_days: string | number;
  currency: string | null;
  card_index: number | null;
  verified_facts: string | number | null;
  unverified_facts: string | number | null;
  observed_active_days: string | number | null;
  verified_nonzero_days: string | number | null;
  delivery_days: string | number | null;
  first_delivery_date: string | null;
  impressions: string | number | null;
  spend: string | number | null;
  purchases: string | number | null;
  revenue: string | number | null;
};

function metric(value: string | number | null | undefined): number | null {
  if (value == null || value === "") return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

function divide(value: number | null, by: number | null): number | null {
  return value !== null && by !== null && by > 0 ? metric(value / by) : null;
}

function applicableCpaReference(
  reference: NonNullable<SharePayload["gallery"]>["cpaReference"],
  currency: string | null,
  startDate: string,
  endDate: string,
) {
  if (!reference || !currency || reference.currency !== currency ||
      !Number.isFinite(reference.value) || reference.value <= 0 || reference.value > 1_000_000_000) return null;
  if (requestedDays(reference.startDate, reference.endDate) === null ||
      reference.startDate > startDate || reference.endDate < endDate) return null;
  const currencyDisplay = new Intl.NumberFormat("en-US", { style: "currency", currency });
  const display = new Intl.NumberFormat("en-US", {
    useGrouping: false,
    maximumFractionDigits: currencyDisplay.resolvedOptions().maximumFractionDigits,
  });
  return { value: reference.value, display };
}

function performanceStatus(input: {
  partial: boolean;
  anyFacts: boolean;
  reference: ReturnType<typeof applicableCpaReference>;
  cpa: number | null;
  purchases: number | null;
  deliveryDays: number;
}): CreativeClientPerformanceStatus {
  const { partial, anyFacts, reference, cpa, purchases, deliveryDays } = input;
  if (partial) return "partial_data";
  if (!anyFacts) return "insufficient_data";
  if (reference === null) return "no_target";
  if (cpa === null || cpa <= 0 || purchases === null ||
      !Number.isSafeInteger(purchases) || purchases < MIN_REFERENCE_PURCHASES ||
      deliveryDays < MIN_REFERENCE_DELIVERY_DAYS) return "insufficient_data";
  // Compare amounts at the same currency precision displayed to the viewer.
  return Number(reference.display.format(cpa)) <= Number(reference.display.format(reference.value))
    ? "meets_target" : "below_target";
}

function mediaUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.includes("\\")) return trimmed;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function creativeMedia(creative: SharePayloadCreative) {
  return {
    thumbnailUrl: mediaUrl(creative.preview?.poster_url) ??
      mediaUrl(creative.preview?.image_url) ??
      mediaUrl(creative.cachedThumbnailUrl) ??
      mediaUrl(creative.thumbnailUrl),
    videoUrl: creative.preview?.render_mode === "video"
      ? mediaUrl(creative.preview.video_url) : null,
  };
}

export async function readCreativeClientPerformance(input: {
  share: SharePayload;
  startDate: string;
  endDate: string;
}): Promise<CreativeClientPerformance | null> {
  const { share, startDate, endDate } = input;
  const { businessId, providerAccountId } = share;
  const days = requestedDays(startDate, endDate);
  const token = normalizeCreativeShareToken(share.token);
  if (!days || !token || share.audience !== "buyer" || !businessId ||
      !UUID.test(businessId) || !providerAccountId) return null;
  const selections = sharedCreativeSelections(share);
  if (!selections) return null;
  const sql = getDbWithTimeout(READ_TIMEOUT_MS);
  const rows = await runWithDbJitDisabled(() => sql.query<AggregateRow>(
    READ_PERFORMANCE_SQL,
    [businessId, providerAccountId, token, startDate, endDate, selections.providerIds,
      JSON.stringify(selections.gallery), META_CREATIVE_DAY_SOURCE_IDENTITY_VERSION],
  ));
  const context = rows[0];
  if (!context) return null;
  const byCard = new Map(rows.map((row) => [row.card_index, row]));
  const coveredDays = metric(context.covered_days) ?? 0;
  const activeAccountDays = metric(context.active_account_days) ?? 0;
  const zeroAccountDays = metric(context.zero_account_days) ?? 0;
  const noAccountDelivery = zeroAccountDays === days;
  const currency = context.currency && ACCOUNT_CURRENCY.test(context.currency) ? context.currency : null;
  const sharedMetrics = new Set(share.metrics);
  const reference = sharedMetrics.has("cpa") && sharedMetrics.has("purchases") && sharedMetrics.has("spend")
    ? applicableCpaReference(selections.gallery.cpaReference, currency, startDate, endDate) : null;

  return {
    name: share.title,
    accountName: context.account_name?.trim() || null,
    currency,
    coverage: { coveredDays, requestedDays: days },
    creatives: share.creatives.map((creative, index) => {
      const row = byCard.get(index);
      const spend = currency ? metric(row?.spend) ?? (noAccountDelivery ? 0 : null) : null;
      const purchases = metric(row?.purchases);
      const revenue = currency ? metric(row?.revenue) : null;
      const cpa = sharedMetrics.has("cpa") ? divide(spend, purchases) : null;
      const deliveryDays = metric(row?.delivery_days) ?? 0;
      const anyFacts = (metric(row?.verified_facts) ?? 0) > 0;
      // Gallery coverage is a union. Another card reporting on a day cannot
      // support a target comparison for this card.
      const cardCoveredDays = (metric(row?.verified_nonzero_days) ?? 0) + zeroAccountDays;
      const partial = coveredDays < days || (metric(row?.unverified_facts) ?? 0) > 0 ||
        (metric(row?.observed_active_days) ?? 0) < activeAccountDays ||
        cardCoveredDays < days;
      return {
        id: `c${index + 1}`,
        name: creative.name,
        format: creative.format,
        ...creativeMedia(creative),
        impressions: sharedMetrics.has("impressions")
          ? metric(row?.impressions) ?? (noAccountDelivery ? 0 : null) : null,
        spend: sharedMetrics.has("spend") ? spend : null,
        purchases: sharedMetrics.has("purchases") ? purchases : null,
        cpa,
        roas: sharedMetrics.has("roas") ? divide(revenue, spend) : null,
        deliveryDays,
        firstDeliveryDate: row?.first_delivery_date ?? null,
        status: performanceStatus({ partial, anyFacts, reference, cpa, purchases, deliveryDays }),
        target: reference !== null && !partial ? { metric: "cpa", value: reference.value } : null,
      };
    }),
  };
}
