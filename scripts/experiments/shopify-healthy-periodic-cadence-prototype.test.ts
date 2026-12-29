import { describe, expect, it, vi } from "vitest";
import {
  decideHealthyShopifyPeriodicCadence,
  runPrototypePeriodicShopifySync,
  type HealthyShopifyPeriodicInput,
} from "./shopify-healthy-periodic-cadence-prototype";

const recentWindow={startDate:"2026-12-01",endDate:"2026-12-07"};
const historicalWindow={startDate:"2025-12-07",endDate:"2026-12-06"};
const start="2026-12-07T12:00:00.000Z", success="2026-12-07T12:06:30.000Z";
const cursor="2026-12-07T11:59:00.000Z";
const historicSync="2026-12-07T11:00:00.000Z";
const scope={ businessId:"fixture",providerAccountId:"fixture.myshopify.com" };
function healthy():HealthyShopifyPeriodicInput {
  return {enabled:true,providerScope:"shopify",caller:"worker_periodic",firstAttemptInProcess:false,
    fullRecentAndHistoricalRequested:true,materializationRequested:true,
    businessId:scope.businessId,shopId:scope.providerAccountId,connectionGeneration:"4:connected",shopTimeZone:"Europe/Istanbul",
    nowMs:Date.parse("2026-12-07T12:09:00.000Z"), recentWindow,
    historical:{kind:"required",window:historicalWindow},
    ordersRecent:{...scope,syncTarget:"commerce_orders_recent",latestSyncStatus:"succeeded",
      lastError:null,latestSuccessfulSyncWindowStart:recentWindow.startDate,
      latestSuccessfulSyncWindowEnd:recentWindow.endDate,latestSyncWindowStart:recentWindow.startDate,
      latestSyncWindowEnd:recentWindow.endDate,readyThroughDate:recentWindow.endDate,
      cursorTimestamp:cursor,cursorValue:cursor,latestSuccessfulSyncAt:success,
      lastResultSummary:{periodicOrderCompletion:{contract:"shopify_worker_full_window.v1",
        connectionGeneration:"4:connected",shopTimeZone:"Europe/Istanbul",startedAt:start,orderWindowMeasured:true},returnsWindowMeasured:false}},
    ordersHistorical:{...scope,syncTarget:"commerce_orders_historical",latestSyncStatus:"ready",
      lastError:null,historicalTargetStart:historicalWindow.startDate,historicalTargetEnd:historicalWindow.endDate,
      readyThroughDate:historicalWindow.endDate,cursorValue:historicalWindow.endDate,latestSuccessfulSyncAt:historicSync},
    serving:{...scope,canaryKey:"overview_shopify:2026-12-01:2026-12-07:shop_local",timeZoneBasis:"shop_local",...recentWindow,assessedAt:"2026-12-07T12:07:00.000Z",
      preferredSource:"ledger",productionMode:"auto",trustState:"trusted",canServeWarehouse:true,pendingRepair:false,
      ordersRecentSyncedAt:success,ordersRecentCursorTimestamp:cursor,ordersRecentCursorValue:cursor,
      ordersHistoricalReadyThroughDate:historicalWindow.endDate,ordersHistoricalTargetEnd:historicalWindow.endDate,
      ordersHistoricalSyncedAt:historicSync,divergence:{withinThreshold:true,ledgerConsistency:{withinThreshold:true}}}
  };
}

