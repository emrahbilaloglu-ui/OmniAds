import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Client } from "pg";
import { GET as readCurrentEvidence } from "@/app/api/creatives/decision-engine-v3/evidence/route";
import { attachSessionCookie, createSession } from "@/lib/auth";
import { getDb, resetDbClientCache, type DbClient } from "@/lib/db";
import { DECISION_ORIGIN_AD_EXECUTION_CONTRACT_VERSION } from "@/lib/creative-decision-engine/execution-safety";
import type { EngineV3Flags } from "@/lib/creative-decision-engine/feature-flags";
import { runAdCalibrationJob } from "@/lib/creative-decision-engine/jobs/ad-calibration-job";
import { runAdDecisionsJob } from "@/lib/creative-decision-engine/jobs/ad-decisions-job";
import {
  NATIVE_PUBLICATION_SURFACES, readNativePublicationObservation, verifyNativePublicationAction,
  verifyNativePublicationRead, type NativePublicationActionScope, type NativePublicationScope,
} from "@/lib/creative-decision-engine/jobs/native-publication-authority";
import { NATIVE_AD_ENGINE_VERSION } from "@/lib/creative-decision-engine/types";
import { pauseAd } from "@/lib/meta/ads-write";
import { persistMetaEntityObservation } from "@/lib/meta/entity-state-history";
import { createMetaFinalizationCompletenessProof } from "@/lib/meta/finalization-proof";
import {
  createMetaAuthoritativeSliceVersion, createMetaAuthoritativeSourceManifest,
  publishMetaAuthoritativeSliceVersion, replaceMetaAdDailySlice, upsertMetaAdSetDailyRows,
  upsertMetaCampaignDailyRows,
} from "@/lib/meta/warehouse";
import type { MetaAdDailyRow } from "@/lib/meta/warehouse-types";

const DATABASE = "adsecute_migrations_from_zero";
const AD_COUNT = 50;
const FACT_DAYS = 7;
const CAMPAIGN = "publication-fact-campaign";
const AD_SET = "publication-fact-adset";
const AD = "publication-fact-ad-1";
const CREATIVE = "publication-fact-creative-1";
const TEST_TOKEN = "synthetic-no-network";

type Fixture = Omit<NativePublicationScope, "cutoff"> & { ownerId: string; yesterday: string };
type Publication = { status: string; fingerprint: string | null };

