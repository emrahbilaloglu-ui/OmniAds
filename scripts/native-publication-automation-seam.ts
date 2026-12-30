import assert from "node:assert/strict";
import type { Client } from "pg";
import { resetDbClientCache } from "@/lib/db";
import { AD_DECISION_EVALUATION_CONTRACT_VERSION } from "@/lib/creative-decision-engine/evaluation-store";
import type { NativePublicationActionScope } from "@/lib/creative-decision-engine/jobs/native-publication-authority";
import {
  claimMetaAutomationProposal,
  projectNativeAdProposals,
  readMetaAutomationProposalPublicationRefusal,
  readMetaAutomationProposalQueue,
  releaseMetaAutomationProposalClaim,
  scheduledMetaAutomationPublicationQueueSql,
} from "@/lib/meta/automation-proposals";
import { validNativeConfigInputEvidence } from "@/lib/meta/native-config-action-authority.fixture";

/** The migrated publication seam owns the tenant, decision and both connections. */
export async function verifyOwnedNativePublicationAutomation(
  client: Client,
  peer: Client,
  scope: NativePublicationActionScope,
): Promise<void> {
  const fixtureDatabase = "adsecute_migrations_from_zero";
  const { rows: [server] } = await client.query(
    "SELECT current_database() AS database, host(inet_server_addr()) AS address, inet_server_port() AS port",
  );
  assert(server?.database === fixtureDatabase && server.address === "127.0.0.1" &&
    server.port === client.port && client.port > 1024 && ![5432, 15432].includes(client.port) &&
    client.user === "postgres" && peer.database === fixtureDatabase && peer.port === client.port &&
    peer.host === "127.0.0.1", "automation proof requires the owned migrated PostgreSQL cluster");

  const { rows: [owner] } = await client.query<{ owner_id: string }>(
    "SELECT owner_id::text FROM businesses WHERE id=$1", [scope.businessId],
  );
  assert(owner?.owner_id, "the positive fixture must have an owned proposal actor");
  const databaseUrl = process.env.DATABASE_URL;
  const gate = "ENGINE_V3_NATIVE_PUBLICATION_ACTION_GATE_ENABLED";
  const previousGate = process.env[gate];
  process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${client.port}/${fixtureDatabase}?sslmode=disable`;
  process.env[gate] = "true";
  resetDbClientCache();
  let evidenceInserted = false;
  let previousValidation: { id: string; summary: object } | undefined;
  try {
    const snapshotScope = [scope.snapshotId, scope.businessId, scope.providerAccountRefId, scope.providerAccountId];
    const snapshot = await client.query(`UPDATE engine_v3_ad_decision_snapshots_daily
      SET label='cut', raw_label='cut', authorized_action='cut'
      WHERE id=$1 AND business_ref_id=$2 AND provider_account_ref_id=$3 AND provider_account_id=$4 AND label='keep'`, snapshotScope);
    assert.equal(snapshot.rowCount, 1);
    const evidence = await client.query(`INSERT INTO engine_v3_ad_decision_input_evidence (contract_version,input_hash,input_evidence_json)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [AD_DECISION_EVALUATION_CONTRACT_VERSION, scope.inputHash, validNativeConfigInputEvidence()]);
    evidenceInserted = evidence.rowCount === 1;
    await client.query(`INSERT INTO meta_ad_dimensions (business_id,provider_account_id,ad_id,ad_status,ad_name_current)
      VALUES ($1,$2,$3,'ACTIVE','Owned publication fixture')`, [scope.businessId, scope.providerAccountId, scope.adId]);
    await client.query(`INSERT INTO meta_automation_decision_type_modes (business_id,decision_type,mode)
      VALUES ($1,'pause','semi_auto')`, [scope.businessId]);

    const project = () => projectNativeAdProposals({
      businessId: scope.businessId, providerAccountId: scope.providerAccountId, snapshotDate: scope.asOfDate,
    });
    const list = async () => (await readMetaAutomationProposalQueue(scope)).proposals;
    const listScheduled = async () => {
      const { prefix, predicate } = scheduledMetaAutomationPublicationQueueSql();
      return (await client.query<{ id: string }>(`${prefix} SELECT id::text AS id FROM meta_automation_proposals
        WHERE business_id=$1::uuid AND provider_account_id=$2 AND status='pending' AND expires_at>now() ${predicate}
        ORDER BY created_at ASC LIMIT 1`, [scope.businessId, scope.providerAccountId])).rows.map((row) => row.id);
    };
    assert.deepEqual(await project(), { projected: 1, ran: true, withheld: null });
    const proposals = await list();
    assert.equal(proposals.length, 1);
    const [proposal] = proposals;
    assert(proposal);
    assert.deepEqual(await listScheduled(), [proposal.id]);
    assert.equal(proposal.evidenceRef.jobRunId, scope.jobRunId);
    assert.equal(proposal.evidenceRef.providerAccountRefId, scope.providerAccountRefId);
    assert.equal(proposal.evidenceRef.inputHash, scope.inputHash);
    const claim = (evidenceRef = proposal.evidenceRef) => claimMetaAutomationProposal({
      businessId: scope.businessId, providerAccountId: scope.providerAccountId, proposalId: proposal.id,
      claimedBy: owner.owner_id, expectedNativeEvidenceRef: evidenceRef,
    });
    const staleClick = await claim({ ...proposal.evidenceRef, jobRunId: "00000000-0000-4000-8000-000000000001" });
    assert.equal(staleClick.status === "conflict" && staleClick.reason, "native_proposal_lineage_changed");

    const changedSlice = await client.query<{ id: string; summary: object }>(
      `SELECT id::text, validation_summary AS summary FROM meta_authoritative_slice_versions
        WHERE business_ref_id=$1 AND provider_account_ref_id=$2 AND day=$3::date-1 AND surface='campaign_daily'`,
      [scope.businessId, scope.providerAccountRefId, scope.asOfDate]);
    assert.equal(changedSlice.rows.length, 1);
    previousValidation = changedSlice.rows[0]!;
    await peer.query("BEGIN");
    try {
      await peer.query(`UPDATE meta_authoritative_slice_versions
        SET validation_summary=jsonb_set(validation_summary,'{seam_publication_changed}','true'::jsonb) WHERE id=$1`,
      [previousValidation.id]);
      assert.deepEqual((await list()).map((item) => item.id), [proposal.id], "uncommitted publication proof is invisible");
      await peer.query("COMMIT");
    } catch (error) {
      await peer.query("ROLLBACK");
      throw error;
    }
    assert.deepEqual(await list(), [], "even an already projected Cut is withheld after a publication commit");
    assert.deepEqual(await listScheduled(), [], "a stale snapshot cannot take the scheduler's bounded queue slot");
    assert.equal(await readMetaAutomationProposalPublicationRefusal({ ...scope, proposalId: proposal.id }), "native_publication_changed");
    const changed = await claim();
    assert.equal(changed.status === "conflict" && changed.reason, "native_publication_changed");
    const { rows: [stillPending] } = await client.query("SELECT status, claim_token FROM meta_automation_proposals WHERE id=$1", [proposal.id]);
    assert.deepEqual(stillPending, { status: "pending", claim_token: null });

    assert.deepEqual(await project(), { projected: 0, ran: true, withheld: null });
    const { rows: [withdrawn] } = await client.query("SELECT status, decision_note, claim_token FROM meta_automation_proposals WHERE id=$1", [proposal.id]);
    assert.deepEqual(withdrawn, { status: "expired", decision_note: "native_ad_decision_withdrawn", claim_token: null });

    await peer.query("UPDATE meta_authoritative_slice_versions SET validation_summary=$2 WHERE id=$1",
      [previousValidation.id, previousValidation.summary]);
    previousValidation = undefined;
    assert.deepEqual(await project(), { projected: 1, ran: true, withheld: null });
    assert.deepEqual((await list()).map((item) => item.id), [proposal.id]);
    const concurrent = await Promise.all([claim(), claim()]);
    const winners = concurrent.filter((value) => value.status === "claimed");
    assert.equal(winners.length, 1, "a fresh publication does not weaken the existing single-claimer invariant");
    const [winner] = winners;
    assert(winner?.status === "claimed");
    assert.equal(await releaseMetaAutomationProposalClaim({ ...scope, proposalId: proposal.id, claimToken: winner.claimToken }), true);
    console.log("[native-publication-automation-seam] PASS real projection, confirmed approval lineage, scheduled queue, stale commit/claim/withdrawal, and single-claimer replay");
  } finally {
    try {
      if (previousValidation) {
        await peer.query("UPDATE meta_authoritative_slice_versions SET validation_summary=$2 WHERE id=$1",
          [previousValidation.id, previousValidation.summary]);
      }
      await client.query("DELETE FROM meta_automation_proposals WHERE business_id=$1 AND provider_account_id=$2 AND scope_id=$3",
        [scope.businessId, scope.providerAccountId, scope.adId]);
      await client.query("DELETE FROM meta_automation_decision_type_modes WHERE business_id=$1 AND decision_type='pause'", [scope.businessId]);
      await client.query("DELETE FROM meta_ad_dimensions WHERE business_id=$1 AND provider_account_id=$2 AND ad_id=$3",
        [scope.businessId, scope.providerAccountId, scope.adId]);
      if (evidenceInserted) {
        await client.query("DELETE FROM engine_v3_ad_decision_input_evidence WHERE contract_version=$1 AND input_hash=$2",
          [AD_DECISION_EVALUATION_CONTRACT_VERSION, scope.inputHash]);
      }
      await client.query(`UPDATE engine_v3_ad_decision_snapshots_daily SET label='keep', raw_label='keep',authorized_action=NULL
        WHERE id=$1 AND business_ref_id=$2 AND provider_account_ref_id=$3`, [scope.snapshotId, scope.businessId, scope.providerAccountRefId]);
    } finally {
      resetDbClientCache();
      if (databaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = databaseUrl;
      if (previousGate === undefined) delete process.env[gate];
      else process.env[gate] = previousGate;
    }
  }
}
