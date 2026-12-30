import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Client } from "pg";
import { NATIVE_AD_OPERATOR_RESPONSE_CONTRACT_VERSION } from "@/lib/creative-decision-engine/ad-operator-response-detection";
import type { NativePublicationActionScope } from "@/lib/creative-decision-engine/jobs/native-publication-authority";
import { NATIVE_AD_ENGINE_VERSION } from "@/lib/creative-decision-engine/types";
import { CREATE_PUBLICATION_GUARDED_DECISION_ORIGIN_META_ADS_ACTION_LOG_QUERY } from "@/lib/meta/ads-action-log";
import { validNativeConfigInputEvidence } from "@/lib/meta/native-config-action-authority.fixture";

/** Runs only inside the owned, freshly migrated publication fixture. */
export async function verifyOwnedNativePublicationManualClaim(
  client: Client,
  peer: Client,
  action: NativePublicationActionScope,
) {
  const { rows: [version] } = await peer.query<{ id: string; original: string }>(`
    SELECT v.id::text, v.validation_summary::text AS original
    FROM meta_authoritative_publication_pointers p
    JOIN meta_authoritative_slice_versions v ON v.id = p.active_slice_version_id
    WHERE p.business_ref_id=$1::uuid AND p.provider_account_ref_id=$2::uuid AND p.provider_account_id=$3
      AND p.day=$4::date-1 AND p.surface='campaign_daily'`,
  [action.businessId, action.providerAccountRefId, action.providerAccountId, action.asOfDate]);
  assert(version, "manual claim fixture requires the exact selected campaign publication");
  const digest = (purpose: string) => createHash("sha256").update(`${action.jobRunId}/${purpose}`).digest("hex");
  const claim = async (key: string) => (await client.query<{
    log: { payload_request: Record<string, unknown>; status: string } | null;
    publication_refusal: string | null;
  }>(CREATE_PUBLICATION_GUARDED_DECISION_ORIGIN_META_ADS_ACTION_LOG_QUERY, [
    action.businessId, action.providerAccountId, action.adId, action.snapshotId, action.evaluationId,
    NATIVE_AD_ENGINE_VERSION, action.decisionHash, "pause", null,
    { source_job_run_id: "client-value", source_input_hash: "client-value" }, key, false, "fixture_creative_1",
  ])).rows[0];

  let changed = false;
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    await client.query(`UPDATE engine_v3_ad_decision_snapshots_daily
      SET label='cut', raw_label='cut', authorized_action='cut' WHERE id=$1::uuid`, [action.snapshotId]);
    await client.query(`INSERT INTO engine_v3_ad_decision_input_evidence (contract_version,input_hash,input_evidence_json)
      SELECT contract_version,input_hash,$2::jsonb FROM engine_v3_ad_decision_evaluations WHERE id=$1::uuid
      ON CONFLICT DO NOTHING`, [action.evaluationId, validNativeConfigInputEvidence()]);
    await client.query(`INSERT INTO engine_v3_ad_recommendation_episodes (
        contract_version,episode_key,business_ref_id,business_id,provider_account_ref_id,provider_account_id,
        decision_entity_type,decision_entity_id,ad_id,creative_id,as_of_date,engine_version,scope_type,scope_id,
        decision_snapshot_id,evaluation_id,input_hash,decision_hash,decision_label,recommended_at,captured_at,job_run_id)
      SELECT $2,$3,business_ref_id,business_id,provider_account_ref_id,provider_account_id,
        decision_entity_type,decision_entity_id,ad_id,creative_id,as_of_date,engine_version,scope_type,scope_id,
        id,evaluation_id,input_hash,decision_hash,label,computed_at,statement_timestamp(),job_run_id
      FROM engine_v3_ad_decision_snapshots_daily WHERE id=$1::uuid`,
    [action.snapshotId, NATIVE_AD_OPERATOR_RESPONSE_CONTRACT_VERSION, digest("operator-episode")]);

    const positiveKey = digest("positive-claim");
    await client.query("SAVEPOINT positive_publication_claim");
    const first = await claim(positiveKey);
    assert.equal(first?.publication_refusal, null);
    assert.equal(first?.log?.status, "pending");
    assert.equal(first?.log?.payload_request.source_job_run_id, action.jobRunId);
    assert.equal(first?.log?.payload_request.source_input_hash, action.inputHash);
    assert.equal(first?.log?.payload_request.source_provider_account_ref_id, action.providerAccountRefId);
    assert.deepEqual(await claim(positiveKey), { log: null, publication_refusal: null }, "armed conflict cannot insert a second audit row");
    await client.query("ROLLBACK TO SAVEPOINT positive_publication_claim");

    const original = (await peer.query(`UPDATE meta_authoritative_slice_versions
      SET validation_summary='{"manualClaimProofChanged":true}'::jsonb WHERE id=$1::uuid`, [version.id])).rowCount;
    changed = original === 1;
    assert(changed, "the second connection must commit a proof change between claims");
    const staleKey = digest("stale-claim");
    assert.deepEqual(await claim(staleKey), { log: null, publication_refusal: "native_publication_changed" });
    const { rows: [counts] } = await client.query<{ count: number }>(`SELECT count(*)::int AS count
      FROM meta_ads_action_log WHERE business_id=$1::uuid AND idempotency_key IN ($2,$3)`,
    [action.businessId, positiveKey, staleKey]);
    assert.equal(counts?.count, 0, "refused claim must not create an actionable pending row");
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      if (changed) await peer.query(`UPDATE meta_authoritative_slice_versions
        SET validation_summary=$2::jsonb WHERE id=$1::uuid`, [version.id, version.original]);
    }
  }
  console.log("[native-publication-manual-claim-seam] PASS actual pending audit claim, idempotency and concurrent publication refusal");
}