async function seed(client: Client): Promise<Fixture> {
  const businessId = randomUUID();
  const ownerId = randomUUID();
  const providerAccountRefId = randomUUID();
  const providerAccountId = `act_${BigInt(`0x${providerAccountRefId.replaceAll("-", "").slice(0, 15)}`)}`;
  const { rows: [day] } = await client.query<{ today: string; yesterday: string }>(`SELECT
    to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD') AS today,
    to_char((statement_timestamp() AT TIME ZONE 'UTC')::date-1,'YYYY-MM-DD') AS yesterday`);
  assert(day);
  const ids = [businessId, providerAccountRefId, providerAccountId, day.today];
  await client.query("INSERT INTO users (id,name,email,password_hash) VALUES ($1,'Synthetic publisher',$2,'unused')",
    [ownerId, `${ownerId}@example.invalid`]);
  await client.query("INSERT INTO businesses (id,name,owner_id) VALUES ($1,'Publication fact fixture',$2)", [businessId, ownerId]);
  await client.query(`INSERT INTO memberships (user_id,business_id,role,status) VALUES ($1,$2,'admin','active')
    ON CONFLICT (user_id,business_id) DO UPDATE SET role='admin',status='active'`, [ownerId, businessId]);
  await client.query(`INSERT INTO provider_accounts (id,provider,external_account_id,account_name,timezone,currency)
    VALUES ($1,'meta',$2,'Synthetic publisher','UTC','USD')`, [providerAccountRefId, providerAccountId]);
  await client.query(`INSERT INTO business_provider_accounts
    (business_id,provider,provider_account_ref_id,provider_account_id,position,is_selected)
    VALUES ($1,'meta',$2,$3,0,TRUE)`, ids.slice(0, 3));
  await client.query(`WITH connection AS (
    INSERT INTO provider_connections (business_id,provider,status,connection_generation)
    VALUES ($1,'meta','connected',1) RETURNING id
  ) INSERT INTO integration_credentials (provider_connection_id,access_token)
    SELECT id,$2 FROM connection`, [businessId, TEST_TOKEN]);
  await client.query(`INSERT INTO meta_automation_business_controls
    (business_id,kill_switch_engaged,auto_execution_enabled,readiness_tier,guardrails_json)
    VALUES ($1,FALSE,FALSE,'manual_review','{"dryRunOnly":false}'::jsonb)`, [businessId]);

  await client.query(`WITH manifests AS (
    INSERT INTO meta_authoritative_source_manifests
      (business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,account_timezone,
       source_kind,source_window_kind,run_id,fetch_status,source_spend,completed_at,created_at,updated_at)
    SELECT $1::text,$1::uuid,$2::uuid,$3,$4::date-n,'account_daily','UTC','finalize_day','historical',
      gen_random_uuid()::text,'completed',CASE WHEN n<=$6 THEN $7*100 ELSE 0 END,
      (($4::date-n+1)::timestamp AT TIME ZONE 'UTC'),(($4::date-n+1)::timestamp AT TIME ZONE 'UTC'),
      (($4::date-n+1)::timestamp AT TIME ZONE 'UTC')
    FROM generate_series(1,89) n RETURNING *
  ), slices AS (
    INSERT INTO meta_authoritative_slice_versions
      (business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,manifest_id,candidate_version,
       state,truth_state,validation_status,status,staged_row_count,aggregated_spend,source_run_id,published_at,created_at,updated_at)
    SELECT m.business_id,m.business_ref_id,m.provider_account_ref_id,m.provider_account_id,m.day,g.surface,m.id,1,
      'finalized_verified','finalized','passed','published',
      CASE WHEN m.day<$4::date-$6 THEN 0 WHEN g.surface='ad_daily' THEN $7 ELSE 1 END,m.source_spend,m.run_id,
      m.completed_at,m.completed_at,m.completed_at FROM manifests m CROSS JOIN unnest($5::text[]) g(surface) RETURNING *
  ) INSERT INTO meta_authoritative_publication_pointers
    (business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,active_slice_version_id,
     published_by_run_id,publication_reason,published_at,created_at,updated_at)
  SELECT business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,id,source_run_id,
    'authoritative_finalize',published_at,created_at,updated_at FROM slices`, [
    ...ids, NATIVE_PUBLICATION_SURFACES, FACT_DAYS, AD_COUNT,
  ]);

  await client.query(`INSERT INTO meta_campaign_daily
    (business_id,business_ref_id,provider_account_ref_id,provider_account_id,date,campaign_id,account_timezone,account_currency,
     objective,spend,source_run_id,finalized_at,created_at,updated_at)
    SELECT m.business_id,m.business_ref_id,m.provider_account_ref_id,m.provider_account_id,m.day,$4,'UTC','USD',
      'OUTCOME_SALES',m.source_spend,m.run_id,m.completed_at,m.completed_at,m.completed_at
    FROM meta_authoritative_source_manifests m WHERE m.business_ref_id=$1 AND m.day >= $2::date-$3::int`,
  [businessId, day.today, FACT_DAYS, CAMPAIGN]);
  await client.query(`INSERT INTO meta_adset_daily
    (business_id,business_ref_id,provider_account_ref_id,provider_account_id,date,campaign_id,adset_id,account_timezone,account_currency,
     optimization_goal,custom_event_type,spend,source_run_id,finalized_at,created_at,updated_at)
    SELECT m.business_id,m.business_ref_id,m.provider_account_ref_id,m.provider_account_id,m.day,$4,$5,'UTC','USD',
      'OFFSITE_CONVERSIONS','PURCHASE',m.source_spend,m.run_id,m.completed_at,m.completed_at,m.completed_at
    FROM meta_authoritative_source_manifests m WHERE m.business_ref_id=$1 AND m.day >= $2::date-$3::int`,
  [businessId, day.today, FACT_DAYS, CAMPAIGN, AD_SET]);
  await client.query(`INSERT INTO meta_ad_daily
    (business_id,business_ref_id,provider_account_ref_id,provider_account_id,date,campaign_id,adset_id,ad_id,ad_status,
     account_timezone,account_currency,spend,impressions,clicks,link_clicks,reach,frequency,conversions,revenue,roas,
     source_run_id,finalized_at,created_at,updated_at,payload_json)
    SELECT m.business_id,m.business_ref_id,m.provider_account_ref_id,m.provider_account_id,m.day,$4,$5,
      'publication-fact-ad-'||n,'ACTIVE','UTC','USD',100,1000,20,15,900,1.11,2,180,1.8,
      m.run_id,m.completed_at,m.completed_at,m.completed_at,
      '{"actions":[{"action_type":"purchase","value":"2"},{"action_type":"link_click","value":"15"}]}'::jsonb
    FROM meta_authoritative_source_manifests m CROSS JOIN generate_series(1,$6) n
    WHERE m.business_ref_id=$1 AND m.day >= $2::date-$3::int`,
  [businessId, day.today, FACT_DAYS, CAMPAIGN, AD_SET, AD_COUNT]);

  const observedAt = new Date().toISOString();
  await persistMetaEntityObservation({
    businessId, providerAccountId, entityType: "ad", endpoint: "ad_configs", observedAt, capturedAt: observedAt,
    completeness: "complete", pageCount: 1, providerRowCount: AD_COUNT,
    states: Array.from({ length: AD_COUNT }, (_, index) => ({
      businessId, providerAccountId, entityType: "ad", entityId: `publication-fact-ad-${index + 1}`,
      adId: `publication-fact-ad-${index + 1}`, creativeId: `publication-fact-creative-${index + 1}`,
      campaignId: CAMPAIGN, adsetId: AD_SET, configuredStatus: "ACTIVE", effectiveStatus: "ACTIVE",
      observedAt, presence: "present", learningSource: "not_observed", budgetOrigin: "not_observed", fieldCoverage: {},
    })),
  });
  return { businessId, ownerId, providerAccountRefId, providerAccountId, asOfDate: day.today, yesterday: day.yesterday };
}

