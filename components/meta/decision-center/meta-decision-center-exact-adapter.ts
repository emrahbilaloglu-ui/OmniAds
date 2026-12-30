import { NATIVE_AD_ENGINE_VERSION } from "@/lib/creative-decision-engine/types";
import { isNonEconomicAuthorityHold } from "@/lib/meta/decision-authority-hold";
import { reportingDayCount } from "@/lib/meta/reporting-period";
import { metaDecisionConfidenceBasisText, metaDecisionRequirementText } from "@/lib/meta/decision-evidence-presentation";
import type {
  MetaDecisionCenterExactActionRowViewModel,
  MetaDecisionCenterExactArchiveRowViewModel,
  MetaDecisionCenterExactCapabilityGapViewModel,
  MetaDecisionCenterExactCreativeDecisionViewModel,
  MetaDecisionCenterExactCreativeGroupViewModel,
  MetaDecisionCenterExactHealthyGroupViewModel,
  MetaDecisionCenterExactInspectorViewModel,
  MetaDecisionCenterExactNeedsResolutionRowViewModel,
  MetaDecisionCenterExactNonSalesViewModel,
  MetaDecisionCenterExactSourceFactViewModel,
  MetaDecisionCenterExactSourceProvenanceViewModel,
  MetaDecisionCenterExactTone,
  MetaDecisionCenterExactViewModel,
  MetaDecisionCenterExactWatchingRowViewModel,
  MetaDecisionCenterExactWatchSegmentViewModel,
  MetaDecisionCenterExactWindow,
} from "@/components/meta/decision-center/MetaDecisionCenterExact";
import type {
  MetaArchivedEntity,
  MetaDecisionsWorkspacePayload,
  MetaHealthyEntity,
  MetaStructureInventoryEntity,
  MetaWatchingSegment,
} from "@/components/meta/redesign/types";
import type { MetaHistoryAccount } from "@/lib/meta/history-contract";
import {
  buyerAuthorityBlockerCopy,
  buyerCapabilityLabel,
  buyerLimitationCopy,
  buyerLimitationTitle,
  buyerSourceHeadline,
  buyerStructureHeadline,
} from "@/lib/meta/buyer-copy";
import type { MetaRecommendation } from "@/lib/meta/recommendations";
import type { MetaAutomationReadinessBlocker } from "@/lib/meta/automation-readiness";
import {
  isMetaDecisionPublicationRefusal,
  type MetaCanonicalDecision,
  type MetaDecisionsWorkspaceReadModel,
} from "@/lib/meta/decisions-workspace-contract";
import type {
  MetaOsAdDecision,
  MetaOsDecisionAction,
  MetaOsDecisionLane,
  MetaOsDecisionsPresentation,
  MetaOsStructureNode,
} from "@/lib/meta/decisions-os-contract";
import { canCreateBrief } from "@/lib/zero-base/creative/studio-adapters";
import { normalizeMediaUrl } from "@/lib/meta/creatives-utils";
import { adPerformanceAvailability } from "@/lib/meta/ad-performance-availability";
import type { MetaAdCtrObservation } from "@/app/api/meta/ads/series/route";
import { metaCreativeThumbnailRecoveryUrl } from "@/lib/meta/creative-thumbnail-recovery-url";

const EM_DASH = "—";

const CREATIVE_POSTURE_SLOTS = [
  {
    id: "fatigued-spend-share",
    label: "Fatigued spend share",
    tone: "negative",
  },
  {
    id: "winner-concentration",
    label: "Winner concentration",
    tone: "warning",
  },
  // Decision frequency uses each ad's admitted economic window.
  { id: "average-frequency", label: "Avg daily frequency", tone: "warning" },
  /*
    RENAMED to what it actually counts (Codex C22). "Refresh pipeline" implied
    every Refresh the engine reached; the number underneath counted only the
    AUTHORIZED ones, and a held Refresh publishes `keep`, so an account whose
    engine had concluded Refresh on a dozen creatives read zero. The held count
    now travels in the detail line beside it.
  */
  /*
    ROUND 9 ITEM 7: "authorized" is a permission model. What the tile counts is
    the Refresh recommendations a buyer can act on right now.
  */
  { id: "refresh-pipeline", label: "Refresh ready to apply", tone: "automation" },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  tone: MetaDecisionCenterExactTone;
}>;

const UPPER_FUNNEL_SLOTS = [
  { id: "thruplay", label: "Thruplay" },
  { id: "cpm", label: "CPM" },
  { id: "cpm-account-p50", label: "CPM · acct p50" },
  /*
    KEEPS ITS WINDOW, unlike the spend and purchase labels beside it.
    Those name a number the surface actually renders, and the admitted economic
    window behind that number is shorter than 28 days for most ads, so the
    caption was removed rather than guessed. This row renders no number at all —
    see the EM_DASH below and the note beside it: reach is a de-duplicated count
    of people and a sum over daily rows is not a 28-day reach. The label names
    the window we would report if we could compute it, next to a dash that says
    we cannot, and so it claims coverage for nothing.
  */
  { id: "reach-28d", label: "Reach · 28d" },
] as const;

const WATCH_SEGMENT_SLOTS = [
  { key: "learning", label: "Learning" },
  { key: "recently_changed", label: "Recently changed" },
  { key: "mid_confidence", label: "Mid confidence" },
  { key: "deferred", label: "Deferred" },
  { key: "insufficient_signal", label: "Insufficient signal" },
] as const satisfies ReadonlyArray<{
  key: MetaWatchingSegment["key"];
  label: string;
}>;

/**
 * One row of the Archive lane, tagged with the grain the server served it at.
 *
 * The lane holds two different kinds of thing. `lanes.archive` carries
 * campaign and ad-set rows. `decisionReadModel.queue.inactiveAssets` carries
 * Ad-grain decisions the read model withheld from every live queue because the
 * current hierarchy is not exactly ACTIVE. An ad is not a smaller ad set, and
 * the two cannot be told apart from a name and a spend figure alone, so the
 * grain travels with the row instead of being guessed at the far end.
 */
export type MetaDecisionCenterExactArchiveItem =
  | { kind: "structure"; row: MetaArchivedEntity }
  | { kind: "ad"; decision: MetaCanonicalDecision };

export interface MetaDecisionCenterExactAdapterOverrides {
  actionNow?: readonly MetaRecommendation[];
  watching?: readonly MetaRecommendation[];
  watchSegments?: readonly MetaWatchingSegment[];
  healthy?: readonly MetaHealthyEntity[];
  nonSales?: readonly MetaRecommendation[];
  archive?: readonly MetaDecisionCenterExactArchiveItem[];
  creatives?: readonly MetaOsAdDecision[];
  canonicalDecisions?: readonly MetaCanonicalDecision[];
  /** Caller-owned, server-backed deferred count after local filtering. */
  deferredCount?: number;
  /**
   * Daily CTR per ad id, for the creative rows' sparklines.
   *
   * Supplied by the caller because it is a second read the adapter must not
   * make. An ad with no entry keeps the honest empty path.
   */
  creativeCtrSeriesByAdId?: ReadonlyMap<string, readonly number[]>;
  /** Finalized Ad-day facts for display only, never decision authority. */
  creativeCtrObservationByAdId?: ReadonlyMap<string, MetaAdCtrObservation>;
}

export interface MetaDecisionCenterExactAdapterCallbacks {
  /** Existing guarded/review routing owned by the caller. */
  onStructurePrimary?: (
    recommendation: MetaRecommendation,
    action: MetaOsDecisionAction,
  ) => void;
  onStructureMenu?: (recommendation: MetaRecommendation) => void;
  onWatchingReview?: (recommendation: MetaRecommendation) => void;
  /** Drawer/review only. The adapter exposes no creative provider-write callback. */
  onCreativeReview?: (
    decision: MetaOsAdDecision,
    canonicalDecision: MetaCanonicalDecision | null,
  ) => void;
  /**
   * Where a brief is created from this decision (`live:CREATIVE-07 brief`).
   *
   * The adapter resolves the LINEAGE — creative id, decision snapshot, trigger
   * — and the caller turns it into an href, because only the caller knows which
   * route family it is rendering in. Absent means the surface offers no brief
   * control at all, which is different from offering one that refuses.
   */
  briefHref?: (lineage: {
    creativeId: string;
    snapshotId: string;
    trigger: string;
  }) => string | null;
}

export type MetaDecisionCenterExactAdapterSelection =
  | { kind: "structure"; recommendationId: string }
  | { kind: "creative"; decisionId: string; sourceSnapshotId?: string | null }
  | null;

export interface MetaDecisionCenterExactAdapterInput {
  workspace: MetaDecisionsWorkspacePayload;
  account?: MetaHistoryAccount | null;
  overrides?: MetaDecisionCenterExactAdapterOverrides;
  callbacks?: MetaDecisionCenterExactAdapterCallbacks;
  /** Explicit clock input keeps relative sync copy deterministic. */
  now?: Date | string | number;
  /** Undefined selects the first server Action Now row; null suppresses the inspector. */
  selection?: MetaDecisionCenterExactAdapterSelection;
  /** Structure lane whose first served row owns the resting evidence inspector. */
  defaultSelectionLane?: "action" | "needsres" | "watching";
}

