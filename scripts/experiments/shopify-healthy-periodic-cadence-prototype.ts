/**
 * Local design/prototype only. No production caller, env flag, database write,
 * provider access, or activation. A future integration must prove the marker
 * is written only after complete full-periodic order acquisition and perform
 * the decision before any new sync writes, with fresh scoped reads.
 */
import type { ShopifySyncStateRecord } from "@/lib/shopify/sync-state";
import type { ShopifyServingStateRecord } from "@/lib/shopify/warehouse-types";
import { buildShopifyOverviewCanaryKey, SHOPIFY_OVERVIEW_CANARY_TIMEZONE_BASIS } from "@/lib/shopify/serving";

export const HEALTHY_SHOPIFY_PERIODIC_INTERVAL_MS = 10 * 60_000;

export type FullPeriodicOrderMarker = {
  contract: "shopify_worker_full_window.v1";
  connectionGeneration: string;
  shopTimeZone: string;
  startedAt: string;
  orderWindowMeasured: true;
};

type Window = { startDate: string; endDate: string };
type HistoricalRequirement =
  | { kind: "required"; window: Window }
  | { kind: "not_required"; reason: "missing_read_all_orders_scope" }
  | { kind: "unknown" };

export interface HealthyShopifyPeriodicInput {
  /** Opt-in design only; future production default must remain false pending review. */
  enabled?: boolean;
  providerScope: string;
  caller: "worker_periodic" | "cron" | "webhook" | "manual" | "bootstrap" | "repair";
  firstAttemptInProcess: boolean;
  fullRecentAndHistoricalRequested: boolean;
  materializationRequested: boolean;
  businessId: string;
  shopId: string;
  connectionGeneration: string | null;
  shopTimeZone: string | null;
  nowMs: number;
  recentWindow: Window;
  historical: HistoricalRequirement;
  ordersRecent: ShopifySyncStateRecord | null;
  ordersHistorical: ShopifySyncStateRecord | null;
  serving: ShopifyServingStateRecord | null;
}

type RunReason = "policy_disabled" | "other_caller" | "first_attempt" | "nonstandard_sync"
  | "grant_unproven" | "recent_unproven" | "grant_changed" | "interval_elapsed"
  | "historical_unproven" | "serving_unproven" | "repair_or_untrusted";
export type HealthyShopifyPeriodicDecision =
  | { defer: false; reason: RunReason }
  | { defer: true; reason: "healthy_exact_full_window_cooldown"; dueAt: string };

function run(reason: RunReason): HealthyShopifyPeriodicDecision {
  return { defer:false, reason };
}

function instant(value: unknown) {
  if (typeof value !== "string" || !value) return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function day(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at=Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0,10)===value;
}

function validWindow(window: Window) {
  return day(window.startDate) && day(window.endDate) && window.startDate<=window.endDate;
}

function matchesScope(input: HealthyShopifyPeriodicInput, row: {businessId:string;providerAccountId:string}) {
  return row.businessId===input.businessId && row.providerAccountId===input.shopId;
}

function marker(value: unknown): FullPeriodicOrderMarker | null {
  if (!value || typeof value!=="object") return null;
  const m=value as Partial<FullPeriodicOrderMarker>;
  if (m.contract!=="shopify_worker_full_window.v1" || typeof m.connectionGeneration!=="string"
    || !m.connectionGeneration || typeof m.shopTimeZone!=="string" || !m.shopTimeZone || typeof m.startedAt!=="string" || m.orderWindowMeasured!==true) return null;
  return m as FullPeriodicOrderMarker;
}

/** Missing, stale, partial, or inconsistent inputs deliberately RUN at the old
 * generic fallback cadence. This function never equates an unsupported returns
 * receipt with order coverage, and never claims a deferred attempt succeeded. */