async function writeTodayParents(client: Client, fixture: Fixture) {
  const { businessId, providerAccountId, providerAccountRefId, asOfDate: date } = fixture;
  // The single-day Meta dashboard writers use these same upserts without a run.
  // The parent IDs match the closed days' ads, but no ad fact exists today.
  const parent = { businessId, providerAccountId, date, campaignId: CAMPAIGN, accountTimezone: "UTC", accountCurrency: "USD",
    spend: 5000, impressions: 1000, clicks: 20, reach: 900, frequency: 1.11, conversions: 0, revenue: 0, roas: 0,
    cpa: null, ctr: 2, cpc: 250, sourceSnapshotId: null, optimizationGoal: "OFFSITE_CONVERSIONS",
    bidStrategyType: null, bidStrategyLabel: null, manualBidAmount: null, bidValue: null, bidValueFormat: null,
    dailyBudget: null, lifetimeBudget: null, isBudgetMixed: false, isConfigMixed: false,
    isOptimizationGoalMixed: false, isBidStrategyMixed: false, isBidValueMixed: false };
  await upsertMetaCampaignDailyRows([{ ...parent, campaignNameCurrent: null, campaignNameHistorical: null,
    campaignStatus: "ACTIVE", objective: "OUTCOME_SALES", buyingType: null }]);
  await upsertMetaAdSetDailyRows([{ ...parent, adsetId: AD_SET, adsetNameCurrent: null, adsetNameHistorical: null,
    adsetStatus: "ACTIVE" }]);

  for (const table of ["meta_campaign_daily", "meta_adset_daily"]) {
    const { rows } = await client.query(`SELECT source_run_id,source_snapshot_id,truth_state,truth_version,validation_status,finalized_at FROM ${table}
      WHERE business_ref_id=$1 AND provider_account_ref_id=$2 AND date=$3::date`, [businessId, providerAccountRefId, date]);
    assert.deepEqual(rows, [{ source_run_id: null, source_snapshot_id: null, truth_state: "finalized", truth_version: 1,
      validation_status: "passed", finalized_at: null }]);
  }
}

