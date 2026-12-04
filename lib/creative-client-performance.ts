import type {
  SharePayload,
  SharePayloadCreative,
} from "@/components/creatives/shareCreativeTypes";
import { createHmac } from "node:crypto";
import { galleryDayNumber, GALLERY_MAX_DAYS } from "@/lib/creative-client-gallery-dates";
import { normalizeCreativeShareToken } from "@/lib/creative-share-link";
import { getDbWithTimeout } from "@/lib/db";
import { runWithDbJitDisabled } from "@/lib/db-jit-scope";
import { creativeDaySourceMembershipSql } from "@/lib/meta/creative-day-decision-admission";
import { buildMetaCreativeDayPurchasesSql } from "@/lib/meta/creative-day-purchase-evidence";
import { classifyDecisionDateFallback } from "@/lib/meta/decision-date-fallback";
import { isSupportedIanaTimeZone } from "@/lib/meta/provider-local-day";

const READ_TIMEOUT_MS = 4_500;
const AUTHORIZATION_TIMEOUT_MS = 900;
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
  | "period_unavailable"
  | "no_target";

export interface CreativeClientPerformance {
  name: string;
  accountName: string | null;
  currency: string | null;
  coverage: { coveredDays: number; requestedDays: number; accountDays: number; reconciledDays: number };
  ranking?: { coveredDays: number; requestedDays: number; comparedCreatives: number; unavailable?: true };
  creatives: Array<{
    id: string;
    name: string;
    format: string | null;
    thumbnailUrl: string | null;
    videoUrl: string | null;
    headline?: string | null;
    rankingGroup?: "low_cpa" | "high_cpa" | "spent_no_purchase" | "sample";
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

const activeFact = (alias: "daily" | "ad" | "creative" | "fact") => `(
  ${alias}.spend <> 0 OR ${alias}.impressions <> 0 OR ${alias}.clicks <> 0
  OR ${alias}.conversions <> 0 OR ${alias}.revenue <> 0
)`;

const normalCreative = (scope: string, economics: string) => `(
  ${scope} = 'all_provider_ad_days' AND ${economics} = 'finalized_meta_ad_daily'
)`;

const repairedCreative = (scope: string) => `${scope} = 'decision_bearing_ad_days'`;

const AUTHORIZED_GALLERY_SQL = `
  selected_account AS MATERIALIZED (${SELECTED_ACCOUNT_SQL}),
  authorized AS MATERIALIZED (
    SELECT account.*
      FROM selected_account account
      JOIN creative_share_snapshots share
        ON share.business_id = account.id
       AND share.provider_account_id = account.provider_account_id
     WHERE share.token = $3 AND share.revoked_at IS NULL AND share.expires_at > now()
       AND share.payload->>'audience' = 'buyer'
       AND share.payload->'gallery' = $4::jsonb
       AND (SELECT count(*) FROM selected_account) = 1
  )
`;

const RECONCILED_CREATIVE_DAYS_SQL = `
  WITH ${AUTHORIZED_GALLERY_SQL},
  account_days AS MATERIALIZED (
    SELECT daily.date, daily.account_currency, daily.account_timezone,
           ${activeFact("daily")} AS has_reporting_activity
      FROM authorized
      JOIN meta_account_daily daily
        ON daily.business_id = $1::text AND daily.provider_account_id = $2::text
     WHERE daily.date BETWEEN $5::date AND $6::date
       AND daily.truth_state = 'finalized' AND daily.validation_status = 'passed'
  ),
  supported_time_zones AS MATERIALIZED (
    SELECT DISTINCT name FROM pg_timezone_names
  ),
  published_ad_days AS MATERIALIZED (
    SELECT published.day AS date, published.published_by_run_id AS run_id,
           slice.staged_row_count, daily.account_currency, daily.account_timezone,
           daily.has_reporting_activity AS account_has_activity
      FROM account_days daily
      JOIN supported_time_zones zone ON zone.name = daily.account_timezone
      JOIN meta_authoritative_publication_pointers published
        ON published.business_id = $1::text AND published.provider_account_id = $2::text
       AND published.day = daily.date AND published.surface = 'ad_daily'
      JOIN meta_authoritative_slice_versions slice
        ON slice.id = published.active_slice_version_id
       AND slice.business_id = published.business_id AND slice.provider_account_id = published.provider_account_id
       AND slice.day = published.day AND slice.surface = published.surface
       AND slice.source_run_id = published.published_by_run_id
      JOIN meta_authoritative_source_manifests manifest
        ON manifest.id = slice.manifest_id
       AND manifest.business_id = published.business_id AND manifest.provider_account_id = published.provider_account_id
       AND manifest.day = published.day AND manifest.run_id = slice.source_run_id
       AND manifest.account_timezone = daily.account_timezone
     WHERE slice.state = 'finalized_verified' AND slice.truth_state = 'finalized'
       AND slice.validation_status = 'passed' AND slice.status = 'published'
       AND slice.staged_row_count BETWEEN 0 AND 2000
       AND manifest.fetch_status = 'completed'
       AND manifest.completed_at >= ((daily.date + 1)::timestamp AT TIME ZONE zone.name)
       AND manifest.created_at <= now() AND manifest.updated_at <= now()
       AND slice.created_at <= now() AND slice.updated_at <= now()
       AND published.created_at <= now() AND published.updated_at <= now()
       AND manifest.completed_at <= slice.published_at
       AND slice.published_at <= published.published_at AND published.published_at <= now()
       AND (NOT daily.has_reporting_activity OR EXISTS (
         SELECT 1 FROM meta_creative_daily candidate
         WHERE candidate.business_id = $1::text AND candidate.provider_account_id = $2::text
           AND candidate.date = daily.date AND ${creativeDaySourceMembershipSql("candidate")}
       ))
  ),
  published_ads AS MATERIALIZED (
    SELECT ad.date, ad.ad_id, ad.spend, ad.impressions, ad.clicks, ad.conversions, ad.revenue,
           ${activeFact("ad")} AS has_activity,
           COALESCE(ad.source_run_id = day.run_id AND ad.truth_state = 'finalized'
             AND ad.validation_status = 'passed' AND ad.finalized_at <= now()
             AND ad.created_at <= now() AND ad.updated_at <= now()
             AND ad.account_currency = day.account_currency AND ad.account_timezone = day.account_timezone,
             false) AS verified
      FROM published_ad_days day
      JOIN meta_ad_daily ad
        ON ad.business_id = $1::text AND ad.provider_account_id = $2::text AND ad.date = day.date
  ),
  ad_counts AS (
    SELECT date, count(*) AS row_count, count(*) FILTER (WHERE NOT verified) AS invalid_count,
           count(*) FILTER (WHERE has_activity) AS active_count
      FROM published_ads GROUP BY date
  ),
  complete_ad_days AS MATERIALIZED (
    SELECT day.* FROM published_ad_days day
    LEFT JOIN ad_counts ads ON ads.date = day.date
    WHERE COALESCE(ads.row_count, 0) = day.staged_row_count AND COALESCE(ads.invalid_count, 0) = 0
      AND day.account_has_activity = (COALESCE(ads.active_count, 0) > 0)
  ),
  day_creatives AS MATERIALIZED (
    SELECT creative.date, creative.creative_id, creative.spend, creative.impressions,
           creative.clicks, creative.conversions, creative.revenue,
           proof.source_ad_ids AS members,
           COALESCE(${creativeDaySourceMembershipSql("creative", "proof")}
             AND (${normalCreative("proof.source_membership_scope", "proof.source_economics_provenance")}
               OR ${repairedCreative("proof.source_membership_scope")})
             AND creative.created_at <= now() AND creative.updated_at <= now()
             AND creative.account_currency = day.account_currency
             AND creative.account_timezone = day.account_timezone, false) AS verified
      FROM complete_ad_days day
      JOIN meta_creative_daily creative
        ON creative.business_id = $1::text AND creative.provider_account_id = $2::text
       AND creative.date = day.date
      CROSS JOIN LATERAL jsonb_to_record(
        CASE WHEN jsonb_typeof(creative.payload_json) = 'object' THEN creative.payload_json ELSE '{}'::jsonb END
      ) proof(source_ad_ids jsonb, source_creative_ids jsonb, associated_ads_count text,
              source_identity_version text, source_ad_ids_complete text, source_membership_scope text,
              source_economics_provenance text)
     WHERE ${activeFact("creative")}
  ),
  members AS MATERIALIZED (
    SELECT day.date, day.creative_id, member.ad_id
      FROM day_creatives day
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN day.verified THEN day.members ELSE '[]'::jsonb END
      ) member(ad_id)
  ),
  member_counts AS (
    SELECT date, ad_id, count(*) AS memberships FROM members GROUP BY date, ad_id
  ),
  creative_member_totals AS (
    SELECT member.date, member.creative_id,
           count(*) FILTER (WHERE ad.ad_id IS NULL) AS missing_ads,
           sum(ad.spend) AS spend, sum(ad.impressions) AS impressions, sum(ad.clicks) AS clicks,
           sum(ad.conversions) AS conversions, sum(ad.revenue) AS revenue
      FROM members member
      LEFT JOIN published_ads ad ON ad.date = member.date AND ad.ad_id = member.ad_id
      GROUP BY member.date, member.creative_id
  ),
  failed_reconciliation AS (
    SELECT ad.date FROM published_ads ad LEFT JOIN member_counts counted
      ON counted.date = ad.date AND counted.ad_id = ad.ad_id
    WHERE (ad.has_activity AND COALESCE(counted.memberships, 0) <> 1) OR counted.memberships > 1
    UNION
    SELECT creative.date FROM day_creatives creative
    LEFT JOIN creative_member_totals totals
      ON totals.date = creative.date AND totals.creative_id = creative.creative_id
    WHERE NOT creative.verified OR totals.missing_ads IS DISTINCT FROM 0
       OR NOT COALESCE(ABS(totals.spend - creative.spend) <= 0.000001
         AND ABS(totals.conversions - creative.conversions) <= 0.000001
         AND ABS(totals.revenue - creative.revenue) <= 0.000001
         AND totals.impressions = creative.impressions AND totals.clicks = creative.clicks, false)
  ),
  reconciled_days AS MATERIALIZED (
    SELECT day.date FROM complete_ad_days day
    WHERE NOT EXISTS (SELECT 1 FROM failed_reconciliation failed WHERE failed.date = day.date)
  )
`;

const READ_PERFORMANCE_SQL = `
  ${RECONCILED_CREATIVE_DAYS_SQL},
  selections AS (
    SELECT (position - 1)::int AS card_index, creative_id
      FROM unnest($7::text[]) WITH ORDINALITY AS item(creative_id, position)
  ),
  facts AS MATERIALIZED (
    SELECT selection.card_index, fact.date, fact.account_currency, fact.spend, fact.impressions,
           fact.revenue, ${PURCHASES_SQL} AS purchases,
           reconciled_days.date IS NOT NULL AS day_reconciled,
           (fact.spend > 0 OR fact.impressions > 0) AS has_delivery,
           ${activeFact("fact")} AS has_reporting_activity,
           COALESCE(
             ${creativeDaySourceMembershipSql("fact")}
             AND fact.created_at <= now() AND fact.updated_at <= now()
             AND (${normalCreative("fact.payload_json->>'source_membership_scope'", "fact.payload_json->>'source_economics_provenance'")} OR
               (${repairedCreative("fact.payload_json->>'source_membership_scope'")} AND reconciled_days.date IS NOT NULL)),
             false
           ) AS verified
      FROM selections selection
      CROSS JOIN authorized
      JOIN meta_creative_daily fact
        ON fact.business_id = $1::text AND fact.provider_account_id = $2::text
       AND fact.creative_id = selection.creative_id
      LEFT JOIN reconciled_days ON reconciled_days.date = fact.date
     WHERE fact.date BETWEEN $5::date AND $6::date
  ),
  covered_days AS (
    SELECT date FROM facts WHERE verified
    UNION
    SELECT date FROM reconciled_days
  ),
  coverage AS (
    SELECT (SELECT count(*) FROM covered_days) AS covered_days,
           (SELECT count(*) FROM account_days) AS account_days,
           (SELECT count(*) FROM reconciled_days) AS reconciled_days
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
           count(DISTINCT facts.date) FILTER (WHERE verified AND NOT day_reconciled) AS independently_verified_days,
           count(DISTINCT facts.date) FILTER (WHERE verified AND has_delivery) AS delivery_days,
           min(facts.date) FILTER (WHERE verified AND has_delivery)::text AS first_delivery_date,
           sum(impressions) FILTER (WHERE verified) AS impressions,
           sum(spend) FILTER (WHERE verified) AS spend,
           CASE WHEN count(*) FILTER (WHERE verified AND has_reporting_activity AND purchases IS NULL) = 0
                THEN sum(purchases) FILTER (WHERE verified) END AS purchases,
           CASE WHEN count(*) FILTER (WHERE verified AND has_reporting_activity AND purchases IS NULL) = 0
                THEN sum(revenue) FILTER (WHERE verified) END AS revenue
      FROM facts GROUP BY card_index
  )
  SELECT authorized.account_name, coverage.*, currencies.currency, totals.*
    FROM authorized CROSS JOIN coverage CROSS JOIN currencies
    LEFT JOIN totals ON true
`;

const MIN_RANKING_PURCHASES = 3;
const RANKING_SECTION_LIMIT = 3;

const READ_ACCOUNT_RANKING_SQL = `
  ${RECONCILED_CREATIVE_DAYS_SQL},
  ranking_coverage AS (
    SELECT (SELECT count(*) FROM reconciled_days) AS covered_days, count(*) AS account_days,
           CASE WHEN count(DISTINCT code) = 1 AND bool_and(code ~ '^[A-Z]{3}$') THEN min(code) END AS currency
      FROM (SELECT upper(btrim(account_currency)) AS code FROM account_days) codes
  ),
  ranking_facts AS MATERIALIZED (
    SELECT fact.creative_id, fact.date, fact.impressions, fact.spend,
           ${PURCHASES_SQL} AS purchases,
           upper(btrim(fact.objective)) = 'OUTCOME_SALES' AS sales,
           COALESCE(upper(btrim(fact.objective)) IN (
             'OUTCOME_AWARENESS', 'OUTCOME_TRAFFIC', 'OUTCOME_ENGAGEMENT', 'OUTCOME_LEADS',
             'OUTCOME_APP_PROMOTION', 'LEAD_GENERATION', 'BRAND_AWARENESS', 'REACH', 'LINK_CLICKS',
             'POST_ENGAGEMENT', 'VIDEO_VIEWS', 'PAGE_LIKES', 'APP_INSTALLS', 'MESSAGES'
           ), false) AS known_non_purchase_objective,
           NULLIF(btrim(fact.creative_name), '') AS name,
           NULLIF(btrim(fact.headline), '') AS headline
      FROM reconciled_days day
      JOIN meta_creative_daily fact
        ON fact.business_id = $1::text AND fact.provider_account_id = $2::text AND fact.date = day.date
     WHERE ${activeFact("fact")} AND fact.creative_id ~ '^[0-9]{1,32}$'
  ),
  creative_totals AS MATERIALIZED (
    SELECT creative_id, sum(impressions) AS impressions, sum(spend) AS spend,
           CASE WHEN count(purchases) = count(*) THEN sum(purchases) END AS purchases,
           bool_and(COALESCE(sales, false)) AS sales,
           bool_or(known_non_purchase_objective) AS has_non_purchase_objective,
           count(*) FILTER (WHERE impressions > 0 OR spend > 0) AS delivery_days,
           (array_agg(name ORDER BY date DESC) FILTER (WHERE name IS NOT NULL))[1] AS name,
           (array_agg(headline ORDER BY date DESC) FILTER (WHERE headline IS NOT NULL))[1] AS headline
      FROM ranking_facts GROUP BY creative_id
  ),
  eligible_cpa AS MATERIALIZED (
    SELECT creative_id, spend / purchases AS cpa, purchases
      FROM creative_totals CROSS JOIN ranking_coverage
     WHERE ranking_coverage.currency IS NOT NULL AND spend > 0 AND spend < 'Infinity'::float8
       AND purchases >= ${MIN_RANKING_PURCHASES} AND NOT has_non_purchase_objective
  ),
  benchmark AS (
    SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY cpa) AS median_cpa FROM eligible_cpa
  ),
  classified AS (
    SELECT total.*, eligible.cpa AS ranked_cpa,
           CASE
             WHEN eligible.cpa < benchmark.median_cpa THEN 'low_cpa'
             WHEN eligible.cpa > benchmark.median_cpa THEN 'high_cpa'
             WHEN total.purchases = 0 AND total.spend > 0 AND total.sales THEN 'spent_no_purchase'
             ELSE 'sample'
           END AS ranking_group
      FROM creative_totals total CROSS JOIN benchmark LEFT JOIN eligible_cpa eligible USING (creative_id)
  ),
  ordered AS (
    SELECT classified.*, row_number() OVER (PARTITION BY ranking_group ORDER BY
      CASE WHEN ranking_group = 'low_cpa' THEN ranked_cpa WHEN ranking_group = 'high_cpa' THEN -ranked_cpa END,
      spend DESC, impressions DESC, creative_id
    ) AS card_order FROM classified
  ),
  cards AS MATERIALIZED (
    SELECT * FROM ordered WHERE card_order <= ${RANKING_SECTION_LIMIT}
  )
  SELECT authorized.account_name, ranking_coverage.*,
         (SELECT count(*) FROM eligible_cpa) AS compared_creatives,
         cards.*, COALESCE(cards.name, dimension.creative_name) AS card_name,
         COALESCE(cards.headline, dimension.headline) AS card_headline,
         COALESCE(dimension.projection_json->>'format', dimension.asset_type) AS format,
         COALESCE(media.poster_url, media.thumbnail_url, media.image_url, dimension.thumbnail_url) AS thumbnail_url,
         COALESCE(media.video_url, dimension.projection_json#>>'{preview,video_url}') AS video_url
    FROM authorized CROSS JOIN ranking_coverage LEFT JOIN cards ON true
    LEFT JOIN meta_creative_dimensions dimension
      ON dimension.business_id = $1::text AND dimension.provider_account_id = $2::text
     AND dimension.creative_id = cards.creative_id
    LEFT JOIN LATERAL (
      SELECT poster_url, thumbnail_url, image_url, video_url FROM meta_creative_media media
       WHERE media.business_id = $1::text AND media.provider_account_id = $2::text
         AND media.creative_id = cards.creative_id
       ORDER BY media.date DESC, media.updated_at DESC LIMIT 1
    ) media ON true
   ORDER BY cards.ranking_group, cards.card_order
`;

type AggregateRow = {
  account_name: string | null;
  covered_days: string | number;
  account_days: string | number;
  reconciled_days: string | number;
  currency: string | null;
  card_index: number | null;
  verified_facts: string | number | null;
  unverified_facts: string | number | null;
  independently_verified_days: string | number | null;
  delivery_days: string | number | null;
  first_delivery_date: string | null;
  impressions: string | number | null;
  spend: string | number | null;
  purchases: string | number | null;
  revenue: string | number | null;
};

type RankingRow = Pick<AggregateRow, "account_name" | "covered_days" | "account_days" | "currency" |
  "delivery_days" | "impressions" | "spend" | "purchases"> & {
  compared_creatives: string | number;
  creative_id: string | null;
  ranking_group: NonNullable<CreativeClientPerformance["creatives"][number]["rankingGroup"]> | null;
  card_name: string | null;
  card_headline: string | null;
  format: string | null;
  thumbnail_url: string | null;
  video_url: string | null;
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

function rankedMediaUrl(value: string | null): string | null {
  const url = mediaUrl(value);
  if (!url || url.startsWith("/")) return null;
  const parsed = new URL(url);
  const provider = ["fbcdn.net", "fbsbx.com", "cdninstagram.com"].some(
    (domain) => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`),
  );
  const hasAccessToken = [...parsed.searchParams.keys()].some((key) => key.toLowerCase() === "access_token");
  return provider && !hasAccessToken ? url : null;
}

function galleryQueryTimedOut(error: unknown): boolean {
  return classifyDecisionDateFallback(error) === "timeout" ||
    (error instanceof Error && error.message.startsWith("Database query timed out after "));
}

async function verifyGalleryAfterTimeout(authorization: string[]) {
  const rows = await getDbWithTimeout(AUTHORIZATION_TIMEOUT_MS).query<{ account_name: string | null }>(
    `WITH ${AUTHORIZED_GALLERY_SQL} SELECT account_name FROM authorized`, authorization,
  );
  return rows[0];
}

async function readAccountCreativeRanking(input: {
  share: SharePayload;
  token: string;
  businessId: string;
  providerAccountId: string;
  startDate: string;
  endDate: string;
  days: number;
}): Promise<CreativeClientPerformance | null> {
  const { share, token, businessId, providerAccountId, startDate, endDate, days } = input;
  const gallery = share.gallery;
  const sharedMetrics = new Set(share.metrics);
  if (gallery?.version !== 1 || gallery.accountRanking !== true ||
      !Array.isArray(gallery.creativeScopes) || gallery.creativeScopes.length !== 0 || share.creatives.length !== 0 ||
      !sharedMetrics.has("spend") || !sharedMetrics.has("purchases") || !sharedMetrics.has("cpa")) return null;

  const authorization = [businessId, providerAccountId, token, JSON.stringify(gallery)];
  const sql = getDbWithTimeout(READ_TIMEOUT_MS);
  let rows: RankingRow[];
  try {
    rows = await runWithDbJitDisabled(() => sql.query<RankingRow>(
      READ_ACCOUNT_RANKING_SQL, [...authorization, startDate, endDate],
    ));
  } catch (error) {
    if (!galleryQueryTimedOut(error)) throw error;
    const context = await verifyGalleryAfterTimeout(authorization);
    if (!context) return null;
    return {
      name: share.title, accountName: context.account_name?.trim() || null, currency: null,
      coverage: { coveredDays: 0, requestedDays: days, accountDays: 0, reconciledDays: 0 },
      ranking: { coveredDays: 0, requestedDays: days, comparedCreatives: 0, unavailable: true }, creatives: [],
    };
  }
  const summary = rows[0];
  if (!summary) return null;
  const coveredDays = metric(summary.covered_days) ?? 0;
  const accountDays = metric(summary.account_days) ?? 0;
  const comparedCreatives = metric(summary.compared_creatives) ?? 0;
  const currency = summary.currency && ACCOUNT_CURRENCY.test(summary.currency) ? summary.currency : null;
  const creatives = rows.flatMap((row): CreativeClientPerformance["creatives"] => {
    if (!row.creative_id || !PROVIDER_CREATIVE_ID.test(row.creative_id) || !row.ranking_group) return [];
    const spend = currency ? metric(row.spend) : null;
    const purchases = metric(row.purchases);
    const cpa = divide(spend, purchases);
    const videoUrl = rankedMediaUrl(row.video_url);
    const format = row.format?.toLowerCase();
    return [{
      id: `c${createHmac("sha256", token).update(row.creative_id).digest("hex").slice(0, 12)}`,
      name: row.card_name?.trim().slice(0, 240) || "Creative",
      headline: row.card_headline?.trim().slice(0, 180) || null,
      format: videoUrl ? "video" : format === "video" || format === "catalog" ? format : "image",
      thumbnailUrl: rankedMediaUrl(row.thumbnail_url), videoUrl,
      rankingGroup: row.ranking_group,
      impressions: sharedMetrics.has("impressions") ? metric(row.impressions) : null,
      spend, purchases, cpa, roas: null,
      deliveryDays: metric(row.delivery_days) ?? 0,
      firstDeliveryDate: null, target: null,
      status: row.ranking_group === "sample" ? "insufficient_data" : "no_target",
    }];
  });
  return {
    name: share.title, accountName: summary.account_name?.trim() || null, currency,
    coverage: { coveredDays, requestedDays: days, accountDays, reconciledDays: coveredDays },
    ranking: { coveredDays, requestedDays: days, comparedCreatives }, creatives,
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
  if (share.gallery?.accountRanking === true) return readAccountCreativeRanking({
    share, token, businessId, providerAccountId, startDate, endDate, days,
  });
  const selections = sharedCreativeSelections(share);
  if (!selections) return null;
  const authorization = [businessId, providerAccountId, token, JSON.stringify(selections.gallery)];
  const sql = getDbWithTimeout(READ_TIMEOUT_MS);
  let rows: AggregateRow[] = [];
  let verifiedAfterTimeout: { account_name: string | null } | undefined;
  try {
    rows = await runWithDbJitDisabled(() => sql.query<AggregateRow>(
      READ_PERFORMANCE_SQL,
      [...authorization, startDate, endDate, selections.providerIds],
    ));
  } catch (error) {
    if (!galleryQueryTimedOut(error)) throw error;
    // A slow report and an expired or revoked grant have different outcomes.
    // Recheck the same persisted grant before rendering any previews.
    verifiedAfterTimeout = await verifyGalleryAfterTimeout(authorization);
  }
  const [aggregate] = rows;
  const context = aggregate ?? verifiedAfterTimeout;
  if (!context) return null;
  const byCard = new Map(rows.map((row) => [row.card_index, row]));
  const coveredDays = metric(aggregate?.covered_days) ?? 0;
  const accountDays = metric(aggregate?.account_days) ?? 0;
  const reconciledDays = metric(aggregate?.reconciled_days) ?? 0;
  const currency = aggregate?.currency && ACCOUNT_CURRENCY.test(aggregate.currency) ? aggregate.currency : null;
  const sharedMetrics = new Set(share.metrics);
  const reference = sharedMetrics.has("cpa") && sharedMetrics.has("purchases") && sharedMetrics.has("spend")
    ? applicableCpaReference(selections.gallery.cpaReference, currency, startDate, endDate) : null;

  return {
    name: share.title,
    accountName: context.account_name?.trim() || null,
    currency,
    coverage: { coveredDays, requestedDays: days, accountDays, reconciledDays },
    creatives: share.creatives.map((creative, index) => {
      const row = byCard.get(index);
      const anyFacts = (metric(row?.verified_facts) ?? 0) > 0;
      const verifiedAbsence = !anyFacts && reconciledDays === days;
      const spend = currency ? metric(row?.spend) ?? (verifiedAbsence ? 0 : null) : null;
      const purchases = metric(row?.purchases) ?? (verifiedAbsence ? 0 : null);
      const revenue = currency ? metric(row?.revenue) : null;
      const deliveryDays = metric(row?.delivery_days) ?? 0;
      // Gallery coverage is a union. Another card reporting on a day cannot
      // support a period ratio or target comparison for this card.
      const cardCoveredDays = (metric(row?.independently_verified_days) ?? 0) + reconciledDays;
      const partial = (metric(row?.unverified_facts) ?? 0) > 0 || cardCoveredDays < days;
      const cpa = !partial && sharedMetrics.has("cpa") ? divide(spend, purchases) : null;
      return {
        id: `c${index + 1}`,
        name: creative.name,
        format: creative.format,
        ...creativeMedia(creative),
        impressions: sharedMetrics.has("impressions")
          ? metric(row?.impressions) ?? (verifiedAbsence ? 0 : null) : null,
        spend: sharedMetrics.has("spend") ? spend : null,
        purchases: sharedMetrics.has("purchases") ? purchases : null,
        cpa,
        roas: !partial && sharedMetrics.has("roas") ? divide(revenue, spend) : null,
        deliveryDays,
        firstDeliveryDate: row?.first_delivery_date ?? null,
        status: verifiedAfterTimeout ? "period_unavailable"
          : performanceStatus({ partial, anyFacts, reference, cpa, purchases, deliveryDays }),
        target: reference !== null && !partial ? { metric: "cpa", value: reference.value } : null,
      };
    }),
  };
}
