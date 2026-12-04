"use client";

import { CreativeMembershipCoverageTable } from "@/components/creatives/CreativeMembershipCoverageTable";
import { measuredAsOf } from "@/lib/tier-zero-as-of";
import { useTierZeroFreshness } from "@/components/states/useTierZeroFreshness";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { BusinessEmptyState } from "@/components/business/BusinessEmptyState";
import { CreativeStudioExact } from "@/components/creatives/CreativeStudioExact";
import { creativeShareFailureMessage } from "@/components/creatives/creative-error-copy";
import { buildCreativeStudioTabCounts } from "@/components/creatives/creative-studio-tab-counts";
import { buildCreativeStudioTabHrefs } from "@/lib/meta/creative-studio-tab-hrefs";
import {
  retainedDecisionGenerationFromInventory,
  type CreativeStudioAssetRow,
  type CreativeStudioAssetsModel,
  type CreativeStudioDataState,
  type CreativeStudioTone,
} from "@/components/creatives/creative-studio-exact-types";
import { DEFAULT_TOP_METRIC_IDS } from "@/components/creatives/CreativesTopSection";
import { resolveCreativeDateRange } from "@/components/creatives/CreativesTopSection";
import { resolveCreativeCurrency } from "@/components/creatives/money";
import { creativeAgeDays } from "@/components/creatives/creative-studio-exact-adapters";
import {
  calculateCreativeAverageOrderValue,
  calculateCreativeClickToAddToCartRate,
  calculateCreativeClickToPurchaseRate,
  calculateCreativeLinkCtr,
} from "@/components/creatives/creative-truth";
import type {
  MetaCreativeRow,
  MetaObservedMetricKey,
} from "@/components/creatives/metricConfig";
import type { CreativesBriefingResponse } from "@/components/creatives/briefing/types";
import {
  buildServedCreativeClassifications,
  creativeDecisionStatusFallback,
  decisionEvidenceLines,
  servedAdDecisionPlacement,
  servedClassificationForRow,
  type CreativeDecisionReadState,
  type ServedCreativeClassification,
} from "@/components/creatives/creative-served-classification";
import { selectCreativeThumbnail } from "@/components/creatives/creative-thumbnail-placeholder";
import { PlanGate } from "@/components/pricing/PlanGate";
import { usePersistentDateRange } from "@/hooks/use-persistent-date-range";
import { hasDateWindowParams } from "@/lib/dashboard/date-window-url";
import type { CreativeRouteWindow } from "@/lib/zero-base/creative/route-scope";
import { useAppStore } from "@/store/app-store";
import { fetchMetaHistoryAccounts } from "@/lib/meta/history-client";
import type { MetaHistoryAccount } from "@/lib/meta/history-contract";
import {
  getPresetDatesForReferenceDate,
  getTodayIsoForTimeZone,
} from "@/components/date-range/DateRangePicker";
import { standardDateRangeToCreative } from "@/components/creatives/creatives-top-section-support";
import {
  SHARE_METRIC_KEYS,
  type CreativeShareLedgerEntry,
  type ShareAudience,
} from "@/components/creatives/shareCreativeTypes";
import {
  computeCreativeShareBenchmarks,
  describeMetaCreativesSourceHealth,
  fetchMetaCreatives,
  mapApiRowToUiRow,
  toCsv,
  toCreatorTier0SharedCreative,
  toSharedCreative,
  type MetaCreativeRowSourceIdentity,
} from "@/app/(dashboard)/platforms/meta/creatives/page-support";
import { resolveCreativeStudioSharePolicy } from "@/app/(dashboard)/platforms/meta/creatives/studio-truth";
import {
  BUYER_ACKNOWLEDGEMENT_VALUE,
  BUYER_FINANCIAL_WARNING,
} from "@/lib/zero-base/creative/share-acknowledgement";
import { galleryDayNumber, GALLERY_MAX_DAYS } from "@/lib/creative-client-gallery-dates";
import { resolveCreativeShareUrl } from "@/lib/creative-share-link";
import { resolveMinorUnitExponent } from "@/lib/currency/iso-4217-minor-units";
import { CLIENT_GALLERY_MINT_REFUSAL } from "@/lib/meta/release-gate-copy";
import { PUBLIC_METRICS } from "@/lib/zero-base/creative/public-share";
import {
  ShareSnapshotModal,
  type ShareAudiencePresetViewModel,
  type StudioShareExpiry,
  type StudioShareMode,
  type ShareSnapshotPhase,
} from "@/components/creatives/share/ShareSnapshotModal";
import {
  SharedLinksManager,
  type SharedLinksManagerRowViewModel,
} from "@/components/creatives/share/SharedLinksManager";
import {
  DeleteLinkDialog,
  RevokeLinkDialog,
  RotateLinkDialog,
  type LinkDialogPhase,
} from "@/components/creatives/share/LinkActionDialogs";
import {
  resolveMetaSurfaceReadState,
  type MetaSurfaceSource,
} from "@/lib/meta/surface-read-state";
import { publishMetaSurfaceState } from "@/components/meta/meta-surface-state-live";