async function seedConfig(client: Client, fixture: Fixture) {
  const { businessId, providerAccountRefId, providerAccountId, asOfDate } = fixture;
  const { rows: observations } = await client.query<{ captured_at: string; provider_update: string }>(`SELECT
    to_char(observed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS captured_at,
    to_char(($1::date-30),'YYYY-MM-DD')||'T00:00:00+0000' AS provider_update
    FROM (SELECT (($1::date-n)::timestamp AT TIME ZONE 'UTC')+interval '12 hours' AS observed
          FROM generate_series(1,$2) n UNION ALL SELECT clock_timestamp()) entry`, [asOfDate, FACT_DAYS]);
  for (const time of observations) {
    const { captured_at: capturedAt, provider_update: updatedTime } = time;
    await client.query(`INSERT INTO meta_campaign_config_history
      (business_id,provider_account_id,campaign_id,objective,optimization_goal,custom_event_type,config_fingerprint,captured_at,created_at)
      VALUES ($1,$2,$3,'OUTCOME_SALES','OFFSITE_CONVERSIONS','PURCHASE','owned-campaign-config',$4,$4)`, [businessId, providerAccountId, CAMPAIGN, capturedAt]);
    await client.query(`INSERT INTO meta_adset_config_history
      (business_id,provider_account_id,adset_id,optimization_goal,custom_event_type,promoted_object_json,config_fingerprint,captured_at,created_at)
      VALUES ($1,$2,$3,'OFFSITE_CONVERSIONS','PURCHASE','{"custom_event_type":"PURCHASE"}'::jsonb,'owned-adset-config',$4,$4)`,
    [businessId, providerAccountId, AD_SET, capturedAt]);
    const config = [
      { endpoint: "campaign_configs", scope: "campaign", fields: "id,objective,updated_time",
        payload: { id: CAMPAIGN, objective: "OUTCOME_SALES", updated_time: updatedTime } },
      { endpoint: "adset_configs", scope: "adset", fields: "id,optimization_goal,promoted_object,updated_time",
        payload: { id: AD_SET, optimization_goal: "OFFSITE_CONVERSIONS", promoted_object: { custom_event_type: "PURCHASE" }, updated_time: updatedTime } },
    ];
    for (const field of config) {
      const requestContext = { fields: field.fields, pagination: { complete: true, termination: "natural_end", pageCount: 1 },
        rowObservedAtByEntityId: { [field.payload.id]: capturedAt } };
      const payload = JSON.stringify([field.payload]);
      await client.query(`WITH raw AS (
        INSERT INTO meta_raw_snapshots (business_id,business_ref_id,provider_account_id,provider_account_ref_id,
          endpoint_name,entity_scope,status,provider_http_status,request_context,payload_json,payload_hash,start_date,end_date,fetched_at)
        VALUES ($1::text,$1::uuid,$2,$8,$3,$4,'fetched',200,$5::jsonb,$6::jsonb,$9,
          ($7::timestamptz AT TIME ZONE 'UTC')::date,($7::timestamptz AT TIME ZONE 'UTC')::date,$7::timestamptz) RETURNING id
      ) INSERT INTO meta_raw_snapshot_observations (snapshot_id,business_id,provider_account_id,endpoint_name,entity_scope,
        status,provider_http_status,request_context,observed_at,first_observed_at,last_observed_at,run_id)
      SELECT raw.id,$1,$2,$3,$4,'fetched',200,$5::jsonb,$7::timestamptz,$7::timestamptz,$7::timestamptz,$10 FROM raw`,
      [businessId, providerAccountId, field.endpoint, field.scope, requestContext, payload, capturedAt,
        providerAccountRefId, createHash("sha256").update(payload).digest("hex"), randomUUID()]);
    }
  }
}

function replaceUnpublishedFacts(fixture: Fixture, sourceRunId: string, count = AD_COUNT, spend = 135, date = fixture.yesterday) {
  const { businessId, providerAccountId } = fixture;
  const rows: MetaAdDailyRow[] = Array.from({ length: count }, (_, index) => ({
    businessId, providerAccountId, date, sourceRunId, sourceSnapshotId: null, accountTimezone: "UTC", accountCurrency: "USD",
    campaignId: CAMPAIGN, adsetId: AD_SET, adId: `publication-fact-ad-${index + 1}`, adStatus: "ACTIVE",
    adNameCurrent: null, adNameHistorical: null, spend, impressions: 1000, clicks: 20, linkClicks: 15,
    reach: 900, frequency: 1.11, conversions: 2, revenue: 180, roas: 180 / spend, cpa: spend / 2, ctr: 2, cpc: spend / 20,
    truthState: "finalized", validationStatus: "passed", finalizedAt: new Date().toISOString(),
    payloadJson: { actions: [{ action_type: "purchase", value: "2" }, { action_type: "link_click", value: "15" }] },
  }));
  return replaceMetaAdDailySlice({ slice: { businessId, providerAccountId, date }, rows,
    proof: createMetaFinalizationCompletenessProof({ businessId, providerAccountId, date, scope: "ad", sourceRunId,
      complete: true, validationStatus: "passed" }) });
}