export function decideHealthyShopifyPeriodicCadence(input: HealthyShopifyPeriodicInput): HealthyShopifyPeriodicDecision {
  if (input.enabled!==true) return run("policy_disabled");
  if (input.providerScope!=="shopify" || input.caller!=="worker_periodic") return run("other_caller");
  if (input.firstAttemptInProcess!==false) return run("first_attempt");
  if (input.fullRecentAndHistoricalRequested!==true || input.materializationRequested!==true ||
    !validWindow(input.recentWindow)) return run("nonstandard_sync");
  if (!input.businessId || !input.shopId || !input.connectionGeneration || !input.shopTimeZone ||
    !/^\d+:connected$/.test(input.connectionGeneration) || !Number.isFinite(input.nowMs)) return run("grant_unproven");

  const recent=input.ordersRecent;
  if (!recent || !matchesScope(input,recent) || recent.syncTarget!=="commerce_orders_recent" ||
    recent.latestSyncStatus!=="succeeded" || recent.lastError!==null ||
    recent.latestSuccessfulSyncWindowStart!==input.recentWindow.startDate ||
    recent.latestSuccessfulSyncWindowEnd!==input.recentWindow.endDate ||
    recent.latestSyncWindowStart!==input.recentWindow.startDate ||
    recent.latestSyncWindowEnd!==input.recentWindow.endDate ||
    !day(recent.readyThroughDate) || recent.readyThroughDate<input.recentWindow.endDate ||
    !recent.cursorTimestamp || !recent.cursorValue || instant(recent.cursorTimestamp)==null) return run("recent_unproven");
  const receipt=marker(recent.lastResultSummary?.periodicOrderCompletion);
  if (!receipt) return run("recent_unproven");
  if (receipt.connectionGeneration!==input.connectionGeneration || receipt.shopTimeZone!==input.shopTimeZone) return run("grant_changed");
  const started=instant(receipt.startedAt), succeeded=instant(recent.latestSuccessfulSyncAt);
  if (started==null || succeeded==null || started>succeeded || succeeded>input.nowMs || (instant(recent.cursorTimestamp)??Infinity)>input.nowMs) return run("recent_unproven");
  if (input.nowMs-started>=HEALTHY_SHOPIFY_PERIODIC_INTERVAL_MS) return run("interval_elapsed");

  const requirement=input.historical, historical=input.ordersHistorical;
  if (requirement.kind==="unknown") return run("historical_unproven");
  if (requirement.kind==="required") {
    if (!validWindow(requirement.window) || !historical || !matchesScope(input,historical) ||
      historical.syncTarget!=="commerce_orders_historical" ||
      !["ready","succeeded"].includes(historical.latestSyncStatus??"") || historical.lastError!==null ||
      !day(historical.historicalTargetStart)||historical.historicalTargetStart>requirement.window.startDate ||
      !day(historical.historicalTargetEnd)||historical.historicalTargetEnd<requirement.window.endDate ||
      !day(historical.readyThroughDate)||historical.readyThroughDate<requirement.window.endDate ||
      !day(historical.cursorValue)||historical.cursorValue<requirement.window.endDate ||
      instant(historical.latestSuccessfulSyncAt)==null || (instant(historical.latestSuccessfulSyncAt)??Infinity)>input.nowMs) return run("historical_unproven");
  } else if (requirement.reason!=="missing_read_all_orders_scope") return run("historical_unproven");

  const serving=input.serving;
  if (!serving || !matchesScope(input,serving) ||
      serving.startDate!==input.recentWindow.startDate || serving.endDate!==input.recentWindow.endDate ||
      serving.timeZoneBasis!==SHOPIFY_OVERVIEW_CANARY_TIMEZONE_BASIS ||
      serving.canaryKey!==buildShopifyOverviewCanaryKey(input.recentWindow)) return run("serving_unproven");
  // A force-warehouse override can serve without genuine order readiness.
  // Require ordinary trusted automatic reconciliation and an explicit lack of repair.
  if (serving.pendingRepair!==false || serving.trustState!=="trusted" || serving.canServeWarehouse!==true ||
      serving.productionMode!=="auto" || !["ledger","warehouse"].includes(serving.preferredSource??"") ||
      serving.divergence?.withinThreshold!==true) return run("repair_or_untrusted");
  const ledger=serving.divergence?.ledgerConsistency;
  if (serving.preferredSource==="ledger" || ledger!=null) {
    if (!ledger || typeof ledger!=="object" ||
      (ledger as Record<string,unknown>).withinThreshold!==true) return run("repair_or_untrusted");
  }
  const assessed=instant(serving.assessedAt);
  if (assessed==null || assessed<succeeded || assessed>input.nowMs ||
      instant(serving.ordersRecentSyncedAt)!==succeeded ||
      serving.ordersRecentCursorTimestamp!==recent.cursorTimestamp ||
      serving.ordersRecentCursorValue!==recent.cursorValue) return run("serving_unproven");
  if (requirement.kind==="required" && historical &&
      (serving.ordersHistoricalReadyThroughDate!==historical.readyThroughDate ||
       serving.ordersHistoricalTargetEnd!==historical.historicalTargetEnd ||
       instant(serving.ordersHistoricalSyncedAt)!==instant(historical.latestSuccessfulSyncAt))) return run("serving_unproven");

  return {defer:true,reason:"healthy_exact_full_window_cooldown",dueAt:new Date(started+HEALTHY_SHOPIFY_PERIODIC_INTERVAL_MS).toISOString()};
}

/** A testable control-flow seam: a deferral must never call the existing sync
 * callback (the only place provider requests, receipts, or writes would occur).
 * No production call site uses this prototype. */
export async function runPrototypePeriodicShopifySync<T>(
  input: HealthyShopifyPeriodicInput,
  runOriginalSync:()=>Promise<T>,
): Promise<{deferred:true;decision:Extract<HealthyShopifyPeriodicDecision,{defer:true}>}|{deferred:false;result:T}> {
  const decision=decideHealthyShopifyPeriodicCadence(input);
  if (decision.defer) return {deferred:true,decision};
  return {deferred:false,result:await runOriginalSync()};
}