describe("local Shopify healthy-periodic policy prototype",()=>{
  it("defers only a proven same-grant full-window refresh before 10min from start and performs no sync callback",async()=>{
    const sync=vi.fn().mockResolvedValue({success:true});
    const decision=decideHealthyShopifyPeriodicCadence(healthy());
    expect(decision).toEqual({defer:true,reason:"healthy_exact_full_window_cooldown",dueAt:"2026-12-07T12:10:00.000Z"});
    expect(await runPrototypePeriodicShopifySync(healthy(),sync)).toEqual({deferred:true,decision});
    expect(sync).not.toHaveBeenCalled();
  });
  it("is not activated by default",()=>{
    const x=healthy();delete x.enabled;
    expect(decideHealthyShopifyPeriodicCadence(x)).toEqual({defer:false,reason:"policy_disabled"});
  });
  it.each([
    ["first worker attempt",(x:HealthyShopifyPeriodicInput)=>{x.firstAttemptInProcess=true;}],
    ["new grant/reconnect",x=>{x.connectionGeneration="5:connected";}],
    ["missing generation",x=>{x.connectionGeneration=null;}],
    ["changed shop timezone",x=>{x.shopTimeZone="UTC";}],
    ["unknown shop timezone",x=>{x.shopTimeZone=null;}],
    ["other provider",x=>{x.providerScope="meta";}],
    ["Google",x=>{x.providerScope="google_ads";}],
    ["cron",x=>{x.caller="cron";}],
    ["manual",x=>{x.caller="manual";}],
    ["webhook",x=>{x.caller="webhook";}],
    ["bootstrap",x=>{x.caller="bootstrap";}],
    ["repair",x=>{x.caller="repair";}],
    ["recent only",x=>{x.fullRecentAndHistoricalRequested=false;}],
    ["materialization off",x=>{x.materializationRequested=false;}],
    ["failed recent",x=>{x.ordersRecent!.latestSyncStatus="failed";}],
    ["running recent",x=>{x.ordersRecent!.latestSyncStatus="running";}],
    ["order error",x=>{x.ordersRecent!.lastError="provider_failed";}],
    ["missing receipt",x=>{x.ordersRecent=null;}],
    ["unknown legacy receipt",x=>{x.ordersRecent!.lastResultSummary={};}],
    ["partial order measurement",x=>{x.ordersRecent!.lastResultSummary={periodicOrderCompletion:{contract:"shopify_worker_full_window.v1",connectionGeneration:"4:connected",shopTimeZone:"Europe/Istanbul",startedAt:start,orderWindowMeasured:false}};}],
    ["different account",x=>{x.ordersRecent!.providerAccountId="other";}],
    ["different business",x=>{x.ordersRecent!.businessId="other";}],
    ["narrow webhook attempt",x=>{x.ordersRecent!.latestSyncWindowStart="2026-12-05";}],
    ["wrong retained window",x=>{x.ordersRecent!.latestSuccessfulSyncWindowStart="2026-12-05";}],
    ["day rollover",x=>{x.recentWindow={startDate:"2026-12-02",endDate:"2026-12-08"};}],
    ["stale interval",x=>{x.nowMs=Date.parse("2026-12-07T12:10:00.000Z");}],
    ["future success",x=>{x.ordersRecent!.latestSuccessfulSyncAt="2026-12-07T12:20:00.000Z";}],
    ["missing historical",x=>{x.ordersHistorical=null;}],
    ["unknown historical need",x=>{x.historical={kind:"unknown"};}],
    ["historical unfinished",x=>{x.ordersHistorical!.readyThroughDate="2026-12-02";}],
    ["historical repair running",x=>{x.ordersHistorical!.latestSyncStatus="running";}],
    ["historical failed with retained coverage",x=>{x.ordersHistorical!.latestSyncStatus="failed";}],
    ["historical target shifted",x=>{x.historical={kind:"required",window:{startDate:"2025-12-08",endDate:"2026-12-07"}};}],
    ["missing serving state/read error",x=>{x.serving=null;}],
    ["pending webhook repair",x=>{x.serving!.pendingRepair=true;}],
    ["unknown repair state",x=>{delete x.serving!.pendingRepair;}],
    ["live fallback",x=>{x.serving!.trustState="live_fallback";}],
    ["forced warehouse override",x=>{x.serving!.productionMode="force_warehouse";}],
    ["failed reconciliation",x=>{x.serving!.divergence={withinThreshold:false};}],
    ["failed ledger consistency",x=>{x.serving!.divergence={withinThreshold:true,ledgerConsistency:{withinThreshold:false}};}],
    ["serving stale receipt",x=>{x.serving!.ordersRecentSyncedAt="2026-12-07T12:02:00.000Z";}],
    ["serving stale cursor",x=>{x.serving!.ordersRecentCursorValue="2026-12-07T10:00:00.000Z";}],
    ["serving stale assessment",x=>{x.serving!.assessedAt="2026-12-07T12:02:00.000Z";}],
    ["serving wrong historical receipt",x=>{x.serving!.ordersHistoricalTargetEnd="2026-12-04";}],
    ["serving wrong window",x=>{x.serving!.startDate="2026-12-05";}],
    ["serving wrong basis",x=>{x.serving!.timeZoneBasis="utc";}],
    ["serving wrong key",x=>{x.serving!.canaryKey="other";}],
  ] as Array<[string,(x:HealthyShopifyPeriodicInput)=>void]>)("bypasses on %s",async(_label,mutate)=>{
    const x=healthy();mutate(x);
    expect(decideHealthyShopifyPeriodicCadence(x).defer).toBe(false);
    const sync=vi.fn().mockResolvedValue({success:false,reason:"fixture"});
    expect(await runPrototypePeriodicShopifySync(x,sync)).toEqual({deferred:false,result:{success:false,reason:"fixture"}});
    expect(sync).toHaveBeenCalledTimes(1);
  });
  it("permits exact healthy limited-scope order receipt when historical permission is explicitly absent",()=>{
    const x=healthy();x.historical={kind:"not_required",reason:"missing_read_all_orders_scope"};x.ordersHistorical=null;
    expect(decideHealthyShopifyPeriodicCadence(x).defer).toBe(true);
  });
});