async function recordPublication(fixture: Fixture, sourceRunId: string, adCount: number, spendPerAd: number, complete: boolean) {
  const { businessId, providerAccountId, yesterday: day } = fixture;
  const key = { businessId, providerAccountId, day };
  const spend = adCount * spendPerAd;
  const manifest = await createMetaAuthoritativeSourceManifest({ ...key,
    surface: "account_daily", accountTimezone: "UTC", sourceKind: "finalize_day", sourceWindowKind: "d_minus_1",
    runId: sourceRunId, fetchStatus: complete ? "completed" : "failed", sourceSpend: spend,
    completedAt: new Date().toISOString(),
  });
  assert(manifest?.id);
  for (const surface of complete ? NATIVE_PUBLICATION_SURFACES : ["ad_daily"] as const) {
    const slice = await createMetaAuthoritativeSliceVersion({ ...key, surface, manifestId: manifest.id,
      state: complete ? "finalizing" : "failed", status: complete ? "staging" : "failed",
      truthState: "finalized", validationStatus: complete ? "pending" : "failed", sourceRunId,
      stagedRowCount: surface === "ad_daily" ? adCount : 1, aggregatedSpend: spend,
    });
    assert(slice?.id);
    if (complete) {
      await publishMetaAuthoritativeSliceVersion({ ...key, surface, sliceVersionId: slice.id,
        publishedByRunId: sourceRunId, publicationReason: "authoritative_finalize" });
    }
  }
}

async function readProducedAd(db: DbClient, fixture: Fixture, jobRunId: string) {
  const [snapshot] = await db.query<{ id: string; evaluation_id: string; input_hash: string; decision_hash: string; spend: number }>(`
    SELECT s.id::text,s.evaluation_id::text,s.input_hash,s.decision_hash,(e.creative_input_json->>'spend')::float8 AS spend
    FROM engine_v3_ad_decision_snapshots_daily s JOIN engine_v3_ad_decision_evaluations e ON e.id=s.evaluation_id
    WHERE s.business_ref_id=$1 AND s.job_run_id=$2 AND s.ad_id=$3`, [fixture.businessId, jobRunId, AD]);
  assert(snapshot, "the real producer must persist the selected Ad snapshot and evaluation");
  const scope: NativePublicationActionScope = { ...fixture, jobRunId, snapshotId: snapshot.id, evaluationId: snapshot.evaluation_id,
    adId: AD, inputHash: snapshot.input_hash, decisionHash: snapshot.decision_hash };
  return { scope, spend: snapshot.spend };
}

async function runProducers(fixture: Fixture) {
  const { businessId, asOfDate: asOf } = fixture;
  const defaults = { enabled: true, shadowOnly: true, surfaceVisible: false };
  const flags: EngineV3Flags = { ...defaults, businessId, presetOverride: null, envDefaults: defaults,
    source: { enabled: "env", shadowOnly: "env", surfaceVisible: "env", presetOverride: null } };
  const runtime = { resolveFlags: async () => flags, businessGuard: async () => null };
  const calibration = await runAdCalibrationJob({ businessId, asOf }, { ...runtime, resolveObservedAov: async () => undefined });
  assert.equal(calibration.status, "success", `actual calibration: ${calibration.errorMessage ?? calibration.status}`);
  const decisions = await runAdDecisionsJob({ businessId, asOf }, runtime);
  assert.equal(decisions.status, "success", `actual Ad decisions: ${decisions.errorMessage ?? decisions.status}`);
  const db = getDb();
  const [receipt] = await db.query<{
    calibration: { generation_content_hash: string; source_publication: Publication };
    decision: { status: string; source_publication: Publication };
  }>(`SELECT
    calibration.error_json#>'{metadata,batches,0}' AS calibration,
    decision.error_json#>'{metadata,source_publication_receipts,0}' AS decision
    FROM engine_v3_job_runs calibration JOIN engine_v3_job_runs decision ON decision.dependency_run_id=calibration.id
    WHERE calibration.id=$1 AND decision.id=$2`, [calibration.jobRunId, decisions.jobRunId]);
  assert(receipt?.calibration && receipt?.decision, "the real producers must persist linked source receipts");
  return { ...receipt, ...await readProducedAd(db, fixture, decisions.jobRunId) };
}

