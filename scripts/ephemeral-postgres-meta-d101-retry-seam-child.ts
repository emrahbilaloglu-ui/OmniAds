/** A migrated-Postgres seam for the D101 retry and orphan-receipt repair. */
import { getDb, resetDbClientCache } from "@/lib/db";
import { randomUUID } from "node:crypto";
import { buildMetaCoreCaptureFingerprint, type MetaCorePageEvidence } from
  "@/lib/meta/core-capture-fingerprint";
import { createMetaFinalizationCompletenessProof } from "@/lib/meta/finalization-proof";
import type { MetaAccountDailyRow, MetaAdDailyRow, MetaAdSetDailyRow, MetaCampaignDailyRow } from "@/lib/meta/warehouse-types";
import {
  createMetaAuthoritativeSliceVersion,
  createMetaAuthoritativeSourceManifest,
  getMetaCorePublishedRetryState,
  getMetaPositiveSpendAdIdsForPublishedRun,
  listMetaRawSnapshotsForRun,
  persistMetaRawSnapshot,
  publishMetaAuthoritativeSliceVersion,
  readUnchangedMetaCorePublication,
  replaceMetaAdDailySlice,
  replaceMetaAdSetDailySlice,
  replaceMetaCampaignDailySlice,
  supersedeMetaRawSnapshotsForPartition,
} from "@/lib/meta/warehouse";

const BUSINESS = "d1010000-0000-4000-8000-000000000001";
const ACCOUNT = "act_d101_retry_seam";
const ACCOUNT_REF = "d1010000-0000-4000-8000-000000000002";
const DAY = "2026-09-22";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`D101 retry seam: ${message}`);
}