function nonBlank(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function finite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function titleToken(value: string | null | undefined): string {
  const normalized = nonBlank(value);
  if (!normalized) return EM_DASH;
  return normalized
    .replaceAll("_", " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

/**
 * Keep the header on the compact V2 provenance line while retaining the exact
 * build id in the evidence panel. Short semantic/test versions remain
 * untouched; only long release identifiers are reduced to their leading
 * version token.
 */
function compactEngineVersion(value: string): string {
  if (value.length <= 20) return value;
  return value.match(/^v?\d+(?:\.\d+){0,2}/)?.[0] ?? `${value.slice(0, 17)}…`;
}

function currencyCode(value: string | null | undefined): string | null {
  const normalized = value?.trim().toUpperCase() ?? "";
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function formatMoney(
  value: number | null | undefined,
  currency: string | null | undefined,
): string {
  const amount = finite(value);
  const code = currencyCode(currency);
  if (amount === null || code === null) return EM_DASH;
  const symbol =
    code === "USD" ? "$" : code === "EUR" ? "€" : code === "TRY" ? "₺" : null;
  return symbol
    ? `${symbol}${formatNumber(amount)}`
    : `${code} ${formatNumber(amount)}`;
}

function formatRoas(value: number | null | undefined): string {
  const normalized = finite(value);
  return normalized === null ? EM_DASH : normalized.toFixed(2);
}

/**
 * A rate the server has ALREADY expressed in percent.
 *
 * The one thing this must not do is multiply. `ctr` reaches the client as
 * `(clicks / impressions) * 100` from the warehouse (lib/meta/serving.ts:1090)
 * and as Meta's own percent-valued `insight.ctr` from the live path
 * (lib/meta/live.ts:332); scaling it here would print 240% for a 2.4% rate,
 * the same class of unit error the inventory's budget column refuses to make
 * in the other direction. A measured 0 stays "0.00%" — an ad with
 * impressions and no clicks has a real, zero click-through rate.
 */
function formatPercent(value: number | null | undefined): string {
  const normalized = finite(value);
  return normalized === null ? EM_DASH : `${normalized.toFixed(2)}%`;
}

/**
 * ROAS, or a dash when there was no spend to divide by.
 *
 * Return on ad spend is undefined at zero spend, not zero — and the rollup
 * reports a literal `0` for both "spent nothing" and "summed no rows at all".
 * Printing `0.00` turned the second into a confident claim that the account
 * earned nothing, which is how a Decision Center kept saying ROAS 0.00 for an
 * account spending over a thousand dollars a day.
 */
function formatRoasAgainstSpend(
  roas: number | null | undefined,
  spend: number | null | undefined,
): string {
  const spent = finite(spend);
  if (spent === null || spent <= 0) return EM_DASH;
  return formatRoas(roas);
}

function roasLabel(workspace: MetaDecisionsWorkspacePayload): string {
  const days = reportingDayCount(workspace.startDate, workspace.endDate);
  return days === null ? "ROAS · period unavailable" : `ROAS · ${days}d`;
}

/**
 * The ROAS reference line, carrying the noun for the source the server named.
 *
 * `/api/meta/account-pulse` resolves the reference in FOUR arms and says which
 * one is in force in `target_source`: a fresh commercial-truth target, a stale
 * one, the account median it measured itself when there is no commercial truth
 * (`target: null`, `median: <the number>`,
 * `target_source: "account_median"` — app/api/meta/account-pulse/route.ts:200-208),
 * and nothing at all. Formatting only `target` printed an em dash over that
 * measured median, so every business unit without a fresh target was told the
 * reference was unavailable while the server held it one field away.
 *
 * THE MEDIAN IS NOT A TARGET and is never printed as one. Moving it into the
 * target's place would invent a target nobody set — and would contradict the
 * mobile decision line, which draws "vs N x target" from the same null
 * `pulse.roas.target` and correctly draws nothing in this arm. So the median
 * arrives under its own noun, "account median", which is why the noun lives
 * here and not in the tile's markup: a caller cannot prefix "target" onto a
 * string that already says what it is.
 *
 * Distinct per arm, so no two can be mistaken for each other:
 *   commercial_truth        -> `target 2.50`
 *   commercial_truth_stale  -> `target 2.50 · stale` / `· freshness unknown`
 *   account_median          -> `account median 2.10`
 *   none                    -> `target —`  (a genuine absence, and it stays one)
 *
 * Freshness qualifies the commercial-truth pack, so it is not repeated on the
 * median line: it would be describing a target that is not what is shown. And
 * "no target set" is deliberately NOT claimed here — the server reaches this
 * arm both when no pack exists and when the pack READ FAILED (route.ts:180-184
 * catches into `target: null`), and a read failure must never be printed as a
 * measured absence.
 */
function targetRoasDisplay(
  value: number | null | undefined,
  freshness: MetaDecisionsWorkspacePayload["pulse"]["roas"]["targetFreshness"],
  source: MetaDecisionsWorkspacePayload["pulse"]["roas"]["target_source"],
  median: number | null | undefined,
): string {
  if (source === "account_median") {
    return `account median ${formatRoas(median)}`;
  }
  const formatted = formatRoas(value);
  if (formatted === EM_DASH || freshness === "fresh")
    return `target ${formatted}`;
  if (freshness === "stale") return `target ${formatted} · stale`;
  if (source === "none") return `target ${formatted}`;
  return `target ${formatted} · freshness unknown`;
}

function moneyAndRoas(input: {
  spend: number | null | undefined;
  roas: number | null | undefined;
  currency: string | null | undefined;
}): string {
  const spend = formatMoney(input.spend, input.currency);
  const roas = formatRoas(input.roas);
  return spend === EM_DASH && roas === EM_DASH
    ? EM_DASH
    : `${spend} · ROAS ${roas}`;
}

function percentageDelta(
  current: number | null | undefined,
  baseline: number | null | undefined,
): string {
  const currentValue = finite(current);
  const baselineValue = finite(baseline);
  if (currentValue === null || baselineValue === null || baselineValue === 0) {
    return EM_DASH;
  }
  const delta = ((currentValue - baselineValue) / baselineValue) * 100;
  return `${delta >= 0 ? "+" : ""}${delta.toFixed(0)}% vs 7d avg`;
}

function sparkPath(
  values: readonly number[] | null | undefined,
): string | null {
  if (
    !values ||
    values.length < 2 ||
    values.some((value) => finite(value) === null)
  ) {
    return null;
  }
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const span = maximum - minimum || 1;
  return values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 100;
      const y = 18 - ((value - minimum) / span) * 16;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function utcTime(value: string | null | undefined): string {
  const timestamp = nonBlank(value);
  if (!timestamp) return EM_DASH;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return EM_DASH;
  return `${String(date.getUTCHours()).padStart(2, "0")}:${String(
    date.getUTCMinutes(),
  ).padStart(2, "0")} UTC`;
}

function timestamp(
  value: Date | string | number | null | undefined,
): number | null {
  if (value == null) return null;
  const parsed =
    value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function relativeAge(
  value: string | null | undefined,
  now: Date | string | number | null | undefined,
): string | null {
  const thenMs = timestamp(value);
  const nowMs = timestamp(now);
  if (thenMs === null || nowMs === null) return null;
  const minutes = Math.max(0, Math.round((nowMs - thenMs) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function activeWindow(
  value: MetaDecisionsWorkspacePayload["window"],
): MetaDecisionCenterExactWindow | null {
  return value === "7d" || value === "14d" || value === "28d" || value === "90d"
    ? value
    : null;
}

/**
 * The tone the card, its label pill and its action button all wear.
 *
 * PRESENTATION ONLY. This colours a decision the server already made; it
 * never changes which decision is served, and an unmapped label stays
 * neutral rather than being guessed into a colour.
 *
 * The mapping used to cover seven labels, four of which the engine does not
 * actually emit (`protect`, `below_breakeven`, `fatigue` never appear in
 * meta_decision_snapshots_daily). Meanwhile the labels it DOES emit most were
 * all falling through to neutral, which is why the queue rendered flat while
 * the stylesheet already carried the full palette and the card already drew a
 * 4px tone bar. Counted in production rather than assumed:
 *   keep 397,933 · out_of_scope 115,917 · diagnose 19,414 · rebuild 3,802 ·
 *   tune 1,959 · refresh 1,746 · cut 1,297 · scale 844 · swap 90 · test_more 83
 *
 * `rebuild` and `swap` are purple on the reference's own evidence — the
 * canonical card renders "Rebuild in Launchpad" in purple, and both route the
 * same way `refresh` does. `keep`, `tune` and `test_more` are the operator's
 * call, recorded here so the reasoning is not lost: green, amber, blue.
 * `out_of_scope` stays neutral — a row outside the sales objective is not a
 * verdict about its performance.
 */
export function decisionTone(
  value: string | null | undefined,
): MetaDecisionCenterExactTone {
  switch (value?.trim().toLowerCase()) {
    case "scale":
    case "protect":
    case "keep":
      return "positive";
    case "cut":
    case "below_breakeven":
      return "negative";
    case "refresh":
    case "fatigue":
    case "rebuild":
    case "swap":
      return "automation";
    case "diagnose":
    case "tune":
      return "warning";
    case "test_more":
      return "info";
    default:
      return "neutral";
  }
}

function actionTone(
  action: MetaOsDecisionAction | null,
): MetaDecisionCenterExactTone {
  if (!action) return "neutral";
  if (action.providerMutation === "pause") return "negative";
  if (action.providerMutation === "resume") return "positive";
  if (action.intent === "launchpad" || action.intent === "brief")
    return "automation";
  if (action.intent === "manual" || action.intent === "review")
    return "warning";
  return "neutral";
}

function confidenceTone(
  value: "high" | "medium" | "low" | "unknown" | null | undefined,
): MetaDecisionCenterExactTone {
  if (value === "high") return "positive";
  if (value === "medium") return "warning";
  return "neutral";
}

function segmentTone(
  value: string | null | undefined,
): MetaDecisionCenterExactTone {
  if (value === "learning") return "info";
  if (
    value === "mid_confidence" ||
    value === "missing_target" ||
    value === "issues"
  ) {
    return "warning";
  }
  return "neutral";
}

function structureLevel(value: MetaRecommendation["level"]): string {
  if (value === "adset") return "Ad set";
  if (value === "campaign") return "Campaign";
  return "Account";
}

function entityName(recommendation: MetaRecommendation): string {
  return (
    nonBlank(recommendation.adsetName) ??
    nonBlank(recommendation.campaignName) ??
    nonBlank(recommendation.title) ??
    EM_DASH
  );
}

function automaticRoleChip(recommendation: MetaRecommendation): string | null {
  const context = recommendation.campaignContext;
  if (!context || !context.kind ||
      (context.source !== "system_inferred" && context.source !== "operator_declared")) return null;
  // The ad-set row may carry its parent's kind as an untrusted suggestion.
  // Without an explicit role-basis field on this snapshot, don't print that
  // suggestion as if the ad set itself had been classified.
  if (recommendation.level === "adset" && context.trustedForAction !== true) {
    return "Ad set role unverified";
  }
  const owner = recommendation.level === "adset" ? "Ad set" : "Campaign";
  return context.trustedForAction === true
    ? `${owner} · ${titleToken(context.kind)}`
    : `${owner} likely ${titleToken(context.kind)} · unverified`;
}

function structureChips(recommendation: MetaRecommendation): string[] {
  const candidates = [automaticRoleChip(recommendation)];
  return candidates
    .filter((value): value is string => Boolean(value))
    .slice(0, 3);
}

/**
 * One row's place in the campaign -> ad set structure, said with the fields the
 * row already carries.
 *
 * The queue lists campaign rows and ad-set rows as flat siblings, so an ad set
 * called "Bathroom-DPA" sitting under a campaign called "Claude-DPA-USA" reads
 * as a peer of it rather than as part of it, and the operator cannot tell which
 * ad set belongs to which campaign. Every recommendation already states its own
 * `level` and its parent `campaignId`/`campaignName`, so the relation is read
 * off those and nothing else: no parent is inferred, none is fetched, and no row
 * is moved, regrouped or re-sorted -- lane membership and order stay exactly as
 * the server sent them.
 */
interface LaneLineage {
  readonly label: string;
  readonly role: "parent" | "child";
}

/**
 * The lineage of every row in ONE lane.
 *
 * The scope is the lane rather than the account on purpose: "in this lane" is a
 * claim about the rows actually on screen, which is the question the operator is
 * asking. An ad set whose campaign row is not in the lane still says which
 * campaign it belongs to -- a parent row that is not in this lane is not an
 * absent parent, and the label must not imply that it is.
 */
function laneLineage(
  recommendations: readonly MetaRecommendation[],
): Map<string, LaneLineage> {
  const adsetsByCampaignId = new Map<string, number>();
  const campaignRowIds = new Set<string>();
  for (const recommendation of recommendations) {
    const campaignId = nonBlank(recommendation.campaignId);
    if (!campaignId) continue;
    if (recommendation.level === "adset") {
      adsetsByCampaignId.set(
        campaignId,
        (adsetsByCampaignId.get(campaignId) ?? 0) + 1,
      );
    } else if (recommendation.level === "campaign") {
      campaignRowIds.add(campaignId);
    }
  }

  const lineage = new Map<string, LaneLineage>();
  for (const recommendation of recommendations) {
    const campaignId = nonBlank(recommendation.campaignId);
    if (recommendation.level === "adset") {
      // The served campaign name, or the em dash when the payload did not name
      // one. An ad set always belongs to a campaign; a blank name is a missing
      // value, not a missing parent.
      const parent = nonBlank(recommendation.campaignName) ?? EM_DASH;
      const parentInLane = campaignId ? campaignRowIds.has(campaignId) : false;
      lineage.set(recommendation.id, {
        role: "child",
        label: parentInLane
          ? `In ${parent} \u00b7 campaign also in this lane`
          : `In ${parent}`,
      });
      continue;
    }
    if (recommendation.level !== "campaign" || !campaignId) continue;
    const children = adsetsByCampaignId.get(campaignId) ?? 0;
    // Silence rather than "0 ad sets": the lane holding no ad-set row for this
    // campaign says nothing about whether the campaign has any.
    if (children === 0) continue;
    lineage.set(recommendation.id, {
      role: "parent",
      label: `${children} ad set${children === 1 ? "" : "s"} in this lane`,
    });
  }
  return lineage;
}

function structureNodesByRecommendationId(
  workspace: MetaDecisionsWorkspacePayload,
): Map<string, MetaOsStructureNode> {
  const nodes = new Map<string, MetaOsStructureNode>();
  for (const group of workspace.os?.structure?.groups ?? []) {
    for (const node of [group.campaign, ...group.adsets]) {
      const recommendationId = nonBlank(node.sourceRecommendationId);
      if (recommendationId && !nodes.has(recommendationId)) {
        nodes.set(recommendationId, node);
      }
    }
  }
  return nodes;
}

function structureEntityKeyForRecommendation(
  recommendation: MetaRecommendation,
): string | null {
  if (recommendation.level === "campaign") {
    return `campaign:${nonBlank(recommendation.campaignId) ?? recommendation.id}`;
  }
  if (recommendation.level === "adset") {
    return `adset:${nonBlank(recommendation.adsetId) ?? recommendation.id}`;
  }
  return null;
}

function structureNodesByEntityKey(
  workspace: MetaDecisionsWorkspacePayload,
): Map<string, MetaOsStructureNode> {
  const nodes = new Map<string, MetaOsStructureNode>();
  for (const group of workspace.os?.structure?.groups ?? []) {
    for (const node of [group.campaign, ...group.adsets]) {
      const providerEntityId =
        nonBlank(node.providerEntityId) ??
        (node.level === "campaign" ? nonBlank(node.campaignId) : null);
      if (!providerEntityId) continue;
      nodes.set(`${node.level}:${providerEntityId}`, node);
    }
  }
  return nodes;
}

/**
 * Every canonical envelope the payload carries, as a LOOKUP TABLE.
 *
 * This is not a queue and it selects nothing: rows come from `os.ads.items`,
 * and this only answers "does an envelope exist for this row, and which one".
 *
 * It used to return `adCandidates.items` and stop there whenever the envelope
 * key existed. `adCandidates` is present-but-empty on any account whose Ads are
 * all omitted as not-applicable -- Grandmix serves `adCandidates.items: []`
 * beside a `creative_rotation` section holding 5 decisions -- so the early
 * return threw away the only envelopes the payload had. Candidates still come
 * first, because they are the exact-identity selection; the sections are
 * appended for whatever the candidate cap or the applicability filter left out.
 * A union of two served lists is not a reclassification.
 */
function defaultCanonicalDecisions(
  workspace: MetaDecisionsWorkspacePayload,
): MetaCanonicalDecision[] {
  const seen = new Set<string>();
  const decisions: MetaCanonicalDecision[] = [];
  for (const decision of [
    ...(workspace.decisionReadModel?.queue?.adCandidates?.items ?? []),
    // `?? []` on the section's own items, not only on the sections map: a
    // section serialized without its list is a payload defect, and letting it
    // throw here takes the WHOLE Decision page down rather than losing one
    // envelope. An absent list is read as "this section contributed nothing",
    // which is what the rest of the surface already renders as unavailable.
    ...Object.values(
      workspace.decisionReadModel?.queue?.sections ?? {},
    ).flatMap((section) => section?.items ?? []),
  ]) {
    const key = `${decision.decisionId}\u0000${decision.sourceSnapshotId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    decisions.push(decision);
  }
  return decisions;
}

function canonicalKey(decisionId: string, sourceSnapshotId: string): string {
  return `${decisionId}\u0000${sourceSnapshotId}`;
}

function canonicalDecisionsByKey(
  decisions: readonly MetaCanonicalDecision[],
): Map<string, MetaCanonicalDecision> {
  return new Map(
    decisions.map((decision) => [
      canonicalKey(decision.decisionId, decision.sourceSnapshotId),
      decision,
    ]),
  );
}

function recommendationMoney(
  recommendation: MetaRecommendation,
  node: MetaOsStructureNode | null,
  fallbackCurrency: string | null,
): string {
  return moneyAndRoas({
    spend: node?.metrics.spend ?? recommendation.metrics?.spend,
    roas: node?.metrics.roas ?? recommendation.metrics?.roas,
    currency: node?.metrics.currency ?? fallbackCurrency,
  });
}

/**
 * A ROAS target to print, or null when the payload carries the ABSENCE of one.
 *
 * `truth_source = 'global_default'` persists a target of ZERO and serves it as
 * a finite number, so `target === null` was false and these lines printed
 * "vs 0.00 target" — a goal nobody set, rendered beside a real ROAS as a goal
 * that every ad clears. It is the majority state on the current account set.
 *
 * `decisions-os-presentation.ts` now normalises a non-positive target to null
 * at the source. This stays as the reader's own guard, because payloads
 * serialized before that normalisation are still rendered by this adapter.
 */
function printableTargetRoas(value: number | null | undefined): number | null {
  const target = finite(value);
  return target === null || target <= 0 ? null : target;
}

function recommendationMoneySub(
  _recommendation: MetaRecommendation,
  node: MetaOsStructureNode | null,
): string {
  const target = printableTargetRoas(node?.metrics.effectiveTargetRoas);
  return target === null ? EM_DASH : `vs ${target.toFixed(2)} target`;
}

function actionRows(input: {
  recommendations: readonly MetaRecommendation[];
  nodes: ReadonlyMap<string, MetaOsStructureNode>;
  fallbackCurrency: string | null;
  /** The row the evidence inspector is describing, including the default. */
  selectedRecommendationId: string | null;
  callbacks: MetaDecisionCenterExactAdapterCallbacks;
}): MetaDecisionCenterExactActionRowViewModel[] {
  const lineage = laneLineage(input.recommendations);
  return input.recommendations.map((recommendation) => {
    const node = input.nodes.get(recommendation.id) ?? null;
    const action = node?.action ?? null;
    const tone = decisionTone(recommendation.decisionLabel);
    const relation = lineage.get(recommendation.id) ?? null;
    return {
      id: recommendation.id,
      name: entityName(recommendation),
      level: structureLevel(recommendation.level),
      chips: structureChips(recommendation),
      selected: recommendation.id === input.selectedRecommendationId,
      ...(relation
        ? { lineage: relation.label, lineageRole: relation.role }
        : {}),
      decisionLabel: node?.economicConcern ? "Below configured break-even" : buyerFacingStructureDecisionLabel(
        recommendation.decisionLabel,
      ),
      decisionTone: tone,
      edgeTone: tone,
      money: recommendationMoney(recommendation, node, input.fallbackCurrency),
      moneySub: node?.economicConcern ?? recommendationMoneySub(recommendation, node),
      confidence: titleToken(node?.confidence ?? recommendation.confidence),
      confidenceTone: confidenceTone(
        node?.confidence ?? recommendation.confidence,
      ),
      actionLabel: buyerFacingStructureAction(action),
      actionTone: actionTone(action),
      /*
       * The server's confidence cap, stated on the row.
       *
       * `low` here is the engine's own published confidence — stale source
       * evidence caps it, and INVARIANTS requires the capped verdict to stay
       * visible rather than be hidden. The reason is the server's
       * `confidenceReason` when it wrote one; nothing is derived from label
       * text.
       */
      staleDemoted: (node?.confidence ?? recommendation.confidence) === "low",
      staleDemotedReason: nonBlank(recommendation.confidenceReason)
        ? operatorFactLabel(recommendation.confidenceReason!)
        : null,
      ...(node && input.callbacks.onStructurePrimary
        ? {
            onPrimary: () =>
              input.callbacks.onStructurePrimary?.(recommendation, node.action),
          }
        : {}),
      ...(input.callbacks.onStructureMenu
        ? {
            // The card and the row's overflow control open the same evidence.
            // They are separate fields so that giving the overflow control a
            // real menu later cannot silently take the card's meaning with it.
            onOpen: () => input.callbacks.onStructureMenu?.(recommendation),
            onMenu: () => input.callbacks.onStructureMenu?.(recommendation),
          }
        : {}),
    };
  });
}

/**
 * Whether the SERVER classified this row `blocked`.
 *
 * One field, read once. `MetaOsDecisionLane` is `act | blocked | monitor` and
 * `lib/meta/decisions-os-presentation.ts` sets `blocked` for a `diagnose` label
 * or a target-authority blocker. Nothing is inferred here: INVARIANTS forbids
 * recovering a blocked resolution from label text, badges or metrics, and a
 * row whose OS node was not served is NOT blocked — it is a row with no
 * projection, which the notice states rather than this function guessing.
 */
interface ProjectedStructureRecommendations {
  action: MetaRecommendation[];
  blocked: MetaRecommendation[];
  watching: MetaRecommendation[];
  nonSales: MetaRecommendation[];
  /** Legacy rows the OS did not project, grouped by their served fallback. */
  unprojected: {
    action: number;
    watching: number;
    nonSales: number;
  };
}

/**
 * Route every structure recommendation by the server-owned OS lane.
 *
 * The legacy payload has three source arrays, but the OS is the authoritative
 * classifier and can legitimately move any campaign/ad-set recommendation to
 * Act, Blocked or Monitor. In particular, an active recommendation sourced
 * from `nonSales` is an Act node. Keeping it on an informational card hid a
 * real action from both the headline and its destination lane.
 *
 * The OS also chooses one recommendation per physical entity. Alternatives
 * explicitly counted as suppressed by that node are omitted from the queue;
 * drawing them beside the chosen node produced contradictory duplicate cards
 * for the same campaign in the real Grandmix payload. Account-level legacy
 * advice and other rows the OS genuinely did not project keep their original
 * lane and remain visible.
 */
function projectStructureRecommendations(input: {
  action: readonly MetaRecommendation[];
  watching: readonly MetaRecommendation[];
  nonSales: readonly MetaRecommendation[];
  nodesByRecommendationId: ReadonlyMap<string, MetaOsStructureNode>;
  nodesByEntityKey: ReadonlyMap<string, MetaOsStructureNode>;
}): ProjectedStructureRecommendations {
  const result: ProjectedStructureRecommendations = {
    action: [],
    blocked: [],
    watching: [],
    nonSales: [],
    unprojected: { action: 0, watching: 0, nonSales: 0 },
  };
  const seen = new Set<string>();

  const append = (
    recommendation: MetaRecommendation,
    fallback: "action" | "watching" | "nonSales",
  ) => {
    if (seen.has(recommendation.id)) return;
    seen.add(recommendation.id);

    const node = input.nodesByRecommendationId.get(recommendation.id);
    if (node) {
      if (node.lane === "act") result.action.push(recommendation);
      else if (node.lane === "blocked") result.blocked.push(recommendation);
      else result.watching.push(recommendation);
      return;
    }

    const entityKey = structureEntityKeyForRecommendation(recommendation);
    const selectedNode = entityKey
      ? input.nodesByEntityKey.get(entityKey)
      : undefined;
    if (
      selectedNode &&
      selectedNode.suppressedAlternativeCount > 0 &&
      nonBlank(selectedNode.sourceRecommendationId) !== recommendation.id
    ) {
      return;
    }

    result[fallback].push(recommendation);
    result.unprojected[fallback] += 1;
  };

  for (const recommendation of input.action) append(recommendation, "action");
  for (const recommendation of input.watching)
    append(recommendation, "watching");
  for (const recommendation of input.nonSales)
    append(recommendation, "nonSales");
  return result;
}

/**
 * Why the Needs Resolution lane is empty, when the emptiness is not a fact.
 *
 * An account whose payload carries no OS projection has no `lane` on any row,
 * so every row falls to `open` and this lane renders zero — which is not the
 * same statement as "the engine blocked nothing". Zero-with-no-projection is an
 * unread lane and says so; zero-with-a-projection is a measured zero and says
 * nothing, because the lane's own empty state already covers it.
 */
function needsResolutionNotice(
  workspace: MetaDecisionsWorkspacePayload,
): string | null {
  const groups = workspace.os?.structure?.groups;
  if (groups && groups.length > 0) return null;
  return "Decision status is unavailable. Refresh decisions and try again.";
}

type BuyerReadinessIssue =
  | MetaAutomationReadinessBlocker
  | "missing_evidence";

const BUYER_READINESS_BLOCKER_COPY = {
  no_empirical_outcome_model:
    "More verified results are needed before this can run automatically.",
  unsupported_action_class: "This action needs a manual Meta review.",
  not_action_state: "This item is not ready for a change.",
  diagnostic_or_watch_state: "This item is for review or monitoring.",
  low_confidence: "Confidence is too low to act.",
  missing_campaign_label: "Campaign context needs review.",
  campaign_context_unresolved: "Campaign context needs review.",
  campaign_context_resolver_unvalidated: "Campaign role could not be confirmed.",
  missing_commercial_anchor: "A valid performance target is required.",
  meta_purchase_evidence_missing: "Verified Meta purchase value evidence is required; keep the configured ROAS target.",
  scale_calibration_below_floor: "The Scale calibration sample is below its quality floor.",
  commercial_anchor_sample_insufficient: "Meta's attributed purchase sample is too small to establish account AOV.",
  commercial_anchor_provenance_unverified: "The commercial target's source is not verified.",
  missing_controlled_causal_evidence:
    "More verified outcome evidence is required.",
  missing_valid_treatment_receipt:
    "More verified outcome evidence is required.",
  missing_valid_random_assignment:
    "More verified outcome evidence is required.",
  missing_valid_control_estimate: "More verified outcome evidence is required.",
  insufficient_empirical_sample:
    "More performance results are needed before acting.",
  empirical_precision_below_floor:
    "Decision confidence is below the automation threshold.",
  missing_executor: "This action needs a manual Meta review.",
  missing_live_preflight: "A fresh Meta safety check is required.",
  missing_rollback_plan: "A recovery plan is required.",
  missing_post_action_monitor: "A follow-up check is required.",
  missing_holdout_plan: "A comparison plan is required.",
  missing_operator_enablement: "Automatic changes are not enabled.",
  missing_evidence: "Required decision evidence is still missing.",
} as const satisfies Record<BuyerReadinessIssue, string>;

const BUYER_READINESS_RESOLUTION_COPY = {
  no_empirical_outcome_model:
    "Keep this in review until enough verified results are available.",
  unsupported_action_class:
    "Review the evidence before making any manual change in Meta.",
  not_action_state: "Review the evidence. No change can be applied right now.",
  diagnostic_or_watch_state:
    "Review the evidence. No change can be applied right now.",
  low_confidence: "Wait for more performance data, then review again.",
  missing_campaign_label:
    "Review the Main/Test role in the role panel; reassessment requires an eligible decision run to complete.",
  campaign_context_unresolved:
    "Review the Main/Test role in the role panel; reassessment requires an eligible decision run to complete.",
  campaign_context_resolver_unvalidated:
    "Review the campaign structure before acting.",
  // A target ROAS alone is now sufficient — the spend unit is the account's own
  // Meta platform AOV divided by it — so this no longer asks for a break-even
  // the engine does not require. @see D091 in DECISION_LOG.md
  missing_commercial_anchor: "Confirm the ROAS target before acting.",
  meta_purchase_evidence_missing: "Verified Meta purchase value evidence is required; keep the configured ROAS target.",
  scale_calibration_below_floor: "Review the missing Scale sample; the configured ROAS target does not need re-entry.",
  commercial_anchor_sample_insufficient: "Wait for enough verified Meta purchases to establish account AOV before acting.",
  commercial_anchor_provenance_unverified: "Verify the recorded target's source and date before acting.",
  missing_controlled_causal_evidence:
    "Keep this in manual review until outcome evidence is verified.",
  missing_valid_treatment_receipt:
    "Keep this in manual review until outcome evidence is verified.",
  missing_valid_random_assignment:
    "Keep this in manual review until outcome evidence is verified.",
  missing_valid_control_estimate:
    "Keep this in manual review until outcome evidence is verified.",
  insufficient_empirical_sample:
    "Wait for more performance data, then review again.",
  empirical_precision_below_floor:
    "Wait for more performance data, then review again.",
  missing_executor:
    "Review the evidence before making any manual change in Meta.",
  missing_live_preflight: "Refresh Meta data and run the safety check again.",
  missing_rollback_plan:
    "Complete the safety setup before enabling automatic changes.",
  missing_post_action_monitor:
    "Complete the safety setup before enabling automatic changes.",
  missing_holdout_plan:
    "Complete the safety setup before enabling automatic changes.",
  missing_operator_enablement:
    "An admin must enable automatic changes before they can run.",
  missing_evidence:
    "Resolve the missing evidence, then review this decision again.",
} as const satisfies Record<BuyerReadinessIssue, string>;

const BUYER_READINESS_ACTION_COPY = {
  no_empirical_outcome_model: "Review verified results",
  unsupported_action_class: "Review in Meta",
  not_action_state: "Review evidence",
  diagnostic_or_watch_state: "Review evidence",
  low_confidence: "Wait for more data",
  missing_campaign_label: "Review campaign context",
  campaign_context_unresolved: "Review campaign context",
  campaign_context_resolver_unvalidated: "Review campaign context",
  missing_commercial_anchor: "Confirm commercial target",
  meta_purchase_evidence_missing: "Review purchase evidence",
  scale_calibration_below_floor: "Review Scale evidence",
  commercial_anchor_sample_insufficient: "Review purchase evidence",
  commercial_anchor_provenance_unverified: "Verify target source",
  missing_controlled_causal_evidence: "Review outcome evidence",
  missing_valid_treatment_receipt: "Review outcome evidence",
  missing_valid_random_assignment: "Review outcome evidence",
  missing_valid_control_estimate: "Review outcome evidence",
  insufficient_empirical_sample: "Wait for more data",
  empirical_precision_below_floor: "Wait for more data",
  missing_executor: "Review in Meta",
  missing_live_preflight: "Refresh Meta data",
  missing_rollback_plan: "Complete safety setup",
  missing_post_action_monitor: "Complete safety setup",
  missing_holdout_plan: "Complete safety setup",
  missing_operator_enablement: "Enable automatic changes",
  missing_evidence: "Complete missing evidence",
} as const satisfies Record<BuyerReadinessIssue, string>;

/**
 * Buyer priority for a blocked decision's single row-level explanation.
 *
 * Specific campaign context and commercial, confidence, safety, and evidence
 * gaps come first. Generic state blockers are consequences of those gaps, so
 * they only win when no specific cause is present. Executor availability stays
 * last. The payload's array order is producer order, not severity.
 */
const BUYER_READINESS_ISSUE_PRIORITY: Readonly<
  Record<BuyerReadinessIssue, number>
> = {
  missing_commercial_anchor: 0,
  meta_purchase_evidence_missing: 0,
  scale_calibration_below_floor: 0,
  commercial_anchor_sample_insufficient: 0,
  commercial_anchor_provenance_unverified: 0,
  campaign_context_unresolved: 1,
  missing_campaign_label: 2,
  campaign_context_resolver_unvalidated: 3,
  low_confidence: 4,
  missing_live_preflight: 5,
  missing_rollback_plan: 6,
  missing_post_action_monitor: 7,
  missing_holdout_plan: 8,
  missing_operator_enablement: 9,
  insufficient_empirical_sample: 10,
  empirical_precision_below_floor: 11,
  missing_controlled_causal_evidence: 12,
  missing_valid_treatment_receipt: 13,
  missing_valid_random_assignment: 14,
  missing_valid_control_estimate: 15,
  no_empirical_outcome_model: 16,
  missing_evidence: 17,
  diagnostic_or_watch_state: 18,
  not_action_state: 19,
  unsupported_action_class: 20,
  missing_executor: 21,
};

const MISSING_EVIDENCE_ISSUE: Readonly<
  Record<string, BuyerReadinessIssue>
> = {
  empirical_outcome_backtest: "no_empirical_outcome_model",
  controlled_causal_outcomes: "missing_controlled_causal_evidence",
  valid_treatment_receipt: "missing_valid_treatment_receipt",
  valid_random_assignment: "missing_valid_random_assignment",
  valid_control_estimate: "missing_valid_control_estimate",
  empirical_outcome_sample: "insufficient_empirical_sample",
  live_preflight: "missing_live_preflight",
  rollback_plan: "missing_rollback_plan",
  post_action_monitor: "missing_post_action_monitor",
  holdout_plan: "missing_holdout_plan",
  operator_enablement: "missing_operator_enablement",
  campaign_label: "campaign_context_unresolved",
  automatic_campaign_context_authority: "campaign_context_unresolved",
  validated_campaign_context_resolver:
    "campaign_context_resolver_unvalidated",
  commercial_target: "missing_commercial_anchor",
  commercial_target_or_breakeven: "missing_commercial_anchor",
  current_target_roas_authority: "missing_commercial_anchor",
  current_break_even_roas_authority: "missing_commercial_anchor",
};

function readinessIssue(value: string): BuyerReadinessIssue {
  if (Object.hasOwn(BUYER_READINESS_ISSUE_PRIORITY, value)) {
    return value as BuyerReadinessIssue;
  }
  return MISSING_EVIDENCE_ISSUE[value] ?? "missing_evidence";
}

function highestPriorityReadinessIssue(
  readiness: MetaRecommendation["automationReadiness"],
): BuyerReadinessIssue | null {
  if (!readiness) return null;
  let selected: BuyerReadinessIssue | null = null;
  for (const value of [...readiness.blockers, ...readiness.missingEvidence]) {
    const issue = readinessIssue(value);
    if (
      selected === null ||
      BUYER_READINESS_ISSUE_PRIORITY[issue] <
        BUYER_READINESS_ISSUE_PRIORITY[selected]
    ) {
      selected = issue;
    }
  }
  return selected;
}

function buyerFacingReadinessBlocker(
  readiness: MetaRecommendation["automationReadiness"],
): string {
  const blocker = highestPriorityReadinessIssue(readiness);
  if (blocker) return BUYER_READINESS_BLOCKER_COPY[blocker];
  if ((readiness?.missingEvidence.length ?? 0) > 0) {
    return "More verified evidence is required before acting.";
  }
  return "This decision requires review before any change.";
}

function buyerFacingReadinessResolution(
  readiness: MetaRecommendation["automationReadiness"],
  node?: MetaOsStructureNode | null,
): string {
  const blocker = highestPriorityReadinessIssue(readiness);
  if (
    (blocker === "campaign_context_unresolved" ||
      blocker === "missing_campaign_label") &&
    node
  ) {
    if (node.campaignRoleTrustedForAction === true) {
      return `${node.level === "adset" ? "Ad set" : "Campaign"} role is now verified. Reassess the earlier blocked recommendation after an eligible decision run completes.`;
    }
    const role = node.lifecycleRole;
    if (role === "main" || role === "test" || role === "mixed") {
      const estimate = `${titleToken(role)} (${titleToken(node.campaignRoleConfidence ?? "unknown")} confidence)`;
      return node.level === "adset"
        ? `Parent campaign is estimated as ${estimate}; the ad set's own role is not verified. Review this ad set's Main/Test role in the role panel.`
        : `Campaign is estimated as ${estimate}; its role is not verified for this decision. Review its Main/Test role in the role panel.`;
    }
    if (node.campaignRoleExplanation?.unresolvedReason === "conflicting_signals") {
      return "Campaign role signals conflict. Review its actual purpose and confirm Main/Test in the role panel before acting.";
    }
    if (node.campaignRoleExplanation?.unresolvedReason === "insufficient_evidence") {
      return "There is not enough campaign evidence to verify its Main or Test role. Review and confirm its role in the role panel.";
    }
  }
  if (blocker) return BUYER_READINESS_RESOLUTION_COPY[blocker];
  if ((readiness?.missingEvidence.length ?? 0) > 0) {
    return "Review the missing evidence, then check this decision again.";
  }
  return "Review the evidence before making a change.";
}

const BUYER_STRUCTURE_DECISION_COPY: Readonly<Record<string, string>> = {
  scale: "Scale",
  cut: "Reduce spend",
  refresh: "Refresh creative",
  keep: "Keep running",
  test_more: "Continue testing",
  diagnose: "Needs review",
  below_breakeven: "Below break-even",
  fatigue: "Creative fatigue",
  rebuild: "Rebuild",
  switch: "Switch strategy",
  tune: "Tune settings",
  swap: "Swap creative",
  review_placements: "Review placements",
  review_adsets: "Review ad sets",
  out_of_scope: "Outside this workflow",
};

const BUYER_STRUCTURE_ACTION_COPY: Readonly<Record<string, string>> = {
  review_commercial_truth: "Confirm commercial target",
  resolve_decision_inputs: "Complete missing evidence",
  child_decisions: "Review ad set decisions",
  review_budget: "Review budget",
  execute_bid: "Review bid adjustment",
  execute_pause: "Review pause",
  execute_resume: "Review resume",
  route_launchpad_rebuild: "Open rebuild draft",
  route_launchpad_duplicate: "Open duplicate draft",
  review_drill: "Review recommendation",
  scale: "Review budget increase",
  cut: "Review spend reduction",
  refresh: "Review creative refresh",
  keep: "Keep monitoring",
  test_more: "Continue testing",
  diagnose: "Review missing evidence",
  no_current_intervention: "Keep monitoring",
  inactive_inventory: "Review in Meta Ads",
};

function buyerFacingStructureDecisionLabel(
  label: MetaRecommendation["decisionLabel"],
): string {
  const key = nonBlank(label);
  return key
    ? (BUYER_STRUCTURE_DECISION_COPY[key] ?? "Needs review")
    : "Needs review";
}

function buyerFacingStructureAction(
  action: MetaOsDecisionAction | null | undefined,
): string {
  if (!action) return "Review recommendation";
  const known = BUYER_STRUCTURE_ACTION_COPY[action.code];
  if (known) return known;
  if (action.providerMutation === "pause") return "Review pause";
  if (action.providerMutation === "resume") return "Review resume";
  if (action.providerMutation === "apply_bid") return "Review bid adjustment";
  if (action.intent === "launchpad") return "Open draft";
  return "Review recommendation";
}

function buyerFacingStructureScope(
  action: MetaOsDecisionAction | null | undefined,
): string {
  if (!action) return "Review the evidence before making a change.";
  if (action.code === "review_commercial_truth") {
    return "Confirm the account's ROAS target before changing spend.";
  }
  if (action.code === "resolve_decision_inputs") {
    return "Complete the missing evidence before making a change.";
  }
  if (action.code === "child_decisions") {
    return "Open the relevant ad set decision.";
  }
  if (action.providerMutation === "pause") {
    return "Review the pause before applying it in Meta.";
  }
  if (action.providerMutation === "resume") {
    return "Review the restart before applying it in Meta.";
  }
  if (action.providerMutation === "apply_bid") {
    return "Review the bid change before applying it in Meta.";
  }
  if (action.intent === "launchpad") {
    return "Open a draft for review before anything is created.";
  }
  if (action.intent === "none") return "No Meta change is planned.";
  return `Review this ${action.targetLevel === "adset" ? "ad set" : "campaign"} before making a change.`;
}

function buyerFacingStructureReason(
  recommendation: MetaRecommendation,
  node: MetaOsStructureNode | null,
): string {
  if (node?.economicConcern) return [node.economicConcern,
    (recommendation.automationReadiness?.blockers.length ?? 0) > 0
      ? buyerFacingReadinessBlocker(recommendation.automationReadiness) : null,
  ].filter(Boolean).join(" ");
  if ((recommendation.automationReadiness?.blockers.length ?? 0) > 0) {
    return buyerFacingReadinessBlocker(recommendation.automationReadiness);
  }
  if (node?.lane === "monitor") {
    return "Keep monitoring until more evidence is available.";
  }
  switch (recommendation.decisionLabel) {
    case "scale":
      return "Performance supports reviewing a controlled budget increase.";
    case "cut":
    case "below_breakeven":
      return "Performance supports reviewing a spend reduction.";
    case "refresh":
    case "fatigue":
      return "Creative performance supports a refresh review.";
    case "keep":
      return "Performance is stable enough to keep running.";
    case "test_more":
      return "More performance evidence is needed before changing course.";
    default:
      return "Review this recommendation and its key metrics.";
  }
}

function buyerFacingWatchingNote(recommendation: MetaRecommendation): string {
  if ((recommendation.automationReadiness?.blockers.length ?? 0) > 0) {
    return buyerFacingReadinessBlocker(recommendation.automationReadiness);
  }
  return "Keep monitoring while more performance evidence is collected.";
}

/**
 * The blocked lane's rows.
 *
 * Readiness codes keep the server's gate intact while the row maps them to a
 * compact operator vocabulary. Free-form producer details remain available to
 * diagnostics, but never become buyer-facing row copy. There is deliberately
 * no action callback — `authority_blocker IS NOT NULL` implies
 * `authorized_action IS NULL`, so a control here would offer authority that
 * does not exist.
 */
function needsResolutionRows(input: {
  recommendations: readonly MetaRecommendation[];
  nodes: ReadonlyMap<string, MetaOsStructureNode>;
  fallbackCurrency: string | null;
  selectedRecommendationId: string | null;
  callbacks: MetaDecisionCenterExactAdapterCallbacks;
}): MetaDecisionCenterExactNeedsResolutionRowViewModel[] {
  const lineage = laneLineage(input.recommendations);
  return input.recommendations.map((recommendation) => {
    const node = input.nodes.get(recommendation.id) ?? null;
    const readiness = recommendation.automationReadiness;
    const blockerParts = dedupeReadinessBlockers(
      readiness?.blockers,
      readiness?.missingEvidence,
    );
    const relation = lineage.get(recommendation.id) ?? null;
    const confidence = node?.confidence ?? recommendation.confidence;
    return {
      id: recommendation.id,
      name: entityName(recommendation),
      level: structureLevel(recommendation.level),
      chips: [automaticRoleChip(recommendation)].filter(
        (value): value is string => Boolean(value),
      ),
      selected: recommendation.id === input.selectedRecommendationId,
      ...(relation
        ? { lineage: relation.label, lineageRole: relation.role }
        : {}),
      // Use the same buyer vocabulary as the selected-row inspector. The
      // blocked lane preserves the server's verdict, but must not expose the
      // producer token (for example `cut`) beside an inspector that calls the
      // same verdict "Reduce spend".
      decisionLabel: node?.economicConcern ? "Below configured break-even" : buyerFacingStructureDecisionLabel(
        recommendation.decisionLabel,
      ),
      decisionTone: decisionTone(recommendation.decisionLabel),
      blocker: node?.economicConcern ? buyerFacingStructureReason(recommendation,node) : buyerFacingReadinessBlocker(readiness),
      blockerBuyerFacing: true,
      blockerCount: blockerParts.length,
      blockerTone: "warning",
      resolution: buyerFacingReadinessResolution(readiness, node),
      money: recommendationMoney(recommendation, node, input.fallbackCurrency),
      confidence: titleToken(confidence),
      confidenceTone: confidenceTone(confidence),
      staleDemoted: confidence === "low",
      staleDemotedReason: nonBlank(recommendation.confidenceReason)
        ? operatorFactLabel(recommendation.confidenceReason!)
        : null,
      ...(input.callbacks.onStructureMenu
        ? { onOpen: () => input.callbacks.onStructureMenu?.(recommendation) }
        : {}),
    };
  });
}

function watchSegments(
  segments: readonly MetaWatchingSegment[],
): MetaDecisionCenterExactWatchSegmentViewModel[] {
  const byKey = new Map(segments.map((segment) => [segment.key, segment]));
  return WATCH_SEGMENT_SLOTS.map((slot) => ({
    id: slot.key,
    label: slot.label,
    count: finite(byKey.get(slot.key)?.count) ?? EM_DASH,
  }));
}

function watchingRows(input: {
  recommendations: readonly MetaRecommendation[];
  nodes: ReadonlyMap<string, MetaOsStructureNode>;
  fallbackCurrency: string | null;
  /** The row the evidence inspector is describing, including the default. */
  selectedRecommendationId: string | null;
  callbacks: MetaDecisionCenterExactAdapterCallbacks;
}): MetaDecisionCenterExactWatchingRowViewModel[] {
  const lineage = laneLineage(input.recommendations);
  return input.recommendations.map((recommendation) => {
    const node = input.nodes.get(recommendation.id) ?? null;
    const relation = lineage.get(recommendation.id) ?? null;
    return {
      id: recommendation.id,
      segment: recommendation.watchSegment
        ? titleToken(recommendation.watchSegment)
        : EM_DASH,
      segmentTone: segmentTone(recommendation.watchSegment),
      name: entityName(recommendation),
      level: structureLevel(recommendation.level),
      selected: recommendation.id === input.selectedRecommendationId,
      ...(relation
        ? { lineage: relation.label, lineageRole: relation.role }
        : {}),
      note: node?.economicConcern ? buyerFacingStructureReason(recommendation,node) : buyerFacingWatchingNote(recommendation),
      money: recommendationMoney(recommendation, node, input.fallbackCurrency),
      ...(input.callbacks.onWatchingReview
        ? {
            // Same callback, two affordances: the whole card and the named
            // Review control. Kept as separate fields for the same reason the
            // Action row keeps onOpen apart from onMenu.
            onOpen: () => input.callbacks.onWatchingReview?.(recommendation),
            onReview: () => input.callbacks.onWatchingReview?.(recommendation),
          }
        : {}),
    };
  });
}

/**
 * The group's bid strategy, and whether its members actually agree on one.
 *
 * The group line prints ONE strategy for a whole campaign, taken from the
 * campaign row or, failing that, the first ad set. The server already says when
 * that single answer is a summary of disagreeing children: `isBidStrategyMixed`
 * is set on the campaign row when its ad sets do not share a bid strategy
 * (lane-classify carries the flag straight through). Dropping it meant a
 * campaign whose ad sets run Lowest Cost and Cost Cap side by side printed
 * "Lowest Cost" flatly, which is a claim about the whole group that is false
 * for part of it.
 *
 * A `mixed` flag is rendered exactly where the value it qualifies is rendered.
 * The Healthy lane prints no optimization goal, custom event or bid amount, so
 * `isOptimizationGoalMixed`, `isCustomEventTypeMixed` and `isBidValueMixed` stay
 * unrendered here: a qualifier with nothing on screen to qualify is not
 * readable. @see components/meta/decision-center/decision-payload-coverage.test.ts
 */
function healthyStrategy(entity: MetaHealthyEntity | null | undefined): string {
  const label =
    nonBlank(entity?.bidStrategyLabel) ??
    (entity?.bidStrategyType ? titleToken(entity.bidStrategyType) : null);
  if (!label) return EM_DASH;
  return entity?.isBidStrategyMixed ? `${label} · mixed` : label;
}

function healthyGroups(
  rows: readonly MetaHealthyEntity[],
  fallbackCurrency: string | null,
): MetaDecisionCenterExactHealthyGroupViewModel[] {
  const groups = new Map<
    string,
    {
      id: string;
      campaignName: string | null;
      campaign: MetaHealthyEntity | null;
      adsets: MetaHealthyEntity[];
    }
  >();

  for (const row of rows) {
    const id =
      row.level === "campaign"
        ? (row.campaignId ?? row.id)
        : (row.campaignId ?? `adset:${row.id}`);
    const existing = groups.get(id) ?? {
      id,
      campaignName: nonBlank(row.campaignName),
      campaign: null,
      adsets: [],
    };
    if (row.level === "campaign") {
      existing.campaign = row;
      existing.campaignName = nonBlank(row.name) ?? existing.campaignName;
    } else {
      existing.adsets.push(row);
    }
    groups.set(id, existing);
  }

  return [...groups.values()].map((group) => {
    const strategySource = group.campaign ?? group.adsets[0] ?? null;
    return {
      id: group.id,
      name: group.campaignName ?? EM_DASH,
      strategy: healthyStrategy(strategySource),
      rollup: group.campaign
        ? moneyAndRoas({
            spend: group.campaign.spend,
            roas: group.campaign.roas,
            currency: fallbackCurrency,
          })
        : EM_DASH,
      adsets: group.adsets.map((adset) => ({
        id: adset.id,
        name: nonBlank(adset.name) ?? EM_DASH,
        stats: moneyAndRoas({
          spend: adset.spend,
          roas: adset.roas,
          currency: fallbackCurrency,
        }),
      })),
    };
  });
}

function targetValueNumber(
  recommendation: MetaRecommendation | null,
  key: string,
): number | null {
  const target = recommendation?.targetValue;
  if (!target || typeof target !== "object" || Array.isArray(target))
    return null;
  return finite((target as Record<string, unknown>)[key] as number | null);
}

/**
 * The four informational tiles, filled from what the server already enriches.
 *
 * Every value was a hardcoded `—`, so the card was four empty boxes on every
 * account — while `lane-classify` had been attaching `cpm`, `thruplayActions`
 * and the account calibration percentiles to each upper-funnel row all along.
 *
 * `Reach · 28d` stays a dash on purpose. The stored `reach` is a sum over daily
 * rows, which counts a person seen on three days three times; 28-day unique
 * reach is a separate provider figure this warehouse does not hold, and a
 * summed one printed under that caption would be a wrong number wearing a right
 * label.
 */
function nonSalesMetrics(
  recommendation: MetaRecommendation | null,
  currency: string | null,
): NonNullable<MetaDecisionCenterExactNonSalesViewModel["metrics"]> {
  const thruplay = targetValueNumber(recommendation, "thruplayActions");
  const cpm = targetValueNumber(recommendation, "cpm");
  const cpmP50 = targetValueNumber(recommendation, "cpmAccountP50");
  const values: Record<string, string> = {
    thruplay: thruplay === null ? EM_DASH : formatNumber(thruplay),
    cpm: formatMoney(cpm, currency),
    "cpm-account-p50": formatMoney(cpmP50, currency),
    "reach-28d": EM_DASH,
  };
  return UPPER_FUNNEL_SLOTS.map((slot) => ({
    id: slot.id,
    label: slot.label,
    value: values[slot.id] ?? EM_DASH,
  }));
}

function nonSalesCard(
  recommendation: MetaRecommendation | null,
  currency: string | null,
): MetaDecisionCenterExactNonSalesViewModel {
  return {
    ...(recommendation ? { id: recommendation.id } : {}),
    name: recommendation ? entityName(recommendation) : EM_DASH,
    level: recommendation ? structureLevel(recommendation.level) : EM_DASH,
    contextLabel:
      recommendation?.cohort === "upper_funnel"
        ? "Upper funnel · informational"
        : recommendation?.cohort
          ? `${titleToken(recommendation.cohort)} · informational`
          : EM_DASH,
    metrics: nonSalesMetrics(recommendation, currency),
    note:
      nonBlank(recommendation?.why) ??
      nonBlank(recommendation?.summary) ??
      EM_DASH,
  };
}

const ARCHIVE_GRAIN_LABEL: Record<MetaArchivedEntity["level"], string> = {
  campaign: "Campaign",
  adset: "Ad set",
};

/** Every Ad-grain decision the read model withheld from the live queues. */
function inactiveAdDecisions(
  workspace: MetaDecisionsWorkspacePayload,
): readonly MetaCanonicalDecision[] {
  return workspace.decisionReadModel?.queue?.inactiveAssets?.items ?? [];
}

function defaultArchiveItems(
  workspace: MetaDecisionsWorkspacePayload,
): MetaDecisionCenterExactArchiveItem[] {
  return [
    ...(workspace.lanes.archive ?? []).map(
      (row) => ({ kind: "structure", row }) as const,
    ),
    ...inactiveAdDecisions(workspace).map(
      (decision) => ({ kind: "ad", decision }) as const,
    ),
  ];
}

function inactiveAdName(decision: MetaCanonicalDecision): string {
  return (
    nonBlank(decision.parentChain.ad?.name) ??
    nonBlank(decision.parentChain.creative?.name) ??
    nonBlank(decision.parentChain.ad?.id) ??
    nonBlank(decision.parentChain.creative?.id) ??
    EM_DASH
  );
}

/**
 * The Ad's own delivery status, as served.
 *
 * `deliveryScope.adStatus` is the provider's current status for the ad itself.
 * When it is absent the scope state is the only thing known, and "unknown" is
 * said as unknown rather than being rounded down to "paused".
 */
function inactiveAdStatus(decision: MetaCanonicalDecision): string {
  if (decision.deliveryScope?.campaignStatus === "SCHEDULE_ENDED") {
    return "Campaign · Schedule ended";
  }
  if (decision.deliveryScope?.adsetStatus === "SCHEDULE_ENDED") {
    return "Ad set · Schedule ended";
  }
  const adStatus = nonBlank(decision.deliveryScope?.adStatus);
  if (adStatus) return `Ad · ${titleToken(adStatus.toLowerCase())}`;
  const state = decision.deliveryScope?.state;
  if (state === "inactive") return "Ad · Not delivering";
  if (state === "unknown") return "Ad · Status unknown";
  return `Ad · ${EM_DASH}`;
}

/**
 * Why an Ad-grain row is in the archive, said without borrowing a verdict.
 *
 * The envelope still carries `classification.buyerLabel` and
 * `sourceDecision.label`, and neither may be printed here. These rows are
 * review-only by construction — the read model rewrites them with
 * `actionEligible: false` and `authorizedAction: null` before it files them
 * under `inactiveAssets` — and a withheld decision that reads like an ordinary
 * recommendation is precisely the invariant this lane must not break. So the
 * note states the withholding reason and the served hierarchy statuses, and
 * stops there.
 */
function inactiveAdNote(decision: MetaCanonicalDecision): string {
  const reason = nonBlank(decision.sourceAuthority?.reviewOnlyReason);
  const scope = decision.deliveryScope;
  const scheduleEnded = scope?.campaignStatus === "SCHEDULE_ENDED" ||
    scope?.adsetStatus === "SCHEDULE_ENDED";
  /*
    ── ROUND 11 ITEM 2 ───────────────────────────────────────────────────────
    "Withheld from the live queue" describes the QUEUE's behaviour toward the
    row, in the queue's own vocabulary, and it reaches both the desktop Archive
    and the mobile one. What a buyer needs is why this ad is not in Action now
    and what state it is actually in — which the status list below already
    states from provider status and the observed delivery schedule.
  */
  const headline =
    scheduleEnded
      ? "Not included in Action now because its scheduled delivery has ended."
      : reason === "current_hierarchy_is_not_active"
      ? "Not included in Action now because this ad is inactive."
      : reason === "current_hierarchy_status_is_unknown"
        ? "Not included in Action now because this ad's current status could not be confirmed."
        : null;
  const statuses = [
    nonBlank(scope?.campaignStatus)
      ? `campaign ${nonBlank(scope?.campaignStatus)}`
      : null,
    nonBlank(scope?.adsetStatus)
      ? `ad set ${nonBlank(scope?.adsetStatus)}`
      : null,
    nonBlank(scope?.adStatus) ? `ad ${nonBlank(scope?.adStatus)}` : null,
  ].filter((value): value is string => value !== null);
  const detail =
    statuses.length > 0 ? `Current status — ${statuses.join(", ")}.` : null;
  return (
    [headline, detail].filter((value) => value !== null).join(" ") || EM_DASH
  );
}

/**
 * The Archive lane, at two grains, each one named.
 *
 * The page used to hand this builder `inactiveViewItems.flatMap(item =>
 * item.kind === "structure" ? [item.row] : [])`, which computed every inactive
 * Ad and then threw all of them away: 83 served Ad decisions on Grandmix
 * (act_805150454596350) and 319 on TheSwaf (act_822913786458311) reached the
 * client and rendered as zero rows. They are carried now.
 *
 * The two grains are NOT interleaved on spend. A campaign's spend already
 * contains its ad sets' and its ads', so ranking the three against each other
 * on one money axis would assert a comparison no server made. Each grain keeps
 * the order it arrived in, and the row says which grain it is.
 *
 * Neither grain gets an action. `MetaArchivedEntity` carries no action tuple,
 * and an inactive Ad decision pins `authorizedAction: null` — so there is no
 * callback to give a Resume button. Drawing it anyway produced a permanently
 * dimmed control on every paused row, a promise the screen could never keep.
 * The component still renders it the moment a server action tuple supplies one.
 */
function archiveRows(
  items: readonly MetaDecisionCenterExactArchiveItem[],
  fallbackCurrency: string | null,
): MetaDecisionCenterExactArchiveRowViewModel[] {
  return items.map((item) => {
    if (item.kind === "ad") {
      const { decision } = item;
      const adStatus = nonBlank(decision.deliveryScope?.adStatus);
      return {
        // Prefixed so an Ad row can never collide with the provider entity id
        // of a campaign or ad-set row sharing this table.
        id: `inactive-ad:${decision.decisionId}`,
        name: inactiveAdName(decision),
        status: inactiveAdStatus(decision),
        statusTone:
          adStatus?.toUpperCase() === "PAUSED" ? "warning" : "neutral",
        // A measured zero stays a zero; an unserved spend stays an em dash.
        spend: formatMoney(decision.metrics.spend, fallbackCurrency),
        note: inactiveAdNote(decision),
      };
    }
    const { row } = item;
    const paused = row.status.trim().toUpperCase() === "PAUSED";
    const statusLabel =
      nonBlank(row.statusLabel) ?? nonBlank(row.status) ?? EM_DASH;
    return {
      id: row.id,
      name: nonBlank(row.name) ?? EM_DASH,
      // The grain leads the status because the served label alone is ambiguous
      // about it: an ad set reads "Campaign paused 1050d", which describes its
      // PARENT, and sat one row below a campaign reading "Paused 1045d".
      status: `${ARCHIVE_GRAIN_LABEL[row.level]} · ${statusLabel}`,
      statusTone: paused ? "warning" : "neutral",
      spend: formatMoney(row.spend, fallbackCurrency),
      note:
        nonBlank(row.diagnosticNote) ?? nonBlank(row.advisory?.why) ?? EM_DASH,
    };
  });
}

const INVENTORY_GRAIN_LABEL: Record<
  MetaStructureInventoryEntity["level"],
  string
> = {
  campaign: "Campaign",
  adset: "Ad set",
};

/** One served inventory entity, said with the fields the server served it at. */
export interface MetaStructureInventoryRowViewModel {
  id: string;
  name: string;
  /** "Campaign" or "Ad set" — the grain the server filed the row at. */
  grain: string;
  /** Served lineage: the campaign an ad set belongs to, or a campaign's kind. */
  lineage: string;
  /** The server's own status label. Never re-derived from `status`. */
  status: string;
  spend: string;
  roas: string;
  purchases: string;
  /**
   * Cost per purchase, in the account currency.
   *
   * Served on every inventory entity as `metrics.cpa` and rendered nowhere
   * until now, so a census row could say what it spent and what it earned but
   * not what a purchase cost — the one figure a buyer compares against a
   * target CPA. Safe to print through the money formatter because the server
   * derives it as `spend / conversions` from the same summed spend this row
   * already renders (lib/meta/serving.ts:1089), so it carries the same unit.
   */
  cpa: string;
  /**
   * Click-through rate, as a percentage.
   *
   * `metrics.ctr` is served ALREADY IN PERCENT — the warehouse computes
   * `(clicks / impressions) * 100` (lib/meta/serving.ts:1090) and the live path
   * parses Meta's own percent-valued `insight.ctr` (lib/meta/live.ts:332). It
   * is therefore formatted with a `%` suffix and never multiplied again; the
   * unit is stated here because the sibling budget fields are the opposite case
   * and are refused for exactly that reason. @see inventoryConfiguration
   */
  ctr: string;
  /** Served setup: optimization goal, bid strategy, budget owner. */
  configuration: string;
}

export interface MetaStructureInventoryViewModel {
  /** How many entities the payload served, or null when it served no census. */
  servedCount: number | null;
  campaignCount: number | null;
  adsetCount: number | null;
  /** How many of those the operator's own search term leaves visible. */
  shownCount: number;
  searchApplied: boolean;
  rows: readonly MetaStructureInventoryRowViewModel[];
  /** Why there is no inventory to browse, when that is knowable. */
  unavailableReason: string | null;
}

/**
 * The served setup, from `entityConfiguration`, without a unit this file cannot
 * verify.
 *
 * `dailyBudget` / `lifetimeBudget` / `bidValue` arrive in the provider's minor
 * units (Grandmix's Claude-DPA-USA serves `dailyBudget: 1000000` for a $10,000
 * daily budget), and nothing in this contract states the scale. Printing them
 * through `formatMoney` would have rendered "$1,000,000" — a hundredfold lie
 * about a number the operator can act on. The non-numeric labels are served
 * ready to read, so those are what this column carries.
 */
function inventoryConfiguration(entity: MetaStructureInventoryEntity): string {
  const configuration = entity.entityConfiguration;
  const parts = [
    nonBlank(configuration?.optimizationGoal),
    nonBlank(configuration?.bidStrategyLabel),
    configuration?.budgetOwner && configuration.budgetOwner !== "unknown"
      ? `${titleToken(configuration.budgetOwner)} budget`
      : null,
  ].filter((value): value is string => value !== null);
  return parts.length > 0 ? parts.join(" · ") : EM_DASH;
}

function inventoryLineage(entity: MetaStructureInventoryEntity): string {
  if (entity.level === "adset") {
    return (
      nonBlank(entity.campaignName) ?? nonBlank(entity.campaignId) ?? EM_DASH
    );
  }
  const kind = nonBlank(entity.campaignKind);
  return kind ? titleToken(kind) : EM_DASH;
}

function inventoryMatchesSearch(
  entity: MetaStructureInventoryEntity,
  query: string,
): boolean {
  if (!query) return true;
  return [entity.name, entity.campaignName ?? "", entity.statusLabel].some(
    (value) => value.toLowerCase().includes(query),
  );
}

/**
 * The served account inventory, presented as an inventory.
 *
 * `lanes.structureInventory` is the server's COMPLETE campaign and ad-set
 * census for the account. On Grandmix (5dbc7147-f051-4681-a4d6-20617170074f /
 * act_805150454596350) it serves 1,230 entities — 476 campaigns and 754 ad
 * sets — against 3 rows in Action Now and 19 in Watching. Until this builder
 * existed the only consumer of that census was
 * `structureNodesByRecommendationId`, which reads `os.structure.groups` purely
 * to enrich rows that ALREADY had a lane. So 1,211 of the 1,230 served
 * entities reached the browser and were reachable only by opening a lane
 * named Archive, and "shown" was standing in for "presented as an inventory".
 *
 * INVENTORY VISIBILITY IS NOT RECOMMENDATION OR EXECUTION ELIGIBILITY
 * (INVARIANTS.md). `MetaStructureInventoryEntity` is the right source for
 * exactly that reason: it carries no action tuple, no lane and no decision
 * label, so there is nothing here for a row to inherit that the server did not
 * serve it. This builder deliberately never touches `os.structure`, whose
 * nodes DO carry `lane`, `action` and `priority` — reading it would be how an
 * inventory row silently acquired a verdict.
 *
 * The served order travels untouched: campaigns in the order served, then ad
 * sets in the order served. No regrouping, no re-ranking, and no interleaving
 * of the two grains — a campaign's spend already contains its ad sets', so one
 * money order across both would assert a comparison no server made. The grain
 * is named on every row instead.
 *
 * The only filter is the operator's own search term, which is the same term
 * the queue toolbar shows and can clear, and the counts report the served
 * total beside the shown total so a typed term narrows a table without
 * appearing to shrink the account.
 */
export function buildMetaStructureInventoryViewModel(input: {
  workspace: MetaDecisionsWorkspacePayload | null | undefined;
  fallbackCurrency?: string | null;
  search?: string;
}): MetaStructureInventoryViewModel {
  const served = input.workspace?.lanes?.structureInventory;
  if (!served) {
    return {
      servedCount: null,
      campaignCount: null,
      adsetCount: null,
      shownCount: 0,
      searchApplied: false,
      rows: [],
      unavailableReason: input.workspace
        ? "This payload carried no structure inventory, so the account census cannot be listed."
        : "The decision workspace has not loaded, so the account census cannot be listed.",
    };
  }
  const currency = currencyCode(input.fallbackCurrency);
  const query = (input.search ?? "").trim().toLowerCase();
  const rows = served
    .filter((entity) => inventoryMatchesSearch(entity, query))
    .map((entity) => ({
      id: `${entity.level}:${entity.id}`,
      name: nonBlank(entity.name) ?? EM_DASH,
      grain: INVENTORY_GRAIN_LABEL[entity.level],
      lineage: inventoryLineage(entity),
      status: nonBlank(entity.statusLabel) ?? titleToken(entity.status),
      // A measured zero stays a zero; an unserved metric stays an em dash.
      spend: formatMoney(entity.metrics.spend, currency),
      // ROAS is undefined at zero spend rather than 0.00, and 1,218 of
      // Grandmix's 1,230 inventory rows spent nothing in the window.
      roas: formatRoasAgainstSpend(entity.metrics.roas, entity.metrics.spend),
      purchases:
        finite(entity.metrics.purchases) === null
          ? EM_DASH
          : formatNumber(entity.metrics.purchases!),
      // A measured CPA of 0 is impossible in practice but stays a 0 if the
      // server ever measures one; an unserved CPA stays an em dash. The
      // server already withholds it as null when there were no purchases to
      // divide by, so no zero-divisor guard is re-derived here.
      cpa: formatMoney(entity.metrics.cpa, currency),
      ctr: formatPercent(entity.metrics.ctr),
      configuration: inventoryConfiguration(entity),
    }));
  return {
    servedCount: served.length,
    campaignCount: served.filter((entity) => entity.level === "campaign")
      .length,
    adsetCount: served.filter((entity) => entity.level === "adset").length,
    shownCount: rows.length,
    searchApplied: query.length > 0,
    rows,
    unavailableReason:
      served.length === 0
        ? "The server served an empty structure inventory for this account and window."
        : null,
  };
}

/**
 * The posture band, over the whole served creative scope.
 *
 * All four tiles were pinned to `—`, so the band was decorative on every
 * account. Two of them are plain descriptions of rows the workspace already
 * serves and are computed here:
 *
 * - **Avg daily frequency** — the spend-weighted mean of served native Ad
 *   frequencies. Each Ad's denominator is the sum of daily reach over its
 *   admitted economic window, not deduplicated period reach. These windows
 *   may differ across Ads.
 * - **Refresh pipeline** — how many served decisions carry the engine's
 *   `refresh` verdict. A count of a server label, not a client verdict.
 * - **Fatigued spend share** — the share of served spend sitting on creatives
 *   the engine marked `fatigued` or `watch` on the lifecycle row it decided
 *   from. A share over a server label, in the same class as the count above.
 *   Rows whose fatigue status is `unknown` are excluded from the denominator
 *   rather than counted as healthy, so a half-covered account reports the share
 *   of what was actually assessed instead of a diluted number.
 *
 * "Winner concentration" stays `—`. There is no served notion of a winner:
 * deciding that `keep` means winner, or that the top decile does, would mint a
 * decision rule inside a presentation adapter.
 *
 * Deliberately computed over the full served set rather than the filtered rows,
 * so typing in the search box narrows the queue without appearing to move the
 * account's posture.
 */
function creativePosture(
  decisions: readonly MetaOsAdDecision[],
): MetaDecisionCenterExactViewModel["creativePosture"] {
  let weightedFrequency = 0;
  let frequencyWeight = 0;
  let frequencyRows = 0;
  let refreshCount = 0;
  let refreshHeldCount = 0;
  let assessedSpend = 0;
  let fatiguedSpend = 0;
  let assessedRows = 0;

  for (const decision of decisions) {
    const frequency = finite(decision.metrics.frequency);
    const spend = finite(decision.metrics.spend);
    if (frequency !== null && spend !== null && spend > 0) {
      weightedFrequency += frequency * spend;
      frequencyWeight += spend;
      frequencyRows += 1;
    }
    if (decision.publishedLabel.trim().toLowerCase() === "refresh") {
      refreshCount += 1;
    }
    /*
      COUNTED SEPARATELY, NEVER FOLDED IN. A held Refresh is a Refresh the
      engine reached and authority withheld; adding it to the authorized count
      would claim an authorization that does not exist, and leaving it out
      entirely — which is what happened — reports the engine as having
      concluded nothing.
    */
    if (decision.heldAction === "refresh") {
      refreshHeldCount += 1;
    }
    const fatigue = decision.fatigueStatus?.trim().toLowerCase();
    if (
      spend !== null &&
      spend > 0 &&
      (fatigue === "none" || fatigue === "watch" || fatigue === "fatigued")
    ) {
      assessedSpend += spend;
      assessedRows += 1;
      if (fatigue !== "none") fatiguedSpend += spend;
    }
  }

  const averageFrequency =
    frequencyWeight > 0 ? weightedFrequency / frequencyWeight : null;
  const fatiguedShare =
    assessedSpend > 0 ? (fatiguedSpend / assessedSpend) * 100 : null;
  const values: Record<string, { value: string; detail: string }> = {
    "fatigued-spend-share": {
      value: fatiguedShare === null ? EM_DASH : `${Math.round(fatiguedShare)}%`,
      detail:
        fatiguedShare === null
          ? EM_DASH
          : `of ${formatNumber(assessedRows)} assessed creatives`,
    },
    "winner-concentration": { value: EM_DASH, detail: EM_DASH },
    "average-frequency": {
      value: averageFrequency === null ? EM_DASH : averageFrequency.toFixed(1),
      detail:
        averageFrequency === null
          ? EM_DASH
          : `spend-weighted · ${frequencyRows} of ${decisions.length} ads`,
    },
    "refresh-pipeline": {
      value: decisions.length === 0 ? EM_DASH : formatNumber(refreshCount),
      detail:
        decisions.length === 0
          ? EM_DASH
          : refreshHeldCount > 0
            ? `of ${formatNumber(decisions.length)} served · ${formatNumber(refreshHeldCount)} Refresh recommendation${refreshHeldCount === 1 ? "" : "s"} awaiting review`
            : `of ${formatNumber(decisions.length)} served decisions`,
    },
  };

  return CREATIVE_POSTURE_SLOTS.map((slot) => ({
    ...slot,
    ...(values[slot.id] ?? { value: EM_DASH, detail: EM_DASH }),
  }));
}

/** Snapshot format keeps priority; current Meta-derived type fills its gap. */
function creativeKindShort(
  format: string | null | undefined,
  sourceCreativeType: string | null | undefined,
): string {
  switch (nonBlank(format)?.toLowerCase()) {
    case "image":
      return "IMG";
    case "video":
      return "VID";
    case "catalog":
      return "CAT";
    default:
      if (nonBlank(format)) return EM_DASH;
  }
  // These labels abbreviate the warehouse's Meta-derived taxonomy. In
  // particular, feed and feed_catalog never become lifecycle image/catalog.
  switch (nonBlank(sourceCreativeType)?.toLowerCase()) {
    case "image": return "IMG";
    case "video": return "VID";
    case "feed_catalog": return "FEED CAT";
    case "flexible": return "FLEX";
    default: return EM_DASH;
  }
}

/**
 * The campaign role a creative row may print.
 *
 * INVARIANTS (D097, VC-009): kind display requires a resolved role. The chip
 * printed `titleToken(lifecycleRole)` for every row, so an automatically
 * inferred role the server had NOT trusted read as a settled "Main" or "Test"
 * — on Grandmix and TheSwaf that was every served creative (122 of 122), some
 * beside a note saying the role was still being verified. The server's own
 * `campaignRoleTrustedForAction` now decides the wording; nothing here judges
 * whether the role is good enough to act on.
 */
function creativeRoleLabel(decision: MetaOsAdDecision): string {
  const role = decision.lifecycleRole;
  if (role !== "main" && role !== "test" && role !== "mixed") {
    return "Role unresolved";
  }
  const kind = titleToken(role);
  if (decision.roleBasis === "parent_campaign_suggestion") {
    return `Ad set unverified · parent suggests ${kind}`;
  }
  if (decision.roleEntityType === "adset") {
    return decision.campaignRoleTrustedForAction === true
      ? `Ad set · ${kind}`
      : `Ad set likely ${kind} · unverified`;
  }
  if (decision.roleEntityType === "campaign" && decision.roleBasis === "declared") {
    return `Campaign · ${kind}`;
  }
  return decision.campaignRoleTrustedForAction === true
    ? kind
    : `${kind} (inferred)`;
}

function creativeChips(
  decision: MetaOsAdDecision,
  performanceMissing: boolean,
): string[] {
  const roas = performanceMissing ? null : finite(decision.metrics.roas);
  const chips = [
    creativeRoleLabel(decision),
    roas === null ? null : `ROAS ${roas.toFixed(2)}`,
  ];
  return chips.filter((value): value is string => Boolean(value));
}

function creativeMoneySub(
  decision: MetaOsAdDecision,
  canonical: MetaCanonicalDecision | null,
  performanceMissing: boolean,
): string {
  const target =
    performanceMissing || finite(decision.metrics.roas) === null
      ? null
      : printableTargetRoas(decision.metrics.effectiveTargetRoas);
  const parts = [
    target === null ? null : `vs ${target.toFixed(2)} target`,
    buyerFacingCreativeScope(decision, canonical),
  ].filter((value): value is string => Boolean(value));
  return parts.length > 0 ? parts.join(" · ") : EM_DASH;
}

/**
 * The served decision state, kept apart from the served verdict.
 *
 * `lane` is the server's own state field (`act` | `blocked` | `monitor`) and it
 * is NOT derivable from the label: a held `cut` and an authorized `cut` publish
 * the same word. Mapping it to a tone here is presentation only -- `blocked`
 * warns because authority was withheld, not because the engine said anything
 * new.
 */
const CREATIVE_STATE_SLOTS = [
  { id: "act", label: "Act", tone: "info" },
  { id: "blocked", label: "Blocked", tone: "warning" },
  { id: "monitor", label: "Monitor", tone: "neutral" },
] as const satisfies ReadonlyArray<{
  id: MetaOsDecisionLane;
  label: string;
  tone: MetaDecisionCenterExactTone;
}>;

function creativeStateSlot(lane: MetaOsDecisionLane | null | undefined) {
  return CREATIVE_STATE_SLOTS.find((slot) => slot.id === lane) ?? null;
}

/**
 * What the server states but does not gate on, in the server's own words.
 *
 * These are deliberately NOT folded into the blocked note or the Blockers line.
 * `risk_tier_unclassified` used to ride both, on every single row, because the
 * read model appended it to `classification.blockers` unconditionally — so the
 * one line that answers "why can this row not move" said "Risk is unclassified"
 * about rows that were fully authorized to move. The statement is kept; the
 * claim that it stops anything is not.
 *
 * The reason is printed beside the label because a bare "Risk is unclassified"
 * reads as a finding about the ad. It is not: the producer that would classify
 * risk is not persisted yet, which is a gap in this pipeline.
 */
function canonicalAdvisoryNotes(
  canonical: MetaCanonicalDecision | null,
): string[] {
  return (canonical?.classification?.advisories ?? []).flatMap((advisory) => {
    const label = nonBlank(advisory.label);
    if (!label) return [];
    const reason = nonBlank(advisory.reason);
    return [reason ? `${label} (${reason.replaceAll("_", " ")})` : label];
  });
}

const BUYER_CREATIVE_BLOCKER_COPY: Readonly<Record<string, string>> = {
  native_ad_decision_unavailable: "Ad-level decision evidence is unavailable.",
  policy_blocked: "A Meta policy issue needs review.",
  delivery_no_spend_24h: "Delivery needs attention.",
  delivery_proof: "Delivery evidence is incomplete.",
  tracking_anomaly: "Tracking needs review.",
  tracking: "Tracking needs review.",
  checkout_breakdown: "Checkout performance needs review.",
  landing_page_issue: "Landing-page performance needs review.",
  upper_funnel_strong_site_weak: "Landing-page performance needs review.",
  campaign_context_conflict: "Campaign context sources do not agree.",
  campaign_context_unresolved: "The required Main/Test role has not been verified.",
  campaign_context_low_confidence: "Campaign context needs more evidence.",
  campaign_context_resolver_unvalidated:
    "Automatic Main/Test role is not authorized.",
  campaign_label_missing: "The required Main/Test role has not been verified.",
  campaign_role_unresolved: "The required Main/Test role has not been verified.",
  unlabeled_campaign_context: "The required Main/Test role has not been verified.",
  campaign_context: "The required Main/Test role has not been verified.",
  config_source_authority:
    "The campaign configuration behind this decision is not verified for the evaluation day or its economic window.",
  commercial_truth_stale: "The commercial target needs confirmation.",
  truth_commercial_stale: "The commercial target needs confirmation.",
  stale_evidence: "Decision evidence is out of date.",
  unknown_freshness: "Decision-data freshness could not be verified.",
  missing_recent_data: "Recent performance data is incomplete.",
  freshness: "Recent performance data is incomplete.",
  data_health: "Decision data needs attention.",
  source_freshness: "Decision evidence is out of date.",
  source_coverage_unverified:
    "Verified daily source coverage is incomplete.",
  native_metrics_unavailable: "Action-specific evidence is incomplete.",
  ad_purchase_observation:
    "Meta purchase observation is incomplete for an economic Ad day.",
  pending_transition: "A recent change still needs confirmation.",
  recent_recovery_unverifiable: "Recent recovery evidence is inconclusive.",
  profile_hard_action_ineligible:
    "More verified evidence is required for this change.",
  native_profile_unavailable: "The ad-level decision profile is unavailable.",
  fatigue_proof_not_persisted: "Creative fatigue evidence is incomplete.",
  scale_calibration: "Scale evidence is incomplete.",
  winner_evidence_insufficient: "Winner evidence is incomplete.",
  account_baseline_not_economic:
    "The account baseline does not prove profitability.",
};

const BUYER_CREATIVE_RESOLUTION_COPY: Readonly<Record<string, string>> = {
  produce_native_ad_decision: "Wait for the next completed ad-level decision.",
  fix_policy: "Resolve the Meta policy issue, then review the ad again.",
  fix_delivery: "Restore delivery, then review the ad again.",
  repair_tracking: "Verify purchase tracking before acting.",
  fix_checkout: "Review checkout performance before changing the ad.",
  fix_landing_page: "Review landing-page performance before changing the ad.",
  resolve_campaign_role:
    "Review the Main/Test role in the role panel; reassessment requires an eligible decision run to complete.",
  /*
    ADR D097 round 4. The Cut performance verdict is complete, but a relative
    boundary does not itself prove realised financial loss. The owner-based
    fallback below would call this a missing-data gap even though the unresolved
    campaign role only holds the automated form of the stop.
  */
  apply_cut_manually:
    "The cut evidence is complete. Automated execution is held for campaign role - review it and pause this ad yourself if you agree.",
  confirm_commercial_target: "Confirm the commercial target before acting.",
  refresh_decision_data: "Refresh decision data before acting.",
  verify_purchase_observation:
    "Verify the original Meta purchase actions for the affected Ad days. Spend and traffic can remain measured while purchase totals are unverified; no Meta change is authorized from those totals.",
  await_decision_confirmation:
    "Wait for the required confirmation before acting.",
  await_recent_evidence: "Wait for more recent performance evidence.",
  complete_hard_action_evidence:
    "Complete the missing evidence before applying this change.",
  await_scale_calibration_sample:
    "Scale needs sufficient Ad calibration observations in the matching cell; reassessment requires an eligible decision run to complete.",
  await_scale_winner_benchmark:
    "Wait for the account winner purchase benchmark before scaling.",
  restore_native_profile:
    "Restore the ad-level decision profile before acting.",
  resolve_evidence_gap: "Complete the missing evidence before acting.",
};

export const RETAINED_GENERATION_REVIEW_COPY =
  "Retained decision evidence is shown for review while a current generation is unavailable. Wait for a current verified decision before acting.";

const BUYER_CREATIVE_ACTION_CONTEXT_COPY: Readonly<Record<string, string>> = {
  apply_purchase_cut_manually:
    "Spend and purchases support a manual pause; confidence is limited by incomplete historical campaign settings.",
  plan_promotion: "This winning test is ready for a promotion review.",
  review_structure: "Review the campaign structure before scaling.",
  keep_running: "Keep this ad running and continue monitoring.",
  cut: "Performance supports reviewing a cut.",
  refresh_creative: "This ad is ready for a creative refresh review.",
  continue_test: "Keep testing until more evidence is available.",
  watch: "Keep monitoring this recent launch.",
  fix_delivery: "Resolve delivery before judging performance.",
  fix_policy: "Resolve the Meta policy issue before judging performance.",
  await_ad_grain_evidence:
    "This active ad is waiting for an ad-level decision.",
  resolve_contract_state: "This decision is incomplete and needs review.",
  refresh_decision_data: "Refresh the decision data before reviewing this ad.",
  verify_purchase_observation:
    "Verify the original Meta purchase actions before trusting this ad's economic recommendation.",
  review_kill_switch: "Automatic changes are paused for review.",
  review_engine_version:
    "Automatic changes are paused while decision checks are updated.",
  review_execution_governance:
    "Automatic changes are paused pending a safety review.",
  review_retained_decision: RETAINED_GENERATION_REVIEW_COPY,
};

const BUYER_CREATIVE_SCOPE_COPY: Readonly<Record<string, string>> = {
  plan_promotion: "Creates a paused Main copy after review.",
  review_structure: "No ad-level budget change is available.",
  keep_running: "No Meta change is planned.",
  refresh_creative: "Creates a replacement brief and keeps this ad running.",
  continue_test: "Keeps this ad running for the next review.",
  watch: "Keeps this ad running for the next review.",
  fix_delivery: "Review only. No Meta change can be applied here yet.",
  fix_policy: "Review only. No Meta change can be applied here yet.",
  await_ad_grain_evidence: "No Meta change can be applied here yet.",
  resolve_contract_state: "No Meta change can be applied here yet.",
  refresh_decision_data: "No Meta change can be applied here yet.",
  verify_purchase_observation: "No Meta change can be applied here yet.",
  review_kill_switch: "No Meta change can be applied here yet.",
  review_engine_version: "No Meta change can be applied here yet.",
  review_execution_governance: "No Meta change can be applied here yet.",
  review_retained_decision: "Review only. No Meta change can be applied here yet.",
};

const BUYER_CREATIVE_ACTION_COPY: Readonly<Record<string, string>> = {
  apply_purchase_cut_manually: "Review manual pause",
  plan_promotion: "Review promotion",
  review_structure: "Review campaign structure",
  keep_running: "Keep running",
  // An Ad-level Cut pauses this exact ad; it is not a budget change.
  cut: "Review pause",
  refresh_creative: "Create replacement brief",
  continue_test: "Continue testing",
  watch: "Keep monitoring",
  fix_delivery: "Fix delivery",
  fix_policy: "Fix Meta policy issue",
  await_ad_grain_evidence: "Wait for ad-level decision",
  resolve_contract_state: "Review decision",
  refresh_decision_data: "Refresh data",
  verify_purchase_observation: "Verify purchase data",
  review_kill_switch: "Review automation status",
  review_engine_version: "Review decision",
  review_execution_governance: "Review automation safeguards",
  review_retained_decision: "Review retained decision",
};

function knownBuyerCopy(
  catalog: Readonly<Record<string, string>>,
  value: string | null | undefined,
): string | null {
  const key = nonBlank(value);
  if (!key || !Object.prototype.hasOwnProperty.call(catalog, key)) return null;
  return catalog[key] ?? null;
}

export function buyerFacingCreativeBlockers(
  decision: MetaOsAdDecision,
): string[] {
  const mapped = (decision.blockers ?? []).map((blocker) =>
    buyerFacingCreativeBlocker(blocker.code),
  );
  return [...new Set(mapped)];
}

export function buyerFacingCreativeBlocker(
  code: string | null | undefined,
): string {
  return (
    knownBuyerCopy(BUYER_CREATIVE_BLOCKER_COPY, code) ??
    "More verified evidence is required."
  );
}

export function buyerFacingCreativeResolution(
  decision: MetaOsAdDecision,
  canonical: MetaCanonicalDecision | null = null,
): string | null {
  const resolution = decision.resolution;
  if (!resolution) return null;
  if (resolution.code === "apply_purchase_cut_manually") {
    return decision.action.code === resolution.code && canonical?.manualCutAdvisory?.advised === true
      ? resolution.nextStep
      : "Review the retained evidence; a current manual recommendation is not available.";
  }
  if (
    resolution.code === "apply_cut_manually" &&
    canonical?.configEvidence?.verified !== true
  ) {
    return "The pause recommendation has economic evidence, but the campaign configuration for every day behind it is not confirmed. Check the campaign's current setup in Ads Manager before deciding on a manual pause; no automated Meta action is authorized.";
  }
  // A system-owned resolution names what it waits on. Role review now has a
  // real operator path, so its specific code is handled above.
  // @see resolutionWaitsOnSystem
  const mapped = resolution.code === "resolve_campaign_role"
    ? decision.campaignRoleTrustedForAction === true
      ? "The role is now confirmed. Reassess the earlier blocked result after an eligible decision run completes."
      : `Review this ${decision.roleEntityType === "adset" ? "ad set" : "campaign"}'s Main/Test role in the role panel; reassessment requires an eligible decision run to complete.`
    : resolutionWaitsOnSystem(resolution)
      ? `${systemResolutionStatus(resolution)} ${EVIDENCE_REQUIRED_BEFORE_AUTHORIZATION}; this ad can be reassessed after an eligible decision run completes.`
      : knownBuyerCopy(BUYER_CREATIVE_RESOLUTION_COPY, resolution.code);
  // Metric availability is supplementary evidence for an already blocked row
  // with a server-produced resolution. It never creates a blocked resolution.
  // `native_metrics_unavailable` also represents a missing account winner
  // benchmark or fatigue verdict on an otherwise fully measured ad. Only the
  // producer's explicit Ad-performance state proves that the performance day
  // is absent; the broad blocker alone cannot support that sentence.
  const metricAvailability = adPerformanceAvailability(decision, canonical);
  const missingMetrics =
    decision.lane === "blocked" && metricAvailability === "unavailable";
  const unverifiedMetrics =
    decision.lane === "blocked" && metricAvailability === "unknown";
  const noRecentDelivery = (decision.blockers ?? []).some(
    (blocker) => blocker.code === "delivery_no_spend_24h",
  );
  if (decision.lane === "blocked" && (missingMetrics || unverifiedMetrics || noRecentDelivery)) {
    const prerequisite = missingMetrics
      ? "No finalized ad performance data is available for this period. Wait for a completed data day before judging performance."
      : unverifiedMetrics
        ? "Ad performance observation status was not served for this row. Verify the source before judging performance."
      : "No spend was measured in the last 24 hours. Check delivery before judging performance.";
    return mapped ? `${prerequisite} ${mapped}` : prerequisite;
  }
  if (mapped) return mapped;
  if (resolution.owner === "integration") {
    return "Refresh the connected data, then review this ad again.";
  }
  if (resolution.owner === "operator") {
    return "Review the missing evidence before taking action.";
  }
  return "Wait for the missing decision evidence, then review again.";
}

export function buyerFacingCreativeReason(decision: MetaOsAdDecision): string {
  if (decision.decisionAvailability === "pending_native_evidence") {
    return "This active ad is waiting for an ad-level decision.";
  }
  // The retained row's authority blockers describe the earlier verdict. Its
  // current review state is caused by the latest native run failing, so that
  // served action must lead the Why before any historical blocker copy.
  if (
    decision.lane === "blocked" &&
    decision.action.code === "review_retained_decision"
  ) {
    return RETAINED_GENERATION_REVIEW_COPY;
  }
  if (decision.publishedLabel === "out_of_scope") {
    return "This ad is outside the verified purchase-ROAS decision scope. This workflow makes no scale, spend-reduction, or creative-refresh call for it.";
  }
  // A blocked row already carries the producer's first authority blocker.
  // Show that served reason in the inspector instead of a generic review
  // sentence. The code is translated through the buyer-copy catalog; provider
  // labels and free-form producer prose never become display text.
  if (decision.lane === "blocked") {
    if (decision.resolution?.code === "verify_purchase_observation") {
      return "Meta purchase observation is incomplete for this ad's economic window; spend and traffic may still be measured.";
    }
    const primary = knownBuyerCopy(
      BUYER_CREATIVE_BLOCKER_COPY,
      decision.authorityProvenance?.firstBlocker?.code,
    );
    const secondary = (decision.blockers ?? [])
      .map((blocker) => knownBuyerCopy(BUYER_CREATIVE_BLOCKER_COPY, blocker.code))
      .find((copy) => copy !== null);
    if (primary) return primary;
    if (secondary) return secondary;
  }
  // A Keep verdict can carry the server's continue-test follow-up. Describe
  // the shared next step without making the card say both "Keep monitoring"
  // and "Keep testing" as if they were competing decisions.
  if (
    decision.lane === "monitor" &&
    decision.publishedLabel === "keep" &&
    decision.action.code === "continue_test"
  ) {
    return "Keep this ad running while more test evidence is collected.";
  }
  return (
    knownBuyerCopy(BUYER_CREATIVE_ACTION_CONTEXT_COPY, decision.action.code) ??
    (decision.lane === "act"
      ? "Review this recommendation and its evidence."
      : decision.lane === "monitor"
        ? "Keep monitoring this ad while more evidence builds."
        : "This decision needs review before any action.")
  );
}

export function buyerFacingCreativeScope(
  decision: MetaOsAdDecision,
  canonical: MetaCanonicalDecision | null = null,
): string | null {
  if (decision.action.code === "apply_purchase_cut_manually") {
    return "Manual pause recommendation with at most medium confidence. Historical configuration is not fully verified; no Meta change can be applied here.";
  }
  if (decision.action.code === "apply_cut_manually") {
    if (canonical?.configEvidence?.verified !== true) {
      return "Review-only pause recommendation. Check the campaign's current setup in Ads Manager before a manual pause; automated stop is held.";
    }
    return "Review only. If you agree, pause this ad in Meta yourself; automated stop is held for campaign role.";
  }
  if (decision.action.code === "cut") {
    return decision.action.intent === "execute" &&
      decision.action.providerMutation === "pause"
      ? "Runs a fresh safety check before pausing this ad."
      : "Review only. No Meta change can be applied here yet.";
  }
  return knownBuyerCopy(BUYER_CREATIVE_SCOPE_COPY, decision.action.code);
}

export function buyerFacingCreativeActionLabel(
  decision: MetaOsAdDecision,
): string {
  return (
    knownBuyerCopy(BUYER_CREATIVE_ACTION_COPY, decision.action.code) ??
    (decision.action.providerMutation === "pause"
      ? "Review pause"
      : decision.action.providerMutation === "resume"
        ? "Review restart"
        : decision.action.providerMutation === "apply_bid"
          ? "Review bid adjustment"
          : "Review decision")
  );
}

/**
 * The buyer's word for a served verdict, from the TYPE and never from English.
 *
 * This used to match `/\b(scale|increase budget|promot)/` and six more patterns
 * against `publishedLabel`. `publishedLabel` carries the engine's `DecisionLabel`
 * (lib/creative-decision-engine/types.ts) — a seven-member union — so the regex
 * was reading a typed value as prose. That is the exact shape of the defect this
 * repository already shipped once: a rule keyed on English is a rule that a
 * rewrite, a translation or a copy edit silently changes, and it put a Scale
 * chip over text telling the operator to reduce spend on 106 live rows.
 *
 * The lookup below is exhaustive over that union. An unrecognised string — a
 * value from a payload serialized before this union, or a producer that adds a
 * member without adding copy — falls to the lane-derived phrase rather than to a
 * partial match, so a NEW label can never inherit an OLD label's word by
 * accident of spelling.
 */
const BUYER_CREATIVE_DECISION_LABEL: Readonly<Record<string, string>> = {
  scale: "Scale",
  // An Ad-level Cut pauses the ad (`adAction` → providerMutation "pause");
  // "Reduce spend" read as a budget change the ad does not own.
  cut: "Pause ad",
  refresh: "Refresh creative",
  keep: "Keep monitoring",
  test_more: "Continue testing",
  diagnose: "Needs review",
  out_of_scope: "Not in scope",
  // Compatibility only: the placeholder the producer no longer builds, kept so
  // a payload serialized before that separation still renders a sentence.
  not_evaluated: "Needs review",
};

export function buyerFacingCreativeDecisionLabel(
  decision: MetaOsAdDecision,
): string {
  // A Cut held in Needs Resolution is an economic signal, not an instruction
  // to pause. The separate held verdict names the exact missing authority.
  if (decision.lane === "blocked" && decision.heldAction === "cut" && decision.publishedLabel === "cut") {
    return "Pause signal · verify first";
  }
  const typed = knownBuyerCopy(
    BUYER_CREATIVE_DECISION_LABEL,
    nonBlank(decision.publishedLabel)?.toLowerCase(),
  );
  if (typed) return typed;
  return decision.lane === "act"
    ? "Action"
    : decision.lane === "monitor"
      ? "Watching"
      : "Needs review";
}

/* ------------------------------------------------------------------ *
 * THE HELD VERDICT
 * ------------------------------------------------------------------ */

/**
 * The held verdict in the SAME buyer words an authorized verdict publishes.
 *
 * Deliberately the vocabulary `buyerFacingCreativeDecisionLabel` already uses
 * for `scale`, `cut` and `refresh`, so the operator reads one word list and
 * not two: a held Cut and an authorized Cut are the same engine conclusion,
 * and only the authority differs. The engine's own token never reaches the
 * operator — this catalog is the whole translation.
 */
const BUYER_HELD_VERDICT_COPY: Readonly<
  Record<"scale" | "cut" | "refresh", string>
> = {
  scale: "Scale",
  cut: "Pause ad",
  refresh: "Refresh creative",
};

/**
 * The held verdict's buyer word, for a caller holding only the action code.
 *
 * EXPORTED so the Creative Evidence Window reads this catalog rather than
 * growing a second one. That window is the surface an operator actually
 * reaches from a creative row — `onCreativeReview` in `MetaPlatformPage.tsx`
 * answers with `setCreativeDrill`, and the decision-center inspector is gated
 * on `activeScope === "structure"` — and it was printing the engine's raw
 * token (`"refresh"`) where every neighbouring row prints buyer copy.
 *
 * `heldCreativeVerdict` stays the reader for anyone holding a whole
 * `MetaOsAdDecision`, because it also resolves the held RESOLUTION into a
 * sentence. This is the narrower entry point for the canonical-only envelope,
 * which carries `classification.heldAction` and no held resolution at all.
 */
export function buyerHeldVerdictLabel(
  action: "scale" | "cut" | "refresh",
): string {
  return BUYER_HELD_VERDICT_COPY[action];
}

/* ------------------------------------------------------------------ *
 * WHO HAS TO ACT
 * ------------------------------------------------------------------ */

/**
 * Whether the served resolution waits on the pipeline rather than on the buyer.
 *
 * Read from the server's typed `owner`, never inferred from a code or a label.
 * `lib/meta/decision-semantics.ts` stamps every resolution with the party that
 * can clear it:
 *
 * - `system` holds clear on their own. The next decision run re-evaluates them
 *   once receipts, source coverage, confirmation, the account profile or the
 *   campaign role catch up.
 * - An `integration` hold in the `data` category waits on the Meta sync. The
 *   header's snapshot refresh does not re-run Ad decisions, so "Refresh decision
 *   data" pointed the buyer at a control that cannot clear it.
 *
 * Neither is a task a media buyer can perform. The copy for them used to be
 * imperative ("Verify provider campaign configuration for the evaluation day
 * and every economic day…", "Restore fresh, completed Meta source data"), which
 * turned the Needs Resolution lane into a list of chores nobody outside the
 * pipeline can do.
 *
 * Role confirmation is the exception: the role review panel lets an operator
 * state the campaign or ad-set role. Other operator resolutions, integration
 * categories (tracking) and rows with no served resolution keep their
 * imperative steps unchanged. This chooses
 * WORDING only: the lane, the held action, the published label and every
 * authority gate stay exactly as served.
 */
function resolutionWaitsOnSystem(
  resolution: MetaOsAdDecision["resolution"] | undefined,
): boolean {
  if (!resolution) return false;
  return (
    resolution.owner === "system" ||
    (resolution.owner === "integration" && resolution.category === "data")
  );
}

/** What a system-owned resolution is waiting on, stated as a fact. */
const SYSTEM_RESOLUTION_STATUS_COPY: Readonly<Record<string, string>> = {
  complete_hard_action_evidence:
    "Required evidence for this change is missing or unverified.",
  resolve_evidence_gap: "Required decision evidence is missing or unverified.",
  restore_native_profile:
    "The ad-level decision profile is unavailable; a completed eligible decision run is required.",
  resolve_campaign_role:
    "The Main/Test role has not been confirmed.",
  await_decision_confirmation:
    "Confirmation requires a later eligible decision run.",
  await_recent_evidence: "The required recent performance evidence is not available yet.",
  await_scale_calibration_sample:
    "The exact-cell Ad calibration sample is below the Scale floor.",
  await_scale_winner_benchmark:
    "The account winner purchase benchmark is not available yet.",
  refresh_decision_data:
    "Decision data for this ad requires a completed eligible Meta sync and evaluation.",
  // D108 (#290) serves this as integration/data: re-fetching the provider
  // rows, not the buyer, verifies them. Named here so it states its own fact.
  verify_purchase_observation:
    "The original Meta purchase actions for the affected Ad days are not verified yet. Spend and traffic can remain measured while purchase totals are unverified; no Meta change is authorized from those totals.",
  // Compatibility: the pending-inventory placeholder older payloads carry.
  // Already a wait, so its established sentence is kept.
  produce_native_ad_decision: "Wait for the next completed ad-level decision.",
};

const SYSTEM_RESOLUTION_STATUS_FALLBACK =
  "Required decision evidence is missing or unverified.";

/** The closing clause every system-owned wait ends with. */
const EVIDENCE_REQUIRED_BEFORE_AUTHORIZATION = "These evidence requirements must be met before Adsecute can authorize a change";

function systemResolutionStatus(
  resolution: NonNullable<MetaOsAdDecision["resolution"]>,
): string {
  return (
    knownBuyerCopy(SYSTEM_RESOLUTION_STATUS_COPY, resolution.code) ??
    SYSTEM_RESOLUTION_STATUS_FALLBACK
  );
}

export interface CreativeHeldVerdict {
  action: "scale" | "cut" | "refresh";
  /** The badge, distinct from the published label sitting beside it. */
  label: string;
  /** The next step for THE HELD VERDICT, never the generic evidence sentence. */
  nextStep: string;
}

type HeldPrimaryReason =
  | "winner_benchmark_missing"
  | "scale_calibration_sample"
  | "profile_not_authorized"
  | "campaign_role_unresolved";

/**
 * A resolution code can cover several independent holds. Name the persisted
 * first blocker before appending secondary prerequisites, using only exact
 * server-owned codes. Never interpret producer prose or display labels as a
 * new decision.
 */
function heldPrimaryReason(
  decision: MetaOsAdDecision,
  firstBlocker: string | null,
): HeldPrimaryReason | null {
  const resolution = decision.heldResolution;
  if (!resolution) return null;
  if (
    firstBlocker === "native_metrics_unavailable" &&
    resolution.code === "await_scale_winner_benchmark" &&
    decision.heldAction === "scale"
  ) {
    return "winner_benchmark_missing";
  }
  if (
    firstBlocker === "profile_hard_action_ineligible" &&
    (resolution.code === "complete_hard_action_evidence" ||
      resolution.code === "await_scale_calibration_sample")
  ) {
    if (decision.heldAction === "scale" && resolution.code === "await_scale_calibration_sample") {
      return "scale_calibration_sample";
    }
    return "profile_not_authorized";
  }
  if (
    firstBlocker === "campaign_context" &&
    resolution.code === "complete_hard_action_evidence"
  ) {
    return "campaign_role_unresolved";
  }
  return null;
}

const HELD_PRIMARY_STEP_COPY: Readonly<Record<HeldPrimaryReason, string>> = {
  winner_benchmark_missing:
    "The account winner purchase benchmark is missing. Wait for enough winning ads before scaling.",
  scale_calibration_sample:
    "The account has too few Ad calibration observations in the matching cell for the Scale calibration floor. Wait for sufficient Ad calibration observations in the matching cell before scaling.",
  profile_not_authorized:
    "The decision profile does not yet authorize this change. Review its action-specific evidence and missing requirement before applying it.",
  campaign_role_unresolved:
    "The Main/Test role has not been confirmed. Review the entity's role in the role panel before applying this change.",
};

/** The same primary reasons, as the status a system-owned hold is waiting on. */
const HELD_PRIMARY_STATUS_COPY: Readonly<Record<HeldPrimaryReason, string>> = {
  winner_benchmark_missing:
    "The account winner purchase benchmark is missing until enough winning ads accrue.",
  scale_calibration_sample:
    SYSTEM_RESOLUTION_STATUS_COPY.await_scale_calibration_sample!,
  profile_not_authorized:
    "The account's decision profile does not yet authorize this change.",
  campaign_role_unresolved:
    SYSTEM_RESOLUTION_STATUS_COPY.resolve_campaign_role!,
};

/** The pipeline conditions a held verdict can additionally be waiting on. */
const HELD_PREREQUISITE_STATUS = {
  config:
    "The campaign configuration is not verified for every day used by this recommendation.",
  source: "Fresh, completed Meta source data is required and has not been verified.",
  confirmation: SYSTEM_RESOLUTION_STATUS_COPY.await_decision_confirmation!,
  campaignRole: SYSTEM_RESOLUTION_STATUS_COPY.resolve_campaign_role!,
} as const;

/** A held economic signal is still useful to review, without implying approval to apply it. */
const HELD_VERDICT_MANUAL_REVIEW_COPY: Readonly<Record<CreativeHeldVerdict["action"], string>> = {
  scale:
    "Review spend, purchases, and recent ROAS in Meta alongside this ad's ad set or campaign delivery. Adsecute will not change delivery from this recommendation.",
  cut:
    "Review current delivery, spend, and purchase actions in Meta before deciding whether to pause manually. Adsecute will not pause the ad from this recommendation.",
  refresh:
    "Review recent performance and creative-fatigue evidence in Meta before replacing this creative. Adsecute will not apply a refresh from this recommendation.",
};

function heldPrimaryStep(
  decision: MetaOsAdDecision,
  firstBlocker: string | null,
): string | null {
  const reason = heldPrimaryReason(decision, firstBlocker);
  return reason ? HELD_PRIMARY_STEP_COPY[reason] : null;
}

/**
 * The held verdict this row reached, or null when none was served.
 *
 * WHY THIS EXISTS. A held Refresh publishes `keep`, so
 * `buyerFacingCreativeDecisionLabel` reads "Keep monitoring" off
 * `publishedLabel` — the opposite of what the engine concluded — and until
 * this reader nothing on the queue said otherwise. The published label is
 * still true (it is what authority allows) and is still rendered; this is the
 * second, separate fact the row was missing.
 *
 * NOT GATED ON `lane`. The producer's contract is that a non-null held action
 * always accompanies an unauthorized published label, so re-deriving that from
 * the lane here would add a second opinion about a fact already served.
 *
 * THE NEXT STEP follows the held resolution's typed code and persisted first
 * blocker. Producer labels and prose cannot refine the buyer copy. When no safe mapping exists,
 * the fallback still names the held verdict.
 */
function heldCreativeVerdictWithoutRefusal(
  decision: MetaOsAdDecision,
  canonical: MetaCanonicalDecision | null = null,
): CreativeHeldVerdict | null {
  const action = decision.heldAction ?? null;
  if (action !== "scale" && action !== "cut" && action !== "refresh") {
    return null;
  }
  if (
    action === "cut" && decision.lane === "act" &&
    decision.action.code === "apply_purchase_cut_manually" &&
    decision.heldResolution?.code === "apply_purchase_cut_manually" &&
    canonical?.manualCutAdvisory?.advised === true
  ) {
    return {
      action,
      label: "Pause ad · manual recommendation",
      nextStep: decision.heldResolution.nextStep,
    };
  }
  const verdict = BUYER_HELD_VERDICT_COPY[action];
  const blockerCodes = new Set((decision.blockers ?? []).map((blocker) => blocker.code));
  const authorityBlocker =
    decision.authorityProvenance?.firstBlocker?.code ??
    canonical?.sourceDecision?.authorityBlocker ??
    null;
  const primaryStep = heldPrimaryStep(decision, authorityBlocker);
  const genericStep =
    primaryStep ??
    knownBuyerCopy(BUYER_CREATIVE_RESOLUTION_COPY, decision.heldResolution?.code);
  const needsConfig =
    canonical?.configEvidence?.verified === false ||
    (decision.heldResolution?.code === "apply_cut_manually" &&
      canonical?.configEvidence?.verified !== true) ||
    authorityBlocker === "config_source_authority" ||
    blockerCodes.has("config_source_authority");
  const needsFreshSource =
    authorityBlocker === "source_freshness" ||
    blockerCodes.has("source_freshness") ||
    blockerCodes.has("source_coverage_unverified") ||
    canonical?.sourceDecision?.badges?.includes("source_coverage_unverified") === true;
  const needsConfirmation =
    blockerCodes.has("pending_transition") ||
    decision.heldResolution?.code === "await_decision_confirmation";
  const needsCampaignContext =
    authorityBlocker === "campaign_context" ||
    blockerCodes.has("campaign_context") ||
    blockerCodes.has("campaign_context_unresolved") ||
    (action !== "cut" && (blockerCodes.has("campaign_context_resolver_unvalidated") ||
      blockerCodes.has("campaign_context_low_confidence") ||
      decision.campaignRoleTrustedForAction === false));
  // The served blocker list is not exhaustive: the native confirmation badge
  // and automatic role trust also live on the canonical decision. A config-only
  // manual-review sentence must not hide either independent hold.
  const canonicalHasOtherHold =
    canonical?.sourceDecision?.badges?.includes("pending_transition") === true ||
    canonical?.classification?.lifecycleRole?.trustedForAction === false ||
    canonical?.classification?.blockers?.some((blocker) =>
      blocker.code === "pending_transition" || blocker.code.startsWith("campaign_context"),
    ) === true;
  // Config receipts, source coverage and confirmation remain pipeline facts.
  // Role confirmation has a separate operator path in the role review panel.
  const prerequisites = [
    needsConfig ? HELD_PREREQUISITE_STATUS.config : null,
    needsFreshSource ? HELD_PREREQUISITE_STATUS.source : null,
    needsConfirmation ? HELD_PREREQUISITE_STATUS.confirmation : null,
    needsCampaignContext && decision.campaignRoleTrustedForAction !== true &&
      primaryStep === null && (needsConfig || needsFreshSource || needsConfirmation)
      ? HELD_PREREQUISITE_STATUS.campaignRole
      : null,
  ].filter((part): part is string => Boolean(part));
  const resolutionCode = decision.heldResolution?.code;
  // D097's action-lane Cut is a completed reduction finding whose campaign
  // role only withholds automated execution. Its compatibility raw label may
  // still be test_more, so that label cannot turn it into an unverified signal
  // or tell the buyer to wait and review the same recommendation again.
  const manualCutCandidate =
    action === "cut" &&
    decision.lane === "act" &&
    decision.action.code === "apply_cut_manually" &&
    resolutionCode === "apply_cut_manually";
  const manualCutReady =
    manualCutCandidate &&
    canonical?.configEvidence?.verified === true &&
    !needsConfig &&
    !needsFreshSource &&
    !needsConfirmation;
  const manualCutConfigGap =
    manualCutCandidate && needsConfig && !needsFreshSource && !needsConfirmation;
  const specificStep =
    resolutionCode === "apply_cut_manually" && prerequisites.length > 0
      ? "Review the campaign role and these checks before considering a manual pause."
      : resolutionCode === "await_decision_confirmation"
        ? "Wait for the required consecutive decision confirmation."
      : genericStep;
  const additionalPrerequisites = prerequisites.filter((part) =>
    !(
      (resolutionCode === "await_decision_confirmation" &&
        part === HELD_PREREQUISITE_STATUS.confirmation) ||
      (resolutionCode === "resolve_campaign_role" &&
        part === HELD_PREREQUISITE_STATUS.campaignRole)
    ),
  );
  const step = decision.heldResolution
    ? [specificStep, ...additionalPrerequisites].filter(Boolean).join(" ")
    : genericStep;
  // `rawLabel` is the persisted post-authority verdict before hysteresis.
  // A held Cut whose raw label is still `test_more` is a reduction signal,
  // not the same served verdict as a raw Cut. This changes buyer copy only;
  // the server's blocked state, action and write authority remain untouched.
  const cutSignalAwaitingEvidence =
    !manualCutReady && action === "cut" && decision.rawLabel === "test_more";
  /*
    A SYSTEM-OWNED HOLD STATES WHAT IT WAITS ON, NOT A CHORE.

    The typed `owner` on the held resolution still governs the decision run.
    Config/source/confirmation remain conditions the pipeline clears. A role
    hold now also points to the explicit role review action without changing
    the verdict or its authority gate. The D097 manual Cut is operator-owned.
  */
  if (resolutionWaitsOnSystem(decision.heldResolution) && !manualCutCandidate) {
    if (action === "cut" && authorityBlocker === "config_source_authority" && decision.rawLabel === "cut" && needsConfig && !needsFreshSource && !needsConfirmation && !needsCampaignContext &&
      decision.campaignRoleTrustedForAction === true && !canonicalHasOtherHold &&
      !heldPrimaryReason(decision, authorityBlocker)) {
      return {
        action,
        label: "Pause signal · configuration unverified",
        nextStep:
          "The recorded performance raises a pause signal, but the campaign configuration is not verified for every day in this decision window. Review the current setup and recent results in Meta before making a manual decision. Reassess after the required dated configuration evidence is verified and an eligible decision run completes; no automated change is available.",
      };
    }
    const primaryReason = heldPrimaryReason(decision, authorityBlocker);
    const waits = [
      primaryReason
        ? primaryReason === "campaign_role_unresolved" && decision.campaignRoleTrustedForAction === true
          ? "This older verdict still carries a role hold."
          : HELD_PRIMARY_STATUS_COPY[primaryReason]
        : systemResolutionStatus(decision.heldResolution!),
      ...prerequisites,
      needsCampaignContext && decision.campaignRoleTrustedForAction !== true
        ? HELD_PREREQUISITE_STATUS.campaignRole : null,
    ].filter((part): part is string => Boolean(part));
    const roleReviewStep = needsCampaignContext
      ? decision.campaignRoleTrustedForAction === true
        ? "Reassess the earlier role-held verdict after an eligible decision run completes."
        : `Review this ${decision.roleEntityType === "adset" ? "ad set" : "campaign"}'s Main/Test role in the role panel; reassessment requires an eligible decision run to complete.`
      : null;
    const manualEvidenceReview = authorityBlocker === "config_source_authority" && decision.rawLabel === action && needsConfig && !needsFreshSource &&
      !needsConfirmation && !needsCampaignContext && !canonicalHasOtherHold &&
      !primaryReason && decision.campaignRoleTrustedForAction === true;
    const hasBuyerReview = roleReviewStep !== null || manualEvidenceReview;
    const authorityOnlyHold = !needsFreshSource && !cutSignalAwaitingEvidence &&
      decision.rawLabel === action &&
      (authorityBlocker === "config_source_authority" || authorityBlocker === "campaign_context") &&
      [...blockerCodes, ...(canonical?.classification?.blockers ?? []).map((blocker) => blocker.code)].every(isNonEconomicAuthorityHold);
    const evidenceReviewStep = authorityOnlyHold ? HELD_VERDICT_MANUAL_REVIEW_COPY[action] : null;
    const nextStep = roleReviewStep
      ? [roleReviewStep, evidenceReviewStep, `${EVIDENCE_REQUIRED_BEFORE_AUTHORIZATION};`].filter(Boolean).join(" ")
      : manualEvidenceReview
        ? HELD_VERDICT_MANUAL_REVIEW_COPY[action]
        : `${evidenceReviewStep ? evidenceReviewStep + " " : "Review the stated evidence gap before judging this signal. "}${EVIDENCE_REQUIRED_BEFORE_AUTHORIZATION};`;
    const recheckSubject = cutSignalAwaitingEvidence
      ? hasBuyerReview ? "The pause signal" : "the pause signal"
      : `${hasBuyerReview ? "This" : "this"} ${verdict} recommendation`;
    return {
      action,
      label: cutSignalAwaitingEvidence
        ? "Pause signal awaiting verification"
        : `Recommendation on hold: ${verdict}`,
      nextStep: `${[...new Set(waits)].join(" ")} ${nextStep} ${recheckSubject} can be reassessed after an eligible decision run completes.`,
    };
  }
  /*
    ── ROUND 9 ITEM 7: PLAIN ACTION LANGUAGE, NOT THE ENGINE'S ───────────────

    This emitted "Held verdict: Refresh creative" and, in the next step, "The
    engine's Refresh creative verdict stays unauthorized until then." Three
    internal words in one sentence, and all three render on the MAIN creative
    row, in the structure inspector and in the creative drawer:

      - "Held verdict" is an engine state, not a thing a buyer does.
      - "engine" names the producer, which a media buyer has no relationship to.
      - "unauthorized" is a permission model. What the buyer needs is what is
        missing and what would change it.

    The SERVER VERDICT IS UNTOUCHED — `decision.heldAction` and
    `heldResolution.code` still say exactly what they said. Only the two strings
    a person reads change, and they still say the same two things: the
    recommendation exists, and it is waiting.
  */
  return {
    action,
    label: manualCutReady
      ? "Pause ad — review manual pause"
      : manualCutConfigGap
        ? "Pause ad recommendation — verify configuration"
      : cutSignalAwaitingEvidence
      ? "Pause signal awaiting verification"
      : `Recommendation awaiting review: ${verdict}`,
    nextStep: manualCutReady
      ? (knownBuyerCopy(BUYER_CREATIVE_RESOLUTION_COPY, "apply_cut_manually") ??
        "Review this ad and pause it yourself in Meta if you agree; automated execution is held.")
      : manualCutConfigGap
        ? "The pause recommendation is visible, but the campaign configuration for every day behind it is not confirmed. Check the campaign's current setup in Ads Manager before deciding on a manual pause; automated execution remains held."
      : cutSignalAwaitingEvidence
      ? step
        ? `${step} Then reassess whether to pause this ad.`
        : "Confirm the missing information, then reassess whether to pause this ad."
      : step
        ? `${step} Then review this ${verdict} recommendation again.`
        : `Confirm the missing information, then review this ${verdict} recommendation again.`,
  };
}

export function heldCreativeVerdict(
  decision: MetaOsAdDecision,
  canonical: MetaCanonicalDecision | null = null,
): CreativeHeldVerdict | null {
  const verdict = heldCreativeVerdictWithoutRefusal(decision, canonical);
  return verdict?.action === "cut" && canonical?.manualCutRefusal
    ? { ...verdict, nextStep: `Manual recommendation withheld: ${canonical.manualCutRefusal.detail} ${verdict.nextStep}` }
    : verdict;
}

/**
 * The served held-verdict counts, formatted for the two places they are shown.
 *
 * REPORTED SEPARATELY FROM THE LANE TOTALS, on purpose. `ads.actCount`,
 * `ads.blockedCount` and `ads.monitorCount` answer "where did the server put
 * this row"; these three answer "what did the engine conclude before authority
 * withheld it". Adding a held Refresh into any lane total would make one of
 * those numbers mean two things, and every row it counts is already inside
 * one of the lane totals — so the summary below is rendered as its own fact
 * and the lane totals are not touched.
 *
 * A measured zero prints as 0 and an unserved block returns null, so an older
 * payload renders an em dash rather than three fabricated zeros.
 */
function heldVerdictCounts(
  ads: MetaOsDecisionsPresentation["ads"] | undefined,
): { total: number; fact: string; note: string } | null {
  const counts = ads?.heldCounts ?? null;
  if (!counts) return null;
  const scale = finite(counts.scale);
  const cut = finite(counts.cut);
  const refresh = finite(counts.refresh);
  if (scale === null || cut === null || refresh === null) return null;
  const total = scale + cut + refresh;
  const split = `scale ${formatNumber(scale)} · cut ${formatNumber(
    cut,
  )} · refresh ${formatNumber(refresh)}`;
  return {
    total,
    fact: `${formatNumber(total)} · ${split}`,
    /*
      ── ROUND 11 ITEM 2 ─────────────────────────────────────────────────────
      "N held verdict(s)" is an engine state on a group heading a buyer reads
      before any row. "Held" is a permission model and "verdict" is the
      producer's word for its own conclusion; neither tells a media buyer what
      is true of their account or what to do about it.

      The COUNT and the scale/cut/refresh split are kept — they are the useful
      half — and the fact row beside this note still carries them under its own
      label, so nothing is lost by saying it plainly.
    */
    note: `${formatNumber(total)} ${
      total === 1 ? "ad needs" : "ads need"
    } more evidence before action (${split}). These ads are already included in the lane totals above.`,
  };
}

function creativeRows(input: {
  businessId: string;
  providerAccountRefId: string | null;
  decisions: readonly MetaOsAdDecision[];
  canonical: ReadonlyMap<string, MetaCanonicalDecision>;
  sourceDegraded: boolean;
  fallbackCurrency: string | null;
  ctrSeriesByAdId: ReadonlyMap<string, readonly number[]>;
  ctrObservationByAdId: ReadonlyMap<string, MetaAdCtrObservation>;
  callbacks: MetaDecisionCenterExactAdapterCallbacks;
}): MetaDecisionCenterExactCreativeDecisionViewModel[] {
  return input.decisions.map((decision) => {
    const canonicalDecision =
      input.canonical.get(
        canonicalKey(decision.decisionId, decision.sourceSnapshotId),
      ) ?? null;
    const rowCurrency =
      currencyCode(decision.metrics.currency) ??
      currencyCode(canonicalDecision?.metrics.currency) ??
      input.fallbackCurrency;
    /*
     * LAW: every SERVED row can open its own evidence. The canonical envelope
     * is not the gate, because it is not the only evidence.
     *
     * This used to require an envelope, and on a real account that meant no row
     * could open anything at all: Grandmix served 60 ads, every one of them
     * lane `blocked` / `pending_native_evidence`, and none of them joined a
     * decision snapshot — so the queue rendered 60 rows whose evidence was
     * unreachable by any click, and the affordance's absence was itself
     * unexplained. (Those placeholder rows are no longer produced — the
     * presentation serves that population as `ads.pendingInventoryCount` and
     * one limitation — but the rule below still holds for every OTHER row that
     * joins no snapshot, and for payloads serialized before that change.)
     * What such rows carry is real served evidence — `whyNow`,
     * `blockers`, `resolution`, `assessment`, `metrics`, `lane`,
     * `decisionAvailability` — it simply lives on the SERVED decision instead
     * of in a snapshot.
     *
     * So the affordance opens on what was served and the envelope's ABSENCE
     * travels with it, as `null`, never fabricated and never inferred. The
     * window is then responsible for the other half of this law: it states
     * which half of the evidence it holds, prints every canonical-only field as
     * unavailable-with-a-reason rather than as a blank or a guess, and offers
     * no provider-write control on a row that carries no authority. The
     * callback signature has always admitted `null` for exactly this case.
     *
     * INTENTIONALLY NOT RENDERED, and this is where it would have gone:
     * `canonicalDecision.classification.resolution` — the canonical
     * `MetaDecisionResolution` (decisions-workspace-contract.ts:57, :318). It
     * rides this callback and reaches no pixel on this surface, ON PURPOSE, and
     * the reason is checkable in one line of the producer.
     *
     * THE OS RESOLUTION *IS* THIS RESOLUTION. `lib/meta/decisions-os-presentation.ts:1126`
     * is `resolution: decision.classification.resolution` — a verbatim forward,
     * not a re-derivation — and that forwarded object is what the evidence
     * window prints on its "Served resolution" line. A second block labelled
     * "Canonical resolution" would print the same five strings under a second
     * heading, and two headings for one fact invite a reader to hunt for a
     * difference that the assignment forbids.
     *
     * THE ONE PLACE THEY DIVERGE ARGUES THE SAME WAY. The pending-inventory
     * placeholder at `decisions-os-presentation.ts:1216` synthesises a
     * resolution (`produce_native_ad_decision`) for an ACTIVE ad that has NO
     * canonical decision at all. A "Canonical resolution" block on those rows
     * would print em dashes beside a populated "Served resolution", which reads
     * as two producers disagreeing when the truth is that only one produced
     * anything — a fabricated disagreement, which is the same class of defect
     * as a fabricated measurement.
     *
     * WHAT WOULD REOPEN THIS: a second writer of `MetaOsAdDecision.resolution`
     * that does not forward the canonical object verbatim. That is pinned by
     * test, not by this comment. @see meta-decision-center-exact-adapter.test.ts
     * — "the canonical resolution is the served resolution".
     */
    const review = input.callbacks.onCreativeReview
      ? () => input.callbacks.onCreativeReview?.(decision, canonicalDecision)
      : null;
    // Older native snapshots stored the resolver's fail-closed zero even when
    // no Ad performance row was observed. The served observation state (or
    // canonical evidence), never the numeric sentinel, controls presence.
    const adPerformanceMissing =
      adPerformanceAvailability(decision, canonicalDecision) !== "observed";
    const candidateCtrObservation = input.ctrObservationByAdId.get(decision.adId);
    // Both identities and reporting dates must be exact; a later warehouse
    // read is a supplemental observation, never a backfill into this verdict.
    const ctrObservation = candidateCtrObservation?.adId === decision.adId &&
      candidateCtrObservation.providerAccountId === decision.providerAccountId &&
      candidateCtrObservation.requestedEndDate === decision.snapshotAsOf &&
      candidateCtrObservation.requestedStartDate <= candidateCtrObservation.requestedEndDate
        ? candidateCtrObservation
        : null;
    const observedCtrValid = ctrObservation?.state === "observed" &&
      finite(ctrObservation.ctrPercent) !== null &&
      ctrObservation.ctrPercent! >= 0;
    const observedDailyCtr = observedCtrValid && ctrObservation.dailyCtr.every((point) =>
      point.date >= ctrObservation.requestedStartDate &&
      point.date <= ctrObservation.requestedEndDate &&
      finite(point.ctrPercent) !== null && point.ctrPercent >= 0,
    ) ? ctrObservation.dailyCtr.map((point) => point.ctrPercent) : [];
    const held = heldCreativeVerdict(decision, canonicalDecision);
    /*
     * THE PUBLISHED LABEL KEEPS ITS WORDS AND LOSES ITS APPROVAL COLOUR.
     *
     * `decisionTone` reads the published label, and a held Refresh publishes
     * `keep` — which this catalog paints POSITIVE. So the row that most needed
     * a warning drew a green "Keep monitoring", and the operator was given the
     * engine's withheld conclusion in the colour of good news. The label itself
     * is not rewritten (it is the true authorized outcome and is still served
     * and still shown); only the tone stops asserting that the outcome is fine,
     * because a withheld verdict is not.
     */
    const publishedTone = decisionTone(decision.publishedLabel);
    const tone: MetaDecisionCenterExactTone = held ? "warning" : publishedTone;
    const state = creativeStateSlot(decision.lane);
    /*
     * A BLOCKED ROW OWES THE OPERATOR ITS OWN REASON, NOT A GENERIC ONE.
     *
     * Read in the order of how specific the server was, and the third rung is
     * the one that was missing. A held row can arrive with no `resolution`
     * object and no `blockers` while its SERVED ACTION already names the review
     * step — `refresh_decision_data` on a stale-source row is the case in this
     * repository's own fixture — and it fell straight past both to
     * "Review the missing evidence before taking action.", which tells an
     * operator nothing they did not already know from the Blocked badge.
     *
     * The action code is looked up in the resolution catalog on purpose: for a
     * held row the server's action IS the next step it chose, and both catalogs
     * answer the same question in the same vocabulary.
     */
    const blockedNextStep =
      decision.lane === "blocked"
        ? (decision.publishedLabel === "out_of_scope"
            ? buyerFacingCreativeReason(decision)
            : buyerFacingCreativeResolution(decision, canonicalDecision) ??
          buyerFacingCreativeBlockers(decision)[0] ??
          knownBuyerCopy(
            BUYER_CREATIVE_RESOLUTION_COPY,
            decision.action.code,
          ) ??
          knownBuyerCopy(
            BUYER_CREATIVE_ACTION_CONTEXT_COPY,
            decision.action.code,
          ) ??
          "Review the missing evidence before taking action.")
        : null;
    return {
      id: decision.id,
      name: nonBlank(decision.adName) ?? EM_DASH,
      identityContext: { campaignName: nonBlank(decision.campaignName), adsetName: nonBlank(decision.adsetName), adId: nonBlank(decision.adId) },
      evidenceRequirements: decision.evidenceRequirements?.map((requirement) => metaDecisionRequirementText(requirement, false)),
      confidenceExplanation: metaDecisionConfidenceBasisText(decision.confidenceBasis, decision.confidence, decision.confidenceScore),
      kindShort: creativeKindShort(
        decision.creativeFormat,
        decision.sourceCreativeType?.value,
      ),
      kindTitle:
        nonBlank(decision.creativeFormat) ||
        creativeKindShort(null, decision.sourceCreativeType?.value) === EM_DASH
          ? null
          : nonBlank(decision.sourceCreativeType?.value),
      thumbnailUrl: normalizeMediaUrl(decision.thumbnailUrl),
      thumbnailRecoveryUrl: metaCreativeThumbnailRecoveryUrl({
        businessId: input.businessId,
        providerAccountId: decision.providerAccountId,
        creativeId: decision.creativeId,
        adId: decision.adId,
        providerAccountRefId: input.providerAccountRefId,
      }),
      // The reference's thumb is a neutral striped placeholder. Colouring it by
      // verdict would let the strip read as a second opinion beside the label
      // that already carries the tone, so it keeps the design's default pair.
      stripeA: null,
      stripeB: null,
      edgeTone: state?.id === "blocked" ? "warning" : tone,
      decisionLabel: buyerFacingCreativeDecisionLabel(decision),
      decisionTone: tone,
      ...(held
        ? {
            heldVerdictLabel: held.label,
            heldVerdictTone: "warning" as const,
            // ROUND 9 ITEM 8: the row model carries the next step too, so the
            // mobile surface can state the same truth as the desktop one.
            heldVerdictNextStep: input.sourceDegraded
              ? RETAINED_GENERATION_REVIEW_COPY
              : held.nextStep,
          }
        : {}),
      ...(state ? { stateLabel: state.label, stateTone: state.tone } : {}),
      chips: creativeChips(decision, adPerformanceMissing),
      /*
       * The HELD verdict's own next step outranks the published row's.
       *
       * The ladder below already refuses the generic sentence where it can,
       * but it is reading the resolution that belongs to the PUBLISHED label.
       * On a held row the specific fact is the held verdict's own resolution,
       * and printing the published one instead is how a withheld Refresh came
       * to be explained as "Review the missing evidence before taking action."
       *
       * NOTHING BELOW IS LOST FOR AN UN-DECIDED AD. A row served
       * `decisionAvailability: "pending_native_evidence"` carries no engine
       * verdict to hold, so `held` is null on it and its own ladder — the
       * served `produce_native_ad_decision` resolution, then the waiting
       * sentence — is reached exactly as before.
       */
      note:
        // A source failure supersedes the retained verdict's old manual step.
        // The old step remains in the evidence, but is not current advice.
        (input.sourceDegraded ? RETAINED_GENERATION_REVIEW_COPY : null) ??
        held?.nextStep ??
        blockedNextStep ??
        buyerFacingCreativeReason(decision),
      // The supplemental warehouse trail uses the selected report dates, not
      // this decision's admitted economic dates. It belongs only in the
      // separately labelled Observed CTR block below.
      sparkPath: null,
      ctrValue:
        adPerformanceMissing || finite(decision.metrics.ctr) === null
          ? null
          : formatPercent(decision.metrics.ctr),
      observedCtrValue: ctrObservation
        ? observedCtrValid ? formatPercent(ctrObservation.ctrPercent) : EM_DASH
        : null,
      observedCtrContext: ctrObservation ? {
        accountId: ctrObservation.providerAccountId,
        adId: ctrObservation.adId,
        startDate: ctrObservation.observedStartDate,
        endDate: ctrObservation.observedEndDate,
        requestedStartDate: ctrObservation.requestedStartDate,
        requestedEndDate: ctrObservation.requestedEndDate,
        measuredDays: ctrObservation.measuredDays,
        state: ctrObservation.state,
        warehouseUpdatedAt: ctrObservation.lastWarehouseUpdateAt,
      } : null,
      observedSparkPath: observedCtrValid ? sparkPath(observedDailyCtr) : null,
      money: moneyAndRoas({
        spend: adPerformanceMissing ? null : decision.metrics.spend,
        roas: adPerformanceMissing ? null : decision.metrics.roas,
        currency: rowCurrency,
      }),
      moneyWindow: decision.decisionWindow ? {
        startDate: decision.decisionWindow.startDate,
        endDate: decision.decisionWindow.endDate,
        calendarDaySpan: decision.decisionWindow.calendarDaySpan,
        economicDayCount: decision.decisionWindow.economicDayCount,
      } : null,
      moneySub: creativeMoneySub(decision, canonicalDecision, adPerformanceMissing),
      metricDetails: adPerformanceMissing ? [] : [
        `${finite(decision.metrics.purchases) === null ? EM_DASH : formatNumber(decision.metrics.purchases!)} purchases · CPA ${formatMoney(decision.metrics.cpa, decision.metrics.currency)}`,
        canonicalDecision?.decisionWindow?.recentStartDate && canonicalDecision.decisionWindow.recentEndDate
          ? `Recent ROAS ${formatRoas(canonicalDecision.metrics.recent7dRoas)} · ${formatMoney(canonicalDecision.metrics.recent7dSpend ?? null, rowCurrency)} spend · ${canonicalDecision.metrics.recent7dPurchases == null ? EM_DASH : formatNumber(canonicalDecision.metrics.recent7dPurchases)} purchases · ${canonicalDecision.decisionWindow.recentStartDate} – ${canonicalDecision.decisionWindow.recentEndDate}`
          : "Recent ROAS period unavailable",
      ],
      actionLabel: buyerFacingCreativeActionLabel(decision),
      actionTone: actionTone(decision.action),
      ...(review ? { onPrimary: review, onOpen: review } : {}),
    };
  });
}

/**
 * The creative queue, split by the state the server served.
 *
 * The rows are already ordered by the server (`act` before `blocked` before
 * `monitor`, then priority) and this preserves that order inside each group. It
 * moves no row between states and invents no state: a group only exists when
 * the server put rows in it.
 *
   * The header counts are two different facts kept apart. `shown` is what this
   * screen is rendering after the operator's search; the second count is the
   * server's own decision population for that state before the list limit and
   * filters. A bare "50 of 58 decisions" obscured why the scope tab showed 60
   * served cards (50 blocked plus 10 monitoring): eight more blocked decisions
   * existed before the response cap, not as hidden cards in this lane.
 *
 * A THIRD number rides the Blocked header and is kept apart from both: the
 * served held-verdict split. It is NOT a count of this group's rows — it is
 * what the engine concluded on the rows authority withheld — so it is written
 * into `note`, where the header states it beside the group total rather than
 * inside it. @see heldVerdictCounts
 */
function creativeGroups(input: {
  decisions: readonly MetaOsAdDecision[];
  rows: readonly MetaDecisionCenterExactCreativeDecisionViewModel[];
  statePreCapCounts: Partial<Record<MetaOsDecisionLane, number>> | null | undefined;
  heldNote: string | null;
}): MetaDecisionCenterExactCreativeGroupViewModel[] {
  const rowsById = new Map(input.rows.map((row) => [row.id, row]));
  return CREATIVE_STATE_SLOTS.flatMap((slot) => {
    const decisions = input.decisions.filter(
      (decision) => decision.lane === slot.id,
    );
    const rows = decisions
      .map((decision) => rowsById.get(decision.id))
      .filter((row): row is MetaDecisionCenterExactCreativeDecisionViewModel =>
        Boolean(row),
      );
    if (rows.length === 0) return [];
    const eligiblePreCap = finite(input.statePreCapCounts?.[slot.id]);
    return [
      {
        id: slot.id,
        label: slot.label,
        tone: slot.tone,
        count:
          eligiblePreCap === null || eligiblePreCap === rows.length
            ? `${formatNumber(rows.length)} ${rows.length === 1 ? "decision" : "decisions"}`
            : `${formatNumber(rows.length)} shown · ${formatNumber(
                eligiblePreCap,
              )} decisions before filters and list limit`,
        note: slot.id === "blocked" ? input.heldNote : null,
        rows,
      },
    ];
  });
}

/**
 * The closing sentence, written from what the server served.
 *
 * It used to read "The engine makes only three ad-level calls -- refresh,
 * retire, scale winner", which is a second decision vocabulary maintained in
 * the UI. The served vocabulary is neither three nor fixed: TheSwaf's account
 * serves `Watch` and `Evidence pending`, Grandmix serves `Evidence pending`
 * alone, and neither list contains "retire". So the sentence names the labels
 * this account was actually served and says nothing else about the engine.
 *
 * Derived from the full served set rather than the filtered rows, for the same
 * reason the posture band is: typing in the search box narrows the queue, it
 * does not change what the engine can say.
 */
function creativeFootnote(
  decisions: readonly MetaOsAdDecision[],
  sourceUnavailable: boolean,
): string {
  if (decisions.length === 0) {
    if (sourceUnavailable) {
      // The notice above already says why the queue is empty; this line only
      // offers the one place performance can still be compared.
      return "Use Creative Studio to compare creative performance while decisions are unavailable.";
    }
    return "No ad-level decision is available for this account.";
  }
  return "Open a decision for details, or use Creative Studio to compare performance.";
}

/** Spend and purchases share the admitted Ad period only when it was recorded. */
function metricEvidence(input: {
  spend: number | null | undefined;
  purchases: number | null | undefined;
  snapshot: string | null | undefined;
  lifecycle: string | null | undefined;
  currency: string | null;
  decisionWindow?: MetaOsAdDecision["decisionWindow"];
}): NonNullable<MetaDecisionCenterExactInspectorViewModel["evidence"]> {
  return [
    {
      id: "spend",
      label: "Spend",
      value: formatMoney(input.spend, input.currency),
    },
    {
      id: "purchases",
      label: "Purchases",
      value: finite(input.purchases) ?? EM_DASH,
    },
    ...(input.decisionWindow ? [{
      id: "economic-days",
      label: "Decision economic days",
      value: input.decisionWindow.economicDayCount,
    }, {
      id: "bridged-context-days",
      label: "Context-bridged days",
      value: input.decisionWindow.bridgedUnresolvedDayCount,
    }] : []),
    {
      id: "snapshot",
      label: "Snapshot",
      value: nonBlank(input.snapshot) ?? EM_DASH,
    },
    { id: "lifecycle", label: "Lifecycle", value: titleToken(input.lifecycle) },
  ];
}

/**
 * The two readiness vocabularies, printed once each.
 *
 * The server keeps `blockers` and `missingEvidence` as PARALLEL lists and
 * dedupes each one only within itself (`decisions-os-presentation.ts` wraps
 * both in `new Set`). They name the same facts from opposite ends — a blocker
 * is the polarity-prefixed form of a requirement, which is why
 * `operator-prescription.ts` derives `blockedReason` as
 * `missing_${missingEvidence[0]}`. Concatenating them printed every paired
 * requirement TWICE, and the inspector's Blockers line became a wall of
 * nineteen tokens where nine of them were the other ten restated:
 * `missing_rollback_plan · … · rollback_plan`.
 *
 * Only an EXACT match after stripping the polarity prefix is treated as the
 * same fact. Near-misses are left alone on purpose — `no_empirical_outcome_model`
 * and `empirical_outcome_backtest` look like a pair and are not one, and
 * deciding they were would be an inference about engine semantics rather than
 * a presentation fix. Nothing is dropped that the server did not say twice.
 *
 * The blocker keeps its prefixed spelling because it carries the polarity the
 * operator needs; the bare requirement is the one withheld when both are present.
 */
const READINESS_POLARITY_PREFIX =
  /^(?:missing_|no_|insufficient_|unsupported_)/;

export function dedupeReadinessBlockers(
  blockers: readonly string[] | null | undefined,
  missingEvidence: readonly string[] | null | undefined,
): string[] {
  const clean = (list: readonly string[] | null | undefined) =>
    (list ?? [])
      .map(nonBlank)
      .filter((value): value is string => Boolean(value));

  // Deduped WITHIN the list first, not only across the two.
  //
  // The first version of this only compared `missingEvidence` against
  // `blockers`, on the assumption that each vocabulary stayed in its own
  // list. It does not: the server merges both spellings into `blockers`
  // itself, so the pass never fired. Measured against the live Grandmix
  // inspector — seventeen tokens on screen, which is exactly what the
  // across-lists pass returns when everything already sits in one list;
  // had they truly arrived split, it would have returned eleven.
  const stated = new Set<string>();
  const statedBlockers: string[] = [];
  for (const value of clean(blockers)) {
    const fact = value.replace(READINESS_POLARITY_PREFIX, "");
    const existing = statedBlockers.findIndex(
      (kept) => kept.replace(READINESS_POLARITY_PREFIX, "") === fact,
    );
    if (existing === -1) {
      stated.add(fact);
      statedBlockers.push(value);
      continue;
    }
    // Both spellings of one fact are present. Keep the prefixed one: it
    // carries the polarity the operator needs, and a bare requirement alone
    // reads as "this is required" rather than "this is missing".
    if (
      READINESS_POLARITY_PREFIX.test(value) &&
      !READINESS_POLARITY_PREFIX.test(statedBlockers[existing])
    ) {
      statedBlockers[existing] = value;
    }
  }

  const out = [...statedBlockers];
  const seen = new Set(statedBlockers);
  for (const requirement of clean(missingEvidence)) {
    if (stated.has(requirement.replace(READINESS_POLARITY_PREFIX, "")))
      continue;
    if (seen.has(requirement)) continue;
    seen.add(requirement);
    out.push(requirement);
  }
  return out;
}

const READINESS_TIER_LABELS: Readonly<Record<string, string>> = {
  read_only: "Read only",
  manual_review: "Manual review required",
  backtest_candidate: "Ready for backtesting",
  auto_execute: "Ready for guarded automation",
};

const READINESS_FACT_LABELS: Readonly<Record<string, string>> = {
  no_empirical_outcome_model: "No empirical outcome model is available",
  unsupported_action_class: "This action type has no safe Meta executor",
  not_action_state: "This is not an act-now decision",
  diagnostic_or_watch_state: "This is a diagnostic or watch-only decision",
  low_confidence: "Confidence is below the automation threshold",
  // Pre-D074b alias key: only older persisted payloads carry it.
  missing_campaign_label: "The automatic campaign role is unresolved",
  automatic_campaign_context_authority:
    "Automatic campaign-role authority is required",
  campaign_context_unresolved: "The campaign context is unresolved",
  /*
    ── ROUND 11 ITEM 2 ─────────────────────────────────────────────────────
    "The automatic campaign-role resolver is awaiting independent validation"
    names a COMPONENT and its review process. It reaches a buyer twice: as the
    low-confidence structure row's demotion reason, and inside the inspector's
    blocker line. Neither audience has a resolver; both have a campaign whose
    role the system could not confirm, which is the same fact stated as a fact
    about their account.
  */
  campaign_context_resolver_unvalidated:
    "Campaign role could not be confirmed",
  missing_commercial_anchor:
    "Commercial target or break-even evidence is missing",
  meta_purchase_evidence_missing: "Verified Meta purchase value evidence is required; keep the configured ROAS target.",
  scale_calibration_below_floor: "The Scale calibration sample is below its quality floor",
  commercial_anchor_sample_insufficient: "The Meta purchase sample is too small for account AOV",
  commercial_anchor_provenance_unverified: "Commercial target provenance is not verified",
  missing_controlled_causal_evidence: "Controlled causal evidence is missing",
  missing_valid_treatment_receipt: "A valid treatment receipt is missing",
  missing_valid_random_assignment: "A valid randomized assignment is missing",
  missing_valid_control_estimate: "A valid control estimate is missing",
  insufficient_empirical_sample: "The empirical outcome sample is too small",
  empirical_precision_below_floor:
    "Empirical precision is below the automation threshold",
  missing_executor: "No executor is enabled for this action type",
  missing_live_preflight: "Live Meta preflight evidence is missing",
  missing_rollback_plan: "A rollback plan is missing",
  missing_post_action_monitor: "A post-action monitoring plan is missing",
  missing_holdout_plan: "A holdout or incrementality plan is missing",
  missing_operator_enablement: "Operator execution is not enabled",
  empirical_outcome_backtest: "An empirical outcome backtest is required",
  controlled_causal_outcomes: "Controlled causal outcomes are required",
  valid_treatment_receipt: "A valid treatment receipt is required",
  valid_random_assignment: "A valid randomized assignment is required",
  valid_control_estimate: "A valid control estimate is required",
  empirical_outcome_sample: "An empirical outcome sample is required",
  live_preflight: "Live Meta preflight evidence is required",
  rollback_plan: "A rollback plan is required",
  // Pre-D074b alias key retained for older persisted payloads. The retired
  // label endpoint is not the explicit entity-role declaration contract.
  campaign_label: "Automatic campaign-role authority is required",
  operator_enablement: "Operator enablement is required",
  /*
    The one line a row shows when every remaining blocker is a condition of
    the automation research programme rather than something about these ads.
    The specific codes still travel in the readiness payload and still render
    in the inspector; this is what replaces naming one of them at random.
  */
  automation_evidence_incomplete:
    "Automatic execution is still gathering evidence — you can apply this yourself",
  automatic_campaign_context_review_only:
    "Confidence is limited by campaign context",
  confidence_score_missing: "Confidence score is unavailable",
  thin_data_watching: "More performance data is needed",
  unlabeled_campaign_soft_only: "Campaign context needs review",
  "Source freshness capped confidence.":
    "Confidence is limited by data freshness",
};

function operatorFactLabel(value: string): string {
  const normalized = nonBlank(value);
  if (!normalized) return EM_DASH;
  const known = READINESS_FACT_LABELS[normalized];
  if (known) return known;
  return "Confidence is limited by the available evidence";
}

function operatorReadinessLabel(
  tier: string | null | undefined,
  _reason: string | null | undefined,
): string {
  const normalizedTier = nonBlank(tier);
  if (!normalizedTier) return EM_DASH;
  return READINESS_TIER_LABELS[normalizedTier] ?? "Review required";
}

function servedEvidenceRows(
  evidence: MetaOsStructureNode["evidence"] | null | undefined,
): NonNullable<MetaDecisionCenterExactInspectorViewModel["evidence"]> {
  return (evidence ?? []).flatMap((item, index) => {
    const label = nonBlank(item.label);
    const value = nonBlank(item.value);
    if (!label || !value || label === EM_DASH || value === EM_DASH) return [];
    return [{ id: `structure-evidence-${index}`, label, value }];
  });
}

/**
 * Workspace provenance for structure inspectors: when, and over what.
 *
 * Native Ad inspectors override this with their exact decision snapshot day
 * and admitted economic period. The workspace reporting dates do not describe
 * a native Ad's decision sums after D107 shortens its admitted run.
 */
function inspectorProvenance(workspace: MetaDecisionsWorkspacePayload): {
  asOf: string;
  evidenceWindow: string;
} {
  const asOf =
    nonBlank(workspace.lanes.snapshotCreatedAt) ??
    nonBlank(workspace.os?.generatedAt) ??
    nonBlank(workspace.lanes.snapshotDate) ??
    EM_DASH;
  const start = nonBlank(workspace.lanes.startDate);
  const end = nonBlank(workspace.lanes.endDate);
  return {
    asOf,
    evidenceWindow: start && end ? `${start} to ${end}` : EM_DASH,
  };
}

/**
 * Metrics the server did not serve at this row's grain.
 *
 * A null metric is not a zero — "Optional Meta event metrics remain null when
 * no source payload key was observed. Source absence must not be converted to a
 * measured zero." — so the ones the panel would otherwise print as an em dash
 * are named instead, with the grain the payload said it was serving.
 */
const GRAIN_GAP_METRICS = [
  { key: "cpa", label: "CPA" },
  { key: "ctr", label: "CTR" },
  { key: "frequency", label: "Frequency" },
] as const;

function provenanceGaps(
  metrics:
    | {
        cpa: number | null;
        ctr: number | null;
        frequency: number | null;
        grain: string;
      }
    | null
    | undefined,
): string[] {
  if (!metrics) return [];
  // A payload that did not state its own grain cannot name one in the gap
  // sentence either; the metric is still reported as unserved.
  const grain = nonBlank(metrics.grain)?.replaceAll("_", " ") ?? null;
  return GRAIN_GAP_METRICS.filter(
    (metric) => finite(metrics[metric.key]) === null,
  ).map((metric) =>
    grain
      ? `${metric.label} — not served at the ${grain} grain`
      : `${metric.label} — not served at this row's grain`,
  );
}

function structureInspector(input: {
  recommendation: MetaRecommendation;
  node: MetaOsStructureNode | null;
  fallbackCurrency: string | null;
  callback?: MetaDecisionCenterExactAdapterCallbacks["onStructurePrimary"];
}): MetaDecisionCenterExactInspectorViewModel {
  const { recommendation, node } = input;
  const action = node?.action ?? null;
  const targetRoas = printableTargetRoas(node?.metrics.effectiveTargetRoas);
  const readiness = recommendation.automationReadiness;
  const blockerParts = dedupeReadinessBlockers(
    readiness?.blockers,
    readiness?.missingEvidence,
  );
  /*
   * Readiness is a remediation only when the server placed this decision in
   * Blocked. Act and Monitor can legitimately retain diagnostic readiness
   * facts while their served action remains the thing the buyer may open.
   * Treating every readiness fact as a replacement action hid those served
   * actions and made the inspector disagree with its lane row.
   */
  const blocked = node?.lane === "blocked";
  const readinessIssue = blocked
    ? highestPriorityReadinessIssue(readiness)
    : null;
  const servedActionLabel = buyerFacingStructureAction(action);
  const actionLabel = readinessIssue
    ? BUYER_READINESS_ACTION_COPY[readinessIssue]
    : servedActionLabel;
  return {
    entityName: entityName(recommendation),
    entityMeta: `${structureLevel(recommendation.level).toLowerCase()} · ${
      nonBlank(recommendation.campaignName) ?? EM_DASH
    }`,
    decisionLabel: node?.economicConcern ? "Below configured break-even" : buyerFacingStructureDecisionLabel(
      recommendation.decisionLabel,
    ),
    tone: decisionTone(recommendation.decisionLabel),
    serverVerdict: actionLabel,
    contractDetail: readinessIssue
      ? buyerFacingReadinessResolution(readiness, node)
      : buyerFacingStructureScope(action),
    reasons: [buyerFacingStructureReason(recommendation, node)],
    moneyValue: recommendationMoney(
      recommendation,
      node,
      input.fallbackCurrency,
    ),
    targetComparison:
      targetRoas === null ? EM_DASH : `vs ${targetRoas.toFixed(2)} target`,
    // This entity's own ROAS trail, which the server has been attaching to every
    // recommendation all along. The chart was pinned to null, so the panel drew
    // its dashed target baseline and nothing against it. Deliberately not the
    // account's `pulse.roasHistory`: that is a different entity's line and would
    // read as this one's.
    moneySparkPath: sparkPath(recommendation.evidenceTrail?.roas_history),
    moneyDetail: recommendationMoneySub(recommendation, node),
    confidence: titleToken(node?.confidence ?? recommendation.confidence),
    readiness: operatorReadinessLabel(readiness?.tier, readiness?.reason),
    blockers:
      blockerParts.length > 0
        ? blockerParts.map(operatorFactLabel).join(" · ")
        : EM_DASH,
    blockerTone: blockerParts.length > 0 ? "warning" : "neutral",
    evidence: servedEvidenceRows(node?.evidence),
    actionLabel,
    actionTone: actionTone(action),
    provenance: EM_DASH,
    /*
     * `onStructurePrimary` opens the served decision action. It is not a
     * blocker resolver. A Blocked row therefore stays actionless even when
     * its review action happens to share the remediation's display label; a
     * future resolver must arrive as its own explicitly matched handler.
     */
    ...(node && input.callback && !blocked
      ? { onPrimary: () => input.callback?.(recommendation, node.action) }
      : {}),
  };
}

function creativeInspector(input: {
  decision: MetaOsAdDecision;
  canonicalDecision: MetaCanonicalDecision | null;
  sourceDegraded: boolean;
  fallbackCurrency: string | null;
  callback?: MetaDecisionCenterExactAdapterCallbacks["onCreativeReview"];
}): MetaDecisionCenterExactInspectorViewModel {
  const { decision, canonicalDecision } = input;
  const rowCurrency =
    currencyCode(decision.metrics.currency) ??
    currencyCode(canonicalDecision?.metrics.currency) ??
    input.fallbackCurrency;
  const blockers = buyerFacingCreativeBlockers(decision);
  const actionLabel = buyerFacingCreativeActionLabel(decision);
  const decisionLabel = buyerFacingCreativeDecisionLabel(decision);
  const targetRoas = printableTargetRoas(decision.metrics.effectiveTargetRoas);
  /*
   * THE HELD VERDICT TRAVELS INTO THE EVIDENCE PANEL, FROM THE ROW'S READER.
   *
   * The queue row already draws this (`heldVerdictLabel` in
   * `creativeDecisionRows`) and the panel is one click from that row, so a
   * held Refresh could be read as a green "Keep monitoring" here after being
   * read correctly there — the same defect, one surface further in.
   *
   * `heldCreativeVerdict` is the ONE reader, deliberately reused rather than
   * re-mapped: a second catalog keyed on the same `heldAction` is how the two
   * halves of a surface come to disagree about one fact, and this review round
   * is also about deleting duplicate mapping tables, not adding one.
   */
  const held = heldCreativeVerdict(decision, canonicalDecision);
  const adPerformanceMissing =
    adPerformanceAvailability(decision, canonicalDecision) !== "observed";
  return {
    entityName: nonBlank(decision.adName) ?? EM_DASH,
    entityMeta:
      [decision.campaignName, decision.adsetName]
        .map(nonBlank)
        .filter((value): value is string => Boolean(value))
        .join(" · ") || EM_DASH,
    decisionLabel,
    /*
     * The published label keeps its words and loses its approval colour, for
     * the same reason the row's does: `decisionTone` reads `publishedLabel`,
     * and a held Refresh publishes `keep`, which this catalog paints POSITIVE.
     * The panel's whole frame is tinted by this tone, so a withheld verdict
     * would have arrived wrapped in the colour of good news.
     */
    tone: held ? "warning" : decisionTone(decision.publishedLabel),
    ...(held
      ? {
          heldVerdictLabel: held.label,
          heldVerdictTone: "warning" as const,
          /*
           * The HELD verdict's own resolution, never the generic sentence.
           * `contractDetail` and `reasons` below still describe the PUBLISHED
           * decision; this is the second, separate fact, and it is the one the
           * operator has no other way to learn.
           */
          heldVerdictNextStep: input.sourceDegraded
            ? RETAINED_GENERATION_REVIEW_COPY
            : held.nextStep,
        }
      : {}),
    serverVerdict: actionLabel,
    contractDetail: input.sourceDegraded
      ? RETAINED_GENERATION_REVIEW_COPY
      : buyerFacingCreativeResolution(decision, canonicalDecision) ??
        buyerFacingCreativeScope(decision, canonicalDecision) ??
        EM_DASH,
    reasons: [buyerFacingCreativeReason(decision)],
    moneyValue: moneyAndRoas({
      spend: adPerformanceMissing ? null : decision.metrics.spend,
      roas: adPerformanceMissing ? null : decision.metrics.roas,
      currency: rowCurrency,
    }),
    targetComparison:
      targetRoas === null ? EM_DASH : `vs ${targetRoas.toFixed(2)} target`,
    moneySparkPath: null,
    moneyDetail: input.sourceDegraded
      ? "Review only. No Meta change can be applied here yet."
      : buyerFacingCreativeScope(decision, canonicalDecision) ?? EM_DASH,
    confidence: titleToken(decision.confidence),
    readiness: titleToken(decision.confirmationCeremony),
    blockers: blockers.length > 0 ? blockers.join(" · ") : EM_DASH,
    blockerTone: blockers.length > 0 ? "warning" : "neutral",
    advisories: EM_DASH,
    evidence: metricEvidence({
      spend: adPerformanceMissing ? null : decision.metrics.spend,
      purchases: adPerformanceMissing ? null : decision.metrics.purchases,
      snapshot: decision.snapshotAsOf,
      lifecycle: decision.lifecycleRole,
      currency: rowCurrency,
      decisionWindow: decision.decisionWindow,
    }),
    actionLabel,
    actionTone: actionTone(decision.action),
    provenance: EM_DASH,
    ...(input.callback
      ? {
          onPrimary: () => input.callback?.(decision, canonicalDecision),
        }
      : {}),
  };
}

/**
 * The selection the evidence inspector is actually describing.
 *
 * `undefined` means nobody has clicked yet, and the resting state the reference
 * draws is the first Action Now row -- which is what the inspector has always
 * defaulted to. The queue never knew that, so on first paint no row looked
 * selected and the operator's first click appeared to change nothing. Both
 * sides now read the answer from this one function, which is what keeps the
 * highlighted row and the panel from disagreeing.
 */
function resolveSelection(input: {
  selection: MetaDecisionCenterExactAdapterSelection | undefined;
  actionRecommendations: readonly MetaRecommendation[];
  blockedRecommendations: readonly MetaRecommendation[];
  watchingRecommendations: readonly MetaRecommendation[];
  defaultSelectionLane?: "action" | "needsres" | "watching";
}): MetaDecisionCenterExactAdapterSelection {
  if (input.selection !== undefined) return input.selection;
  const first =
    input.defaultSelectionLane === "needsres"
      ? input.blockedRecommendations[0]
      : input.defaultSelectionLane === "watching"
        ? input.watchingRecommendations[0]
        : input.actionRecommendations[0];
  return first ? { kind: "structure", recommendationId: first.id } : null;
}

function inspector(input: {
  selection: MetaDecisionCenterExactAdapterSelection;
  /**
   * Every structure row the inspector may be pointed at.
   *
   * Selection used to resolve against Action Now alone, so a Watching row's
   * "Review" produced a selection the inspector could not find and returned
   * null. The default still comes from Action Now — the reference's resting
   * state, resolved in `resolveSelection` — but an explicit one resolves across
   * the lanes.
   */
  selectableRecommendations: readonly MetaRecommendation[];
  creativeDecisions: readonly MetaOsAdDecision[];
  nodes: ReadonlyMap<string, MetaOsStructureNode>;
  canonical: ReadonlyMap<string, MetaCanonicalDecision>;
  sourceDegraded: boolean;
  fallbackCurrency: string | null;
  provenance: { asOf: string; evidenceWindow: string };
  callbacks: MetaDecisionCenterExactAdapterCallbacks;
}): MetaDecisionCenterExactInspectorViewModel | null {
  const selection = input.selection;
  if (!selection) return null;

  if (selection.kind === "structure") {
    const recommendation = input.selectableRecommendations.find(
      (item) => item.id === selection.recommendationId,
    );
    if (!recommendation) return null;
    const node = input.nodes.get(recommendation.id) ?? null;
    return {
      ...structureInspector({
        recommendation,
        node,
        fallbackCurrency: input.fallbackCurrency,
        callback: input.callbacks.onStructurePrimary,
      }),
      ...input.provenance,
      provenanceGaps: provenanceGaps(node?.metrics),
      /*
       * A structure row cannot mint a brief, and says so in the brief
       * contract's own words.
       *
       * `createMetaCreativeBrief` is keyed to a creative decision snapshot —
       * `source_creative_id` and `source_snapshot_id` are NOT NULL — and a
       * campaign or ad set has neither. Offering a link that would be refused
       * after the navigation is worse than refusing here.
       */
      brief: input.callbacks.briefHref
        ? {
            refusalReason:
              "A brief is created from a creative decision. This row is a " +
              `${structureLevel(recommendation.level).toLowerCase()}, so it carries no creative snapshot to derive one from.`,
          }
        : null,
    };
  }

  const decision = input.creativeDecisions.find(
    (item) =>
      item.decisionId === selection.decisionId &&
      (!selection.sourceSnapshotId ||
        item.sourceSnapshotId === selection.sourceSnapshotId),
  );
  if (!decision) return null;
  const canonicalDecision =
    input.canonical.get(
      canonicalKey(decision.decisionId, decision.sourceSnapshotId),
    ) ?? null;
  /*
   * The brief lineage, when the row carries one.
   *
   * `canCreateBrief` is the brief contract's own gate — the same function the
   * Briefs surface runs before it will POST — so the control here refuses for
   * exactly the reasons the route would, in exactly its words. Nothing else in
   * the product mints a link carrying this lineage, so until now the brief
   * flow was reachable only by hand-writing a URL.
   */
  const briefLineage = {
    creativeId: decision.creativeId,
    accountId: decision.providerAccountId,
    snapshotId: decision.sourceSnapshotId,
    trigger: nonBlank(decision.publishedLabel) ?? nonBlank(decision.rawLabel),
  };
  const briefGate = canCreateBrief(briefLineage);
  const briefHref = briefGate.ok
    ? (input.callbacks.briefHref?.({
        creativeId: decision.creativeId!.trim(),
        snapshotId: decision.sourceSnapshotId.trim(),
        trigger: briefLineage.trigger!.trim(),
      }) ?? null)
    : null;
  return {
    ...creativeInspector({
      decision,
      canonicalDecision,
      sourceDegraded: input.sourceDegraded,
      fallbackCurrency: input.fallbackCurrency,
      callback: input.callbacks.onCreativeReview,
    }),
    // Structure recommendations use the workspace reporting range. A native
    // Ad's spend/purchases/ROAS use its own D107 admitted economic run, which
    // may be shorter. Never present the page filter as that decision window.
    asOf: nonBlank(decision.snapshotAsOf) ?? EM_DASH,
    evidenceWindow: decision.decisionWindow
      ? `${decision.decisionWindow.startDate} to ${decision.decisionWindow.endDate}`
      : EM_DASH,
    provenanceGaps: provenanceGaps(decision.metrics),
    brief: !input.callbacks.briefHref
      ? null
      : briefHref
        ? { href: briefHref, label: "Create a brief from this decision" }
        : {
            refusalReason: briefGate.ok
              ? "This route family has no brief workspace to open."
              : briefGate.reason,
          },
  };
}

/**
 * Why ad-level decisions are withheld, in the server's own words.
 *
 * When the native ad source is not the authority, the payload already carries
 * both the machine reason and a written limitation; this joins them rather than
 * composing a new sentence, so the screen cannot claim a cause the server did
 * not give.
 *
 * Returns null when the source IS the authority: an account whose native source
 * is healthy has no refusal to report here, and the source panel still states
 * the authority, the health and every capability gap.
 *
 * NOTE ON PLACEMENT: this used to render only when the creative queue was
 * empty, which is why Grandmix could serve sixty rows and say nothing about a
 * degraded source. It is now rendered inside the source panel, which is not
 * gated on the row count. @see MetaDecisionCenterExactSourceProvenanceViewModel
 */
/**
 * The one source-health sentence for the Creatives scope.
 *
 * TWO different conditions produce it and they used to be one, which lost the
 * second entirely:
 *
 *   1. The ads source is NOT the native authority. A legacy fallback is a
 *      source-health fact and the server states it as a limitation.
 *   2. The ads source IS the native authority, and it decided nothing for
 *      ACTIVE inventory the account is still running. Until now this returned
 *      early on `adsSource === "native_ad_decision"`, so the sentence was never
 *      produced for the case it describes best — and the surface instead filled
 *      the decision lanes with one placeholder row per un-decided Ad. Those
 *      placeholders no longer reach a lane (`decisions-os-presentation.ts`
 *      serves them as `ads.pendingInventoryCount` plus the
 *      `active_ad_inventory_pending_native_decision` limitation), so this
 *      sentence is now the only place that fact is said, and it has to be said.
 *
 * The server's own message is used verbatim when it sent one. The fallback is
 * only for a payload that named no limitation at all.
 *
 * WHAT IT MUST NOT CARRY: the raw `source.fallbackReason`. This used to append
 * "Source: native_account_manifest_incomplete." to the sentence — a producer
 * code, in the one line an operator reads to find out why their ads are not
 * being decided. The reason still reaches the surface, under its own label, in
 * the diagnostics panel that exists for it (`sourceProvenance`, fact
 * `fallback-reason`). It does not belong in the sentence.
 */
function creativeDecisionSourceUnavailable(
  workspace: MetaDecisionsWorkspacePayload,
): boolean {
  const model = workspace.decisionReadModel;
  return (
    model?.status === "unavailable" ||
    model?.source?.status === "unavailable" ||
    Boolean(nonBlank(model?.source?.fallbackReason))
  );
}

/**
 * The retained-generation sentence: whose decisions these are, and which run
 * failed. Both dates are served (`source.degraded`); nothing is inferred.
 */
function retainedGenerationNotice(
  workspace: MetaDecisionsWorkspacePayload,
): string | null {
  const degraded = workspace.decisionReadModel?.source?.degraded;
  if (!degraded) return null;
  if (isMetaDecisionPublicationRefusal(degraded.reason)) {
    const statement = degraded.reason === "native_publication_changed"
      ? "The selected Meta data changed after these decisions were computed."
      : "The selected Meta data used by these decisions could not be verified.";
    return `${statement} Decisions from ${degraded.servedGeneration.asOfDate} are available for review only.`;
  }
  if (degraded.reason === "native_engine_update_reconfirmation_pending") return `Engine update: showing the ${degraded.servedGeneration.asOfDate} prior-engine decisions for review. Hard actions and manual advice require fresh confirmation under the new engine; a same-day retry does not count as another observation.`;
  if (degraded.reason === "native_latest_account_manifest_incomplete_serving_last_successful_generation") return `Showing ${workspace.decisionReadModel?.source.engineVersion && workspace.decisionReadModel.source.engineVersion !== NATIVE_AD_ENGINE_VERSION ? "prior-engine " : ""}decisions from the ${degraded.servedGeneration.asOfDate} run for review. The latest run (${degraded.latestTerminalRun.asOfDate}) did not verify a complete generation for this account. Hard actions and manual advice remain unavailable until a current complete generation is verified.`;
  const served = nonBlank(degraded.servedGeneration?.asOfDate);
  const failed = nonBlank(degraded.latestTerminalRun?.asOfDate);
  if (!served) return null;
  return `Showing decisions from the ${served} run because the latest decision run${
    failed ? ` (${failed})` : ""
  } did not complete. They are review-only until a current run succeeds.`;
}

function creativesNotice(
  workspace: MetaDecisionsWorkspacePayload,
): string | null {
  const limitations = workspace.os?.limitations ?? [];
  const pendingInventory = limitations.find(
    (limitation) =>
      limitation.code === "active_ad_inventory_pending_native_decision",
  );
  // An incomplete active-Ad read: how much inventory waits is unknown, and
  // the sentence says so instead of letting the count read as zero.
  const inventoryUnverified = limitations.find(
    (limitation) => limitation.code === "active_ad_inventory_unverified",
  );
  const pendingCount = finite(workspace.os?.ads?.pendingInventoryCount);
  const inventorySentence = pendingInventory
    ? buyerLimitationCopy(pendingInventory.code, pendingCount)
    : inventoryUnverified
      ? buyerLimitationCopy(inventoryUnverified.code)
      : null;
  const servedRowCount = workspace.os?.ads?.items?.length ?? 0;
  if (creativeDecisionSourceUnavailable(workspace) && servedRowCount === 0) {
    const affected =
      pendingInventory && pendingCount !== null && pendingCount > 0
        ? ` ${formatNumber(pendingCount)} active ads have no current decision on this screen.`
        : "";
    return `Current creative decisions could not be verified, so this queue is temporarily unavailable.${affected}`;
  }
  // A failed latest run with a retained generation still serves rows. Say
  // whose rows they are before anything else; the rows alone looked current.
  const retained = servedRowCount > 0 ? retainedGenerationNotice(workspace) : null;
  if (retained) {
    return inventorySentence ? `${retained} ${inventorySentence}` : retained;
  }
  const source = workspace.os?.source;
  if (!source) return null;
  /*
    ── ROUND 8 ITEM 7: THE SERVER'S STATE, IN THE BUYER'S WORDS ──────────────

    This returned `limitation.message` VERBATIM, and those messages are written
    in the engine's vocabulary: "Legacy creative-grain decisions remain visible
    for continuity but cannot authorize Ad writes", "60 ACTIVE Ads have no
    exact Ad-grain decision yet". Both are accurate; neither is actionable. A
    buyer cannot do anything with the distinction between an Ad-grain and a
    creative-grain decision, and "authorize Ad writes" describes a permission
    model rather than an outcome.

    The CODE is what the server actually asserts, so the code is what is
    mapped. The message is not consulted at all — treating it as a fallback
    would put the engine's sentence back on screen for exactly the codes nobody
    had mapped yet, which is when a buyer is least able to interpret it.

    The pending count is threaded through because it is the one quantitative
    fact here: how much of their account is waiting.
  */
  if (source.adsSource === "native_ad_decision") {
    // A native-authoritative account states only the inventory gap, and only
    // when there is one.
    return inventorySentence;
  }
  const legacy = limitations.find(
    (limitation) => limitation.code === "legacy_creative_review_only",
  );
  const message = legacy
    ? buyerLimitationCopy(legacy.code, pendingCount)
    : inventorySentence ??
      "Ad-level decisions are not available for this account yet.";
  // Both sentences, when both are true: older reference-only guidance and ads
  // still being evaluated are different facts and one does not imply the other.
  return legacy && inventorySentence ? `${message} ${inventorySentence}` : message;
}

/** The eight named capability states, in the order the contract declares them. */
/*
  The eight slots, LABELLED FOR A BUYER.

  These carried the contract's own field names in title case — "Provider
  account scope", "Classification overlay", "Promotion basis producer",
  "Response attribution". Each named the mechanism; none said what the buyer
  loses when the slot is unavailable, which is the only reason the row is on
  screen. `buyerCapabilityLabel` owns the mapping so the copy lives in one
  place and the key order here stays the contract's.
*/
const DECISION_CAPABILITY_SLOTS = [
  { key: "providerAccountScope", label: buyerCapabilityLabel("providerAccountScope") },
  { key: "stableDecisionIdentity", label: buyerCapabilityLabel("stableDecisionIdentity") },
  { key: "stableEpisodeIdentity", label: buyerCapabilityLabel("stableEpisodeIdentity") },
  { key: "classificationOverlay", label: buyerCapabilityLabel("classificationOverlay") },
  { key: "riskTierProducer", label: buyerCapabilityLabel("riskTierProducer") },
  { key: "promotionBasisProducer", label: buyerCapabilityLabel("promotionBasisProducer") },
  { key: "responseAttribution", label: buyerCapabilityLabel("responseAttribution") },
  { key: "providerWriteLinkage", label: buyerCapabilityLabel("providerWriteLinkage") },
] as const satisfies ReadonlyArray<{
  key: keyof MetaDecisionsWorkspaceReadModel["capabilities"];
  label: string;
}>;

/** A served count, or an em dash when the field was not served. Zero stays 0. */
function servedCount(value: number | null | undefined): string {
  const count = finite(value);
  return count === null ? EM_DASH : formatNumber(count);
}

function fact(
  id: string,
  label: string,
  value: string | null | undefined,
  tone?: MetaDecisionCenterExactTone,
): MetaDecisionCenterExactSourceFactViewModel {
  return {
    id,
    label,
    value: nonBlank(value) ?? EM_DASH,
    ...(tone ? { tone } : {}),
  };
}

function decisionPipelineTone(
  workspace: MetaDecisionsWorkspacePayload,
): MetaDecisionCenterExactTone {
  const health = workspace.system?.pipelineHealth;
  if (
    !health ||
    health.overall === "unavailable" ||
    health.overall === "blocked"
  ) {
    return "negative";
  }
  return health.overall === "healthy" && health.executionReady
    ? "positive"
    : "warning";
}

/**
 * The operational clocks are deliberately printed separately. A current
 * decision snapshot cannot stand in for current sync admission or finalized
 * warehouse truth, and a healthy worker heartbeat cannot stand in for either.
 */
function decisionPipelineFacts(
  workspace: MetaDecisionsWorkspacePayload,
): MetaDecisionCenterExactSourceFactViewModel[] {
  const health = workspace.system?.pipelineHealth;
  const tone = decisionPipelineTone(workspace);
  if (!health) {
    return [
      fact(
        "pipeline-health",
        "Decision pipeline",
        "unavailable (legacy payload)",
        tone,
      ),
      fact("pipeline-execution-ready", "Pipeline execution ready", "no", tone),
    ];
  }
  const offender = health.admission.offender;
  const age = (value: number | null, unit: string) =>
    value === null ? null : `${value.toFixed(1)} ${unit}`;
  const bytes = (value: number) =>
    `${Math.trunc(value).toLocaleString("en-US")} bytes`;
  return [
    fact("pipeline-contract", "Pipeline contract", health.contractVersion),
    fact("pipeline-evaluated", "Pipeline evaluated at", health.evaluatedAt),
    fact("pipeline-health", "Decision pipeline", health.overall, tone),
    fact(
      "pipeline-execution-ready",
      "Pipeline execution ready",
      health.executionReady ? "yes" : "no",
      tone,
    ),
    fact(
      "pipeline-blockers",
      "Pipeline blockers",
      health.blockers.length > 0 ? health.blockers.join(", ") : "none",
      tone,
    ),
    fact("pipeline-sync-status", "Sync activity", health.syncActivity.status),
    fact(
      "pipeline-sync-latest",
      "Latest successful sync",
      health.syncActivity.latestAt,
    ),
    fact(
      "pipeline-sync-age",
      "Successful sync age",
      age(health.syncActivity.ageMinutes, "minutes"),
    ),
    fact(
      "pipeline-sync-limit",
      "Maximum sync age",
      `${health.syncActivity.maxAgeMinutes} minutes`,
    ),
    fact(
      "pipeline-sync-job-status",
      "Latest sync job status",
      health.syncActivity.latestJobStatus,
    ),
    fact(
      "pipeline-sync-run-status",
      "Latest sync run status",
      health.syncActivity.latestRunStatus,
    ),
    fact(
      "pipeline-sync-reason",
      "Sync status reason",
      health.syncActivity.reason,
    ),
    fact(
      "pipeline-warehouse-status",
      "Warehouse cutoff",
      health.warehouse.status,
    ),
    fact(
      "pipeline-warehouse-latest",
      "Latest finalized Ad day",
      health.warehouse.latestFinalizedDate,
    ),
    fact(
      "pipeline-warehouse-expected",
      "Expected finalized Ad day",
      health.warehouse.expectedFinalizedDate,
    ),
    fact(
      "pipeline-warehouse-lag",
      "Warehouse lag",
      health.warehouse.lagDays === null
        ? null
        : `${health.warehouse.lagDays} days`,
    ),
    fact(
      "pipeline-account-timezone",
      "Provider account timezone",
      health.warehouse.accountTimeZone,
    ),
    fact(
      "pipeline-warehouse-reason",
      "Warehouse status reason",
      health.warehouse.reason,
    ),
    fact(
      "pipeline-admission-status",
      "Sync admission",
      health.admission.status,
    ),
    fact(
      "pipeline-admission-allowed",
      "Sync admission allowed",
      health.admission.allowed ? "yes" : "no",
    ),
    fact(
      "pipeline-admission-reason",
      "Admission reason",
      health.admission.reason,
    ),
    fact(
      "pipeline-admission-evaluated",
      "Admission evaluated at",
      health.admission.evaluatedAt,
    ),
    fact("pipeline-admission-table", "Admission offender", offender?.table),
    fact(
      "pipeline-admission-bytes",
      "Offender physical size",
      offender ? bytes(offender.bytes) : null,
    ),
    fact(
      "pipeline-admission-budget",
      "Offender budget",
      offender ? bytes(offender.budget) : null,
    ),
    fact(
      "pipeline-admission-over",
      "Over budget by",
      offender ? bytes(offender.overByBytes) : null,
    ),
    fact(
      "pipeline-generation-status",
      "Decision generation",
      health.decisionGeneration.status,
    ),
    fact(
      "pipeline-generation-computed",
      "Decision computed at",
      health.decisionGeneration.computedAt,
    ),
    fact(
      "pipeline-generation-age",
      "Decision generation age",
      age(health.decisionGeneration.ageHours, "hours"),
    ),
    fact(
      "pipeline-generation-limit",
      "Maximum decision age",
      `${health.decisionGeneration.maxAgeHours} hours`,
    ),
    fact(
      "pipeline-generation-engine",
      "Decision engine",
      health.decisionGeneration.engineVersion,
    ),
    fact(
      "pipeline-generation-reason",
      "Decision generation reason",
      health.decisionGeneration.reason,
    ),
    fact(
      "pipeline-manifest-status",
      "Generation manifest",
      health.manifest.status,
    ),
    fact(
      "pipeline-manifest-authority",
      "Manifest authority",
      health.manifest.authority,
    ),
    fact("pipeline-manifest-job", "Manifest job run", health.manifest.jobRunId),
    fact(
      "pipeline-manifest-hash",
      "Manifest hash",
      health.manifest.manifestHash,
    ),
    fact(
      "pipeline-manifest-expected",
      "Manifest expected Ads",
      health.manifest.expectedAdCount === null
        ? null
        : formatNumber(health.manifest.expectedAdCount),
    ),
    fact(
      "pipeline-manifest-reason",
      "Manifest status reason",
      health.manifest.reason,
    ),
  ];
}

/**
 * The eight named capability states, and how many are not available.
 *
 * SHARED BY BOTH SCOPES ON PURPOSE. The capability envelope is a property of
 * the decision read model, not of a grain. `providerWriteLinkage` and
 * `responseAttribution` govern what a campaign or ad-set row's action may
 * claim exactly as they govern an ad's, so the structure scope states the same
 * eight states with the same server reasons rather than a second, softer
 * version of them.
 */
function capabilityEnvelope(
  capabilities: MetaDecisionsWorkspaceReadModel["capabilities"] | undefined,
): {
  gaps: MetaDecisionCenterExactCapabilityGapViewModel[];
  summary: string;
} {
  if (!capabilities) {
    // An unserved envelope is not "no gaps". It is "we could not read it".
    return { gaps: [], summary: `capabilities ${EM_DASH}` };
  }
  const gaps = DECISION_CAPABILITY_SLOTS.flatMap((slot) => {
    const state = capabilities[slot.key];
    // A capability the server did not serve at all is a gap too, and an
    // unserved state must not read as "available".
    if (state?.status === "available") return [];
    return [
      {
        id: slot.key,
        label: slot.label,
        status: titleToken(state?.status),
        reason: nonBlank(state?.reason) ?? EM_DASH,
        tone:
          state?.status === "proposed"
            ? ("warning" as const)
            : ("negative" as const),
      },
    ];
  });
  return {
    gaps,
    summary: `${formatNumber(gaps.length)} of ${formatNumber(
      DECISION_CAPABILITY_SLOTS.length,
    )} not available`,
  };
}

/**
 * The two capability states that decide what any row's action may claim.
 *
 * Named here because the structure scope has no `health` token of its own to
 * colour its headline with: an account can serve a perfectly available
 * recommendation source while the envelope that would let a write be linked
 * back and attributed is unavailable. Colouring that green because the SOURCE
 * is fine is the failure this list exists to prevent.
 */
const WRITE_BEARING_CAPABILITY_KEYS = [
  "providerWriteLinkage",
  "responseAttribution",
] as const satisfies ReadonlyArray<
  keyof MetaDecisionsWorkspaceReadModel["capabilities"]
>;

/**
 * The limitation codes the OS presentation emits about the AD grain only.
 *
 * @see lib/meta/decisions-os-presentation.ts — every code it emits today is on
 * this list, all three of them consequences of the ad decision source falling
 * back to creative grain or of ACTIVE ad inventory awaiting a native decision.
 * None of them constrains a campaign or ad-set row, so repeating them under a
 * structure heading would attach an ads refusal to rows it does not govern.
 *
 * The default for an UNKNOWN code is to show it. Withholding a served
 * limitation from the operator is the worse failure of the two, so only codes
 * named here are held back, and the structure panel still reports how many it
 * held back and where they are stated instead.
 */
const AD_GRAIN_LIMITATION_CODES: ReadonlySet<string> = new Set([
  "legacy_creative_review_only",
  "ad_metrics_are_creative_context",
  "active_ad_inventory_pending_native_decision",
]);

/** Snapshot identity of the read model, which both scopes were computed from. */
function snapshotFacts(
  readSource: MetaDecisionsWorkspaceReadModel["source"] | undefined,
): MetaDecisionCenterExactSourceFactViewModel[] {
  return [
    fact("snapshot-as-of", "Snapshot as of", readSource?.snapshotAsOf),
    fact("computed-at", "Computed at", readSource?.computedAt),
    fact("engine-version", "Engine", readSource?.engineVersion),
  ];
}

/**
 * The READ MODEL's own status, and the reason it gave for it.
 *
 * WHY THIS EXISTS — a label that named a different field. The structure panel
 * printed `source.status` (decisions-workspace-contract.ts:413) under the label
 * "Read model status", directly above the `unavailable` code and message. Those
 * two rows are the explanation of `MetaDecisionsWorkspaceReadModel.status`
 * (decisions-workspace-contract.ts:401, `unavailable: {code, message} | null`
 * beside it), which reached no surface at all — so the panel attached one
 * field's reason to another field's value and called the pair one fact. On a
 * source panel, whose entire job is to say what the source said, a label naming
 * the wrong field is the worst available defect.
 *
 * THEY ARE TWO FACTS, NOT ONE SPELT TWICE. The contract models them
 * independently: the read model can SUCCEED while the snapshot source behind it
 * could not be read and it fell back. Today both producers happen to set them
 * together — `buildUnavailableMetaDecisionsWorkspaceReadModel` writes
 * "unavailable" to both (decisions-workspace-read-model.ts:719, :729) and the
 * available builder writes "available" to both (:1785, :1795) — but that
 * agreement is a property of today's two writers, not of the contract, and it
 * is exactly the agreement an operator needs to be able to SEE break. This is
 * the opposite case to `sourcePreCapCount`, where one field is literally
 * assigned from the other and printing it twice would invent a difference.
 *
 * ABSENT VS ZERO, in its status form: a payload that served no status at all is
 * an em dash — "we could not tell" — and never the word "available".
 *
 * `unavailable: null` is NOT printed. It is a served statement that there is no
 * unavailability, already carried by the status above; rendering it as an em
 * dash would say "we could not tell whether it failed", which is the opposite
 * fact.
 */
function readModelStatusFacts(
  readModel: MetaDecisionsWorkspaceReadModel | undefined,
): MetaDecisionCenterExactSourceFactViewModel[] {
  const status = nonBlank(readModel?.status);
  const unavailable = readModel?.unavailable;
  return [
    fact(
      "read-model-status",
      "Read model status",
      status,
      status !== null && status !== "available" ? "negative" : undefined,
    ),
    ...(unavailable
      ? [
          fact(
            "unavailable-code",
            "Unavailable",
            nonBlank(unavailable.code),
            "negative",
          ),
          fact(
            "unavailable-message",
            "Unavailable detail",
            nonBlank(unavailable.message),
            "negative",
          ),
        ]
      : []),
  ];
}

/**
 * The SECOND withholding, which is not the first one.
 *
 * TWO CUTS, COUNTED SEPARATELY. `queue.omittedFromQueue` counts decisions that
 * never entered a section at all. Each section then applies its own top-N cap,
 * and `sections[key].suppressionReceipt` is the receipt for THAT cut
 * (decisions-workspace-read-model.ts:1594) — a different population, taken
 * after the first, over rows the first one kept. They are printed as two rows
 * and never summed: adding them would double nothing but would claim a single
 * withholding where the server recorded two.
 *
 * WHY IT BELONGS ON THIS SCREEN, WHICH DOES NOT DRAW THE SECTION QUEUE. The
 * Creatives lane draws `os.ads.items`, not `sections[key].items`, so a section
 * cap removes no ROW from this screen. What it removes is an ENVELOPE:
 * `defaultCanonicalDecisions` builds its canonical lookup table by unioning
 * `adCandidates.items` with the sections' items, so a decision the cap held
 * back and the candidate selection did not recover has NO canonical envelope
 * for its row to open evidence with — which is what makes that row's
 * canonical-only fields read "unavailable" instead of answering. This count is
 * the served number that explains those dashes, so it is stated beside the
 * other withholdings rather than filed away as an audit key.
 *
 * IT CLAIMS NOTHING ABOUT THE LIST. The label says "Section cap", not "hidden
 * rows": an operator reading it must not conclude that decisions are missing
 * from the queue above, because they are not.
 *
 * ABSENT VS ZERO. No `sections` object, or sections that carried no finite
 * count, is an em dash — "we could not tell". Sections that capped nothing
 * print 0, because "nothing was held back" is a fact.
 */
function sectionCapFacts(
  queue: MetaDecisionsWorkspaceReadModel["queue"] | undefined,
): MetaDecisionCenterExactSourceFactViewModel[] {
  const receipts = Object.values(queue?.sections ?? {})
    .map((section) => section?.suppressionReceipt)
    .filter((receipt): receipt is NonNullable<typeof receipt> =>
      Boolean(receipt),
    );

  const counts = receipts
    .map((receipt) => finite(receipt.suppressedCount))
    .filter((count): count is number => count !== null);
  const total =
    counts.length === 0 ? null : counts.reduce((sum, n) => sum + n, 0);

  // The reason codes are the server's own (`section_top_n_ranked`,
  // `section_top_n_unrankable`), aggregated across sections because the panel
  // states the account, not one section. A code the server did not name is
  // dropped rather than printed under an invented one.
  const byCode = new Map<string, number>();
  for (const receipt of receipts) {
    for (const reason of receipt.reasons ?? []) {
      const code = nonBlank(reason.code);
      const count = finite(reason.count);
      if (code === null || count === null) continue;
      byCode.set(code, (byCode.get(code) ?? 0) + count);
    }
  }

  return [
    fact(
      "section-cap-held-back",
      "Section cap · envelopes held back",
      total === null ? null : formatNumber(total),
    ),
    ...[...byCode.entries()].map(([code, count]) =>
      fact(`section-cap-${code}`, `Section cap · ${code}`, formatNumber(count)),
    ),
  ];
}

/**
 * What the decision source is, what it covered, and what it could not do.
 *
 * WHY THIS EXISTS. Source degradation used to reach the desktop through one
 * path only — `creativesNotice`, rendered when the creative queue was EMPTY. On
 * a real account the queue is not empty, so the degradation was never said:
 * Grandmix (biz 5dbc7147…, act_805150454596350, snapshot 2026-08-19) renders 60
 * rows against a served `sourcePreCapCount` of 80, with `responseAttribution`
 * and `providerWriteLinkage` both `unavailable` and two producers still
 * `proposed`, and the screen reported none of it. A capped list that does not
 * say it is capped reads as the whole account.
 *
 * WHAT IT IS ALLOWED TO DO. Copy. Every value below is a served token, a served
 * string or a served count; the only text this function authors is the field
 * LABEL. It reads no decision, ranks nothing, and produces no callback — the
 * panel has no controls at all, so it cannot become a write path.
 *
 * ABSENT VS ZERO. A field the payload did not serve renders as an em dash. A
 * count the server measured as zero renders as 0, including
 * `omittedFromQueue.count`, because "nothing was withheld" is a fact and
 * "we could not tell" is a different one.
 */
/**
 * The canonical commercial-anchor explanation, rendered verbatim.
 *
 * Every value is copied from `system.commercialAnchor`, which the server
 * projected from `AccountDecisionProfile.hardActionEligibility` — the same
 * object the engine decided with. The client derives NOTHING: not eligibility,
 * not a threshold, not a spend unit, not a campaign role. An absent or
 * unavailable panel says so rather than implying an anchor exists.
 */
const ANCHOR_ACTION_FACT_IDS = {
  scale: "anchor-action-scale",
  cut: "anchor-action-cut",
  refresh: "anchor-action-refresh",
} as const;
const ANCHOR_ACTION_COPY_IDS = {
  scale: "anchor-action-scale-copy",
  cut: "anchor-action-cut-copy",
  refresh: "anchor-action-refresh-copy",
} as const;

function commercialAnchorFacts(
  workspace: MetaDecisionsWorkspacePayload,
): MetaDecisionCenterExactSourceFactViewModel[] {
  const panel = workspace.system.commercialAnchor;
  if (!panel) return [];
  const currency = panel.currency;

  /*
    ── ROUND 11 ITEM 2 ───────────────────────────────────────────────────────
    These three LABELS read "Withheld · profile hard-action evidence" and its
    siblings. "Withheld" is the authority model's word and "hard action" is the
    engine's class name; together they describe the system's posture toward a
    row rather than the buyer's account. The served COUNTS and their fact ids
    are untouched — only the words above them change.
  */
  const withheldFacts = [
    fact(
      "anchor-withheld-profile-evidence",
      "Not actioned · account evidence incomplete",
      formatNumber(panel.withheld.profileHardActionEvidence),
      panel.withheld.profileHardActionEvidence > 0 ? "warning" : undefined,
    ),
    fact(
      "anchor-withheld-campaign-context",
      "Not actioned · campaign role unconfirmed",
      formatNumber(panel.withheld.campaignContext),
    ),
    fact(
      "anchor-withheld-recovery",
      "Not actioned · recovery could not be verified",
      formatNumber(panel.withheld.recentRecoveryUnverifiable),
    ),
  ];

  // A supplied reason is always shown, independently of `status`: the server
  // never sends one on a healthy panel, and hiding it behind the status would
  // let a real explanation of an outage go unrendered.
  const unavailableReasonFact = panel.unavailableReason
    ? [
        fact(
          "anchor-unavailable-reason",
          "Unavailable because",
          panel.unavailableReason,
          "warning",
        ),
      ]
    : [];

  if (panel.status !== "resolved" || !panel.explanation) {
    // Honest unknown. Never a spend unit, never an eligibility claim.
    return [
      fact("anchor-status", "Commercial anchor", "unavailable", "warning"),
      ...unavailableReasonFact,
      ...withheldFacts,
    ];
  }

  const explanation = panel.explanation;
  const lineage = explanation.lineage;
  const facts: MetaDecisionCenterExactSourceFactViewModel[] = [
    fact(
      "anchor-status",
      "Commercial anchor",
      explanation.status,
      explanation.thresholdEligible ? undefined : "warning",
    ),
    ...unavailableReasonFact,
    fact("anchor-currency", "Currency", currency ?? "account currency"),
    fact(
      "anchor-spend-unit",
      "Hard-action spend unit",
      explanation.spendUnit === null
        ? null
        : formatMoney(explanation.spendUnit, currency),
    ),
    fact("anchor-source", "Spend unit source", explanation.spendUnitSource),
    fact(
      "anchor-confidence",
      "Spend unit confidence",
      explanation.spendUnitConfidence,
      explanation.spendUnitConfidence === "high" ||
        explanation.spendUnitConfidence === "medium"
        ? undefined
        : "warning",
    ),
    fact(
      "anchor-freshness",
      "Target provenance",
      `${explanation.targetPackFreshness ?? "unknown"}${
        explanation.targetPackUpdatedAt
          ? ` · ${explanation.targetPackUpdatedAt}`
          : ""
      }`,
      (explanation.targetPackFreshness ?? "unknown") === "unknown"
        ? "warning"
        : undefined,
    ),
    fact(
      "anchor-target-cpa",
      "Target CPA",
      lineage.targetCpa === null
        ? null
        : formatMoney(lineage.targetCpa, currency),
    ),
    fact(
      "anchor-aov",
      "AOV assumption",
      lineage.operatorAovAssumption === null
        ? null
        : formatMoney(lineage.operatorAovAssumption, currency),
    ),
    fact(
      "anchor-target-roas",
      "Target ROAS",
      lineage.targetRoas === null ? null : formatNumber(lineage.targetRoas),
    ),
    fact(
      "anchor-break-even-roas",
      "Break-even ROAS",
      lineage.breakEvenRoas === null
        ? null
        : formatNumber(lineage.breakEvenRoas),
    ),
    fact(
      "anchor-meta-aov",
      "Sampled Meta AOV",
      lineage.metaAttributedAovMean90d === null
        ? null
        : `${formatMoney(lineage.metaAttributedAovMean90d, currency)} · ${formatNumber(
            lineage.metaAttributedAovPurchaseCount90d,
          )} purchases (90d) · ${explanation.metaAovQuality}`,
    ),
    fact(
      "anchor-account-cpa-p50",
      "Account CPA p50 (history, not a target)",
      lineage.accountCpaP50 === null || lineage.accountCpaP50 === undefined
        ? null
        : `${formatMoney(lineage.accountCpaP50, currency)} · ${formatNumber(
            lineage.accountCpaSampleCount ?? 0,
          )} sample`,
    ),
    fact(
      "anchor-attribution-adjustment",
      "Attribution AOV adjustment",
      lineage.attributionAovAdjustmentMultiplier === null
        ? null
        : formatNumber(lineage.attributionAovAdjustmentMultiplier),
    ),
    ...withheldFacts,
  ];

  // Scale, Cut and Refresh each get their own row: the engine's effective
  // decision, its stable code, and the server's own sentence.
  for (const row of panel.actions) {
    const name = `${row.action[0].toUpperCase()}${row.action.slice(1)}`;
    facts.push(
      fact(
        ANCHOR_ACTION_FACT_IDS[row.action],
        name,
        `${row.eligible ? "eligible" : "withheld"}${
          row.blockerCode ? ` · ${row.blockerCode}` : ""
        }`,
        row.eligible ? undefined : "warning",
      ),
    );
    if (row.operatorCopy) {
      facts.push(
        fact(
          ANCHOR_ACTION_COPY_IDS[row.action],
          `${name} · next step`,
          row.operatorCopy,
          "warning",
        ),
      );
    }
  }

  if (explanation.missingInputs.length > 0) {
    facts.push(
      fact(
        "anchor-missing-inputs",
        "Missing inputs",
        explanation.missingInputs.join(", "),
        "warning",
      ),
    );
  }
  return facts;
}

function sourceProvenance(input: {
  workspace: MetaDecisionsWorkspacePayload;
  shownCount: number;
}): MetaDecisionCenterExactSourceProvenanceViewModel {
  const { workspace } = input;
  const readModel = workspace.decisionReadModel as
    MetaDecisionsWorkspaceReadModel | undefined;
  const readSource = readModel?.source;
  const osSource = workspace.os?.source;
  const ads = workspace.os?.ads;
  const queue = readModel?.queue;

  // The served authority comes from the read model, which is the envelope that
  // names it; `os.source.adsSource` is the same fact under the OS presentation's
  // own vocabulary and is shown beside it rather than collapsed into it.
  const authority = nonBlank(readSource?.authority);
  const health = nonBlank(osSource?.health);
  const fallbackReason =
    nonBlank(readSource?.fallbackReason) ?? nonBlank(osSource?.fallbackReason);
  const pipelineTone = decisionPipelineTone(workspace);
  const tone: MetaDecisionCenterExactTone =
    pipelineTone === "negative"
      ? "negative"
      : health === "degraded" ||
          pipelineTone === "warning" ||
          (authority !== null && authority !== "native_ad")
        ? "warning"
        : health === "healthy"
          ? "positive"
          : "neutral";

  /*
   * Paired against the DERIVED eligible pre-cap, NOT `sourcePreCapCount`, and
   * the pairing says which of the two "eligible" numbers it used.
   *
   * WHY NOT `sourcePreCapCount`. They are different populations and pairing the
   * wrong one prints a lie. The derived eligible count is the pre-cap size of
   * the population that produced `ads.items`, so "shown vs eligible" is the
   * cap. `sourcePreCapCount` is the read model's own queue source, and on a
   * legacy-fallback account it is SMALLER than the rendered list: IwaStore
   * serves 36 items against sourcePreCapCount 19, which as a pair would read as
   * "36 shown of 19" — a sentence no operator can act on. It keeps its own
   * labelled row below.
   *
   * WHY "(derived)". `os.ads.eligiblePreCapCount` is not always the read
   * model's served count: the presentation falls back to the number of
   * canonical decisions it actually built when the read model served none
   * (`queue.adCandidates.eligiblePreCapCount ?? canonicalAds.length`, in
   * `lib/meta/decisions-os-presentation.ts`). It no longer adds un-evaluated
   * ACTIVE inventory on top — that population is counted separately, as
   * `ads.pendingInventoryCount`, and is printed under its own label below —
   * so this number and the list it is paired with now describe one population.
   * Both eligible counts are still printed as their own facts, because they
   * can still differ when the read model served nothing.
   */
  const eligiblePreCap = finite(ads?.eligiblePreCapCount);
  const coverageSummary =
    eligiblePreCap === null
      ? `${formatNumber(input.shownCount)} shown · ${EM_DASH} eligible pre-cap (derived)`
      : `${formatNumber(input.shownCount)} shown · ${formatNumber(
          eligiblePreCap,
        )} eligible pre-cap (derived)`;


  const { gaps: capabilityGaps, summary: capabilitySummary } =
    capabilityEnvelope(readModel?.capabilities);

  const generation = readSource?.generation;
  const degradation = readSource?.degraded;
  const suppression = queue?.omittedFromQueue;

  return {
    /*
      "native_ad · healthy" was a pair of database enums shown as the headline
      of the panel a buyer opens first. The tone below still encodes the same
      three states; only the words change. Both raw tokens remain visible as
      diagnostics facts under their own labels, so nothing is hidden.
    */
    headline: buyerSourceHeadline({
      served: authority !== null || health !== null,
      adLevelReady: authority === "native_ad",
      healthy: health === "healthy",
    }),
    tone,
    coverageSummary,
    capabilitySummary,
    source: [
      fact("authority", "Authority", authority, tone),
      // Two statuses, two labels. @see readModelStatusFacts — the read model's
      // own status is not its source's status, and neither may be printed under
      // the other's name.
      ...readModelStatusFacts(readModel),
      fact("status", "Source status", readSource?.status),
      fact("health", "Health", health, tone),
      ...decisionPipelineFacts(workspace),
      fact("ads-source", "Ads source", osSource?.adsSource),
      fact("fallback-reason", "Fallback reason", fallbackReason === "sync_admission_unavailable" ? "Sync safety checks could not be verified" : fallbackReason),
      fact("table", "Table", readSource?.table),
      ...snapshotFacts(readSource),
      fact("generation-job-run", "Generation job run", generation?.jobRunId),
      fact(
        "generation-account-ref",
        "Provider account ref",
        generation?.providerAccountRefId,
      ),
      fact("generation-manifest", "Manifest hash", generation?.manifestHash),
      fact(
        "generation-expected-ads",
        "Expected ads",
        generation ? servedCount(generation.expectedAdCount) : null,
      ),
      /*
       * BOTH RUNS, WHEN THE SURFACE IS SERVING YESTERDAY'S DECISIONS.
       *
       * When the latest terminal native job FAILED, the workspace serves the
       * last complete successful generation for this same business/account,
       * read-only and marked stale. The operator-facing half of that is one
       * sentence in the Creatives scope; these are the identities behind it,
       * and they belong together — "showing the 08-21 generation because the
       * 09-04 run failed" is one fact, and either half alone invites the reader
       * to supply the other.
       *
       * They were served on `source.degraded` and reached no surface at all
       * until this panel read them. Absent when the source is healthy, which is
       * the ordinary case: `fact` renders an em dash and claims nothing.
       */
      fact(
        "degraded-served-generation",
        "Serving generation",
        degradation
          ? `${degradation.servedGeneration.asOfDate} · ${degradation.servedGeneration.jobRunId}`
          : null,
      ),
      fact(
        "degraded-latest-run",
        "Latest terminal run",
        degradation
          ? `${degradation.latestTerminalRun.asOfDate} · ${degradation.latestTerminalRun.status} · ${degradation.latestTerminalRun.jobRunId}`
          : null,
      ),
      fact("degraded-reason", "Degradation reason", degradation?.reason),
    ],
    coverage: [
      fact("shown", "Shown here", formatNumber(input.shownCount)),
      /*
       * BOTH eligible pre-cap counts, each under a label naming which it is.
       *
       * `queue.adCandidates.eligiblePreCapCount` is what the read model
       * measured (decisions-workspace-contract.ts:456).
       * `os.ads.eligiblePreCapCount` is what the presentation served, which is
       * that number when the read model sent one and the count of canonical
       * decisions it built when it did not — so it can differ, and it was the
       * one printed under the bare label `Eligible (pre-cap)` while the served
       * count reached no surface at all.
       *
       * THIS IS NOT THE `sourcePreCapCount` CASE. That one is forwarded
       * verbatim, so it is read once and printed once (see below); printing it
       * twice would invite a reader to look for a difference that cannot exist.
       * Here a difference CAN exist and is the whole point: an operator must be
       * able to tell what the read model counted from what the presentation
       * served, and see the gap when the read model counted nothing.
       *
       * When they agree — the healthy case — the panel says the same number
       * twice, which is a true statement about two fields and not a repetition
       * of one.
       */
      fact(
        "queue-eligible-pre-cap",
        "Eligible (pre-cap) · read model",
        servedCount(queue?.adCandidates?.eligiblePreCapCount),
      ),
      fact(
        "ads-eligible-pre-cap",
        "Eligible (pre-cap) · served payload",
        servedCount(ads?.eligiblePreCapCount),
      ),
      /*
       * ACTIVE inventory the producer has not decided, under its own name.
       *
       * It used to be added into the eligible count above, where it was
       * indistinguishable from decisions the cap had withheld. An em dash here
       * means the payload did not carry the field — an older serialization —
       * which is not the same fact as a measured zero.
       */
      fact(
        "ads-pending-inventory",
        "ACTIVE Ads awaiting a decision",
        servedCount(ads?.pendingInventoryCount),
      ),
      /*
       * THE ENGINE'S OWN CONCLUSIONS ON THE ROWS AUTHORITY WITHHELD.
       *
       * Its own fact, next to the other served counts and never folded into
       * one of them. The three lane totals count WHERE the server put a row;
       * this counts WHAT the engine concluded before it was held, and a held
       * Refresh is already inside `blockedCount` — so adding it anywhere above
       * would count the same row twice under two different meanings.
       *
       * An em dash means the payload carried no held-verdict block, which is
       * not the same fact as three measured zeros. @see heldVerdictCounts
       */
      fact(
        "ads-held-verdicts",
        "Recommendations awaiting review",
        heldVerdictCounts(ads)?.fact ?? null,
      ),
      // `os.ads.sourcePreCapCount` is `queue.sourcePreCapCount` forwarded, so
      // it is read here once rather than printed twice under two labels.
      fact(
        "queue-source-pre-cap",
        "Decision source (pre-cap)",
        servedCount(queue?.sourcePreCapCount ?? ads?.sourcePreCapCount),
      ),
      fact(
        "queue-queued-pre-cap",
        "Queued (pre-cap)",
        servedCount(queue?.queuedPreCapCount),
      ),
      fact(
        "omitted-unverified-ad-id",
        "Omitted · unverified ad id",
        servedCount(ads?.omittedWithoutVerifiedAdId),
      ),
      fact(
        "omitted-ambiguous-identity",
        "Omitted · ambiguous identity",
        servedCount(ads?.omittedAmbiguousIdentity),
      ),
      fact(
        "omitted-not-applicable",
        "Omitted · not applicable",
        servedCount(ads?.omittedNotApplicable),
      ),
    ],
    suppression: [
      fact("suppressed-count", "Withheld", servedCount(suppression?.count)),
      ...(suppression?.reasons ?? []).map((reason, index) =>
        fact(
          `suppression-${nonBlank(reason.code) ?? index}`,
          nonBlank(reason.code) ?? EM_DASH,
          servedCount(reason.count),
        ),
      ),
      ...sectionCapFacts(queue),
    ],
    limitations: [
      fact(
        "limitation-count",
        "Served limitations",
        workspace.os ? servedCount(workspace.os.limitations?.length) : null,
      ),
      /*
        The diagnostics row reads as a buyer sentence too. It printed the raw
        CODE as its label and the server's message as its value — the two most
        internal strings in the envelope, side by side, in a panel an operator
        opens when something looks wrong.
      */
      ...(workspace.os?.limitations ?? []).map((limitation, index) =>
        fact(
          `limitation-${nonBlank(limitation.code) ?? index}`,
          buyerLimitationTitle(limitation.code),
          buyerLimitationCopy(
            limitation.code,
            finite(workspace.os?.ads?.pendingInventoryCount),
          ),
          "warning",
        ),
      ),
    ],
    commercialAnchor: commercialAnchorFacts(workspace),
    capabilityGaps,
  };
}

/**
 * What the STRUCTURE scope's rows came from, and what their actions cannot claim.
 *
 * WHY THIS EXISTS. The source panel rendered in the Creatives scope only, so
 * the campaign and ad-set lanes stated no authority at all — while being backed
 * by the same read model and, decisively, the same capabilities envelope. On
 * Grandmix (biz 5dbc7147…, act_805150454596350) `providerWriteLinkage` is
 * `unavailable` with reason `native_action_receipt_not_observed` and
 * `responseAttribution` is `unavailable` with reason
 * `native_response_source_unavailable`. Both bear directly on what a structure
 * row's action button can honestly claim, and neither was said anywhere on the
 * scope that draws those buttons.
 *
 * SAME MODEL, NOT A SECOND EXPLANATION. This returns the SAME
 * `MetaDecisionCenterExactSourceProvenanceViewModel` the Creatives scope
 * returns, rendered by the SAME component with the same headings and the same
 * tones. What differs is only which served fields apply:
 *
 *   WITHHELD, because they describe the ad grain and nothing else —
 *     `source.authority` / `source.table` (which decision snapshot table the
 *     AD-grain queue read), `os.source.adsSource`, `os.source.health` and
 *     `source.fallbackReason` (all three derived from that same ad authority),
 *     the whole `source.generation` manifest including `expectedAdCount`,
 *     every `os.ads.*` pre-cap and omission count, `queue.omittedFromQueue`
 *     (counted over decision-snapshot rows at `queue.deduplicationGrain`, which
 *     is "ad" or "creative", never a campaign or an ad set), and the three
 *     ad-grain limitation codes. @see AD_GRAIN_LIMITATION_CODES
 *
 *   SHOWN, because they are this scope's own equivalents —
 *     `os.source.structureSource` in place of `adsSource`, the `os.structure`
 *     lane census in place of the ads pre-cap counts, `scope.providerAccountId`
 *     in place of the generation manifest's account ref, and the snapshot
 *     identity plus the eight capability states, which are shared outright.
 *
 * READING `os.structure` IS SAFE HERE. The law that
 * `buildMetaStructureInventoryViewModel` must never touch `os.structure` is
 * about ROWS: its nodes carry `lane`, `action` and `priority`, and an inventory
 * row that read them would silently acquire a verdict it was not served. This
 * function reads three AGGREGATE COUNTS and hands them to no row. Nothing here
 * gains a lane, an action or an eligibility, and the panel has no control of
 * any kind, so it cannot become a write path.
 *
 * ABSENT VS ZERO, as everywhere: an unserved field is an em dash, a measured
 * zero stays 0.
 */
function structureProvenance(
  workspace: MetaDecisionsWorkspacePayload,
): MetaDecisionCenterExactSourceProvenanceViewModel {
  const readModel = workspace.decisionReadModel as
    MetaDecisionsWorkspaceReadModel | undefined;
  const readSource = readModel?.source;
  const osSource = workspace.os?.source;
  const structure = workspace.os?.structure;

  const structureSource = nonBlank(osSource?.structureSource);
  const sourceStatus = nonBlank(readSource?.status);
  const { gaps: capabilityGaps, summary: capabilitySummary } =
    capabilityEnvelope(readModel?.capabilities);

  /*
   * The headline is coloured by BOTH halves of what it is standing for.
   *
   * The structure source has no `health` token of its own — `os.source.health`
   * is computed from the AD authority — so a headline coloured by the source
   * status alone would print green on Grandmix, directly above a capability
   * list saying provider write linkage is unavailable. A row whose action
   * cannot be linked back to a provider write is not "healthy" from the seat
   * of the operator about to press it, so a write-bearing gap carries the
   * headline to warning. This colours; it classifies nothing and withholds
   * nothing — every gap is listed underneath either way.
   */
  const writeBearingGap = readModel?.capabilities
    ? WRITE_BEARING_CAPABILITY_KEYS.some(
        (key) => readModel.capabilities[key]?.status !== "available",
      )
    : null;
  const pipelineTone = decisionPipelineTone(workspace);
  const tone: MetaDecisionCenterExactTone =
    pipelineTone === "negative"
      ? "negative"
      : sourceStatus !== null && sourceStatus !== "available"
        ? "negative"
        : pipelineTone === "warning"
          ? "warning"
          : writeBearingGap === true
            ? "warning"
            : sourceStatus === "available" && writeBearingGap === false
              ? "positive"
              : "neutral";

  /*
   * Pair the number of recommendation-backed structure decisions against the
   * served inventory census. The presentation hierarchy also contains plain
   * inventory and, when only an ad-set recommendation exists, a synthetic
   * campaign parent. Those nodes make the tree navigable but do not represent
   * additional decisions, so `structureDecisionNodeCount` excludes them by
   * source recommendation identity. If the identity or any fallback aggregate
   * was not served, the count remains unavailable instead of guessing.
   */
  const decisionNodeCount = structureDecisionNodeCount(structure);
  const censusCount = finite(workspace.lanes?.structureInventory?.length);
  const coverageSummary = `${
    decisionNodeCount === null ? EM_DASH : formatNumber(decisionNodeCount)
  } carry a decision · ${
    censusCount === null ? EM_DASH : formatNumber(censusCount)
  } in census`;

  const servedLimitations = workspace.os?.limitations ?? [];
  const applicable = servedLimitations.filter(
    (limitation) =>
      !AD_GRAIN_LIMITATION_CODES.has(nonBlank(limitation.code) ?? ""),
  );
  const adGrainCount = servedLimitations.length - applicable.length;

  return {
    /*
      Same rule, different subject. This rendered `structureSource` and the
      read model's raw `status` token joined by a middle dot
      ("meta_recommendations · available"). The structure scope is about
      campaigns and ad sets, so it gets its own sentence rather than borrowing
      the ad-level one. Both raw tokens stay as diagnostics facts below.
    */
    headline: buyerStructureHeadline({
      served: structureSource !== null || sourceStatus !== null,
      ready: sourceStatus === "available" || sourceStatus === "ok"
        || sourceStatus === "ready",
    }),
    tone,
    coverageSummary,
    capabilitySummary,
    source: [
      fact("structure-source", "Structure source", structureSource, tone),
      /*
       * The read model's OWN status, and — when it declared one — the code and
       * message that explain THAT status rather than the one below it.
       *
       * This row used to be `source.status` under the label "Read model
       * status", with the `unavailable` pair printed underneath it: one field's
       * value wearing another field's name, with the second field's reason
       * attached. @see readModelStatusFacts
       */
      ...readModelStatusFacts(readModel),
      /*
       * And the snapshot source's own status, which is what the headline and
       * the tone above are standing for — unchanged, because what colours this
       * panel is a claim about whether the SOURCE could be read.
       */
      fact("status", "Source status", sourceStatus, tone),
      ...decisionPipelineFacts(workspace),
      ...snapshotFacts(readSource),
      fact(
        "scope-provider-account",
        "Provider account",
        readModel?.scope?.providerAccountId,
      ),
      fact("scope-business", "Business", readModel?.scope?.businessId),
    ],
    coverage: [
      fact(
        "structure-census",
        "Campaigns & ad sets served",
        servedCount(censusCount),
      ),
      fact(
        "structure-decisions",
        "Carrying a decision",
        decisionNodeCount === null ? null : formatNumber(decisionNodeCount),
      ),
      fact(
        "structure-act",
        "Structure nodes · act",
        servedCount(structure?.actCount),
      ),
      fact(
        "structure-blocked",
        "Structure nodes · blocked",
        servedCount(structure?.blockedCount),
      ),
      fact(
        "structure-monitor",
        "Structure nodes · monitor",
        servedCount(structure?.monitorCount),
      ),
      fact(
        "structure-suppressed-alternatives",
        "Suppressed alternatives",
        servedCount(structure?.suppressedAlternativeCount),
      ),
    ],
    limitations: [
      fact(
        "limitation-count",
        "Limitations applying here",
        workspace.os ? servedCount(applicable.length) : null,
      ),
      ...applicable.map((limitation, index) =>
        fact(
          `limitation-${nonBlank(limitation.code) ?? index}`,
          buyerLimitationTitle(limitation.code),
          buyerLimitationCopy(
            limitation.code,
            finite(workspace.os?.ads?.pendingInventoryCount),
          ),
          "warning",
        ),
      ),
      /*
       * Named rather than silently dropped. The operator is told the count and
       * where the text is, so a withheld limitation cannot look like an absent
       * one. Zero of them is not printed at all: there is nothing elsewhere to
       * point at.
       */
      ...(adGrainCount > 0
        ? [
            fact(
              "limitation-ad-grain-elsewhere",
              "Ad-level notes",
              `${formatNumber(adGrainCount)} shown in Creatives`,
            ),
          ]
        : []),
    ],
    capabilityGaps,
  };
}

/**
 * How many campaign and ad-set nodes the server attached a decision lane to.
 *
 * Null, never a partial sum, when any of the three lane counts was not served:
 * "we could not tell" and a smaller number are different claims.
 */
function structureDecisionNodeCount(
  structure: MetaDecisionsWorkspacePayload["os"]["structure"] | undefined,
): number | null {
  const { act, blocked, monitor } = structureDecisionLaneCounts(structure);
  if (act === null || blocked === null || monitor === null) return null;
  return act + blocked + monitor;
}

/**
 * Decision totals exclude inventory-only and synthetic grouping nodes.
 *
 * Current payloads explicitly carry `sourceRecommendationId` on every node.
 * A synthetic campaign can inherit an ad set's lane so the hierarchy remains
 * readable, but it is not a second recommendation. Older serialized payloads
 * that predate the identity field fall back to their served aggregate counts
 * instead of being silently rewritten as zero.
 */
function structureDecisionLaneCounts(
  structure: MetaDecisionsWorkspacePayload["os"]["structure"] | undefined,
): { act: number | null; blocked: number | null; monitor: number | null } {
  if (!structure) return { act: null, blocked: null, monitor: null };

  const nodes = structure.groups.flatMap((group) => [
    group.campaign,
    ...group.adsets,
  ]);
  const carriesSourceIdentity =
    nodes.length > 0 &&
    nodes.every((node) =>
      Object.prototype.hasOwnProperty.call(node, "sourceRecommendationId"),
    );
  if (!carriesSourceIdentity) {
    return {
      act: finite(structure.actCount),
      blocked: finite(structure.blockedCount),
      monitor: finite(structure.monitorCount),
    };
  }

  const decisions = new Map<string, MetaOsStructureNode>();
  for (const node of nodes) {
    const recommendationId = nonBlank(node.sourceRecommendationId);
    if (recommendationId && !decisions.has(recommendationId)) {
      decisions.set(recommendationId, node);
    }
  }
  const decisionNodes = [...decisions.values()];
  return {
    act: decisionNodes.filter((node) => node.lane === "act").length,
    blocked: decisionNodes.filter((node) => node.lane === "blocked").length,
    monitor: decisionNodes.filter((node) => node.lane === "monitor").length,
  };
}

/**
 * Lossless presentation adapter for the exact reference component.
 *
 * It formats server fields and joins already-produced server presentations. It
 * never classifies a decision, parses reason copy, or exposes a provider write.
 */
export function buildMetaDecisionCenterExactViewModel(
  input: MetaDecisionCenterExactAdapterInput,
): MetaDecisionCenterExactViewModel {
  const { workspace } = input;
  const overrides = input.overrides ?? {};
  const callbacks = input.callbacks ?? {};
  const providerAccountId = workspace.decisionReadModel.scope.providerAccountId;
  const scopedAccount =
    input.account &&
    (!providerAccountId || input.account.id === providerAccountId)
      ? input.account
      : null;
  const fallbackCurrency =
    currencyCode(scopedAccount?.currency) ??
    currencyCode(workspace.system.currency);
  const servedActionRecommendations =
    overrides.actionNow ?? workspace.lanes.actionNow;
  const servedWatchingRecommendations =
    overrides.watching ?? workspace.lanes.watching;
  const healthy = overrides.healthy ?? workspace.lanes.healthy;
  const servedNonSalesRecommendations =
    overrides.nonSales ?? workspace.lanes.nonSales;
  const archived = overrides.archive ?? defaultArchiveItems(workspace);
  const creativeDecisions =
    overrides.creatives ?? workspace.os?.ads?.items ?? [];
  const canonicalDecisions =
    overrides.canonicalDecisions ?? defaultCanonicalDecisions(workspace);
  const nodes = structureNodesByRecommendationId(workspace);
  const nodesByEntityKey = structureNodesByEntityKey(workspace);
  /*
   * The three server lanes, applied across every legacy source array.
   *
   * `nonSales` is a source cohort, not final authority: the server can promote
   * an active row from it into Act or Monitor. `healthy` carries no decision
   * and Archive is inactive inventory, so neither participates.
   */
  const projected = projectStructureRecommendations({
    action: servedActionRecommendations,
    watching: servedWatchingRecommendations,
    nonSales: servedNonSalesRecommendations,
    nodesByRecommendationId: nodes,
    nodesByEntityKey,
  });
  const actionRecommendations = projected.action;
  const watchingRecommendations = projected.watching;
  const blockedRecommendations = projected.blocked;
  const nonSalesRecommendations = projected.nonSales;
  /*
   * The same projection over the UNFILTERED served arrays, for counters only.
   *
   * The rows above may be a filtered override — the page narrows them by search
   * and level — and a lane counter that moved with a search term would report
   * that the account shrank. `counts.actionNow` is `actionNow.length` at the
   * producer (`lib/meta/decisions-os-presentation.ts:266`), so splitting the
   * served array is the same arithmetic the server would do, on the same
   * population, with nothing filtered out of it.
   */
  const servedProjection = projectStructureRecommendations({
    action: workspace.lanes.actionNow,
    watching: workspace.lanes.watching,
    nonSales: workspace.lanes.nonSales,
    nodesByRecommendationId: nodes,
    nodesByEntityKey,
  });
  const sourceCountRemainder = (
    count: number,
    rows: readonly MetaRecommendation[],
  ) => Math.max(0, count - rows.length);
  const unseenActionCount = sourceCountRemainder(
    workspace.lanes.counts.actionNow,
    workspace.lanes.actionNow,
  );
  const unseenWatchingCount = sourceCountRemainder(
    workspace.lanes.counts.watching,
    workspace.lanes.watching,
  );
  const unseenNonSalesCount = sourceCountRemainder(
    workspace.lanes.counts.nonSales,
    workspace.lanes.nonSales,
  );
  const osStructureDecisionCounts = structureDecisionLaneCounts(
    workspace.os?.structure,
  );
  const osStructureActionCount = osStructureDecisionCounts.act;
  const osStructureBlockedCount = osStructureDecisionCounts.blocked;
  const hasAuthoritativeOsActionAndBlockedCounts =
    osStructureActionCount !== null && osStructureBlockedCount !== null;
  const structureActionCount = hasAuthoritativeOsActionAndBlockedCounts
    ? osStructureActionCount! +
      servedProjection.unprojected.action +
      unseenActionCount
    : servedProjection.action.length + unseenActionCount;
  const structureNeedsResolutionCount = hasAuthoritativeOsActionAndBlockedCounts
    ? osStructureBlockedCount!
    : servedProjection.blocked.length;
  /*
   * `os.structure.monitorCount` is an inventory count, not a decision count:
   * the OS deliberately places structure entities with no recommendation in
   * Monitor so the full account remains inspectable. The buyer-facing summary
   * must count only recommendation-backed rows or it can announce hundreds of
   * "watched decisions" above an empty Watching queue. `servedProjection` is
   * the same unfiltered recommendation population used to build that queue;
   * the source remainder preserves a server-reported pre-page total without
   * promoting plain inventory into a decision.
   */
  const structureWatchingCount =
    servedProjection.watching.length + unseenWatchingCount;
  const structureNonSalesCount =
    servedProjection.nonSales.length + unseenNonSalesCount;
  /*
   * The creative tabs count the SERVER's pre-cap population per served lane.
   *
   * These read `ads.actCount/blockedCount/monitorCount`, which count only the
   * rows inside the response cap: with 80 blocked decisions the tab said 60,
   * and every "Show more decisions" click moved the tab. `statePreCapCounts`
   * is counted by the presentation with the same lane function that places
   * each row, so the tab, the group header and the drawn rows agree. A null
   * block is an uncounted source, shown as an em dash — never as zero.
   */
  const creativePreCapCounts = workspace.os?.ads?.statePreCapCounts ?? null;
  const creativeActionCount = finite(creativePreCapCounts?.act);
  const creativeNeedsResolutionCount = finite(creativePreCapCounts?.blocked);
  const creativeWatchingCount = finite(creativePreCapCounts?.monitor);
  const creativeDecisionTotal =
    creativeActionCount === null ||
    creativeNeedsResolutionCount === null ||
    creativeWatchingCount === null
      ? null
      : creativeActionCount + creativeNeedsResolutionCount + creativeWatchingCount;
  const combinedLaneCount = (
    structureCount: number,
    creativeCount: number | null,
  ): number | typeof EM_DASH =>
    creativeCount === null ? EM_DASH : structureCount + creativeCount;
  const canonical = canonicalDecisionsByKey(canonicalDecisions);
  const snapshotAsOf =
    nonBlank(workspace.decisionReadModel.source.snapshotAsOf) ??
    nonBlank(workspace.lanes.snapshotDate) ??
    nonBlank(workspace.os?.source?.snapshotAsOf);
  const engineVersion =
    nonBlank(workspace.decisionReadModel.source.engineVersion) ??
    nonBlank(workspace.os?.source?.engineVersion) ??
    nonBlank(workspace.system.engineVersion);
  const snapshotHealth = workspace.system.snapshotHealth;
  const snapshotEngineVersion = nonBlank(snapshotHealth?.engineVersion);
  const campaignRoleCoverage = workspace.pulse.campaignRoleCoverage;
  const pacing = workspace.pulse.pacing;
  const syncAge = relativeAge(workspace.pulse.lastSyncAt, input.now);
  const selection = resolveSelection({
    selection: input.selection,
    actionRecommendations,
    blockedRecommendations,
    watchingRecommendations,
    defaultSelectionLane: input.defaultSelectionLane,
  });
  const selectedRecommendationId =
    selection?.kind === "structure" ? selection.recommendationId : null;
  const creativeDecisionRows = creativeRows({
    businessId: workspace.businessId,
    providerAccountRefId:
      workspace.decisionReadModel.source?.authority === "native_ad"
        ? workspace.decisionReadModel.source.generation?.providerAccountRefId ?? null
        : null,
    decisions: creativeDecisions,
    canonical,
    sourceDegraded:
      Boolean(workspace.decisionReadModel.source?.degraded),
    fallbackCurrency,
    ctrSeriesByAdId: overrides.creativeCtrSeriesByAdId ?? new Map(),
    ctrObservationByAdId: overrides.creativeCtrObservationByAdId ?? new Map(),
    callbacks,
  });

  return {
    // D078 R4/C3.1: forwarded verbatim — all four states survive the
    // adapter. `undefined` (absent legacy payload) must NOT collapse into
    // `null` (read failed), or the UI would warn "unavailable" on payloads
    // that never carried the field.
    assignedAccountStates: workspace.assignedAccountStates,
    identity: {
      accountLabel:
        nonBlank(scopedAccount?.name) ?? "Meta ad account",
      currency: fallbackCurrency ?? EM_DASH,
      syncedLabel: syncAge ? `synced ${syncAge}` : `synced ${EM_DASH}`,
      snapshotLabel: snapshotAsOf
        ? `snapshot ${snapshotAsOf}`
        : `snapshot ${EM_DASH}`,
      engineLabel: engineVersion
        ? `engine ${compactEngineVersion(engineVersion)}`
        : `engine ${EM_DASH}`,
      timeLabel: utcTime(workspace.decisionReadModel.source.computedAt),
    },
    activeWindow: activeWindow(workspace.window),
    operatorSummary: {
      action: combinedLaneCount(structureActionCount, creativeActionCount),
      needsResolution: combinedLaneCount(
        structureNeedsResolutionCount,
        creativeNeedsResolutionCount,
      ),
      watching: combinedLaneCount(
        structureWatchingCount,
        creativeWatchingCount,
      ),
      creatives: creativeDecisionTotal ?? EM_DASH,
      actionScope:
        structureActionCount > 0 || creativeActionCount === null
          ? "structure"
          : "creatives",
      needsResolutionScope:
        structureNeedsResolutionCount > 0 ||
        creativeNeedsResolutionCount === null
          ? "structure"
          : "creatives",
      watchingScope:
        structureWatchingCount > 0 || creativeWatchingCount === null
          ? "structure"
          : "creatives",
      scopeCounts: {
        structure: {
          action: structureActionCount,
          needsResolution: structureNeedsResolutionCount,
          watching: structureWatchingCount,
        },
        creatives: {
          action: creativeActionCount ?? EM_DASH,
          needsResolution: creativeNeedsResolutionCount ?? EM_DASH,
          watching: creativeWatchingCount ?? EM_DASH,
        },
      },
    },
    counts: {
      /*
       * The scope counter counts the SCOPE, not the first lane inside it.
       *
       * This read `workspace.lanes.counts.actionNow`, so the pill labelled
       * "Campaigns & Ad sets" printed the same number as the "Action Now"
       * pill sitting directly under it: 3 on Grandmix
       * (act_805150454596350), for a scope whose served census is 1,230
       * entities. An operator reading the two pills together was told the
       * account holds three campaigns and ad sets, and the other 1,227 were
       * discoverable only by opening a lane named Archive.
       *
       * `lanes.structureInventory` is the served census, so that is what the
       * scope pill counts. It is NOT a lane, an eligibility set, or a queue —
       * it changes no row's classification and gives no row an action. An
       * absent census stays an em dash rather than falling back to a lane
       * total that would silently misname itself as the scope again.
       */
      structure: finite(workspace.lanes.structureInventory?.length) ?? EM_DASH,
      /*
       * Same law, same reason. This read `os.ads.actCount` — the ads whose
       * lane is `act` — so the pill labelled "Creatives" printed 0 on
       * Grandmix while 60 rows rendered directly beneath it, every one of
       * them served and every one of them lane `blocked`. A scope counter
       * that counts one lane inside the scope tells the operator the scope
       * is empty when it is not.
       *
       * It counts the server's pre-cap decision population across the three
       * served lanes — the same totals the lane tabs show — so the pill and
       * the tabs add up, and "Show more decisions" does not change it. It is
       * not an eligibility set: none of these rows gains an action, a lane or
       * a classification by being counted. An uncounted source is an em dash.
       */
      creatives: creativeDecisionTotal ?? EM_DASH,
      /*
       * The three counters the server's own lane split moves rows between.
       *
       * Still the SERVER's totals: each starts from `workspace.lanes.counts.*`
       * and only the rows this queue actually moved are subtracted from it. Two
       * properties follow, and both matter.
       *
       * The sum is unchanged, so no row is counted twice or lost. And the
       * numbers stay filter-independent — the split is taken over the served
       * arrays on the payload, never over the filtered overrides the page
       * passes, so a search term narrows the table without appearing to shrink
       * the account. That was the existing law here and it still holds; what
       * changed is only WHERE a blocked row is counted, because a pill reading
       * 12 above a lane drawing 9 is the mismatch this closes.
       *
       * If a payload ever caps a lane array below its own count, a blocked row
       * past the cap is neither moved nor drawn — which is correct: it was not
       * visible in either lane to begin with.
       */
      action: structureActionCount,
      needsres: structureNeedsResolutionCount,
      watching: structureWatchingCount,
      healthy: workspace.lanes.counts.healthy,
      nonsales: structureNonSalesCount,
      // The lane total, over BOTH grains the lane now holds. Deliberately read
      // off the workspace rather than the rendered rows, so a search term
      // narrows the table without appearing to shrink the account — the same
      // rule every other lane counter here follows. `lanes.counts.archive`
      // counts campaigns and ad sets only, because it was written before the
      // withheld Ad decisions were shown anywhere; counting the lane's rows
      // while ignoring 83 of them (Grandmix) is the mismatch this closes.
      archive:
        workspace.lanes.counts.archive + inactiveAdDecisions(workspace).length,
      deferred:
        finite(overrides.deferredCount) ?? workspace.lanes.deferredIds.length,
    },
    kpis: {
      spend: {
        date: workspace.endDate,
        value: formatMoney(pacing.spendToday, fallbackCurrency),
        delta: percentageDelta(pacing.spendToday, pacing.avg7dSpend),
        detail:
          finite(pacing.conversionsToday) === null
            ? EM_DASH
            : `${formatNumber(pacing.conversionsToday!)} conversions${
                finite(pacing.avg7dConversions) === null
                  ? ""
                  : ` · 7d avg ${formatNumber(pacing.avg7dConversions!)}`
              }`,
      },
      roas: {
        label: roasLabel(workspace),
        period: `${workspace.startDate} – ${workspace.endDate}`,
        value: formatRoasAgainstSpend(
          workspace.pulse.roas.selected,
          pacing.windowSpend,
        ),
        target: targetRoasDisplay(
          workspace.pulse.roas.target,
          workspace.pulse.roas.targetFreshness,
          workspace.pulse.roas.target_source,
          workspace.pulse.roas.median,
        ),
        sparkPath: sparkPath(workspace.pulse.roasHistory),
      },
      snapshot: {
        freshness: snapshotHealth
          ? `${titleToken(snapshotHealth.status)} · ${
              finite(snapshotHealth.ageHours) === null
                ? EM_DASH
                : `${formatNumber(snapshotHealth.ageHours!)}h old`
            }`
          : EM_DASH,
        detail:
          [
            snapshotEngineVersion
              ? `recommendation engine ${compactEngineVersion(snapshotEngineVersion)}`
              : null,
            syncAge ? `synced ${syncAge}` : null,
          ]
            .filter((value): value is string => Boolean(value))
            .join(" · ") || EM_DASH,
      },
      campaignRoles: {
        coverage: campaignRoleCoverage
          ? `${campaignRoleCoverage.classifiedCampaigns}/${campaignRoleCoverage.activeCampaigns}`
          : EM_DASH,
        percentage:
          campaignRoleCoverage && campaignRoleCoverage.activeCampaigns > 0
            ? `${Math.round(
                (campaignRoleCoverage.classifiedCampaigns /
                  campaignRoleCoverage.activeCampaigns) *
                  100,
              )}%`
            : EM_DASH,
        status: campaignRoleCoverage
          ? campaignRoleCoverage.activeCampaigns === 0
            ? "no_active"
            : campaignRoleCoverage.unresolvedCampaigns > 0
              ? "unresolved"
              : "resolved"
          : "unavailable",
        activeCount: campaignRoleCoverage
          ? formatNumber(campaignRoleCoverage.activeCampaigns)
          : EM_DASH,
        unresolvedCount: campaignRoleCoverage
          ? formatNumber(campaignRoleCoverage.unresolvedCampaigns)
          : EM_DASH,
        actionAuthoritativeCount: campaignRoleCoverage
          ? finite(campaignRoleCoverage.actionAuthoritativeCampaigns) === null
            ? EM_DASH
            : formatNumber(campaignRoleCoverage.actionAuthoritativeCampaigns!)
          : EM_DASH,
      },
      mode: {
        value: nonBlank(workspace.pulse.operatingMode) ?? EM_DASH,
        chips: [
          {
            label: nonBlank(workspace.pulse.seasonalRegime) ?? EM_DASH,
            tone: "neutral",
          },
          {
            label: workspace.pulse.trackingHealth?.status
              ? workspace.pulse.trackingHealth.status === "healthy"
                ? "Tracking OK"
                : `Tracking ${titleToken(workspace.pulse.trackingHealth.status)}`
              : EM_DASH,
            tone:
              workspace.pulse.trackingHealth?.status === "healthy"
                ? "positive"
                : "warning",
          },
        ],
      },
    },
    actionRows: actionRows({
      recommendations: actionRecommendations,
      nodes,
      fallbackCurrency,
      selectedRecommendationId,
      callbacks,
    }),
    needsResolutionRows: needsResolutionRows({
      recommendations: blockedRecommendations,
      nodes,
      fallbackCurrency,
      selectedRecommendationId,
      callbacks,
    }),
    needsResolutionNotice: needsResolutionNotice(workspace),
    watchSegments: watchSegments(
      overrides.watchSegments ?? workspace.lanes.watchingSegments ?? [],
    ),
    watchingRows: watchingRows({
      recommendations: watchingRecommendations,
      nodes,
      fallbackCurrency,
      selectedRecommendationId,
      callbacks,
    }),
    healthyGroups: healthyGroups(healthy, fallbackCurrency),
    nonSales:
      nonSalesRecommendations.length > 0
        ? nonSalesRecommendations.map((recommendation) =>
            nonSalesCard(recommendation, fallbackCurrency),
          )
        : [nonSalesCard(null, fallbackCurrency)],
    archiveRows: archiveRows(archived, fallbackCurrency),
    creativesNotice: creativesNotice(workspace),
    // Not gated on the row count, by law. @see sourceProvenance
    sourceProvenance: sourceProvenance({
      workspace,
      shownCount: creativeDecisionRows.length,
    }),
    // The same envelope, said in the scope that draws the action buttons.
    // @see structureProvenance
    structureProvenance: structureProvenance(workspace),
    // Forwarded verbatim, never flattened into the fact list: each blocker code
    // must stay paired with its own sentence, which a fact list would separate.
    // Absent means the server sent no panel — never "nothing is blocking".
    budgetEvidence: workspace.system.budgetEvidence ?? null,
    // D085 — carried verbatim; the adapter derives nothing from it.
    budgetDryRun: workspace.system.budgetDryRun ?? null,
    creativePosture: creativePosture(workspace.os?.ads?.items ?? []),
    creativeDecisions: creativeDecisionRows,
    creativeGroups: creativeGroups({
      decisions: creativeDecisions,
      rows: creativeDecisionRows,
      statePreCapCounts: workspace.os?.ads?.statePreCapCounts,
      heldNote: heldVerdictCounts(workspace.os?.ads)?.note ?? null,
    }),
    creativeFootnote: creativeFootnote(
      workspace.os?.ads?.items ?? [],
      creativeDecisionSourceUnavailable(workspace),
    ),
    inspector: inspector({
      provenance: inspectorProvenance(workspace),
      selection,
      selectableRecommendations: [
        ...actionRecommendations,
        // A blocked row is the one an operator most needs the evidence for.
        // Omitting it here would open its card onto an inspector that could not
        // find it and drew em dashes.
        ...blockedRecommendations,
        ...watchingRecommendations,
        ...nonSalesRecommendations,
      ],
      creativeDecisions,
      nodes,
      canonical,
      sourceDegraded:
        Boolean(workspace.decisionReadModel.source?.degraded),
      fallbackCurrency,
      callbacks,
    }),
  };
}