async function callEvidenceRoute(scope: NativePublicationActionScope, cookie: string) {
  const params = new URLSearchParams({ businessId: scope.businessId, providerAccountId: scope.providerAccountId,
    adId: scope.adId, asOf: scope.asOfDate, clickedJobRunId: scope.jobRunId, clickedSnapshotId: scope.snapshotId,
    clickedEvaluationId: scope.evaluationId, clickedProviderAccountRefId: scope.providerAccountRefId,
    clickedInputHash: scope.inputHash, clickedDecisionHash: scope.decisionHash });
  const response = await readCurrentEvidence(new NextRequest(`http://localhost/api/creatives/decision-engine-v3/evidence?${params}`, {
    headers: { cookie },
  }));
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  return { status: response.status, body: await response.json() };
}

async function verifyAdapterRefusal(fixture: Fixture, scope: NativePublicationActionScope) {
  const previousFetch = globalThis.fetch;
  const methods: string[] = [];
  let replaced = false;
  // Trap every attempted request. No network transport is reachable in the fixture.
  globalThis.fetch = async (_input, request) => {
    const method = request?.method ?? "GET";
    methods.push(method);
    assert.equal(method, "GET", "an unacknowledged Ad slice must never be sent to the provider");
    return Response.json({ id: AD, account_id: fixture.providerAccountId.slice(4), status: "ACTIVE", effective_status: "ACTIVE",
      creative: { id: CREATIVE }, campaign: { id: CAMPAIGN, status: "ACTIVE", effective_status: "ACTIVE" },
      adset: { id: AD_SET, status: "ACTIVE", effective_status: "ACTIVE" } });
  };
  try {
    const result = await pauseAd({ businessId: fixture.businessId, providerAccountId: fixture.providerAccountId,
      accessToken: TEST_TOKEN, connectionGeneration: "1:connected" }, AD, {
      beforeMutationAttempt: async () => {
        // The previously unused parents now share a day and entity IDs with a real Ad fact.
        await replaceUnpublishedFacts(fixture, randomUUID(), 1, 135, fixture.asOfDate);
        replaced = true;
      },
      nativePublication: { scope, request: { contractVersion: DECISION_ORIGIN_AD_EXECUTION_CONTRACT_VERSION,
        businessId: fixture.businessId, providerAccountId: fixture.providerAccountId, snapshotId: scope.snapshotId,
        evaluationId: scope.evaluationId, adId: AD, creativeId: CREATIVE, decisionHash: scope.decisionHash,
        engineVersion: NATIVE_AD_ENGINE_VERSION, idempotencyKey: "synthetic-fact-proof", action: "pause" } },
    });
    assert(replaced, `the real adapter must reach the staged replacement: ${JSON.stringify(result)}`);
    assert(!result.ok);
    assert.equal(result.error.code, "native_publication_unavailable");
    assert.equal(result.providerMutationAttempted, false);
    assert.deepEqual(methods, ["GET"]);
  } finally {
    globalThis.fetch = previousFetch;
  }
}