async function main() {
  if (process.env.ADSECUTE_EPHEMERAL_DB_SEAM !== "1" ||
      !process.env.DATABASE_URL?.includes("127.0.0.1") ||
      process.env.DATABASE_URL.includes(":15432")) {
    throw new Error("D101 retry seam requires the migrated ephemeral database");
  }
  const db = getDb();
  await db.query(`
    INSERT INTO users (id, name, email, password_hash)
    VALUES ('d1010000-0000-4000-8000-000000000003', 'D101 retry',
            'd101-retry@adsecute.local', 'x')
  `);
  await db.query(`
    INSERT INTO businesses (id, name, owner_id)
    VALUES ($1::uuid, 'D101 retry seam',
            'd1010000-0000-4000-8000-000000000003'::uuid)
  `, [BUSINESS]);
  await db.query(`
    INSERT INTO provider_accounts
      (id, provider, external_account_id, account_name, currency, timezone)
    VALUES ($1::uuid, 'meta', $2, 'D101 retry seam', 'USD', 'UTC')
  `, [ACCOUNT_REF, ACCOUNT]);
  await db.query(`
    INSERT INTO business_provider_accounts
      (business_id, provider, provider_account_ref_id, provider_account_id,
       position, is_selected)
    VALUES ($1::uuid, 'meta', $2::uuid, $3, 0, TRUE)
  `, [BUSINESS, ACCOUNT_REF, ACCOUNT]);
  const [partition] = await db.query<{ id: string }>(`
    INSERT INTO meta_sync_partitions
      (business_id, provider_account_id, lane, scope, partition_date, status, source)
    VALUES ($1, $2, 'maintenance', 'account_daily', $3::date, 'dead_letter', 'finalize_day')
    RETURNING id::text AS id
  `, [BUSINESS, ACCOUNT, DAY]);
  assert(partition, "partition fixture missing");
  const runId = partition.id;
  const snapshots: string[] = [];

  for (const page of [0, 1]) {
    const [snapshot] = await db.query<{ id: string }>(`
      INSERT INTO meta_raw_snapshots
        (business_id, provider_account_id, endpoint_name, entity_scope,
         page_index, start_date, end_date, payload_json, payload_hash, content_key,
         provider_http_status, status)
      VALUES ($1, $2, 'breakdown_country', 'account', $3, $4::date, $4::date,
              '[]'::jsonb, $5, $6, 200, 'fetched')
      RETURNING id::text AS id
    `, [BUSINESS, ACCOUNT, page, DAY, `hash-${page}`, `d101-retry-${runId}-${page}`]);
    assert(snapshot, `raw page ${page} missing`);
    snapshots.push(snapshot.id);
    await db.query(`
      INSERT INTO meta_raw_snapshot_observations
        (snapshot_id, business_id, provider_account_id, partition_id, run_id,
         endpoint_name, entity_scope, page_index, provider_cursor, status,
         provider_http_status, observed_at)
      VALUES ($1::uuid, $2, $3, $4::uuid, $4, 'breakdown_country', 'account',
              $5, $6, 'fetched', 200, now())
    `, [snapshot.id, BUSINESS, ACCOUNT, runId, page, page === 0 ? "next-page" : null]);
  }
  const before = await listMetaRawSnapshotsForRun({
    partitionId: runId, endpointName: "breakdown_country", runId,
  });
  assert(before.length === 2, "the orphan fixture must expose both raw pages");
  const retired = await supersedeMetaRawSnapshotsForPartition({
    partitionId: runId, runId, endpointName: "breakdown_country",
  });
  assert(retired === 2, `expected two scoped retirements, got ${retired}`);
  const after = await listMetaRawSnapshotsForRun({
    partitionId: runId, endpointName: "breakdown_country", runId,
  });
  assert(after.length === 0, "retired orphan pages must not resume");
  // The same canonical content may be fetched again after an older
  // supersession. Its new receipt must be independently retireable.
  await new Promise((resolve) => setTimeout(resolve, 10));
  await db.query(`
    INSERT INTO meta_raw_snapshot_observations
      (snapshot_id, business_id, provider_account_id, partition_id, run_id,
       endpoint_name, entity_scope, page_index, provider_cursor, status,
       provider_http_status, observed_at)
    VALUES ($1::uuid, $2, $3, $4::uuid, $4, 'breakdown_country', 'account',
            0, 'next-page', 'fetched', 200, now())
  `, [snapshots[0], BUSINESS, ACCOUNT, runId]);
  const newPage = await listMetaRawSnapshotsForRun({
    partitionId: runId, endpointName: "breakdown_country", runId,
  });
  assert(newPage.length === 1 && newPage[0]?.page_index === 0,
    "new receipt of shared content must be visible after old retirement");
  const secondRetire = await supersedeMetaRawSnapshotsForPartition({
    partitionId: runId, runId, endpointName: "breakdown_country",
  });
  assert(secondRetire === 1, "a refetched canonical page must be retired again");
  const thirdRetire = await supersedeMetaRawSnapshotsForPartition({
    partitionId: runId, runId, endpointName: "breakdown_country",
  });
  assert(thirdRetire === 0, "retirement must be idempotent without a new fetch");

  const surfaces = ["account_daily", "campaign_daily", "adset_daily", "ad_daily"];
  for (const [index, surface] of surfaces.entries()) {
    const [slice] = await db.query<{ id: string }>(`
      INSERT INTO meta_authoritative_slice_versions
        (business_id, provider_account_id, day, surface, candidate_version,
         state, truth_state, validation_status, status, staged_row_count,
         source_run_id, published_at)
      VALUES ($1, $2, $3::date, $4, 1, 'finalized_verified', 'finalized',
              'passed', 'published', 0, $5, now())
      RETURNING id::text AS id
    `, [BUSINESS, ACCOUNT, DAY, surface, runId]);
    assert(slice, `slice ${surface} missing`);
    if (index !== surfaces.length - 1) {
      await db.query(`
        INSERT INTO meta_authoritative_publication_pointers
          (business_id, provider_account_id, day, surface,
           active_slice_version_id, published_by_run_id, publication_reason)
        VALUES ($1, $2, $3::date, $4, $5::uuid, $6, 'authoritative_finalize')
      `, [BUSINESS, ACCOUNT, DAY, surface, slice.id, runId]);
    }
  }
  await db.query(`
    UPDATE meta_authoritative_slice_versions
    SET business_ref_id=$1::uuid, provider_account_ref_id=$2::uuid
    WHERE business_id=$1 AND provider_account_id=$3 AND day=$4::date
  `, [BUSINESS, ACCOUNT_REF, ACCOUNT, DAY]);
  await db.query(`
    UPDATE meta_authoritative_publication_pointers
    SET business_ref_id=$1::uuid, provider_account_ref_id=$2::uuid
    WHERE business_id=$1 AND provider_account_id=$3 AND day=$4::date
  `, [BUSINESS, ACCOUNT_REF, ACCOUNT, DAY]);
  const partial = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!partial.complete && !partial.active && partial.requiresProviderRefetch,
    "a missing Ad pointer must allow the unfinished core to repair itself");
  const [adSlice] = await db.query<{ id: string }>(`
    SELECT id::text AS id FROM meta_authoritative_slice_versions
    WHERE business_id=$1 AND provider_account_id=$2 AND day=$3::date
      AND surface='ad_daily' AND source_run_id=$4
  `, [BUSINESS, ACCOUNT, DAY, runId]);
  assert(adSlice, "Ad slice missing");
  await db.query(`
    INSERT INTO meta_authoritative_publication_pointers
      (business_id, provider_account_id, day, surface,
       active_slice_version_id, published_by_run_id, publication_reason)
    VALUES ($1, $2, $3::date, 'ad_daily', $4::uuid, $5, 'authoritative_finalize')
  `, [BUSINESS, ACCOUNT, DAY, adSlice.id, runId]);
  await db.query(`
    UPDATE meta_authoritative_publication_pointers
    SET business_ref_id=$1::uuid, provider_account_ref_id=$2::uuid
    WHERE business_id=$1 AND provider_account_id=$3 AND day=$4::date
      AND surface='ad_daily'
  `, [BUSINESS, ACCOUNT_REF, ACCOUNT, DAY]);
  const noManifest = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!noManifest.complete, "a published slice without its manifest must refetch");
  const [manifest] = await db.query<{ id: string }>(`
    INSERT INTO meta_authoritative_source_manifests
      (business_id, provider_account_id, day, surface, account_timezone,
       source_kind, source_window_kind, run_id, fetch_status, completed_at)
    VALUES ($1, $2, $3::date, 'account_daily', 'UTC', 'meta_insights',
            'complete_day', $4, 'completed', '2026-09-22T12:00:00Z')
    RETURNING id::text AS id
  `, [BUSINESS, ACCOUNT, DAY, runId]);
  assert(manifest, "Ad source manifest missing");
  await db.query(`
    UPDATE meta_authoritative_source_manifests
    SET business_ref_id=$1::uuid, provider_account_ref_id=$2::uuid
    WHERE id=$3::uuid
  `, [BUSINESS, ACCOUNT_REF, manifest.id]);
  await db.query(`
    UPDATE meta_authoritative_slice_versions SET manifest_id=$1::uuid
    WHERE id=$2::uuid
  `, [manifest.id, adSlice.id]);
  const early = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!early.complete && early.requiresProviderRefetch,
    "a provider fetch before local close must refetch, not restamp old raw pages");
  await db.query(`
    UPDATE meta_authoritative_source_manifests
    SET completed_at='2026-09-23T01:00:00Z' WHERE id=$1::uuid
  `, [manifest.id]);
  const active = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(active.complete && active.active,
    "only same-run core with post-close Ad proof may be reused on retry");
  // A published nonempty Ad slice whose rows disappeared before its next
  // pointer publish is not an empty authoritative slice.
  await db.query(`
    UPDATE meta_authoritative_slice_versions SET staged_row_count=1
    WHERE id=$1::uuid
  `, [adSlice.id]);
  const missingPublishedAdRow = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!missingPublishedAdRow.complete && !missingPublishedAdRow.active &&
      missingPublishedAdRow.requiresProviderRefetch,
    "a published Ad count cannot be satisfied by zero persisted rows");
  await db.query(`
    UPDATE meta_authoritative_slice_versions SET staged_row_count=0
    WHERE id=$1::uuid
  `, [adSlice.id]);
  // A zero-row publish can leave an older generation's Ad rows behind. Such
  // rows make the active slice inadmissible even though no row bears runId.
  const staleAdRunId = randomUUID();
  await db.query(`
    INSERT INTO meta_ad_daily
      (business_id, business_ref_id, provider_account_id,
       provider_account_ref_id, date, ad_id, account_timezone,
       account_currency, spend, source_run_id)
    VALUES ($1::text, $1::uuid, $2, $3::uuid, $4::date,
            'ad-stale-run', 'UTC', 'USD', 10, $5)
  `, [BUSINESS, ACCOUNT, ACCOUNT_REF, DAY, staleAdRunId]);
  const staleAdRows = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!staleAdRows.complete && !staleAdRows.active &&
      staleAdRows.requiresProviderRefetch,
    "Ad rows from a different source run must invalidate retry proof");
  await replaceMetaAdDailySlice({
    slice: { businessId: BUSINESS, providerAccountId: ACCOUNT, date: DAY },
    rows: [],
    proof: createMetaFinalizationCompletenessProof({
      businessId: BUSINESS,
      providerAccountId: ACCOUNT,
      date: DAY,
      scope: "ad",
      sourceRunId: runId,
      complete: true,
      validationStatus: "passed",
    }),
  });
  const [remainingStaleAd] = await db.query<{ count: string }>(`
    SELECT COUNT(*)::text AS count FROM meta_ad_daily
    WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date
  `, [BUSINESS, ACCOUNT, DAY]);
  assert(Number(remainingStaleAd?.count) === 0,
    "a proved zero-Ad refetch must remove older source-run rows");
  const repairedEmptyAd = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(repairedEmptyAd.complete && repairedEmptyAd.active,
    "the empty authoritative Ad replacement must make retry proof reusable");
  const [campaignSlice] = await db.query<{ id: string }>(`
    SELECT id::text AS id FROM meta_authoritative_slice_versions
    WHERE business_id=$1 AND provider_account_id=$2 AND day=$3::date
      AND surface='campaign_daily' AND source_run_id=$4
  `, [BUSINESS, ACCOUNT, DAY, runId]);
  assert(campaignSlice, "campaign slice missing");
  const [adsetSlice] = await db.query<{ id: string }>(`
    SELECT id::text AS id FROM meta_authoritative_slice_versions
    WHERE business_id=$1 AND provider_account_id=$2 AND day=$3::date
      AND surface='adset_daily' AND source_run_id=$4
  `, [BUSINESS, ACCOUNT, DAY, runId]);
  assert(adsetSlice, "adset slice missing");
  const newerSourceRunId = randomUUID();
  await db.query(`
    INSERT INTO meta_campaign_daily
      (business_id, provider_account_id, date, campaign_id,
       account_timezone, account_currency, spend, source_run_id)
    VALUES ($1, $2, $3::date, 'campaign-newer-run', 'UTC', 'USD', 0, $4::uuid)
  `, [BUSINESS, ACCOUNT, DAY, newerSourceRunId]);
  await db.query(`
    INSERT INTO meta_adset_daily
      (business_id, provider_account_id, date, campaign_id, adset_id,
       account_timezone, account_currency, spend, source_run_id)
    VALUES ($1, $2, $3::date, 'campaign-newer-run', 'adset-newer-run',
            'UTC', 'USD', 0, $4::uuid)
  `, [BUSINESS, ACCOUNT, DAY, newerSourceRunId]);
  await db.query(`
    UPDATE meta_authoritative_slice_versions SET staged_row_count=1
    WHERE id=ANY($1::uuid[])
  `, [[campaignSlice.id, adsetSlice.id]]);
  const mixedCoreGeneration = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!mixedCoreGeneration.complete && !mixedCoreGeneration.active &&
      mixedCoreGeneration.requiresProviderRefetch,
    "an old core pointer cannot reuse newer-run Campaign/Adset rows");
  const coreSlice = { businessId: BUSINESS, providerAccountId: ACCOUNT, date: DAY };
  for (const [scope, replace] of [
    ["campaign", replaceMetaCampaignDailySlice],
    ["adset", replaceMetaAdSetDailySlice],
  ] as const) {
    await replace({
      slice: coreSlice,
      rows: [],
      proof: createMetaFinalizationCompletenessProof({
        ...coreSlice,
        scope,
        sourceRunId: runId,
        complete: true,
        validationStatus: "passed",
      }),
    });
  }
  const [remainingCampaign] = await db.query<{ count: string }>(`
    SELECT COUNT(*)::text AS count FROM meta_campaign_daily
    WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date
  `, [BUSINESS, ACCOUNT, DAY]);
  const [remainingAdset] = await db.query<{ count: string }>(`
    SELECT COUNT(*)::text AS count FROM meta_adset_daily
    WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date
  `, [BUSINESS, ACCOUNT, DAY]);
  assert(Number(remainingCampaign?.count) === 0 && Number(remainingAdset?.count) === 0,
    "proved zero-row Campaign/Adset refetches must remove older rows");
  await db.query(`
    UPDATE meta_authoritative_slice_versions SET staged_row_count=0
    WHERE id=ANY($1::uuid[])
  `, [[campaignSlice.id, adsetSlice.id]]);
  const repairedEmptyCore = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(repairedEmptyCore.complete && repairedEmptyCore.active,
    "a completely replaced zero-row core must be reusable");
  await db.query(`
    DELETE FROM meta_authoritative_publication_pointers
    WHERE business_id=$1 AND provider_account_id=$2 AND day=$3::date
      AND surface='campaign_daily'
  `, [BUSINESS, ACCOUNT, DAY]);
  const missingCampaignPointer = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!missingCampaignPointer.complete && missingCampaignPointer.requiresProviderRefetch,
    "a missing non-Ad core pointer cannot be hidden by valid Ad proof");
  await db.query(`
    INSERT INTO meta_authoritative_publication_pointers
      (business_id, business_ref_id, provider_account_id,
       provider_account_ref_id, day, surface, active_slice_version_id,
       published_by_run_id, publication_reason)
    VALUES ($1::text, $1::uuid, $2, $3::uuid, $4::date, 'campaign_daily',
            $5::uuid, $6, 'authoritative_finalize')
  `, [BUSINESS, ACCOUNT, ACCOUNT_REF, DAY, campaignSlice.id, runId]);
  const pendingRunId = randomUUID();
  const [pendingOtherRun] = await db.query<{ id: string }>(`
    INSERT INTO meta_authoritative_slice_versions
      (business_id, business_ref_id, provider_account_id,
       provider_account_ref_id, day, surface, candidate_version, state,
       truth_state, validation_status, status, source_run_id)
    VALUES ($1::text, $1::uuid, $2, $3::uuid, $4::date, 'ad_daily', 2,
            'finalizing', 'finalized', 'pending', 'staging', $5)
    RETURNING id::text AS id
  `, [BUSINESS, ACCOUNT, ACCOUNT_REF, DAY, pendingRunId]);
  assert(pendingOtherRun, "pending new-run Ad slice missing");
  const oldPointer = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY,
    partitionId: runId, sourceRunId: pendingRunId, accountTimezone: "UTC",
    repairCaptureInProgress: true,
  });
  assert(!oldPointer.complete && oldPointer.requiresProviderRefetch,
    "an older active pointer cannot supersede a newer staged capture");
  await db.query(`DELETE FROM meta_authoritative_slice_versions WHERE id=$1::uuid`,
    [pendingOtherRun.id]);
  const [unfinishedAdSlice] = await db.query<{ id: string }>(`
    INSERT INTO meta_authoritative_slice_versions
      (business_id, business_ref_id, provider_account_id,
       provider_account_ref_id, day, surface, candidate_version, state,
       truth_state, validation_status, status, source_run_id)
    VALUES ($1::text, $1::uuid, $2, $3::uuid, $4::date, 'ad_daily', 2,
            'finalizing', 'finalized', 'pending', 'staging', $5)
    RETURNING id::text AS id
  `, [BUSINESS, ACCOUNT, ACCOUNT_REF, DAY, runId]);
  assert(unfinishedAdSlice, "unfinished Ad candidate missing");
  const interrupted = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!interrupted.complete && interrupted.requiresProviderRefetch,
    "an older published slice cannot hide a newer unfinished candidate");
  await db.query(`DELETE FROM meta_authoritative_slice_versions WHERE id=$1::uuid`,
    [unfinishedAdSlice.id]);
  const wrongTimezone = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "America/Los_Angeles",
  });
  assert(!wrongTimezone.complete,
    "a corrected provider-account timezone must invalidate an old retry shortcut");
  const foreign = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: "act_other", day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!foreign.complete, "a different physical account cannot inherit the publication");
  // A forced provider refetch must mint a NEW source run. Reusing runId would
  // make createMetaAuthoritativeSliceVersion return the old manifest-bound
  // candidate, even if the provider supplied new post-close facts.
  await db.query(`
    UPDATE meta_authoritative_source_manifests
    SET completed_at='2026-09-22T12:00:00Z' WHERE id=$1::uuid
  `, [manifest.id]);
  const invalidOld = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!invalidOld.complete && invalidOld.requiresProviderRefetch,
    "old early source must request a genuinely new provider generation");
  const freshRunId = randomUUID();
  const [freshManifest] = await db.query<{ id: string }>(`
    INSERT INTO meta_authoritative_source_manifests
      (business_id, business_ref_id, provider_account_id,
       provider_account_ref_id, day, surface, account_timezone, source_kind,
       source_window_kind, run_id, fetch_status, completed_at)
    VALUES ($1::text, $1::uuid, $2, $3::uuid, $4::date, 'account_daily',
            'UTC', 'meta_insights', 'complete_day', $5, 'completed',
            now() - interval '1 minute')
    RETURNING id::text AS id
  `, [BUSINESS, ACCOUNT, ACCOUNT_REF, DAY, freshRunId]);
  assert(freshManifest && freshManifest.id !== manifest.id,
    "fresh source manifest must retain a separate identity");
  for (const surface of surfaces) {
    const [freshSlice] = await db.query<{ id: string }>(`
      INSERT INTO meta_authoritative_slice_versions
        (business_id, business_ref_id, provider_account_id,
         provider_account_ref_id, day, surface, manifest_id,
         candidate_version, state, truth_state, validation_status, status,
         staged_row_count, source_run_id, published_at)
      VALUES ($1::text, $1::uuid, $2, $3::uuid, $4::date, $5, $6::uuid, 2,
              'finalized_verified', 'finalized', 'passed', 'published', 0, $7, now())
      RETURNING id::text AS id
    `, [BUSINESS, ACCOUNT, ACCOUNT_REF, DAY, surface, freshManifest.id, freshRunId]);
    assert(freshSlice, `fresh ${surface} slice missing`);
    await db.query(`
      UPDATE meta_authoritative_publication_pointers
      SET active_slice_version_id=$1::uuid, published_by_run_id=$2,
          published_at=now(), updated_at=now()
      WHERE business_id=$3 AND provider_account_id=$4 AND day=$5::date
        AND surface=$6
    `, [freshSlice.id, freshRunId, BUSINESS, ACCOUNT, DAY, surface]);
  }
  const fresh = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY,
    partitionId: runId, sourceRunId: freshRunId, accountTimezone: "UTC",
  });
  assert(fresh.complete && fresh.active && !fresh.requiresProviderRefetch,
    "a fresh post-close source run must carry its own admissible manifest and slices");
  const stale = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(stale.complete && !stale.active && !stale.requiresProviderRefetch,
    "a failed older run must not overwrite newer active core pointers");
  await db.query(`
    INSERT INTO meta_sync_runs
      (partition_id, business_id, provider_account_id, lane, scope,
       partition_date, status, finished_at)
    VALUES ($1::uuid, $2, $3, 'maintenance', 'account_daily', $4::date,
            'succeeded', now() + interval '1 second')
  `, [runId, BUSINESS, ACCOUNT, DAY]);
  const newRequest = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: DAY, partitionId: runId,
    accountTimezone: "UTC",
  });
  assert(!newRequest.complete && newRequest.requiresProviderRefetch,
    "a completed prior partition must perform a fresh provider read");

  // A delayed today partition rotates to a capture UUID. Neither the retry
  // guard nor the breakdown Ad filter may silently substitute partition_id.
  const captureRunId = randomUUID();
  const delayedDay = "2026-09-23";
  const [delayedPartition] = await db.query<{ id: string }>(`
    INSERT INTO meta_sync_partitions
      (business_id, provider_account_id, lane, scope, partition_date, status, source)
    VALUES ($1, $2, 'core', 'account_daily', $3::date, 'failed', 'today')
    RETURNING id::text AS id
  `, [BUSINESS, ACCOUNT, delayedDay]);
  assert(delayedPartition, "delayed today partition missing");
  for (const surface of surfaces) {
    const [slice] = await db.query<{ id: string }>(`
      INSERT INTO meta_authoritative_slice_versions
        (business_id, provider_account_id, day, surface, candidate_version,
         state, truth_state, validation_status, status, staged_row_count,
         source_run_id, published_at)
      VALUES ($1, $2, $3::date, $4, 1, 'finalized_verified', 'finalized',
              'passed', 'published', 0, $5, now())
      RETURNING id::text AS id
    `, [BUSINESS, ACCOUNT, delayedDay, surface, captureRunId]);
    assert(slice, `delayed ${surface} slice missing`);
    await db.query(`
      INSERT INTO meta_authoritative_publication_pointers
        (business_id, provider_account_id, day, surface,
         active_slice_version_id, published_by_run_id, publication_reason)
      VALUES ($1, $2, $3::date, $4, $5::uuid, $6, 'authoritative_finalize')
    `, [BUSINESS, ACCOUNT, delayedDay, surface, slice.id, captureRunId]);
  }
  await db.query(`
    UPDATE meta_authoritative_slice_versions
    SET business_ref_id=$1::uuid, provider_account_ref_id=$2::uuid
    WHERE business_id=$1 AND provider_account_id=$3 AND day=$4::date
  `, [BUSINESS, ACCOUNT_REF, ACCOUNT, delayedDay]);
  await db.query(`
    UPDATE meta_authoritative_publication_pointers
    SET business_ref_id=$1::uuid, provider_account_ref_id=$2::uuid
    WHERE business_id=$1 AND provider_account_id=$3 AND day=$4::date
  `, [BUSINESS, ACCOUNT_REF, ACCOUNT, delayedDay]);
  const [delayedManifest] = await db.query<{ id: string }>(`
    INSERT INTO meta_authoritative_source_manifests
      (business_id, provider_account_id, day, surface, account_timezone,
       source_kind, source_window_kind, run_id, fetch_status, completed_at)
    VALUES ($1, $2, $3::date, 'account_daily', 'UTC', 'meta_insights',
            'complete_day', $4, 'completed', '2026-09-24T01:00:00Z')
    RETURNING id::text AS id
  `, [BUSINESS, ACCOUNT, delayedDay, captureRunId]);
  assert(delayedManifest, "delayed Ad source manifest missing");
  await db.query(`
    UPDATE meta_authoritative_source_manifests
    SET business_ref_id=$1::uuid, provider_account_ref_id=$2::uuid
    WHERE id=$3::uuid
  `, [BUSINESS, ACCOUNT_REF, delayedManifest.id]);
  await db.query(`
    UPDATE meta_authoritative_slice_versions SET manifest_id=$1::uuid
    WHERE business_id=$2 AND provider_account_id=$3 AND day=$4::date
      AND surface='ad_daily' AND source_run_id=$5
  `, [delayedManifest.id, BUSINESS, ACCOUNT, delayedDay, captureRunId]);
  const delayedProof = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: delayedDay,
    partitionId: delayedPartition.id, sourceRunId: captureRunId,
    accountTimezone: "UTC",
  });
  assert(delayedProof.complete && delayedProof.active,
    "delayed finalization must reuse the exact capture UUID");
  const guessedProof = await getMetaCorePublishedRetryState({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: delayedDay,
    partitionId: delayedPartition.id, accountTimezone: "UTC",
  });
  assert(!guessedProof.complete, "partition ID must not impersonate the capture UUID");
  for (const [adId, sourceRunId] of [
    ["ad-capture", captureRunId], ["ad-other", delayedPartition.id],
  ]) {
    await db.query(`
      INSERT INTO meta_ad_daily
        (business_id, business_ref_id, provider_account_id,
         provider_account_ref_id, date, ad_id, account_timezone,
         account_currency, spend, source_run_id)
      VALUES ($1::text, $1::uuid, $2, $3::uuid, $4::date, $5, 'UTC', 'USD', 10, $6)
    `, [BUSINESS, ACCOUNT, ACCOUNT_REF, delayedDay, adId, sourceRunId]);
  }
  const delayedAdIds = await getMetaPositiveSpendAdIdsForPublishedRun({
    businessId: BUSINESS, providerAccountId: ACCOUNT, day: delayedDay,
    sourceRunId: captureRunId,
  });
  assert(delayedAdIds.length === 1 && delayedAdIds[0] === "ad-capture",
    "breakdown Ad list must be scoped to the published capture UUID");

  // D110: a later completed capture may reuse the partition/source run ID.
  // It must get a new candidate bound to its own manifest, while both raw
  // content generations remain immutable and the pointer moves only on publish.
  const receiptDay = "2026-09-20";
  const receiptRunId = randomUUID();
  async function rawReceipt(spend: string, options: {
    actions?: unknown; pageIndex?: number; empty?: boolean; hasNext?: boolean;
  } = {}) {
    const pageIndex = options.pageIndex ?? 0;
    return persistMetaRawSnapshot({
      businessId: BUSINESS, providerAccountId: ACCOUNT,
      partitionId: runId, runId: receiptRunId,
      endpointName: "ad_insights_bulk", entityScope: "ad", pageIndex,
      providerCursor: options.hasNext ? "next-page" : null,
      startDate: receiptDay, endDate: receiptDay,
      accountTimezone: "UTC", accountCurrency: "USD",
      payloadJson: options.empty ? [] : [{ ad_id: "ad-d110",
        date_start: receiptDay, spend, ...(options.actions ? { actions: options.actions } : {}) }],
      payloadHash: `d110-${receiptRunId}-${spend}-${pageIndex}-${JSON.stringify(options.actions ?? [])}-${options.empty ?? false}`,
      requestContext: { level: "ad", source: "bulk_core_sync", fields: "actions,spend" },
      providerHttpStatus: 200, status: "fetched",
      fetchedAt: new Date().toISOString(),
    });
  }
  const page = (snapshotId: string, pageIndex: number, rowCount: number,
    hasNext: boolean): MetaCorePageEvidence => ({ pageIndex, snapshotId,
      rowCount, hasNext, providerHttpStatus: 200, status: "fetched",
      requestFields: "actions,spend" });
  function captureFor(snapshotId: string, spend: number, actions: unknown,
    pages: MetaCorePageEvidence[] = [page(snapshotId, 0, 1, false)],
    sourceRunId = receiptRunId) {
    return buildMetaCoreCaptureFingerprint({ businessId: BUSINESS,
      providerAccountId: ACCOUNT, day: receiptDay, sourceRunId,
      requestFields: "actions,spend", pages,
      rowsFetchedTotal: pages.reduce((sum, part) => sum + part.rowCount, 0),
      accountRows: [{ businessId: BUSINESS, providerAccountId: ACCOUNT,
        date: receiptDay, accountName: "D110", sourceRunId,
        sourceSnapshotId: snapshotId, spend }] as MetaAccountDailyRow[],
      campaignRows: [], adsetRows: [],
      adRows: [{ businessId: BUSINESS, providerAccountId: ACCOUNT,
        date: receiptDay, adId: "ad-d110", sourceRunId,
        sourceSnapshotId: snapshotId, spend,
        payloadJson: actions ? { actions } : {} }] as MetaAdDailyRow[],
    });
  }
  async function manifestFor(snapshotId: string, spend: number,
    coreCapture: ReturnType<typeof captureFor>, sourceRunId = receiptRunId) {
    return createMetaAuthoritativeSourceManifest({
      businessId: BUSINESS, providerAccountId: ACCOUNT, day: receiptDay,
      surface: "account_daily", accountTimezone: "UTC",
      sourceKind: "finalize_day", sourceWindowKind: "d_minus_1",
      runId: sourceRunId, fetchStatus: "completed",
      rawSnapshotWatermark: snapshotId,
      sourceSpend: spend, validationBasisVersion: "d110-seam",
      metaJson: { coreCapture },
      completedAt: new Date().toISOString(),
    });
  }
  async function candidateFor(manifestId: string, spend: number) {
    return createMetaAuthoritativeSliceVersion({
      businessId: BUSINESS, providerAccountId: ACCOUNT, day: receiptDay,
      surface: "ad_daily", manifestId, state: "finalizing",
      truthState: "finalized", validationStatus: "pending", status: "staging",
      stagedRowCount: 1, aggregatedSpend: spend, validationSummary: {},
      sourceRunId: receiptRunId, stageStartedAt: new Date().toISOString(),
    });
  }
  const firstRawId = await rawReceipt("10");
  assert(firstRawId, "first raw content missing");
  const firstManifest = await manifestFor(firstRawId, 10, captureFor(firstRawId, 10, null));
  assert(firstManifest, "first manifest missing");
  const firstCandidate = await candidateFor(firstManifest.id!, 10);
  assert(firstCandidate, "first candidate missing");
  const firstRetry = await candidateFor(firstManifest.id!, 10);
  assert(firstRetry?.id === firstCandidate.id,
    "a same-manifest retry must reuse its candidate");
  await publishMetaAuthoritativeSliceVersion({ businessId: BUSINESS,
    providerAccountId: ACCOUNT, day: receiptDay, surface: "ad_daily",
    sliceVersionId: firstCandidate.id!, publishedByRunId: receiptRunId,
    publicationReason: "authoritative_finalize" });

  const secondRawId = await rawReceipt("11");
  assert(secondRawId && secondRawId !== firstRawId,
    "later provider content must remain a distinct immutable snapshot");
  const secondCapture = captureFor(secondRawId, 11, null);
  const secondManifest = await manifestFor(secondRawId, 11, secondCapture);
  assert(secondManifest && secondManifest.id !== firstManifest.id,
    "a new completed read needs a new manifest");
  const secondCandidate = await candidateFor(secondManifest.id!, 11);
  assert(secondCandidate && secondCandidate.id !== firstCandidate.id &&
      secondCandidate.candidateVersion > firstCandidate.candidateVersion,
    "a new manifest under the same source run must create a new candidate");
  const secondRetry = await candidateFor(secondManifest.id!, 11);
  assert(secondRetry?.id === secondCandidate.id,
    "a repeated new-manifest attempt must reuse only its own candidate");
  const [beforePublish] = await db.query<{ active_slice_version_id: string }>(`
    SELECT active_slice_version_id::text FROM meta_authoritative_publication_pointers
    WHERE business_id=$1 AND provider_account_id=$2 AND day=$3::date
      AND surface='ad_daily'`, [BUSINESS, ACCOUNT, receiptDay]);
  assert(beforePublish?.active_slice_version_id === firstCandidate.id,
    "the pointer must stay on old evidence until the new candidate publishes");
  await db.query(`
    INSERT INTO meta_ad_daily
      (business_id, business_ref_id, provider_account_id,
       provider_account_ref_id, date, ad_id, account_timezone,
       account_currency, spend, source_run_id, source_snapshot_id,
       truth_state, validation_status, finalized_at, payload_json)
    VALUES ($1, $2::uuid, $3, $4::uuid, $5::date, 'ad-d110', 'UTC',
            'USD', 11, $6, $7::uuid, 'finalized', 'passed', now(), '{}'::jsonb)
  `, [BUSINESS, BUSINESS, ACCOUNT, ACCOUNT_REF, receiptDay, receiptRunId, secondRawId]);
  await publishMetaAuthoritativeSliceVersion({ businessId: BUSINESS,
    providerAccountId: ACCOUNT, day: receiptDay, surface: "ad_daily",
    sliceVersionId: secondCandidate.id!, publishedByRunId: receiptRunId,
    publicationReason: "authoritative_finalize" });
  const [readback] = await db.query<{
    active_slice_version_id: string; manifest_id: string;
    first_spend: string; second_spend: string; chronology_valid: boolean;
  }>(`
    SELECT p.active_slice_version_id::text, v.manifest_id::text,
      old_raw.payload_json->0->>'spend' AS first_spend,
      new_raw.payload_json->0->>'spend' AS second_spend,
      m.completed_at <= p.published_at AS chronology_valid
    FROM meta_authoritative_publication_pointers p
    JOIN meta_authoritative_slice_versions v ON v.id=p.active_slice_version_id
    JOIN meta_authoritative_source_manifests m ON m.id=v.manifest_id
    JOIN meta_raw_snapshots old_raw ON old_raw.id=$4::uuid
    JOIN meta_raw_snapshots new_raw ON new_raw.id=$5::uuid
    WHERE p.business_id=$1 AND p.provider_account_id=$2 AND p.day=$3::date
      AND p.surface='ad_daily'`,
    [BUSINESS, ACCOUNT, receiptDay, firstRawId, secondRawId]);
  assert(readback?.active_slice_version_id === secondCandidate.id &&
      readback.manifest_id === secondManifest.id &&
      readback.first_spend === "10" && readback.second_spend === "11" &&
      readback.chronology_valid,
    "published pointer must bind the new manifest without rewriting old raw content");

  const sameContentManifest = await manifestFor(secondRawId, 11, secondCapture);
  assert(sameContentManifest, "same-content manifest missing");
  const equivalent = await candidateFor(sameContentManifest.id!, 11);
  assert(equivalent?.id === secondCandidate.id,
    "same raw pages and normalized Ad facts must reuse the active candidate");

  const changedActions = [{ action_type: "purchase", value: "1" }];
  const changedRawId = await rawReceipt("11", { actions: changedActions });
  assert(changedRawId, "action-restated raw content missing");
  const changedManifest = await manifestFor(changedRawId, 11,
    captureFor(changedRawId, 11, changedActions));
  assert(changedManifest, "action-restated manifest missing");
  const changedCandidate = await candidateFor(changedManifest.id!, 11);
  assert(changedCandidate && changedCandidate.id !== secondCandidate.id,
    "changed actions must create a candidate even when spend and row count match");

  const pageZeroId = await rawReceipt("0", { pageIndex: 0, empty: true, hasNext: true });
  const pageOneId = await rawReceipt("11", { pageIndex: 1 });
  assert(pageZeroId && pageOneId, "multi-page snapshots missing");
  const orderedPages = [page(pageZeroId, 0, 0, true), page(pageOneId, 1, 1, false)];
  const orderedCapture = captureFor(pageOneId, 11, null, orderedPages);
  assert(orderedCapture, "complete ordered multi-page capture missing");
  const orderedManifest = await manifestFor(pageOneId, 11, orderedCapture);
  assert(orderedManifest, "ordered multi-page manifest missing");
  const orderedCandidate = await candidateFor(orderedManifest.id!, 11);
  assert(orderedCandidate && orderedCandidate.id !== secondCandidate.id,
    "new multi-page source needs its own candidate");
  await db.query(`UPDATE meta_ad_daily SET source_snapshot_id=$1::uuid,
    updated_at=now() WHERE business_id=$2 AND provider_account_id=$3
      AND date=$4::date AND ad_id='ad-d110'`,
  [pageOneId, BUSINESS, ACCOUNT, receiptDay]);
  await publishMetaAuthoritativeSliceVersion({ businessId: BUSINESS,
    providerAccountId: ACCOUNT, day: receiptDay, surface: "ad_daily",
    sliceVersionId: orderedCandidate.id!, publishedByRunId: receiptRunId,
    publicationReason: "authoritative_finalize" });
  const reorderedCapture = captureFor(pageZeroId, 11,
    null, [page(pageOneId, 0, 1, true), page(pageZeroId, 1, 0, false)]);
  assert(reorderedCapture, "reordered capture fixture missing");
  const reorderedManifest = await manifestFor(pageZeroId, 11, reorderedCapture);
  assert(reorderedManifest, "reordered manifest missing");
  // An unchanged NEW observation may retain the complete original publication;
  // it may never rebind its source, advance its clocks, or combine four roots.
  await db.query(`INSERT INTO meta_account_daily
    (business_id,business_ref_id,provider_account_id,provider_account_ref_id,date,
     account_name,account_currency,account_timezone,spend,source_run_id,source_snapshot_id,
     truth_state,validation_status)
    VALUES ($1::text,$1::uuid,$2,$3::uuid,$4::date,'D110','USD','UTC',11,$5,$6::uuid,'finalized','passed')`,
  [BUSINESS,ACCOUNT,ACCOUNT_REF,receiptDay,receiptRunId,pageOneId]);
  for (const [surface,count,spend] of [["account_daily",1,11],["campaign_daily",0,0],["adset_daily",0,0]] as const) {
    const candidate = await createMetaAuthoritativeSliceVersion({businessId:BUSINESS,
      providerAccountId:ACCOUNT,day:receiptDay,surface,manifestId:orderedManifest.id!,
      sourceRunId:receiptRunId,state:"finalizing",truthState:"finalized",
      validationStatus:"pending",status:"staging",stagedRowCount:count,aggregatedSpend:spend});
    assert(candidate?.id,"complete reuse root missing");
    await publishMetaAuthoritativeSliceVersion({businessId:BUSINESS,providerAccountId:ACCOUNT,
      day:receiptDay,surface,sliceVersionId:candidate.id,publishedByRunId:receiptRunId,
      publicationReason:"authoritative_finalize"});
  }
  const newRun = randomUUID();
  const sameNewRun = await manifestFor(pageOneId,11,
    captureFor(pageOneId,11,null,orderedPages,newRun),newRun);
  assert(sameNewRun?.id,"new observation missing");
  const unchangedInput = {businessId:BUSINESS,providerAccountId:ACCOUNT,day:receiptDay,
    manifestId:sameNewRun.id,sourceRunId:newRun,surfaces:[
      {surface:"account_daily" as const,rowCount:1,spend:11},
      {surface:"campaign_daily" as const,rowCount:0,spend:0},
      {surface:"adset_daily" as const,rowCount:0,spend:0},
      {surface:"ad_daily" as const,rowCount:1,spend:11}]};
  const immutableRead = async () => db.query(`
    SELECT 'pointer' AS kind,row_to_json(p)::text AS bytes FROM meta_authoritative_publication_pointers p
      WHERE business_id=$1 AND provider_account_id=$2 AND day=$3::date
    UNION ALL SELECT 'ad',row_to_json(a)::text FROM meta_ad_daily a
      WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date
    ORDER BY kind,bytes`,[BUSINESS,ACCOUNT,receiptDay]);
  const originalRows = await immutableRead();
  const originalBytes = JSON.stringify(originalRows);
  const originalAdTime = JSON.parse(String(originalRows.find(row=>row.kind==="ad")?.bytes)).updated_at;
  delete process.env.META_CORE_UNCHANGED_CAPTURE_REUSE_ENABLED;
  assert(await readUnchangedMetaCorePublication(unchangedInput)===null,"reuse must default off");
  process.env.META_CORE_UNCHANGED_CAPTURE_REUSE_ENABLED="false";
  assert(await readUnchangedMetaCorePublication(unchangedInput)===null,"explicitly disabled reuse must refuse");
  process.env.META_CORE_UNCHANGED_CAPTURE_REUSE_ENABLED="true";
  const retained = await readUnchangedMetaCorePublication(unchangedInput);
  assert(retained?.length===4 && retained.every(s=>s.sourceRunId===receiptRunId && s.manifestId===orderedManifest.id),
    "complete unchanged capture must preserve all four original roots across a new run");
  assert(JSON.stringify(await immutableRead())===originalBytes,"observation reuse moved original bytes/clocks");
  assert(await readUnchangedMetaCorePublication({...unchangedInput,surfaces:unchangedInput.surfaces.slice(1)})===null,
    "a partial publication may not reuse");
  const actionManifest = await manifestFor(pageOneId,11,
    captureFor(pageOneId,11,[{action_type:"purchase",value:"1"}],orderedPages,newRun),newRun);
  assert(actionManifest?.id,"action observation missing");
  assert(await readUnchangedMetaCorePublication({...unchangedInput,manifestId:actionManifest.id})===null,
    "same spend and pages cannot hide changed normalized facts");
  await db.query(`UPDATE meta_ad_daily SET updated_at=clock_timestamp()+interval '1 minute'
    WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date`,[BUSINESS,ACCOUNT,receiptDay]);
  assert(await readUnchangedMetaCorePublication(unchangedInput)===null,"post-publication warehouse mutation must refuse");
  // Restore only this synthetic fixture's exact clock for independent negative
  // controls; production never restates a source or publication clock.
  await db.query(`UPDATE meta_ad_daily SET updated_at=$4::timestamptz
    WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date`,[BUSINESS,ACCOUNT,receiptDay,originalAdTime]);
  assert((await readUnchangedMetaCorePublication(unchangedInput))?.length===4,"clock control did not restore healthy proof");
  const [failure] = await db.query<{id:string}>(`INSERT INTO meta_authoritative_reconciliation_events
    (business_id,business_ref_id,provider_account_id,provider_account_ref_id,day,surface,event_kind,severity,result)
    VALUES ($1::text,$1::uuid,$2,$3::uuid,$4::date,'account_daily','capture_failed','error','failed') RETURNING id::text`,
  [BUSINESS,ACCOUNT,ACCOUNT_REF,receiptDay]);
  assert(failure,"failure control missing");
  assert(await readUnchangedMetaCorePublication(unchangedInput)===null,"new failure must use normal recovery publication");
  await db.query(`UPDATE meta_authoritative_reconciliation_events SET created_at=$2::timestamptz-interval '1 second'
    WHERE id=$1::uuid`,[failure.id,originalAdTime]);
  assert((await readUnchangedMetaCorePublication(unchangedInput))?.length===4,"failure control did not restore healthy proof");
  const reorderedCandidate = await candidateFor(reorderedManifest.id!, 11);
  assert(reorderedCandidate && reorderedCandidate.id !== orderedCandidate.id,
    "multi-page reordering must not reuse the previous candidate");
  assert(await readUnchangedMetaCorePublication(unchangedInput)===null,"new pending candidate must not retain an older healthy root");

  // The original complete capture allows verified empty parent slices. Publish
  // a second complete capture with one real row at every grain so each proof
  // predicate is exercised independently on the migrated tables.
  const completeRun = randomUUID();
  const replayRun = randomUUID();
  const campaignId = "campaign-d170";
  const adSetId = "adset-d170";
  function captureWithParents(sourceRunId: string) {
    const row = { businessId: BUSINESS, providerAccountId: ACCOUNT, date: receiptDay,
      accountTimezone: "UTC", accountCurrency: "USD", spend: 11, sourceRunId, sourceSnapshotId: pageOneId };
    return buildMetaCoreCaptureFingerprint({ businessId: BUSINESS, providerAccountId: ACCOUNT,
      day: receiptDay, sourceRunId, requestFields: "actions,spend", pages: orderedPages,
      rowsFetchedTotal: 1,
      accountRows: [{ ...row, accountName: "D110" } as MetaAccountDailyRow],
      campaignRows: [{ ...row, campaignId } as MetaCampaignDailyRow],
      adsetRows: [{ ...row, campaignId, adsetId: adSetId } as MetaAdSetDailyRow],
      adRows: [{ ...row, campaignId, adsetId: adSetId, adId: "ad-d110", payloadJson: {} } as MetaAdDailyRow],
    });
  }
  const fullManifest = await manifestFor(pageOneId, 11, captureWithParents(completeRun), completeRun);
  assert(fullManifest?.id, "complete fact ownership manifest missing");
  await db.query(`INSERT INTO meta_campaign_daily
    (business_id,business_ref_id,provider_account_id,provider_account_ref_id,date,campaign_id,
     account_currency,account_timezone,spend,source_run_id,source_snapshot_id,truth_state,validation_status)
    VALUES ($1::text,$1::uuid,$2,$3::uuid,$4::date,$5,'USD','UTC',11,$6,$7::uuid,'finalized','passed')`,
  [BUSINESS, ACCOUNT, ACCOUNT_REF, receiptDay, campaignId, completeRun, pageOneId]);
  await db.query(`INSERT INTO meta_adset_daily
    (business_id,business_ref_id,provider_account_id,provider_account_ref_id,date,campaign_id,adset_id,
     account_currency,account_timezone,spend,source_run_id,source_snapshot_id,truth_state,validation_status)
    VALUES ($1::text,$1::uuid,$2,$3::uuid,$4::date,$5,$6,'USD','UTC',11,$7,$8::uuid,'finalized','passed')`,
  [BUSINESS, ACCOUNT, ACCOUNT_REF, receiptDay, campaignId, adSetId, completeRun, pageOneId]);
  await db.query(`UPDATE meta_account_daily SET source_run_id=$4, updated_at=now()
    WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date`,
  [BUSINESS, ACCOUNT, receiptDay, completeRun]);
  await db.query(`UPDATE meta_ad_daily SET source_run_id=$4, campaign_id=$5, adset_id=$6, updated_at=now()
    WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date`,
  [BUSINESS, ACCOUNT, receiptDay, completeRun, campaignId, adSetId]);

  const fullSurfaces = ["account_daily", "campaign_daily", "adset_daily", "ad_daily"] as const;
  const fullRoots = new Map<string, string>();
  for (const surface of fullSurfaces) {
    const candidate = await createMetaAuthoritativeSliceVersion({ businessId: BUSINESS,
      providerAccountId: ACCOUNT, day: receiptDay, surface, manifestId: fullManifest.id,
      sourceRunId: completeRun, state: "finalizing", truthState: "finalized",
      validationStatus: "pending", status: "staging", stagedRowCount: 1, aggregatedSpend: 11 });
    assert(candidate?.id, `complete ownership candidate missing for ${surface}`);
    await publishMetaAuthoritativeSliceVersion({ businessId: BUSINESS, providerAccountId: ACCOUNT,
      day: receiptDay, surface, sliceVersionId: candidate.id, publishedByRunId: completeRun,
      publicationReason: "authoritative_finalize" });
    fullRoots.set(surface, candidate.id);
  }
  const fullReplay = await manifestFor(pageOneId, 11, captureWithParents(replayRun), replayRun);
  assert(fullReplay?.id, "complete fact ownership replay missing");
  const fullInput = { ...unchangedInput, manifestId: fullReplay.id, sourceRunId: replayRun,
    surfaces: fullSurfaces.map(surface => ({ surface, rowCount: 1, spend: 11 })) };
  function identifiesOriginal(result: Awaited<ReturnType<typeof readUnchangedMetaCorePublication>>) {
    return result?.length === 4 && result.every(slice => slice.id === fullRoots.get(slice.surface) &&
      slice.sourceRunId === completeRun && slice.manifestId === fullManifest!.id);
  }
  assert(identifiesOriginal(await readUnchangedMetaCorePublication(fullInput)),
    "valid facts at all four grains must retain their original publication");
  assert(await readUnchangedMetaCorePublication({ ...fullInput, surfaces: [] }) === null,
    "an empty proof surface list must refuse");

  const foreignBusiness = randomUUID();
  const foreignAccountRef = randomUUID();
  await db.query(`INSERT INTO businesses (id, name, owner_id)
    VALUES ($1::uuid, 'D170 foreign business', 'd1010000-0000-4000-8000-000000000003'::uuid)`, [foreignBusiness]);
  await db.query(`INSERT INTO provider_accounts (id, provider, external_account_id, account_name, currency, timezone)
    VALUES ($1::uuid, 'meta', 'act_d170_foreign', 'D170 foreign account', 'USD', 'UTC')`, [foreignAccountRef]);
  const foreignRun = randomUUID();
  const invalidFactBindings = [
    { column: "source_run_id", original: completeRun, wrong: foreignRun, type: "text" },
    { column: "source_snapshot_id", original: pageOneId, wrong: firstRawId, type: "uuid" },
    { column: "business_ref_id", original: BUSINESS, wrong: foreignBusiness, type: "uuid" },
    { column: "provider_account_ref_id", original: ACCOUNT_REF, wrong: foreignAccountRef, type: "uuid" },
  ] as const;
  const falseAcceptances: string[] = [];
  for (const surface of fullSurfaces) {
    // Identifiers come only from the fixed fixture lists above. Values are bound.
    const selectFact = () => db.query(`SELECT to_jsonb(fact)::text AS bytes FROM meta_${surface} fact
      WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date`, [BUSINESS, ACCOUNT, receiptDay]);
    const originalFact = JSON.stringify(await selectFact());
    for (const { column, original, wrong, type } of invalidFactBindings) {
      const writeFixtureBinding = (value: string | null) => db.query(`UPDATE meta_${surface} SET ${column}=$4::${type}
        WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date`, [BUSINESS, ACCOUNT, receiptDay, value]);
      for (const invalid of [null, wrong]) {
        await writeFixtureBinding(invalid);
        if (await readUnchangedMetaCorePublication(fullInput) !== null) {
          falseAcceptances.push(`${surface}.${column}:${invalid === null ? "missing" : "wrong"}`);
        }
      }
      await writeFixtureBinding(original);
    }
    assert(JSON.stringify(await selectFact()) === originalFact, `${surface} fixture restore changed fact bytes`);
    assert(identifiesOriginal(await readUnchangedMetaCorePublication(fullInput)), `${surface} restore did not recover reuse`);
  }
  assert(falseAcceptances.length === 0, `incomplete fact lineage was accepted: ${falseAcceptances.join(", ")}`);
  assert(await readUnchangedMetaCorePublication({ ...fullInput, businessId: foreignBusiness }) === null,
    "a replay manifest must not cross business boundaries");

  const pointers = "meta_authoritative_publication_pointers";
  const candidates = "meta_authoritative_slice_versions";
  const manifests = "meta_authoritative_source_manifests";
  const pointerRows = await db.query<{id: string; surface: string}>(`SELECT id::text, surface
    FROM meta_authoritative_publication_pointers
    WHERE business_id=$1 AND provider_account_id=$2 AND day=$3::date ORDER BY surface`,
  [BUSINESS, ACCOUNT, receiptDay]);
  const pointerIds = new Map(pointerRows.map(row => [row.surface, row.id]));
  assert(pointerIds.size === 4, "complete ownership pointer fixture missing");
  const rootRows = [
    { table: pointers, ids: [...pointerIds.values()] },
    { table: candidates, ids: [...fullRoots.values()] },
    { table: manifests, ids: [fullManifest.id, fullReplay.id] },
  ] as const;
  // The earlier fixture creates candidates in different orders per grain.
  // Equal latest versions leave grain identity, rather than a newer-candidate
  // check, to reject a later pointer that references an earlier grain.
  await db.query(`UPDATE meta_authoritative_slice_versions SET candidate_version=(
    SELECT MAX(candidate_version)+1 FROM meta_authoritative_slice_versions
    WHERE business_id=$2 AND provider_account_id=$3 AND day=$4::date
  ) WHERE id=ANY($1::uuid[])`, [rootRows[1].ids, BUSINESS, ACCOUNT, receiptDay]);
  const factRows: Array<{table: `meta_${typeof fullSurfaces[number]}`; ids: string[]}> = [];
  for (const surface of fullSurfaces) {
    const table = `meta_${surface}` as const;
    const rows = await db.query<{id: string}>(`SELECT id::text FROM ${table}
      WHERE business_id=$1 AND provider_account_id=$2 AND date=$3::date`, [BUSINESS, ACCOUNT, receiptDay]);
    assert(rows.length === 1, `${surface} fixture cardinality changed`);
    factRows.push({ table, ids: [rows[0]!.id] });
  }
  const ownedRows = [...rootRows, ...factRows];
  type OwnedRows = { table: typeof ownedRows[number]["table"]; ids: readonly string[] };
  const columnTypes = {
    business_ref_id: "uuid", provider_account_ref_id: "uuid", manifest_id: "uuid",
    active_slice_version_id: "uuid", source_run_id: "text", published_by_run_id: "text",
    run_id: "text", business_id: "text", provider_account_id: "text",
    day: "date",
  } as const;
  type BindingChange = OwnedRows & { column: keyof typeof columnTypes; original: string; next: string | null };
  const writeBinding = (change: BindingChange, value: string | null) => db.query(`UPDATE ${change.table}
    SET ${change.column}=$2::${columnTypes[change.column]} WHERE id=ANY($1::uuid[])`, [change.ids, value]);
  const snapshot = async (withTransactionId = false) => JSON.stringify(await Promise.all(ownedRows.map(target =>
    db.query(`SELECT to_jsonb(entry)::text AS bytes${withTransactionId ? ", xmin::text AS xmin" : ""}
      FROM ${target.table} entry WHERE id=ANY($1::uuid[]) ORDER BY id`, [target.ids]))));
  const originalPublication = await snapshot();
  const noWriteBaseline = await snapshot(true);
  assert(identifiesOriginal(await readUnchangedMetaCorePublication(fullInput)), "complete replay lost its publication");
  assert(await snapshot(true) === noWriteBaseline, "eligible replay rewrote a publication or fact tuple");

  let publicationCases = 0;
  const rejectedPublicationFailures: string[] = [];
  async function refusesPublication(name: string, ...changes: BindingChange[]) {
    const applied: BindingChange[] = [];
    try {
      for (const change of changes) {
        await writeBinding(change, change.next);
        applied.push(change);
      }
      publicationCases++;
      if (await readUnchangedMetaCorePublication(fullInput) !== null) rejectedPublicationFailures.push(name);
    } finally {
      for (const change of applied.reverse()) await writeBinding(change, change.original);
    }
  }
  const otherProvider = randomUUID();
  await db.query(`INSERT INTO provider_accounts (id, provider, external_account_id, account_name, currency, timezone)
    VALUES ($1::uuid, 'google_ads', $2, 'D170 other provider', 'USD', 'UTC')`, [otherProvider, ACCOUNT]);
  // Keep the cloned manifest individually valid. Only its identity differs
  // from the original shared by the other three surfaces.
  const clonedManifest = randomUUID();
  await db.query(`INSERT INTO meta_authoritative_source_manifests
    SELECT (jsonb_populate_record(NULL::meta_authoritative_source_manifests,
      to_jsonb(manifest) || jsonb_build_object('id', $1::uuid))).*
    FROM meta_authoritative_source_manifests manifest WHERE id=$2::uuid`, [clonedManifest, fullManifest.id]);
  for (const surface of fullSurfaces) {
    const pointer = { table: pointers, ids: [pointerIds.get(surface)!] } as const;
    const candidate = { table: candidates, ids: [fullRoots.get(surface)!] } as const;
    const otherRoot = fullRoots.get(surface === "ad_daily" ? "account_daily" : "ad_daily")!;
    await refusesPublication(`${surface} pointer to wrong grain`,
      { ...pointer, column: "active_slice_version_id", original: candidate.ids[0], next: otherRoot });
    for (const { target, column } of [{target: pointer, column: "published_by_run_id"},
      {target: candidate, column: "source_run_id"}] as const) {
      for (const next of [null, foreignRun]) await refusesPublication(`${surface} ${column} ${next === null ? "NULL" : "wrong"}`,
        { ...target, column, original: completeRun, next });
    }
    await refusesPublication(`${surface} missing candidate manifest`,
      { ...candidate, column: "manifest_id", original: fullManifest.id, next: null });
    await refusesPublication(`${surface} candidate manifest from wrong run`,
      { ...candidate, column: "manifest_id", original: fullManifest.id, next: fullReplay.id });
    await refusesPublication(`${surface} candidate from separate otherwise identical original manifest`,
      { ...candidate, column: "manifest_id", original: fullManifest.id, next: clonedManifest });
  }
  const publicationOwners = [...pointerRows.map(row => ({ table: pointers, ids: [row.id], label: `pointer ${row.surface}` } as const)),
    ...[...fullRoots].map(([surface, id]) => ({ table: candidates, ids: [id], label: `candidate ${surface}` } as const)),
    { table: manifests, ids: [fullManifest.id], label: "original manifest" } as const,
    { table: manifests, ids: [fullReplay.id], label: "replay manifest" } as const];
  for (const { label, ...target } of publicationOwners) {
    for (const { column, original, wrong } of [
      { column: "business_ref_id", original: BUSINESS, wrong: foreignBusiness },
      { column: "provider_account_ref_id", original: ACCOUNT_REF, wrong: foreignAccountRef },
    ] as const) {
      for (const next of [null, wrong]) await refusesPublication(`${label} ${column} ${next === null ? "NULL" : "wrong"}`,
        { ...target, column, original, next });
    }
  }
  for (const { label, column, original, next } of [
    { label: "coordinated wrong canonical business", column: "business_ref_id", original: BUSINESS, next: foreignBusiness },
    { label: "coordinated wrong external account", column: "provider_account_ref_id", original: ACCOUNT_REF, next: foreignAccountRef },
    { label: "coordinated wrong provider with matching external account", column: "provider_account_ref_id", original: ACCOUNT_REF, next: otherProvider },
  ] as const) {
    await refusesPublication(label, ...ownedRows.map(target => ({ ...target, column, original, next })));
  }
  for (const [id, original] of [[fullManifest.id, completeRun], [fullReplay.id, replayRun]] as const) {
    for (const next of [null, foreignRun]) await refusesPublication(`manifest row run ${original === completeRun ? "original" : "replay"} ${next === null ? "NULL" : "wrong"}`,
      { table: manifests, ids: [id], column: "run_id", original, next });
  }
  await refusesPublication("coordinated wrong old pointer, candidate and facts run",
    { ...rootRows[0], column: "published_by_run_id", original: completeRun, next: foreignRun },
    { ...rootRows[1], column: "source_run_id", original: completeRun, next: foreignRun },
    ...factRows.map(target => ({ ...target, column: "source_run_id" as const, original: completeRun, next: foreignRun })));
  for (const { label, ...target } of publicationOwners) {
    for (const { column, original, next } of [
      { column: "business_id", original: BUSINESS, next: foreignBusiness },
      { column: "provider_account_id", original: ACCOUNT, next: "act_d170_foreign" },
      { column: "day", original: receiptDay, next: "2026-09-19" },
    ] as const) {
      await refusesPublication(`${label} ${column} wrong text scope`, { ...target, column, original, next });
    }
  }
  for (const { column, original, next } of [
    { column: "business_id", original: BUSINESS, next: foreignBusiness },
    { column: "provider_account_id", original: ACCOUNT, next: "act_d170_foreign" },
    { column: "day", original: receiptDay, next: "2026-09-19" },
  ] as const) {
    await refusesPublication(`both manifests sharing wrong ${column} text scope`,
      { ...rootRows[2], column, original, next });
  }
  assert(rejectedPublicationFailures.length === 0, `invalid publication lineage was accepted: ${rejectedPublicationFailures.join(", ")}`);
  assert(await snapshot() === originalPublication, "regression controls changed publication or fact bytes");
  assert(identifiesOriginal(await readUnchangedMetaCorePublication(fullInput)), "publication controls did not restore reuse");
  console.log(`[meta-d170-lineage-seam] PASS: four populated surfaces, 32 invalid fact bindings and ${publicationCases} invalid publication chains`);
  delete process.env.META_CORE_UNCHANGED_CAPTURE_REUSE_ENABLED;
  console.log("[meta-d101-retry-seam] PASS: scoped orphan retirement, retry reuse, fresh-request boundary, D110 manifest-bound republish");
  await resetDbClientCache();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