function finite(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type StudioShareLink = { token: string; url: string; expiresAt: string };
const MAX_GALLERY_CPA_REFERENCE = 1_000_000_000;

/**
 * The provider's delivery enum, cased for reading. Nothing is merged or
 * renamed: `CAMPAIGN_PAUSED` becomes "Campaign paused" and still means exactly
 * what Meta said. It moved out of the Status column when that column was bound
 * to the engine's classification, and it kept its exact wording on the way.
 */
function deliveryStatusLabel(status: string | null): string | null {
  const normalized = status?.trim();
  if (!normalized) return null;
  const words = normalized
    .toLowerCase()
    .split(/[_\s-]+/)
    .filter(Boolean);
  if (words.length === 0) return null;
  return [
    words[0]![0]!.toUpperCase() + words[0]!.slice(1),
    ...words.slice(1),
  ].join(" ");
}

/**
 * Each Ad's own verdict on a row whose Ads differ, named by what tells those
 * Ads apart. The row already names the creative, so an entry names where the
 * Ad runs, leaving out a campaign or ad set every entry shares (Grandmix
 * "Cat-Sale": one campaign, two ad sets). When nothing served tells two
 * entries apart, the Ad id does.
 */
function decisionEntriesFor(
  adDecisions: ServedCreativeClassification["adDecisions"],
): NonNullable<CreativeStudioAssetRow["decisionEntries"]> {
  const shared = (read: (entry: (typeof adDecisions)[number]) => string | null) =>
    new Set(adDecisions.map(read)).size === 1;
  const sameAdset = shared((entry) => entry.adsetName);
  const sameCampaign = shared((entry) => entry.campaignName);
  const places = adDecisions.map((entry) => {
    const parts = [
      sameAdset ? null : entry.adsetName,
      sameCampaign ? null : entry.campaignName,
    ].filter(Boolean);
    return parts.length > 0
      ? parts.join(" · ")
      : (servedAdDecisionPlacement(entry) ?? entry.adName);
  });
  return adDecisions.map((entry, index) => {
    const place = places[index];
    const unique =
      place !== null &&
      places.filter((candidate) => candidate === place).length === 1;
    return {
      adId: entry.adId,
      who: unique
        ? place!
        : [place, `Ad ${entry.adId}`].filter(Boolean).join(" · "),
      verdict: [entry.segment, entry.label].filter(Boolean).join(" · "),
      tone: entry.tone,
    };
  });
}

function assetImage(row: MetaCreativeRow) {
  // Same preference order as before; Meta's shared catalog placeholder is
  // skipped for any real image the row carries, and a catalog row with only
  // the placeholder says so instead of drawing a grey tile as its creative.
  return selectCreativeThumbnail({
    candidates: [
      row.tableThumbnailUrl,
      row.cachedThumbnailUrl,
      row.thumbnailUrl,
      row.imageUrl,
      row.preview.poster_url,
      row.preview.image_url,
      row.cardPreviewUrl,
      row.previewUrl,
    ],
    isCatalog: row.isCatalog === true,
  });
}

function assetImageUrl(row: MetaCreativeRow): string | null {
  return assetImage(row).imageUrl;
}

/**
 * One metric, as the producer served it.
 *
 * A row that publishes `observedMetrics` answers per field, so one absent
 * number no longer withholds the whole row — a real measured spend used to
 * vanish because an unrelated field such as `leads` was missing from the
 * payload. A row without that map (Launchpad mints some, see
 * lib/launchpad/recent-ad-actions.ts) still carries only the row-level flag,
 * and an unflagged row stays withheld: absence of evidence is not a figure.
 *
 * A served 0 is returned as 0. That is the point of the whole contract: a
 * paused, never-delivered creative really did spend nothing, and an em dash
 * there would hide a fact rather than protect one.
 */
function observedMetric(
  row: MetaCreativeRow,
  key: MetaObservedMetricKey,
  legacyValue: number | null | undefined,
): number | null {
  if (row.observedMetrics) return finite(row.observedMetrics[key]);
  return row.metricsAvailability === "available" ? finite(legacyValue) : null;
}

/**
 * A ratio the producer computed, withheld when its denominator makes it
 * undefined.
 *
 * No formula changes here: the producer's own value is passed through
 * untouched. What is removed is the substitution behind it.
 * `normalizeCreativeMetricFields` (lib/meta/creatives-service-support.ts) ends
 * every ratio with `: 0`, so a creative that spent ₺33,500 and bought nothing
 * published `cpa: 0` — and CPA is a lower-is-better column, so the heat map
 * painted the account's worst waste as its cost-per-purchase *leader*. Zero
 * purchases does not mean acquisitions were free; it means cost per
 * acquisition has no value, which is an em dash.
 *
 * Both sides must be observed: an unserved denominator cannot license a figure
 * either.
 */
function ratioWithDenominator(
  value: number | null,
  denominator: number | null,
): number | null {
  if (denominator === null || denominator <= 0) return null;
  return value;
}

/**
 * Presentation-only projection for the exact Assets surface.
 *
 * Availability is per metric, and a ratio whose denominator was measured as
 * zero is withheld rather than printed as a zero the provider never measured.
 *
 * Every id in `CreativeAssetMetricId` is assigned here, because the Studio's
 * `formatMetric` switches exhaustively over that union — so a metric admitted
 * to the catalogue and forgotten here is a compile error rather than a blank
 * column nobody notices. `hold` is no longer in the union; the block below
 * where it used to sit records why.
 *
 * `classifications` is the ENGINE's own answer, indexed by provider creative id
 * and exact Ad id from the briefing this page already fetches. This function
 * reads it; it does not compute, infer or reclassify anything. Each row is
 * matched on every member Ad and creative it carries, not only the one
 * creative id its grouping sampled (`servedClassificationForRow`). A successful
 * read with no match becomes `Not evaluated` only for a complete member list;
 * an incomplete list cannot borrow another Ad's decision through a shared
 * creative id. If the row's known Ads have distinct answers, their literal
 * server answers remain visible.
 *
 * `windowEndIso` is the last day the rows' numbers cover, and both trailing
 * classification map and window end are REQUIRED rather than defaulted. A
 * default `new Map()` and a default `null` each read as "this caller has
 * nothing to say" and erase useful context. The mounted caller has both facts
 * in hand (`servedClassifications`, `drEnd`) and passes them explicitly.
 */
export function toCreativeStudioAssetRows(
  rows: readonly (MetaCreativeRow & MetaCreativeRowSourceIdentity)[],
  defaultCurrency: string | null,
  classifications: ReadonlyMap<string, ServedCreativeClassification | null>,
  windowEndIso: string | null,
  decisionReadState: CreativeDecisionReadState = "available",
): CreativeStudioAssetRow[] {
  return rows.map((row) => {
    const spend = observedMetric(row, "spend", row.spend);
    const purchaseValue = observedMetric(
      row,
      "purchaseValue",
      row.purchaseValue,
    );
    const purchases = observedMetric(row, "purchases", row.purchases);
    const impressions = observedMetric(row, "impressions", row.impressions);
    const linkClicks = observedMetric(row, "linkClicks", row.linkClicks);
    const addToCart = observedMetric(row, "addToCart", row.addToCart);
    const metrics: CreativeStudioAssetRow["metrics"] = {
      spend,
      impressions,
      // The other half of the trade. `meta_creative_daily.revenue` is a NOT
      // NULL column whose presence the warehouse producer stamps
      // `purchase_value: true` unconditionally, and it already reached this row
      // as `purchaseValue` to feed AOV — it was simply never given a column.
      // ROAS 4.0 on $30 and ROAS 2.1 on $4,000 are not the same decision.
      revenue: purchaseValue,
      clicks: observedMetric(row, "clicks", row.clicks),
      // The funnel ladder's own counts, each presence-tracked per row. These are
      // what make a drop-off visible: a rate alone cannot say whether 4% of
      // twelve clicks or 4% of forty thousand is on screen.
      linkClicks,
      landingPageViews: observedMetric(
        row,
        "landingPageViews",
        row.landingPageViews,
      ),
      addToCart,
      initiateCheckout: observedMetric(
        row,
        "initiateCheckout",
        row.initiateCheckout,
      ),
      purchases,
      roas: ratioWithDenominator(observedMetric(row, "roas", row.roas), spend),
      cpa: ratioWithDenominator(observedMetric(row, "cpa", row.cpa), purchases),
      cpm: ratioWithDenominator(
        observedMetric(row, "cpm", row.cpm),
        impressions,
      ),
      // Producer-computed, guarded on the same denominator the producer's own
      // presence entry guards it on (`cpc_link: spend && linkClicks &&
      // positive(row.link_clicks)`, lib/meta/creatives-service-support.ts).
      // Cost per no link clicks is undefined, not free.
      cpcLink: ratioWithDenominator(
        observedMetric(row, "cpcLink", row.cpcLink),
        linkClicks,
      ),
      aov: ratioWithDenominator(
        purchaseValue === null
          ? null
          : finite(calculateCreativeAverageOrderValue(row)),
        purchases,
      ),
      ctr: ratioWithDenominator(
        linkClicks === null ? null : finite(calculateCreativeLinkCtr(row)),
        impressions,
      ),
      thumbstop: ratioWithDenominator(
        observedMetric(row, "thumbstop", row.thumbstop),
        impressions,
      ),
      /*
       * `hold` USED TO BE HERE, as a literal `null` on every row of every
       * account, and it was a DEFAULT column in the Engagement preset — a
       * permanent em dash that taught the operator the table was empty.
       *
       * It is not a plumbing gap that a later pass can close. Meta serves no
       * Hold-15s field on a creative row: `MetaCreativeRow`
       * (components/creatives/metricConfig.ts) has no such field, and
       * `META_OBSERVED_METRIC_KEYS` in the same file has no key for one, so
       * nothing could reach a cell even if the payload carried it. The nearest
       * upstream fact is `thruplay_actions`, which the warehouse producer
       * stamps `false` on this grain (lib/meta/creatives-warehouse.ts) and
       * which is likewise absent from the observed keys. Video-completion
       * rates are a different question and are not a substitute.
       *
       * So the metric left the catalogue rather than the honesty. See
       * `CreativeAssetMetricId` in
       * components/creatives/creative-studio-exact-types.ts.
       */
      frequency: observedMetric(row, "frequency", row.frequency),
      atcRate: ratioWithDenominator(
        addToCart === null
          ? null
          : finite(calculateCreativeClickToAddToCartRate(row)),
        linkClicks,
      ),
      atcToPurchase: ratioWithDenominator(
        observedMetric(row, "atcToPurchaseRatio", row.atcToPurchaseRatio),
        addToCart,
      ),
      cvr: ratioWithDenominator(
        purchases === null
          ? null
          : finite(calculateCreativeClickToPurchaseRate(row)),
        linkClicks,
      ),
      /*
       * THE EVIDENCE BASE'S OTHER HALF, and the only column here that is not a
       * provider metric at all.
       *
       * Spend cannot answer "can I judge this yet": $8 at ROAS 0 is an UNJUDGED
       * creative on day 2 and a dead one on day 30, and the row prints the same
       * numbers either way. So the surface subtracts two dates it already
       * holds — `row.launchDate`, which is `meta_creative_daily.launch_date`
       * reaching the UI through `mapApiRowToUiRow` (page-support.tsx:1025), and
       * the END of the window these numbers were measured over.
       *
       * Not "first seen" and not "first spend". Both exist on
       * `meta_creative_daily` and both would be better clocks for judging
       * evidence, and neither reaches this grain:
       *
       *   grep -rn 'first_seen_at\|first_spend_at' lib/meta/creatives-types.ts \
       *     components/creatives/metricConfig.ts \
       *     app/(dashboard)/platforms/meta/creatives/page-support.tsx
       *     -> exit 1
       *
       * `MetaCreativeApiRow` carries exactly one date, `launch_date`, and it is
       * `ad.created_time` (lib/meta/creatives-row-mappers.ts:620), earliest
       * across the ads sharing the creative (:872, :1012). The column is
       * therefore named "Age (days since created)" and not "Days live".
       */
      ageDays: creativeAgeDays(row.launchDate, windowEndIso),
    };
    const marketingAngle =
      row.aiTags.messagingAngle
        ?.map((value) => value.trim())
        .filter(Boolean)
        .join(", ") || null;
    const classification =
      servedClassificationForRow(classifications, {
        creativeId: row.creativeId,
        sourceAdIds: row.sourceAdIds,
        sourceAdIdsComplete: row.sourceAdIdsComplete,
        sourceCreativeIds: row.sourceCreativeIds,
      }) ??
      creativeDecisionStatusFallback(
        decisionReadState,
        row.sourceAdIdsComplete === true,
      );

    const image = assetImage(row);
    // Presentation of served fields only: each Ad keeps its own server
    // verdict, and a single verdict names the period it was judged on.
    const decisionEntries = classification.variesByAd
      ? decisionEntriesFor(classification.adDecisions)
      : undefined;
    const decisionBasis =
      !classification.variesByAd && classification.adDecisions.length === 1
        ? decisionEvidenceLines(classification.adDecisions[0]!.evidence)
        : null;

    return {
      id: row.id,
      name: row.name,
      windowCoverage: row.windowCoverage,
      kind: row.creativePrimaryLabel ?? row.creativeTypeLabel ?? row.format,
      imageUrl: image.imageUrl,
      imageNote: image.imageNote,
      status: classification.label,
      statusTone: classification.tone,
      decisionSegment: classification.segment,
      statusDetail: classification.detail,
      decisionCount: classification.decisionCount,
      ...(decisionEntries ? { decisionEntries } : {}),
      decisionBasis,
      deliveryStatus: deliveryStatusLabel(row.effectiveStatus ?? null),
      marketingAngle,
      currency: resolveCreativeCurrency(row.currency ?? null, defaultCurrency),
      metrics,
    };
  });
}

/**
 * ITEM 17 — re-exported so this page and the Studio's other four tabs mint the
 * same href.
 *
 * The implementation moved to `lib/meta/creative-studio-tab-hrefs.ts` because
 * two of the five tabs (Landers, Audiences) were building their own links
 * through `buildMetaScopedHref`, which emits no window at all — so a tab hop
 * from either of them silently reset the operator's range. A builder that lives
 * inside one tab's page is a builder the other four can quietly not use.
 *
 * The export stays here so every existing importer keeps working.
 */
export { buildCreativeStudioTabHrefs };

/**
 * The metric window and the decision as-of are two facts (D090). `start`/`end`
 * scope the rows the briefing joins onto; the decision set is the current
 * generation, whatever day it was computed for. Sending the window end as
 * `asOf` used to pin the decision read to the last metric day, so a generation
 * computed after it was invisible and the read fell back to an older one.
 * Creative Studio states no decision point in time, so it sends no `asOf`.
 */
async function fetchCreativeStudioBriefing(input: {
  businessId: string;
  providerAccountId: string;
  start: string;
  end: string;
}): Promise<CreativesBriefingResponse> {
  const query = new URLSearchParams({
    businessId: input.businessId,
    providerAccountId: input.providerAccountId,
    start: input.start,
    end: input.end,
    decisionCenter: "1",
    status_filter: "all",
    visibleAdDecisions: "1",
  });
  const response = await fetch(`/api/creatives/briefing?${query.toString()}`, {
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => null)) as
    (CreativesBriefingResponse & { message?: string }) | null;
  if (!response.ok || !payload) {
    throw new Error(
      payload?.message ??
        `Creative decision context could not load (${response.status}).`,
    );
  }
  return payload;
}

interface MetaCreativeStudioPageProps {
  businessId?: string;
  providerAccountId?: string | null;
  /**
   * The window the canonical route parsed out of `?start`/`?end`, validated on
   * the server. `null`/absent means the request named no window — not "use a
   * default": the shell's range stays in charge in that case. See
   * `useLinkPinnedDateWindow` for who owns the window once the operator moves
   * the shell control.
   */
  serverDateWindow?: CreativeRouteWindow | null;
  /**
   * Why frozen snapshot minting is refused, read on the server.
   *
   * `META_PUBLIC_SHARE_MINT` is a server gate, so its answer arrives with the
   * page rather than being worked out here. Null means the server would accept
   * the POST; it never means "not checked", because the canonical route always
   * asks.
   */
  shareMintRefusalReason?: string | null;
  galleryMintRefusalReason?: string | null;
  /** An allowed legacy-session business, when the pilot is scoped. */
  galleryMintBusinessId?: string | null;
}

export default function MetaCreativeStudioPage({
  businessId: authorizedBusinessId,
  providerAccountId: authorizedProviderAccountId,
  serverDateWindow = null,
  shareMintRefusalReason = null,
  galleryMintRefusalReason = shareMintRefusalReason,
  galleryMintBusinessId = null,
}: MetaCreativeStudioPageProps = {}) {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const requestedCreativeId = searchParams?.get("creativeId")?.trim() || null;
  const clearCreativeParams = new URLSearchParams(searchParams?.toString() ?? "");
  clearCreativeParams.delete("creativeId");
  const clearCreativeHref = `${pathname}?${clearCreativeParams.toString()}`;
  const selectedBusinessId = useAppStore((state) => state.selectedBusinessId);
  const hasServerAuthorizedScope = authorizedBusinessId !== undefined;
  const businessId = hasServerAuthorizedScope
    ? (authorizedBusinessId?.trim() ?? "")
    : (selectedBusinessId ?? "");

  const [dashboardDateRange] = usePersistentDateRange();
  const topMetricIds = DEFAULT_TOP_METRIC_IDS;
  const [selectedRowIds, setSelectedRowIds] = useState<string[]>([]);

  // ---- Client share: config -> creating -> failed | ready ----
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [sharePhase, setSharePhase] = useState<ShareSnapshotPhase>("config");
  const [shareMode, setShareMode] = useState<StudioShareMode>("gallery");
  const [galleryAccountRanking, setGalleryAccountRanking] = useState(false);
  const [shareAudience, setShareAudience] =
    useState<ShareAudience>("creative_team");
  const [buyerAcknowledgedFor, setBuyerAcknowledgedFor] = useState<string | null>(null);
  const [buyerAckErrorShown, setBuyerAckErrorShown] = useState(false);
  const [shareCsv, setShareCsv] = useState(false);
  const [shareExpiryDays, setShareExpiryDays] = useState<StudioShareExpiry>(7);
  const [shareNote, setShareNote] = useState("");
  const [galleryCpaInput, setGalleryCpaInput] = useState<{ scope: string; amount: string } | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareLink, setShareLink] = useState<StudioShareLink | null>(null);
  const [shareCopyStatus, setShareCopyStatus] = useState<
    "idle" | "copied" | "failed"
  >("idle");
  const shareRequestRef = useRef<Promise<StudioShareLink | null> | null>(null);
  const galleryAttemptRef = useRef<{ scope: string; body: string; expiresAt: string } | null>(null);

  // ---- Shared links manager, and rotate / revoke / delete ----
  const [linksOpen, setLinksOpen] = useState(false);
  const [rotateFor, setRotateFor] = useState<string | null>(null);
  const [rotatePhase, setRotatePhase] = useState<LinkDialogPhase>("confirm");
  const [rotatedUrl, setRotatedUrl] = useState<string | null>(null);
  const [revokeFor, setRevokeFor] = useState<string | null>(null);
  const [revokePhase, setRevokePhase] = useState<LinkDialogPhase>("confirm");
  const [deleteFor, setDeleteFor] = useState<string | null>(null);
  const [deletePhase, setDeletePhase] = useState<LinkDialogPhase>("confirm");
  const [linkCopyStatus, setLinkCopyStatus] = useState<
    Record<string, "idle" | "copied" | "failed">
  >({});
  const requestedProviderAccountId = hasServerAuthorizedScope
    ? ""
    : (searchParams?.get("providerAccountId")?.trim() ?? "");
  const [selectedProviderAccountId, setSelectedProviderAccountId] = useState(
    () =>
      hasServerAuthorizedScope
        ? (authorizedProviderAccountId?.trim() ?? "")
        : requestedProviderAccountId,
  );

  const providerAccountsQuery = useQuery({
    queryKey: ["meta-provider-accounts", businessId],
    enabled: Boolean(businessId),
    queryFn: () => fetchMetaHistoryAccounts({ businessId }),
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
  const providerAccounts = providerAccountsQuery.data ?? [];
  const providerAccountId = hasServerAuthorizedScope
    ? (authorizedProviderAccountId?.trim() ?? "")
    : (selectedProviderAccountId &&
      providerAccounts.some(
        (account) => account.id === selectedProviderAccountId,
      )
        ? selectedProviderAccountId
        : "") || (providerAccounts.length === 1 ? providerAccounts[0]!.id : "");
  const scopeLoading =
    !hasServerAuthorizedScope && providerAccountsQuery.isLoading;
  const scopeError = !hasServerAuthorizedScope && providerAccountsQuery.isError;

  useEffect(() => {
    if (hasServerAuthorizedScope) {
      setSelectedProviderAccountId(authorizedProviderAccountId?.trim() ?? "");
      return;
    }
    setSelectedProviderAccountId((current) => {
      if (
        current &&
        providerAccounts.some((account) => account.id === current)
      ) {
        return current;
      }
      if (
        requestedProviderAccountId &&
        providerAccounts.some(
          (account) => account.id === requestedProviderAccountId,
        )
      ) {
        return requestedProviderAccountId;
      }
      return "";
    });
  }, [
    authorizedProviderAccountId,
    businessId,
    hasServerAuthorizedScope,
    providerAccounts,
    requestedProviderAccountId,
  ]);

  const selectedProviderAccount = useMemo<MetaHistoryAccount | null>(
    () =>
      providerAccounts.find((account) => account.id === providerAccountId) ??
      null,
    [providerAccountId, providerAccounts],
  );
  const accountTimeZone = selectedProviderAccount?.timezone || "UTC";
  const accountReferenceDate = getTodayIsoForTimeZone(accountTimeZone);
  const dashboardWindow = getPresetDatesForReferenceDate(
    dashboardDateRange.rangePreset,
    accountReferenceDate,
    dashboardDateRange.customStart,
    dashboardDateRange.customEnd,
  );
  const dateRangeValue = standardDateRangeToCreative({
    ...dashboardDateRange,
    customStart: dashboardWindow.start,
    customEnd: dashboardWindow.end,
  });
  const shellWindow = resolveCreativeDateRange(
    dateRangeValue,
    accountReferenceDate,
  );
  // A link that names a window renders that window — but only when the shell is
  // not already naming one.
  //
  // The shell's date control states its window on the URL as
  // `?window`/`?startDate`/`?endDate` (`lib/dashboard/date-window-url.ts`) and
  // `usePersistentDateRange` reads that back, so whenever those params are
  // present the range above IS the URL's answer and this prop can only repeat
  // it. What the prop adds is the Creative Studio's own `?start`/`?end`
  // spelling, which the shell does not read: those links used to render
  // whatever range this browser had stored. It steps aside the instant the
  // operator moves the control, because moving it states a window on the URL.
  //
  // Everything below reads `drStart`/`drEnd` — the rows, the briefing, the CSV,
  // the tab links and the range caption — so there is one window per render and
  // the caption cannot name a range the read did not use.
  const linkWindow = hasDateWindowParams(searchParams)
    ? null
    : serverDateWindow;
  const drStart = linkWindow?.start ?? shellWindow.start;
  const drEnd = linkWindow?.end ?? shellWindow.end;
  const accountCurrency = selectedProviderAccount?.currency ?? null;
  const hasExplicitAccountScope = Boolean(businessId && providerAccountId);

  const creativesQuery = useQuery({
    queryKey: [
      "meta-creative-studio",
      businessId,
      providerAccountId,
      drStart,
      drEnd,
      "creative",
      ...(requestedCreativeId ? [requestedCreativeId] : []),
    ],
    enabled: hasExplicitAccountScope,
    queryFn: () =>
      fetchMetaCreatives({
        businessId,
        providerAccountId,
        start: drStart,
        end: drEnd,
        groupBy: "creative",
        ...(requestedCreativeId ? { creativeId: requestedCreativeId } : {}),
        format: "all",
        sort: "spend",
        mediaMode: "full",
      }),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const briefingQuery = useQuery({
    queryKey: [
      "meta-creative-studio-briefing",
      businessId,
      providerAccountId,
      drStart,
      drEnd,
    ],
    enabled: hasExplicitAccountScope,
    queryFn: () =>
      fetchCreativeStudioBriefing({
        businessId,
        providerAccountId,
        start: drStart,
        end: drEnd,
      }),
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  });

  // What the creatives response says about its own source. A 200 carrying
  // `rows: []` is only an empty window when the status says the read happened;
  // `no_connection`, `no_access_token` and the account-scope refusals all ship
  // as 200 with no rows and must never be read as "this account served
  // nothing".
  const sourceHealth = describeMetaCreativesSourceHealth(creativesQuery.data);

  /**
   * The §9 envelope for Creative Studio, from the two reads it makes.
   *
   * Both are observations, not judgements: whether each query answered, what
   * its own `status`/`isPartial` said, and how many rows it carried. The state
   * they add up to is decided by `resolveMetaSurfaceReadState` — the same
   * function the page, the decisions route and Launchpad call — so this surface
   * does not get its own idea of what "ready" means. `describeMetaCreativesSourceHealth`
   * stays exactly as it is: it owns the operator SENTENCE for a source, which
   * is a different job from owning the surface's state.
   */
  useEffect(() => {
    if (!hasExplicitAccountScope || !providerAccountId) {
      publishMetaSurfaceState("creative-studio", null);
      return;
    }
    if (creativesQuery.isLoading || briefingQuery.isLoading) {
      publishMetaSurfaceState("creative-studio", null);
      return;
    }
    const creativeRows = creativesQuery.data?.rows?.length ?? 0;
    const sources: MetaSurfaceSource[] = [
      {
        id: "creatives",
        outcome: creativesQuery.isError
          ? "failed"
          : sourceHealth.kind === "unavailable"
            ? "not-ready"
            : sourceHealth.partialReason
              ? "partial"
              : creativeRows > 0
                ? "served"
                : "empty",
        rowCount: creativeRows,
        failureCode:
          creativesQuery.isError || sourceHealth.kind === "unavailable"
            ? "source_read_failed"
            : undefined,
      },
      {
        id: "briefing",
        outcome: briefingQuery.isError
          ? "failed"
          : briefingQuery.data
            ? "served"
            : "empty",
        rowCount: briefingQuery.data ? 1 : 0,
        failureCode: briefingQuery.isError ? "source_read_failed" : undefined,
      },
    ];
    publishMetaSurfaceState(
      "creative-studio",
      resolveMetaSurfaceReadState({
        businessId,
        providerAccountId,
        requiresProviderAccount: true,
        permissions: { role: null, reviewerReadOnly: false, demo: false },
        capability: { canRead: true, canWrite: false },
        sources,
        refreshing: creativesQuery.isFetching && creativeRows > 0,
        evidence: { window: { startDate: drStart, endDate: drEnd } },
      }),
    );
  }, [
    businessId,
    providerAccountId,
    hasExplicitAccountScope,
    creativesQuery.isLoading,
    creativesQuery.isError,
    creativesQuery.isFetching,
    creativesQuery.data,
    briefingQuery.isLoading,
    briefingQuery.isError,
    briefingQuery.data,
    sourceHealth.kind,
    sourceHealth.partialReason,
    drStart,
    drEnd,
  ]);

  // One freshness contract across every Tier-0 surface. Derived from the
  // query state this surface already has, so it cannot drift from what is
  // actually on screen.
  useTierZeroFreshness({
    surface: "creative_studio",
    isLoading: scopeLoading || creativesQuery.isLoading,
    isFetching: providerAccountsQuery.isFetching || creativesQuery.isFetching,
    error:
      creativesQuery.error ?? (scopeError ? providerAccountsQuery.error : null),
    // Every stated degradation, in one sentence. Decision context failing
    // leaves a workspace that looks complete but is not; a server-declared
    // partial says part of the window is still being prepared. Both are served
    // surfaces with a gap, which is what "partial" means.
    partialReason:
      [
        sourceHealth.kind === "serving" && sourceHealth.partialReason
          ? sourceHealth.partialReason
          : null,
        briefingQuery.error
          ? "Some creative data is unavailable. Try again."
          : null,
      ]
        .filter(Boolean)
        .join(" · ") || null,
    // When the warehouse rows *in this table* were last written, published by
    // `/api/meta/creatives` as `warehouse_observed_at`.
    //
    // It used to be the briefing snapshot's `observedAt`, which is when a
    // decision computation ran — a different clock entirely. On a live account
    // the two were a day apart: the decision snapshot said 2026-08-17 06:01
    // while `meta_creative_daily` for the same account had been written
    // 2026-08-18 04:34, so the bar aged the table by a day it had not
    // actually aged. Neither `source.asOf` (the client's own request parameter
    // echoed back) nor `asOfDate` (the calendar day the rows describe) is an
    // instant either.
    //
    // Null stays null: a live read has no warehouse write behind it, and the
    // honest answer there is "age unknown", never the briefing's instant.
    asOf: measuredAsOf(creativesQuery.data?.warehouse_observed_at ?? null),
    businessId,
    onRetry: () => {
      if (scopeError) void providerAccountsQuery.refetch();
      void creativesQuery.refetch();
      if (briefingQuery.isError) void briefingQuery.refetch();
    },
  });

  const allRows = useMemo(
    () =>
      (creativesQuery.data?.rows ?? [])
        .map(mapApiRowToUiRow)
        .filter((row) => row.accountId === providerAccountId &&
          (!requestedCreativeId || row.creativeId === requestedCreativeId)),
    [creativesQuery.data?.rows, providerAccountId, requestedCreativeId],
  );

  useEffect(() => {
    setSelectedRowIds((previous) => {
      const visibleIds = new Set(allRows.map((row) => row.id));
      const kept = previous.filter((id) => visibleIds.has(id));
      return kept.length === previous.length ? previous : kept;
    });
  }, [allRows]);

  const selectedRows = useMemo(
    () => allRows.filter((row) => selectedRowIds.includes(row.id)),
    [allRows, selectedRowIds],
  );
  const gallerySelection = selectedRows.flatMap((row) => {
    const providerCreativeId = row.creativeId;
    return providerCreativeId && /^[1-9]\d{0,31}$/.test(providerCreativeId) &&
      row.sourceAdIdsComplete === true &&
      row.sourceCreativeIds?.length === 1 &&
      row.sourceCreativeIds[0] === providerCreativeId
      ? [{ rowId: row.id, providerCreativeId }]
      : [];
  });
  const galleryStart = galleryDayNumber(drStart);
  const galleryEnd = galleryDayNumber(drEnd);
  const galleryWindowValid =
    galleryStart !== null && galleryEnd !== null &&
    galleryEnd >= galleryStart && galleryEnd - galleryStart < GALLERY_MAX_DAYS;
  const gallerySelectionExact = gallerySelection.length === selectedRows.length &&
    new Set(gallerySelection.map(({ providerCreativeId }) => providerCreativeId)).size === selectedRows.length;
  const gallerySelectionRefusalReason = selectedRows.length === 0
    ? "Select at least one creative to use this scope."
    : selectedRows.length > 20
      ? "Select up to 20 creatives to share a gallery."
      : !gallerySelectionExact
        ? "Select rows that each represent one distinct Meta creative."
        : null;
  const galleryGateReason = galleryMintBusinessId && businessId.toLowerCase() !== galleryMintBusinessId.toLowerCase()
    ? CLIENT_GALLERY_MINT_REFUSAL
    : galleryMintRefusalReason;
  const galleryRefusalReason = galleryGateReason ?? (!selectedProviderAccount
    ? "Select one Meta account to share a gallery."
    : !galleryWindowValid ? "Choose a Studio date range of up to 365 days to share a gallery." : null);
  const selectedGalleryRefusalReason = galleryRefusalReason ?? gallerySelectionRefusalReason;
  const shareEntryRefusal = shareMintRefusalReason ? galleryRefusalReason : null;
  const galleryOnly = Boolean(shareMintRefusalReason) && !galleryGateReason;
  const snapshotRefusalReason = shareMintRefusalReason ? "Frozen snapshot sharing is unavailable." : null;
  const galleryShare = shareMode === "gallery";
  const accountRankingShare = galleryShare && galleryAccountRanking;
  const shareModeRefusal = galleryShare
    ? accountRankingShare ? galleryRefusalReason : selectedGalleryRefusalReason
    : snapshotRefusalReason;
  const buyerShare = galleryShare || shareAudience === "buyer";
  const buyerAckScope = JSON.stringify([businessId, providerAccountId, shareMode, accountRankingShare, shareAudience]);
  const buyerAcknowledged = buyerAcknowledgedFor === buyerAckScope;
  const galleryAccountLabel = selectedProviderAccount
    ? [selectedProviderAccount.name || "Meta account", selectedProviderAccount.currency].filter(Boolean).join(" · ")
    : null;
  const firstCurrency = resolveMinorUnitExponent(selectedRows[0]?.currency);
  const galleryCpaCurrency = firstCurrency.status === "resolved" &&
    selectedRows.every((row) => row.currency === firstCurrency.currency)
    ? firstCurrency.currency
    : null;
  const galleryCpaScope = JSON.stringify([businessId, providerAccountId, drStart, drEnd, galleryCpaCurrency]);
  const galleryCpaAmount = galleryCpaInput?.scope === galleryCpaScope ? galleryCpaInput.amount : "";
  const cpaText = galleryCpaAmount.trim();
  const cpaValue = /^(?:\d+|\d*\.\d+)$/.test(cpaText) ? Number(cpaText) : Number.NaN;
  const galleryCpaReference = galleryCpaCurrency && cpaValue > 0 && cpaValue <= MAX_GALLERY_CPA_REFERENCE
    ? { value: cpaValue, currency: galleryCpaCurrency }
    : null;
  const galleryCpaInvalid = Boolean(cpaText && !galleryCpaReference);

  const queryClient = useQueryClient();

  // The account's own typical creative, per story metric — a real median
  // across every synced row (not just the selection), computed once per
  // account read so the public "attention story" cards can compare against
  // something measured rather than a fabricated constant.
  const shareBenchmarks = useMemo(
    () => computeCreativeShareBenchmarks(allRows),
    [allRows],
  );

  const sharedLinksQuery = useQuery({
    queryKey: ["creative-share-links", businessId, providerAccountId],
    enabled: Boolean(businessId && providerAccountId),
    queryFn: async () => {
      const response = await fetch(
        `/api/creatives/share?businessId=${encodeURIComponent(businessId)}&providerAccountId=${encodeURIComponent(providerAccountId)}`,
        { headers: { Accept: "application/json" } },
      );
      const payload = (await response.json().catch(() => null)) as {
        grants?: CreativeShareLedgerEntry[];
      } | null;
      if (!response.ok || !payload) {
        throw new Error(creativeShareFailureMessage("load"));
      }
      return payload.grants ?? [];
    },
    staleTime: 30_000,
  });
  const invalidateSharedLinks = () =>
    queryClient.invalidateQueries({
      queryKey: ["creative-share-links", businessId, providerAccountId],
    });

  const openShareModal = () => {
    if (shareEntryRefusal) return;
    setShareError(null);
    setShareLink(null);
    shareRequestRef.current = null;
    galleryAttemptRef.current = null;
    setShareCopyStatus("idle");
    setSharePhase("config");
    const useFrozenSnapshot = !snapshotRefusalReason && Boolean(
      galleryRefusalReason || (selectedRows.length > 0 && gallerySelectionRefusalReason),
    );
    setShareMode(useFrozenSnapshot ? "snapshot" : "gallery");
    setGalleryAccountRanking(false);
    setShareAudience("creative_team");
    setBuyerAcknowledgedFor(null);
    setBuyerAckErrorShown(false);
    setShareCsv(false);
    setShareExpiryDays(7);
    setShareNote("");
    setGalleryCpaInput(null);
    setShareModalOpen(true);
  };

  const shareExpiresAtIso = () =>
    new Date(Date.now() + shareExpiryDays * 24 * 60 * 60 * 1000).toISOString();

  const submitShareCreate = async (): Promise<StudioShareLink | null> => {
    if (shareRequestRef.current) return shareRequestRef.current;
    const request = (async () => {
      setShareError(null);
      try {
        const rows = selectedRows;
        if ((!accountRankingShare && rows.length === 0) || !businessId || !providerAccountId || shareModeRefusal) {
          throw new Error("Select at least one creative first.");
        }
        let expiresAt = shareExpiresAtIso();
        let body: string;
        if (galleryShare) {
          const selection = accountRankingShare ? [] : gallerySelection;
          const cpaReference = accountRankingShare ? null : galleryCpaReference;
          const orderedSelection = [...selection].sort((a, b) => a.rowId.localeCompare(b.rowId));
          const scope = JSON.stringify([
            businessId, providerAccountId, drStart, drEnd, accountRankingShare, orderedSelection, shareExpiryDays, cpaReference,
          ]);
          if (galleryAttemptRef.current?.scope !== scope) {
            galleryAttemptRef.current = {
              scope,
              expiresAt,
              body: JSON.stringify({
                gallery: true,
                ...(accountRankingShare ? { galleryRanking: true } : {}),
                gallerySelection: selection,
                ...(cpaReference ? { galleryCpaReference: cpaReference } : {}),
                idempotencyKey: globalThis.crypto.randomUUID(),
                title: accountRankingShare ? "Account creative rankings" : "Creative gallery",
                businessId,
                providerAccountId,
                startDate: drStart,
                endDate: drEnd,
                dateRange: `${drStart} - ${drEnd}`,
                expiresAt,
                metrics: [],
                includeNotes: false,
                audience: "buyer",
                acknowledgement: BUYER_ACKNOWLEDGEMENT_VALUE,
                includeCampaignNames: false,
                includeDecisionLanguage: false,
                allowCsv: false,
                snapshotOnly: false,
                selectedRowIds: selection.map(({ rowId }) => rowId),
                creatives: accountRankingShare ? [] : rows.map(toCreatorTier0SharedCreative),
              }),
            };
          }
          ({ body, expiresAt } = galleryAttemptRef.current);
        } else {
          const sharePolicy = resolveCreativeStudioSharePolicy({
            audience: shareAudience,
            selectedMetricIds: topMetricIds,
            buyerDecisionLanguage: false,
            allowCsv: shareCsv,
            anonymizeCampaignNames: true,
          });
          body = JSON.stringify({
            title: `Creative Studio snapshot · ${rows.length} creative${rows.length === 1 ? "" : "s"}`,
            businessId,
            providerAccountId,
            dateRange: `${drStart} - ${drEnd}`,
            expiresAt: shareExpiresAtIso(),
            metrics: sharePolicy.metrics,
            includeNotes: shareNote.trim().length > 0,
            note: shareNote.trim() || undefined,
            audience: shareAudience,
            ...(shareAudience === "buyer"
              ? { acknowledgement: BUYER_ACKNOWLEDGEMENT_VALUE }
              : {}),
            presetId: "creative-studio",
            presetLabel: "Creative Studio",
            includeCampaignNames: sharePolicy.includeCampaignNames,
            includeDecisionLanguage: sharePolicy.includeDecisionLanguage,
            allowCsv: sharePolicy.allowCsv,
            snapshotOnly: true,
            filters: ["Creative Studio", "selected assets"],
            selectedRowIds: rows.map((row) => row.id),
            totalRows: allRows.length,
            benchmarks: shareBenchmarks,
            creatives: rows.map((row) =>
              sharePolicy.creatorTier0
                ? toCreatorTier0SharedCreative(row)
                : toSharedCreative(row),
            ),
          });
        }
        const response = await fetch("/api/creatives/share", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body,
        });
        const payload = (await response.json().catch(() => null)) as {
          token?: string;
          path?: string;
          url?: string;
          expiresAt?: string;
          error?: string;
        } | null;
        if (galleryShare && payload?.error === "gallery_selection_unverified") {
          setShareError(accountRankingShare
            ? "The account rankings could not be shared for this period. Check the account and date range."
            : "The selected creatives could not be verified for this period. Choose a different period or selection.");
          return null;
        }
        if (galleryShare && payload?.error === "gallery_source_unavailable") {
          setShareError(accountRankingShare
            ? "Account rankings are temporarily unavailable. Try again in a moment."
            : "Meta creative data is temporarily unavailable. Retry to verify your selection.");
          return null;
        }
        if (accountRankingShare && payload?.error === "account_not_assigned") {
          setShareError("Select a connected Meta account before sharing rankings.");
          return null;
        }
        if (!response.ok || !payload) {
          throw new Error(creativeShareFailureMessage("create"));
        }
        const absoluteUrl = resolveCreativeShareUrl(
          payload,
          typeof window === "undefined" ? "" : window.location.origin,
        );
        const token = typeof payload.token === "string" ? payload.token : null;
        if (!absoluteUrl || !token) {
          throw new Error(creativeShareFailureMessage("create"));
        }
        invalidateSharedLinks();
        return { token, url: absoluteUrl, expiresAt: payload.expiresAt ?? expiresAt };
      } catch {
        setShareError(galleryShare ? null : creativeShareFailureMessage("create"));
        return null;
      }
    })();
    shareRequestRef.current = request;
    try {
      return await request;
    } finally {
      if (shareRequestRef.current === request) shareRequestRef.current = null;
    }
  };

  const runShareCreate = async () => {
    if (sharePhase === "creating" || sharePhase === "ready" || shareModeRefusal) return;
    if (galleryShare && !accountRankingShare && galleryCpaInvalid) return;
    if (buyerShare && !buyerAcknowledged) {
      setBuyerAckErrorShown(true);
      setShareError("Confirm the financial-data notice to continue.");
      return;
    }
    setBuyerAckErrorShown(false);
    setSharePhase("creating");
    const result = await submitShareCreate();
    if (!result) {
      setSharePhase("failed");
      return;
    }
    setShareLink(result);
    setSharePhase("ready");
  };

  const handleShareCopyLink = async () => {
    if (!shareLink) return;
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(shareLink.url);
      setShareCopyStatus("copied");
    } catch {
      setShareCopyStatus("failed");
    }
  };

  const handleSharePreview = async () => {
    if (sharePhase === "ready" && shareLink) {
      window.open(shareLink.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (sharePhase === "creating" || shareModeRefusal) return;
    if (buyerShare && !buyerAcknowledged) {
      setBuyerAckErrorShown(true);
      setShareError("Confirm the financial-data notice to continue.");
      return;
    }
    setBuyerAckErrorShown(false);
    const previewWindow =
      typeof window === "undefined"
        ? null
        : window.open("about:blank", "_blank");
    if (previewWindow) previewWindow.opener = null;
    setSharePhase("creating");
    const result = await submitShareCreate();
    if (!result) {
      previewWindow?.close();
      setSharePhase("failed");
      return;
    }
    setShareLink(result);
    setSharePhase("ready");
    if (previewWindow) previewWindow.location.replace(result.url);
    else window.open(result.url, "_blank", "noopener,noreferrer");
  };

  const handleNewShare = () => {
    galleryAttemptRef.current = null;
    setGalleryCpaInput(null);
    setShareLink(null);
    setShareCopyStatus("idle");
    setShareError(null);
    setBuyerAcknowledgedFor(null);
    setBuyerAckErrorShown(false);
    setSharePhase("config");
  };

  const handleLinkCopy = async (token: string, url: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(url);
      setLinkCopyStatus((previous) => ({ ...previous, [token]: "copied" }));
    } catch {
      setLinkCopyStatus((previous) => ({ ...previous, [token]: "failed" }));
    }
  };

  const handleLinkOpen = (url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleRotateConfirm = async () => {
    if (!rotateFor) return;
    try {
      const response = await fetch(`/api/creatives/share/${rotateFor}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ businessId, action: "rotate" }),
      });
      const payload = (await response.json().catch(() => null)) as {
        token?: string;
        url?: string;
      } | null;
      if (!response.ok || !payload?.url) {
        throw new Error(creativeShareFailureMessage("rotate"));
      }
      const absoluteUrl = resolveCreativeShareUrl(
        payload,
        typeof window === "undefined" ? "" : window.location.origin,
      );
      setRotatedUrl(absoluteUrl ?? payload.url);
      setRotatePhase("done");
      invalidateSharedLinks();
    } catch {
      setShareError(creativeShareFailureMessage("rotate"));
      setRotateFor(null);
      setRotatePhase("confirm");
    }
  };

  const handleRevokeConfirm = async () => {
    if (!revokeFor) return;
    try {
      const response = await fetch(
        `/api/creatives/share/${revokeFor}?businessId=${encodeURIComponent(businessId)}`,
        { method: "DELETE", headers: { Accept: "application/json" } },
      );
      const payload = (await response.json().catch(() => null)) as {
        revoked?: boolean;
      } | null;
      if (!response.ok || !payload?.revoked) {
        throw new Error(creativeShareFailureMessage("revoke"));
      }
      setRevokePhase("done");
      invalidateSharedLinks();
    } catch {
      setShareError(creativeShareFailureMessage("revoke"));
      setRevokeFor(null);
      setRevokePhase("confirm");
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteFor) return;
    try {
      const response = await fetch(`/api/creatives/share/${deleteFor}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ businessId, action: "delete" }),
      });
      const payload = (await response.json().catch(() => null)) as {
        deleted?: boolean;
      } | null;
      if (!response.ok || !payload?.deleted) {
        throw new Error(creativeShareFailureMessage("delete"));
      }
      setDeletePhase("done");
      invalidateSharedLinks();
    } catch {
      setShareError(creativeShareFailureMessage("delete"));
      setDeleteFor(null);
      setDeletePhase("confirm");
    }
  };

  const handleCsvExport = () => {
    if (typeof window === "undefined" || allRows.length === 0) return;
    const blob = new Blob(["\ufeff" + toCsv(allRows)], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `creative-studio-assets-${drEnd}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  // Six outcomes, kept apart. `unavailable` is the one this surface used to
  // collapse into `empty`: the endpoint answered 200 with no rows because it
  // never read the account, and "No creative assets were served for this
  // window." presented that non-read as a fact about the operator's account.
  const assetsState: CreativeStudioDataState = scopeLoading
    ? "loading"
    : scopeError
      ? "error"
      : !providerAccountId
        ? "account_required"
        : creativesQuery.isError
          ? "error"
          : creativesQuery.isLoading
            ? "loading"
            : sourceHealth.kind === "unavailable"
              ? "unavailable"
              : sourceHealth.partialReason && allRows.length === 0
                ? "unavailable"
              : allRows.length === 0
                ? "empty"
                : "ready";
  const assetsMessage =
    assetsState === "loading"
      ? scopeLoading
        ? "Loading Meta accounts."
        : "Loading creative assets."
      : assetsState === "account_required"
        ? "Select a Meta ad account to view creatives."
        : assetsState === "error"
          ? "Creative data could not be loaded. Try again."
          : assetsState === "unavailable"
            ? sourceHealth.kind === "unavailable"
              ? sourceHealth.message
              : sourceHealth.partialReason
            : assetsState === "empty"
              ? requestedCreativeId
                ? "This creative was not found in the selected account and date range."
                : "No creatives found for this date range."
              : null;
  /**
   * The engine's own classification per creative, from the briefing this page
   * already fetches. It used to be fetched and discarded — the only thing read
   * off `briefingQuery` was whether it had errored — while the Status column
   * showed Meta's delivery enum instead. Nothing is computed here: the map is
   * built from served fields; unmatched, loading and unavailable reads each
   * receive their own explicit truthful text.
   */
  const servedClassifications = useMemo(
    () => buildServedCreativeClassifications(briefingQuery.data),
    [briefingQuery.data],
  );
  // D102: `degraded` is the retained same-epoch generation after a FAILED
  // latest run. Its decisions are real and stay in the Status column, stripped
  // of execution authority by the server, under one note that names both runs.
  // A degraded read that cannot name them is treated as unavailable.
  const decisionRetainedGeneration = useMemo(
    () =>
      retainedDecisionGenerationFromInventory(
        briefingQuery.data?.source?.canonicalDecisionInventory,
      ),
    [briefingQuery.data],
  );
  const decisionReadState: NonNullable<
    CreativeStudioAssetsModel["decisionReadState"]
  > = briefingQuery.isLoading
    ? "loading"
    : briefingQuery.data?.source?.canonicalDecisionInventory?.status ===
        "available"
      ? "available"
      : decisionRetainedGeneration
        ? "degraded"
        : "unavailable";
  // The day the served decision generation was computed for — the server's
  // own field, never the metric window end. Null whenever no CURRENT
  // generation was served, so the surface says nothing rather than borrowing a
  // date; a retained generation's day is named only beside the failed run's.
  const decisionAsOfDate =
    decisionReadState === "available"
      ? (briefingQuery.data?.source?.canonicalDecisionInventory?.generation
          ?.asOfDate ?? null)
      : null;
  const assetRows = useMemo(
    // `drEnd` — the SAME window end the rows themselves were fetched for, a few
    // lines above — so the age and the metrics beside it answer as of one
    // instant instead of the age quietly counting to `Date.now()`.
    () =>
      toCreativeStudioAssetRows(
        allRows,
        accountCurrency,
        servedClassifications,
        drEnd,
        // A retained generation was READ: a row it did not evaluate is `Not
        // evaluated`, exactly as on a current read.
        decisionReadState === "degraded" ? "available" : decisionReadState,
      ),
    [accountCurrency, allRows, decisionReadState, drEnd, servedClassifications],
  );
  const assetsModel = useMemo<CreativeStudioAssetsModel>(
    () => ({
      state: assetsState,
      message: assetsMessage,
      sourcePartialReason:
        assetsState === "ready" ? sourceHealth.partialReason : null,
      decisionReadState,
      decisionAsOfDate,
      metricWindow:
        drStart && drEnd ? { startDate: drStart, endDate: drEnd } : null,
      decisionRetainedGeneration,
      syncedCount:
        assetsState === "ready" || assetsState === "empty"
          ? allRows.length
          : null,
      rows: assetRows,
      persistenceKey: `creative-studio:assets:v1:${businessId}:${providerAccountId || "account-required"}`,
      onPinnedIdsChange: (ids) => {
        const visibleIds = new Set(allRows.map((row) => row.id));
        setSelectedRowIds(ids.filter((id) => visibleIds.has(id)));
      },
    }),
    [
      assetRows,
      assetsMessage,
      assetsState,
      allRows,
      businessId,
      decisionAsOfDate,
      decisionReadState,
      decisionRetainedGeneration,
      drEnd,
      drStart,
      providerAccountId,
      sourceHealth.partialReason,
    ],
  );
  const tabHrefs = useMemo(
    () =>
      buildCreativeStudioTabHrefs({
        pathname,
        businessId,
        providerAccountId,
        start: drStart,
        end: drEnd,
      }),
    [businessId, drEnd, drStart, pathname, providerAccountId],
  );

  const sharePolicyPreview = resolveCreativeStudioSharePolicy({
    audience: shareAudience,
    selectedMetricIds: topMetricIds,
    buyerDecisionLanguage: false,
    allowCsv: shareCsv,
    anonymizeCampaignNames: true,
  });
  const shareIncluded = sharePolicyPreview.metrics.map(
    (key) => PUBLIC_METRICS[key].label,
  );
  // Buyer sends exactly the columns the operator picked in the table — there
  // is no tier reduction to report. Creator-tier audiences are held to a
  // fixed metric allow-list, and everything outside it is a real removal.
  const shareRemovedMetrics =
    shareAudience === "buyer"
      ? []
      : SHARE_METRIC_KEYS.filter(
          (key) => !sharePolicyPreview.metrics.includes(key),
        );
  const shareRemoved = [
    ...(sharePolicyPreview.includeCampaignNames ? [] : ["Campaign names"]),
    "Account & workspace identifiers",
    ...(sharePolicyPreview.includeDecisionLanguage
      ? []
      : ["Decision language"]),
    ...(sharePolicyPreview.allowCsv ? [] : ["CSV download"]),
    ...shareRemovedMetrics.map((key) => PUBLIC_METRICS[key].label),
  ];
  const shareThumbnails = selectedRows.slice(0, 4).map((row) => ({
    id: row.id,
    name: row.name,
    imageUrl: assetImageUrl(row),
  }));
  const shareExpiresOnLabel = new Date(shareLink?.expiresAt ?? shareExpiresAtIso()).toLocaleDateString(
    "en-US",
    {
      month: "short",
      day: "numeric",
      year: "numeric",
    },
  );
  const shareAudienceLabel =
    SHARE_AUDIENCE_PRESETS.find((preset) => preset.value === shareAudience)
      ?.name ?? shareAudience;
  const shareKeepChips = [
    galleryShare ? "Client gallery" : shareAudienceLabel,
    accountRankingShare ? "Account rankings" : `${selectedRows.length} creative${selectedRows.length === 1 ? "" : "s"}`,
    `${shareExpiryDays}-day expiry`,
    ...(galleryShare ? [] : [sharePolicyPreview.allowCsv ? "CSV on" : "CSV off"]),
  ];
  const shareReadyMeta = shareLink
    ? [
        galleryShare
          ? { label: "Link type", value: "Client gallery" }
          : { label: "Audience preset", value: shareAudienceLabel },
        accountRankingShare
          ? { label: "Scope", value: `Account rankings · ${galleryAccountLabel ?? "Meta account"}` }
          : { label: "Creatives", value: String(selectedRows.length) },
        galleryShare
          ? { label: "Default period", value: accountRankingShare ? "Last 7 days" : "Last 28 days" }
          : { label: "Date range", value: `${drStart} – ${drEnd}` },
        {
          label: "Created",
          value: new Date().toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
            hour: "numeric",
            minute: "2-digit",
          }),
        },
        { label: "Expires", value: shareExpiresOnLabel },
        ...(galleryShare ? [] : [{
          label: "CSV download",
          value: sharePolicyPreview.allowCsv ? "Allowed" : "Off",
        }]),
      ]
    : [];

  const sharedLinksRows: SharedLinksManagerRowViewModel[] = (
    sharedLinksQuery.data ?? []
  ).map((entry) => {
    const url =
      resolveCreativeShareUrl(
        { token: entry.token },
        typeof window === "undefined" ? "" : window.location.origin,
      ) ?? `/share/creative/${entry.token}`;
    const copyState = linkCopyStatus[entry.token] ?? "idle";
    return {
      entry,
      url,
      audienceLabel:
        entry.accountRanking === true
          ? "Account rankings"
          : entry.gallery === true
          ? "Client gallery"
          : SHARE_AUDIENCE_PRESETS.find((preset) => preset.value === entry.audience)?.name ?? entry.audience,
      statusLabel:
        entry.status === "active"
          ? "Active"
          : entry.status === "expired"
            ? "Expired"
            : "Revoked",
      metaLine: `${entry.accountRanking ? "All eligible creatives" : `${entry.creativeCount} creative${entry.creativeCount === 1 ? "" : "s"}`} · created ${new Date(entry.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · expires ${new Date(entry.expiresAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · ${entry.openCount} open${entry.openCount === 1 ? "" : "s"}`,
      copyLabel:
        copyState === "copied"
          ? "Copied"
          : copyState === "failed"
            ? "Copy failed"
            : "Copy",
    };
  });
  const rotateEntry = rotateFor
    ? sharedLinksRows.find((row) => row.entry.token === rotateFor)
    : null;
  const revokeEntry = revokeFor
    ? sharedLinksRows.find((row) => row.entry.token === revokeFor)
    : null;
  const deleteEntry = deleteFor
    ? sharedLinksRows.find((row) => row.entry.token === deleteFor)
    : null;
  const rotateCopyState = rotateFor
    ? (linkCopyStatus[`rotate:${rotateFor}`] ?? "idle")
    : "idle";

  if (!businessId) return <BusinessEmptyState />;

  return (
    <PlanGate requiredPlan="growth">
      <div
        data-testid="creative-studio-page"
        data-creatives-query-status={creativesQuery.status}
        data-creatives-fetch-status={creativesQuery.fetchStatus}
        // The resolved source verdict, readable without inspecting prose. It
        // is an attribute, not a new visual element: the surface still says
        // what it has to say through the existing table message and the shared
        // freshness bar.
        data-assets-state={assetsState}
        data-assets-source-status={creativesQuery.data?.status ?? "unread"}
        data-responsive-studio="true"
        data-provider-writes="none"
      >
        {requestedCreativeId ? (
          <p role="status">Creative filter: {requestedCreativeId}. <a href={clearCreativeHref}>Show all creatives</a></p>
        ) : null}
        <CreativeStudioExact
          activeTab="assets"
          tabHrefs={tabHrefs}
          counts={buildCreativeStudioTabCounts({
            assets: assetsModel.syncedCount,
          })}
          // The export writes a file only when this tab actually has rows.
          // Passing the handler unconditionally left Export CSV enabled while
          // the tab was loading, unreadable, account-gated or empty, where
          // `handleCsvExport` returns without producing anything — a button
          // that silently does nothing. Same gate the Copies and Landing Pages
          // tabs already apply.
          onExport={allRows.length > 0 ? handleCsvExport : undefined}
          onShare={openShareModal}
          shareRefusalReason={shareEntryRefusal}
          shareGalleryOnly={galleryOnly}
          shareAccountRankingAvailable={!galleryRefusalReason}
          shareSelectedCount={selectedRows.length}
          sharedLinksCount={
            sharedLinksQuery.data ? sharedLinksQuery.data.length : null
          }
          onOpenSharedLinks={() => setLinksOpen(true)}
          assets={assetsModel}
        />

        <CreativeMembershipCoverageTable coverage={creativesQuery.data?.membershipCoverage}
          businessId={businessId} providerAccountId={providerAccountId} startDate={drStart} endDate={drEnd} />

        {shareModalOpen ? (
          <ShareSnapshotModal
            accountLabel={galleryAccountLabel}
            accountRanking={accountRankingShare}
            onChooseAccountRanking={() => {
              if (accountRankingShare || galleryRefusalReason) return;
              setShareMode("gallery");
              setGalleryAccountRanking(true);
              setBuyerAcknowledgedFor(null);
              setBuyerAckErrorShown(false);
              setShareError(null);
              setShareExpiryDays((days) => days === 30 ? 7 : days);
            }}
            audience={shareAudience}
            mode={shareMode}
            galleryRefusalReason={galleryRefusalReason}
            gallerySelectionRefusalReason={gallerySelectionRefusalReason}
            snapshotRefusalReason={snapshotRefusalReason}
            galleryCpaCurrency={galleryCpaCurrency}
            galleryCpaAmount={galleryCpaAmount}
            galleryCpaInvalid={galleryCpaInvalid}
            onGalleryCpaAmountChange={(amount) => setGalleryCpaInput({ scope: galleryCpaScope, amount })}
            onModeChange={(nextMode) => {
              if ((nextMode === shareMode && !accountRankingShare) ||
                (nextMode === "gallery" ? selectedGalleryRefusalReason : snapshotRefusalReason)) return;
              setShareMode(nextMode);
              setGalleryAccountRanking(false);
              setBuyerAcknowledgedFor(null);
              setBuyerAckErrorShown(false);
              setShareError(null);
              setShareExpiryDays((days) =>
                (nextMode === "gallery" && days === 30) || (nextMode === "snapshot" && days === 3)
                  ? 7
                  : days,
              );
            }}
            onAudienceChange={(nextAudience) => {
              setShareAudience(nextAudience);
              if (nextAudience !== "buyer") {
                setBuyerAcknowledgedFor(null);
                setBuyerAckErrorShown(false);
              }
            }}
            buyerAckErrorShown={buyerAckErrorShown}
            buyerAckOn={buyerAcknowledged}
            buyerAckRequired={buyerShare}
            copyFailedShown={shareCopyStatus === "failed"}
            copyLabel={
              shareCopyStatus === "copied"
                ? "Link copied"
                : shareCopyStatus === "failed"
                  ? "Copy failed"
                  : "Copy link"
            }
            csvOn={sharePolicyPreview.allowCsv}
            csvShown={shareAudience === "buyer"}
            dateRangeLabel={`${drStart} – ${drEnd}`}
            errorMessage={shareError}
            expiresOnLabel={shareExpiresOnLabel}
            expiryDays={shareExpiryDays}
            frozenAsOfLabel={drEnd}
            included={shareIncluded}
            keepChips={shareKeepChips}
            note={shareNote}
            onBackToConfig={() => {
              setSharePhase("config");
              setShareError(null);
            }}
            onBuyerAckToggle={() => {
              setBuyerAcknowledgedFor((value) => value === buyerAckScope ? null : buyerAckScope);
              setBuyerAckErrorShown(false);
              setShareError(null);
            }}
            onCancel={() => setShareModalOpen(false)}
            onClose={() => {
              if (sharePhase !== "creating") setShareModalOpen(false);
            }}
            onCopy={handleShareCopyLink}
            onCreate={runShareCreate}
            onCsvToggle={() => setShareCsv((value) => !value)}
            onExpiryChange={setShareExpiryDays}
            onManageLinks={() => setLinksOpen(true)}
            onNewShare={handleNewShare}
            onNoteChange={setShareNote}
            onOpenReady={() => {
              if (shareLink)
                window.open(shareLink.url, "_blank", "noopener,noreferrer");
            }}
            onPreview={handleSharePreview}
            onRetry={runShareCreate}
            phase={sharePhase}
            presets={SHARE_AUDIENCE_PRESETS}
            readyCreatedLabel={
              shareReadyMeta.find((row) => row.label === "Created")?.value ?? ""
            }
            readyMeta={shareReadyMeta}
            readyUrl={shareLink?.url ?? null}
            removed={shareRemoved}
            selectedCount={selectedRows.length}
            thumbnails={shareThumbnails}
          />
        ) : null}

        {linksOpen ? (
          <SharedLinksManager
            errorMessage={
              sharedLinksQuery.isError
                ? creativeShareFailureMessage("load")
                : null
            }
            loading={sharedLinksQuery.isLoading}
            onClose={() => setLinksOpen(false)}
            onCopy={handleLinkCopy}
            onGoSelectCreatives={() => {
              setLinksOpen(false);
              setShareModalOpen(false);
            }}
            onOpen={(token) => {
              const row = sharedLinksRows.find(
                (entry) => entry.entry.token === token,
              );
              if (row) handleLinkOpen(row.url);
            }}
            onDelete={(token) => {
              setDeleteFor(token);
              setDeletePhase("confirm");
            }}
            onRevoke={(token) => {
              setRevokeFor(token);
              setRevokePhase("confirm");
            }}
            onRotate={(token) => {
              setRotateFor(token);
              setRotatePhase("confirm");
              setRotatedUrl(null);
            }}
            rows={sharedLinksRows}
          />
        ) : null}

        {rotateFor ? (
          <RotateLinkDialog
            copyLabel={
              rotateCopyState === "copied"
                ? "Copied"
                : rotateCopyState === "failed"
                  ? "Copy failed"
                  : "Copy"
            }
            newUrl={rotatedUrl ?? ""}
            onCancel={() => {
              setRotateFor(null);
              setRotatePhase("confirm");
            }}
            onConfirm={handleRotateConfirm}
            onCopy={() => {
              if (rotatedUrl) handleLinkCopy(`rotate:${rotateFor}`, rotatedUrl);
            }}
            onDone={() => {
              setRotateFor(null);
              setRotatePhase("confirm");
              setRotatedUrl(null);
            }}
            onSeeOldLink={() => {
              setRotateFor(null);
              setRotatePhase("confirm");
            }}
            phase={rotatePhase}
            title={rotateEntry?.entry.title ?? ""}
          />
        ) : null}

        {revokeFor ? (
          <RevokeLinkDialog
            onCancel={() => {
              setRevokeFor(null);
              setRevokePhase("confirm");
            }}
            onConfirm={handleRevokeConfirm}
            onDone={() => {
              setRevokeFor(null);
              setRevokePhase("confirm");
            }}
            onSeePage={() => {
              if (revokeEntry) handleLinkOpen(revokeEntry.url);
              setRevokeFor(null);
              setRevokePhase("confirm");
            }}
            phase={revokePhase}
            title={revokeEntry?.entry.title ?? ""}
          />
        ) : null}

        {deleteFor ? (
          <DeleteLinkDialog
            onCancel={() => {
              setDeleteFor(null);
              setDeletePhase("confirm");
            }}
            onConfirm={handleDeleteConfirm}
            onDone={() => {
              setDeleteFor(null);
              setDeletePhase("confirm");
            }}
            phase={deletePhase}
            title={deleteEntry?.entry.title ?? ""}
          />
        ) : null}
      </div>
    </PlanGate>
  );
}

/**
 * Who each audience preset is for, in the operator's own words.
 *
 * Static copy — what actually gets sent per audience lives in
 * `resolveCreativeStudioSharePolicy` and is rendered separately in the
 * Included/Removed grid, so this cannot drift into a claim the payload
 * does not keep.
 */
const SHARE_AUDIENCE_PRESETS: readonly ShareAudiencePresetViewModel[] = [
  {
    value: "buyer",
    name: "Client stakeholder",
    tag: "audience: buyer",
    who: "For the client's marketing or finance lead.",
    badge: null,
    points: [
      "The metric columns currently shown in the table",
      "Buyer-safe action history",
      "Optional CSV download",
    ],
  },
  {
    value: "creative_team",
    name: "Creative team",
    tag: "audience: creative_team",
    who: "For editors and designers briefing the next round.",
    badge: "Safest default",
    points: [
      "Attention metrics: thumbstop, CTR, video completion",
      "No spend, revenue or CSV",
    ],
  },
  {
    value: "external",
    name: "External reviewer",
    tag: "audience: external",
    who: "For reviewers outside both teams.",
    badge: "Strictest",
    points: [
      "Attention metrics only, no internal identifiers",
      "No spend, revenue, CSV or decisions",
    ],
  },
];