/** This entry point belongs to the disposable PostgreSQL migration harness. */
export async function verifyNativePublicationFactProducerSeam(databaseUrl: string): Promise<void> {
  const url = new URL(databaseUrl);
  const port = Number(url.port);
  assert(url.hostname === "127.0.0.1" && url.pathname === `/${DATABASE}` && port > 1024 && ![5432, 15432].includes(port));
  const client = new Client({ connectionString: url.href });
  const env = { DATABASE_URL: url.href, DATABASE_URL_UNPOOLED: url.href, META_AUTOMATION_LIVE_WRITES: "true",
    DECISION_ENGINE_V3_ENABLED: "true", ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED: "true",
    ENGINE_V3_NATIVE_PUBLICATION_READ_GATE_ENABLED: "true", ENGINE_V3_NATIVE_PUBLICATION_ACTION_GATE_ENABLED: "true" };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  await client.connect();
  try {
    const { rows: [server] } = await client.query(`SELECT current_database() AS database, current_setting('data_directory') AS directory,
      host(inet_server_addr()) AS address, inet_server_port() AS port, current_setting('server_version_num')::int / 10000 AS major`);
    assert(server?.database === DATABASE && server.address === "127.0.0.1" && server.port === port && server.major === 16 &&
      /\/adsecute-ephemeral-pg-[^/]+\/data$/.test(server.directory), "requires the owned migrated PostgreSQL 16 cluster");
    Object.assign(process.env, env);
    resetDbClientCache();
    const db = getDb();
    const fixture = await seed(client);
    await seedConfig(client, fixture);
    const requestScope = { ...fixture, cutoff: new Date().toISOString() };
    const beforeParents = await readNativePublicationObservation(db, requestScope);
    assert.equal(beforeParents.status, "observed");
    await writeTodayParents(client, fixture);
    assert.deepEqual(await readNativePublicationObservation(db, { ...requestScope, cutoff: new Date().toISOString() }), beforeParents,
      "unpublished parents with matching Ad IDs on older dates must preserve the selected publication fingerprint");
    const baseline = await runProducers(fixture);
    assert.equal(baseline.calibration.source_publication.status, "observed");
    assert.equal(baseline.decision.status, "matched");
    assert.equal(baseline.spend, 700);
    assert.equal(await verifyNativePublicationRead(db, baseline.scope), null);
    assert.equal(await verifyNativePublicationAction(db, baseline.scope), null);

    const session = await createSession({ userId: fixture.ownerId, activeBusinessId: fixture.businessId });
    const cookieResponse = new NextResponse();
    attachSessionCookie(cookieResponse, session.token, session.expiresAt);
    const cookie = cookieResponse.headers.get("set-cookie")?.split(";", 1)[0];
    assert(cookie);
    const evidence = await callEvidenceRoute(baseline.scope, cookie);
    assert.equal(evidence.status, 200, JSON.stringify(evidence.body));
    assert.equal(evidence.body.status, "available");
    assert.equal(evidence.body.lineage.snapshot.id, baseline.scope.snapshotId);
    assert.equal(evidence.body.lineage.evaluation.id, baseline.scope.evaluationId);

    await verifyAdapterRefusal(fixture, baseline.scope);
    const refused = await callEvidenceRoute(baseline.scope, cookie);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.reason, "native_publication_unavailable");
    const deleted = await client.query(`DELETE FROM meta_ad_daily WHERE business_ref_id=$1 AND provider_account_ref_id=$2
      AND date=$3::date AND ad_id=$4`, [fixture.businessId, fixture.providerAccountRefId, fixture.asOfDate, AD]);
    assert.equal(deleted.rowCount, 1);
    assert.equal((await callEvidenceRoute(baseline.scope, cookie)).status, 200);

    for (const table of ["meta_campaign_daily", "meta_adset_daily"]) {
      const target = [fixture.businessId, fixture.providerAccountRefId, fixture.yesterday];
      const original = await client.query<{ source_run_id: string }>(`SELECT source_run_id FROM ${table}
        WHERE business_ref_id=$1 AND provider_account_ref_id=$2 AND date=$3::date`, target);
      assert.equal(original.rowCount, 1);
      assert(original.rows[0]?.source_run_id);
      await client.query(`UPDATE ${table} SET source_run_id=$4
        WHERE business_ref_id=$1 AND provider_account_ref_id=$2 AND date=$3::date`, [...target, randomUUID()]);
      assert.equal(await verifyNativePublicationRead(db, baseline.scope), "native_publication_unavailable");
      assert.equal(await verifyNativePublicationAction(db, baseline.scope), "native_publication_unavailable");
      await client.query(`UPDATE ${table} SET source_run_id=$4 WHERE business_ref_id=$1 AND provider_account_ref_id=$2
        AND date=$3::date`, [...target, original.rows[0].source_run_id]);
    }

    const replacementRun = randomUUID();
    await replaceUnpublishedFacts(fixture, replacementRun);
    const [count] = await db.query<{ replacement: number; still_published: number }>(`SELECT
      count(*) FILTER (WHERE d.source_run_id=$4)::int AS replacement,
      count(*) FILTER (WHERE d.source_run_id=p.published_by_run_id)::int AS still_published
      FROM meta_ad_daily d JOIN meta_authoritative_publication_pointers p ON p.business_id=d.business_id
        AND p.provider_account_id=d.provider_account_id AND p.day=d.date AND p.surface='ad_daily'
      WHERE d.business_ref_id=$1 AND d.provider_account_ref_id=$2 AND d.date=$3::date`,
    [fixture.businessId, fixture.providerAccountRefId, fixture.yesterday, replacementRun]);
    assert.deepEqual(count, { replacement: AD_COUNT, still_published: 0 });
    const unpublished = await runProducers(fixture);
    assert.notEqual(unpublished.calibration.generation_content_hash, baseline.calibration.generation_content_hash);
    assert.equal(unpublished.spend, 735, "the real decision input read the replaced metrics");
    assert.equal(unpublished.calibration.source_publication.fingerprint, null);
    assert.equal(unpublished.decision.status, "source_unavailable");
    assert.equal(await verifyNativePublicationRead(db, unpublished.scope), "native_publication_unavailable");
    assert.equal(await verifyNativePublicationAction(db, unpublished.scope), "native_publication_unavailable");

    const partialRun = randomUUID();
    await replaceUnpublishedFacts(fixture, partialRun, AD_COUNT / 2);
    await recordPublication(fixture, partialRun, AD_COUNT / 2, 135, false);
    const [partial] = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM meta_ad_daily
      WHERE business_ref_id=$1 AND provider_account_ref_id=$2 AND date=$3::date`,
    [fixture.businessId, fixture.providerAccountRefId, fixture.yesterday]);
    assert.equal(partial?.count, AD_COUNT / 2);
    const partialProof = await readNativePublicationObservation(db, { ...fixture, cutoff: new Date().toISOString() });
    assert.equal(partialProof.status, "unavailable", "an interrupted publication after replacing a subset must stay refused");
    const partialProduction = await runProducers(fixture);
    assert.equal(partialProduction.calibration.source_publication.fingerprint, null);
    assert.equal(partialProduction.decision.status, "source_unavailable");

    // This synthetic provider recovery changes the compared metrics as well as
    // the publication. It exercises a fresh generation rather than the
    // existing canonical reuse path, which has its own rollout hold.
    const recoveryRun = randomUUID();
    await replaceUnpublishedFacts(fixture, recoveryRun, AD_COUNT, 95);
    for (const table of ["meta_campaign_daily", "meta_adset_daily"]) {
      await client.query(`UPDATE ${table} SET source_run_id=$3,spend=$4,finalized_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE business_ref_id=$1 AND date=$2::date`, [fixture.businessId, fixture.yesterday, recoveryRun, 95 * AD_COUNT]);
    }
    await recordPublication(fixture, recoveryRun, AD_COUNT, 95, true);
    // The producer receives a JavaScript Date and compares milliseconds with
    // PostgreSQL's full-precision publication clock. Cross that exact boundary
    // rather than occasionally testing a cutoff just before the final pointer.
    await client.query(`SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM
      (date_trunc('milliseconds',max(updated_at))+interval '1 millisecond'-statement_timestamp()))))
      FROM meta_authoritative_publication_pointers WHERE business_ref_id=$1 AND day=$2::date`,
    [fixture.businessId, fixture.yesterday]);
    const restored = await runProducers(fixture);
    assert.equal(restored.calibration.source_publication.status, "observed");
    assert.equal(restored.decision.status, "matched");
    assert.equal(await verifyNativePublicationRead(db, restored.scope), null);
    assert.equal(await verifyNativePublicationAction(db, restored.scope), null);
    console.log("[native-publication-fact-producer-seam] PASS real producers and exact HTTP evidence with unused Today parents, fail-closed consumed parents and full/partial unpublished Ad facts, zero provider POST, and recovery after all three surfaces republish");
  } finally {
    resetDbClientCache();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await client.end();
  }
}
