import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { DbClient } from "@/lib/db";
import { AD_CALIBRATION_JOB_NAME, computeNativeAdCalibrationCellSetHash, NATIVE_AD_CALIBRATION_CONTRACT_VERSION, runAdCalibrationJob } from "@/lib/creative-decision-engine/jobs/ad-calibration-job";
import { AD_DECISIONS_JOB_NAME } from "@/lib/creative-decision-engine/jobs/ad-decisions-job";
import { readNativeCalibrationReuseReceipt, readSuccessfulNativeJobs } from "@/lib/creative-decision-engine/jobs/native-ad-scheduled";
import { AD_DECISION_EVALUATION_CONTRACT_VERSION } from "@/lib/creative-decision-engine/evaluation-store";
import { NATIVE_AD_ENGINE_VERSION } from "@/lib/creative-decision-engine/types";
import { verifyOwnedNativePublicationManualClaim } from "./native-publication-manual-claim-seam";
import { verifyOwnedNativePublicationAutomation } from "./native-publication-automation-seam";
import {
  NATIVE_PUBLICATION_SURFACES,
  compareNativePublicationWithCalibration,
  nativePublicationActionRefusalSql,
  nativePublicationGenerationAllowedSql,
  readNativePublicationObservation,
  verifyNativePublicationAction,
  verifyNativePublicationRead,
  type NativePublicationActionScope,
  type NativePublicationScope,
} from "@/lib/creative-decision-engine/jobs/native-publication-authority";

const DATABASE = "adsecute_migrations_from_zero";
const AS_OF = "2026-10-15";
const FOCAL_DAY = "2026-10-14";
const CUTOFF = "2026-10-17T12:00:00.000Z";

function queryClient(client: Client): DbClient {
  const tag = () => { throw new Error("The publication observation must use the owned query connection"); };
  return Object.assign(tag, {
    query: async <Row extends Record<string, unknown>>(text: string, args: unknown[] = []) =>
      (await client.query<Row>(text, args)).rows,
  });
}

async function addBinding(client: Client): Promise<NativePublicationScope> {
  const businessId = randomUUID();
  const providerAccountRefId = randomUUID();
  const providerAccountId = `act_${BigInt(`0x${providerAccountRefId.replaceAll("-", "").slice(0, 15)}`)}`;
  const owner = randomUUID();
  await client.query(`INSERT INTO users (id, name, email, password_hash)
    VALUES ($1::uuid, 'Owned publication fixture', $2, 'synthetic-only')`, [owner, `${owner}@example.invalid`]);
  await client.query(`INSERT INTO businesses (id, name, owner_id)
    VALUES ($1::uuid, 'Owned publication fixture', $2::uuid)`, [businessId, owner]);
  await client.query(`INSERT INTO provider_accounts (id, provider, external_account_id, account_name, currency, timezone)
    VALUES ($1::uuid, 'meta', $2, 'Owned publication fixture', 'USD', 'Europe/Istanbul')`, [providerAccountRefId, providerAccountId]);
  await client.query(`INSERT INTO business_provider_accounts
    (business_id, provider, provider_account_ref_id, provider_account_id, position, is_selected)
    VALUES ($1::text, 'meta', $2::uuid, $3, 0, TRUE)`, [businessId, providerAccountRefId, providerAccountId]);
  return { businessId, providerAccountRefId, providerAccountId, asOfDate: AS_OF, cutoff: CUTOFF };
}

async function publishFixtureDay(client: Client, scope: NativePublicationScope, day: string, mode: "finalized" | "provisional" | "before_close" = "finalized") {
  const manifest = randomUUID();
  const run = randomUUID();
  const params = [scope.businessId, scope.providerAccountRefId, scope.providerAccountId, day, manifest, run, randomUUID(), mode];
  await client.query(`
    INSERT INTO meta_authoritative_source_manifests
      (id, business_id, business_ref_id, provider_account_ref_id, provider_account_id, day, surface, account_timezone,
       source_kind, source_window_kind, run_id, fetch_status, raw_snapshot_watermark, source_spend,
       validation_basis_version, meta_json, started_at, completed_at, created_at, updated_at)
    SELECT $5::uuid, ($1::uuid)::text, $1::uuid, $2::uuid, $3, $4::date, 'account_daily', 'Europe/Istanbul',
      'finalize_day', 'historical', $6, 'completed', $7, 0,
      'meta-authoritative-finalization-v2', '{"rowsFetchedTotal":0,"zeroSpendFinalizedDay":true}'::jsonb,
      t - interval '1 minute', t, t, t
    FROM (SELECT (($4::date + 1)::timestamp + CASE WHEN $8 = 'before_close'
      THEN interval '-4 hours' ELSE interval '9 hours' END) AT TIME ZONE 'UTC' AS t) clock`, params);
  const slices = new Map<string, string>();
  for (const surface of NATIVE_PUBLICATION_SURFACES) {
    const slice = randomUUID();
    slices.set(surface, slice);
    const surfaceParams = [scope.businessId, scope.providerAccountRefId, scope.providerAccountId, day, manifest, run, surface, mode, slice];
    await client.query(`
      INSERT INTO meta_authoritative_slice_versions
        (id, business_id, business_ref_id, provider_account_ref_id, provider_account_id, day, surface, manifest_id, candidate_version,
         state, truth_state, validation_status, status, staged_row_count, aggregated_spend, validation_summary, source_run_id,
         published_at, created_at, updated_at)
      SELECT $9::uuid, ($1::uuid)::text, $1::uuid, $2::uuid, $3, $4::date, $7, $5::uuid, 1,
        CASE WHEN $8 = 'provisional' THEN 'live' ELSE 'finalized_verified' END,
        CASE WHEN $8 = 'provisional' THEN 'provisional' ELSE 'finalized' END,
        CASE WHEN $8 = 'provisional' THEN 'pending' ELSE 'passed' END,
        'published', 0, 0, '{"checkedCount":0}'::jsonb, $6, m.completed_at + interval '1 minute',
        m.completed_at, m.completed_at + interval '1 minute'
      FROM meta_authoritative_source_manifests m WHERE m.id=$5::uuid`, surfaceParams);
    await client.query(`
      INSERT INTO meta_authoritative_publication_pointers
        (business_id, business_ref_id, provider_account_ref_id, provider_account_id, day, surface, active_slice_version_id,
         published_by_run_id, publication_reason, published_at, created_at, updated_at)
      SELECT ($1::uuid)::text, $1::uuid, $2::uuid, $3, $4::date, $7, $9::uuid, $6,
        CASE WHEN $8 = 'provisional' THEN 'live_observation' ELSE 'authoritative_finalize' END,
        m.completed_at + interval '1 minute', m.completed_at, m.completed_at + interval '1 minute'
      FROM meta_authoritative_source_manifests m WHERE m.id=$5::uuid`, surfaceParams);
  }
  return { manifest, slices };
}

async function withRolledBack(client: Client, test: () => Promise<void>) {
  await client.query("BEGIN");
  try { await test(); }
  finally { await client.query("ROLLBACK"); }
}

async function verifyDailyFactOwnership(client: Client, peer: Client) {
  const scope = await addBinding(client);
  const foreign = await addBinding(client);
  const focal = await publishFixtureDay(client, scope, FOCAL_DAY);
  const db = queryClient(client);
  const read = () => readNativePublicationObservation(db, scope);
  const entityForSurface = { campaign_daily: "campaign_id", adset_daily: "adset_id", ad_daily: "ad_id" } as const;
  const seed = (surface: (typeof NATIVE_PUBLICATION_SURFACES)[number], businessId: string, day: string) => client.query(`
    INSERT INTO meta_${surface} (business_id,business_ref_id,provider_account_ref_id,provider_account_id,date,
      ${entityForSurface[surface]},account_timezone,account_currency,source_run_id,truth_state,validation_status,
      finalized_at,created_at,updated_at)
    SELECT $2::text,slice.business_ref_id,slice.provider_account_ref_id,slice.provider_account_id,$3::date,
      'owned-fact','Europe/Istanbul','USD',slice.source_run_id,'finalized','passed',
      slice.published_at,slice.published_at,slice.published_at
    FROM meta_authoritative_slice_versions slice WHERE slice.id=$1::uuid`,
  [focal.slices.get(surface), businessId, day]);
  await client.query("UPDATE meta_authoritative_slice_versions SET staged_row_count=1 WHERE id=ANY($1::uuid[])",
    [[...focal.slices.values()]]);
  for (const surface of NATIVE_PUBLICATION_SURFACES) await seed(surface, scope.businessId, FOCAL_DAY);
  const baseline = await read();
  assert.equal(baseline.status, "observed", "run-bound warehouse rows must admit the exact published slice");
  const openScope = { ...scope, cutoff: `${AS_OF}T19:00:00.000Z` };
  const readOpen = () => readNativePublicationObservation(db, openScope);
  const seedOpenParents = async () => {
    for (const surface of ["campaign_daily", "adset_daily"] as const) {
      await client.query(`INSERT INTO meta_${surface}
        (business_id,business_ref_id,provider_account_ref_id,provider_account_id,date,
         ${entityForSurface[surface]},account_timezone,account_currency,truth_state,validation_status,created_at,updated_at)
        VALUES ($1::text,$1::uuid,$2::uuid,$3,$4::date,'preview-parent','Europe/Istanbul','USD','finalized','passed',$5,$5)`,
      [scope.businessId, scope.providerAccountRefId, scope.providerAccountId, AS_OF, `${AS_OF}T18:59:00.000Z`]);
    }
  };
  const invalid = async (surface: (typeof NATIVE_PUBLICATION_SURFACES)[number], observationScope = scope, message?: string) => {
    const observation = await readNativePublicationObservation(db, observationScope);
    assert.equal(observation.status, "unavailable", message);
    assert.equal(observation.surfaces.find(row => row.surface === surface)?.invalid, 1, message);
  };
  for (const surface of NATIVE_PUBLICATION_SURFACES) {
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_${surface} SET source_run_id=$2 WHERE business_ref_id=$1::uuid`,
        [scope.businessId, randomUUID()]);
      await invalid(surface);
    });
    await withRolledBack(client, async () => {
      await client.query(`DELETE FROM meta_${surface} WHERE business_ref_id=$1::uuid`, [scope.businessId]);
      await invalid(surface);
    });
  }
  for (const surface of ["campaign_daily", "adset_daily"] as const) {
    await withRolledBack(client, async () => {
      await seed(surface, foreign.businessId, FOCAL_DAY);
      await invalid(surface);
    });
  }
  await withRolledBack(client, async () => {
    await client.query("UPDATE meta_ad_daily SET provider_account_ref_id=$2::uuid WHERE business_ref_id=$1::uuid",
      [scope.businessId, foreign.providerAccountRefId]);
    await invalid("ad_daily");
  });
  await withRolledBack(client, async () => {
    await seed("ad_daily", scope.businessId, "2026-10-13");
    await invalid("ad_daily");
  });
  await withRolledBack(client, async () => {
    const before = await readOpen();
    assert.equal(before.status, "observed");
    await seedOpenParents();
    assert.deepEqual(await readOpen(), before, "an absent open slice with only unused Today parents keeps its exact V3 identity");
    await invalid("campaign_daily", { ...scope, cutoff: `${AS_OF}T21:01:00.000Z` });
    await invalid("adset_daily", { ...scope, cutoff: `${AS_OF}T21:01:00.000Z` });

    await client.query(`UPDATE meta_campaign_daily SET business_id=$2 WHERE business_ref_id=$1::uuid AND date=$3::date`,
      [scope.businessId, foreign.businessId, AS_OF]);
    await invalid("campaign_daily", openScope);
  });
  const rawSnapshot = randomUUID();
  await client.query(`INSERT INTO meta_raw_snapshots
    (id,business_id,business_ref_id,provider_account_ref_id,provider_account_id,endpoint_name,start_date,end_date,payload_hash)
    VALUES ($1::uuid,$2::text,$2::uuid,$3::uuid,$4,'owned_today_shape_fixture',$5::date,$5::date,$1::text)`,
  [rawSnapshot, scope.businessId, scope.providerAccountRefId, scope.providerAccountId, AS_OF]);
  const conflictingOpenParentShape = [
    ["business_ref_id", foreign.businessId],
    ["provider_account_ref_id", foreign.providerAccountRefId],
    ["account_timezone", "UTC"],
    ["truth_state", "provisional"],
    ["validation_status", "pending"],
    ["source_run_id", randomUUID()],
    ["source_snapshot_id", rawSnapshot],
    ["finalized_at", openScope.cutoff],
  ] as const;
  for (const surface of ["campaign_daily", "adset_daily"] as const) {
    for (const [column, value] of conflictingOpenParentShape) {
      await withRolledBack(client, async () => {
        await seedOpenParents();
        const changed = await client.query(`UPDATE meta_${surface} SET ${column}=$3
          WHERE business_id=$1 AND date=$2::date`, [scope.businessId, AS_OF, value]);
        assert.equal(changed.rowCount, 1);
        await invalid(surface, openScope, `Today ${surface} with conflicting ${column} must stay in the census`);
      });
    }
  }
  await withRolledBack(client, async () => {
    const before = await readOpen();
    await seedOpenParents();
    await seed("ad_daily", foreign.businessId, AS_OF);
    await client.query(`UPDATE meta_ad_daily SET campaign_id='preview-parent',adset_id='preview-parent'
      WHERE business_id=$1 AND date=$2::date`, [foreign.businessId, AS_OF]);
    assert.deepEqual(await readOpen(), before, "a different tenant's Ad cannot use the Today parents");

    await seed("ad_daily", scope.businessId, AS_OF);
    const openAd = [scope.businessId, AS_OF];
    await client.query(`UPDATE meta_ad_daily SET campaign_id='unrelated', adset_id='unrelated',
      updated_at=$3::timestamptz + interval '1 minute' WHERE business_id=$1 AND date=$2::date`,
    [...openAd, openScope.cutoff]);
    await invalid("ad_daily", openScope);
    const unrelated = await readOpen();
    assert.equal(unrelated.surfaces.find(row => row.surface === "campaign_daily")?.invalid, 0);
    assert.equal(unrelated.surfaces.find(row => row.surface === "adset_daily")?.invalid, 0);

    await client.query(`UPDATE meta_ad_daily SET adset_id='preview-parent' WHERE business_id=$1 AND date=$2::date`, openAd);
    await invalid("adset_daily", openScope);
    assert.equal((await readOpen()).surfaces.find(row => row.surface === "campaign_daily")?.invalid, 0);
    await client.query(`UPDATE meta_ad_daily SET campaign_id='preview-parent' WHERE business_id=$1 AND date=$2::date`, openAd);
    await invalid("campaign_daily", openScope);
  });
  await withRolledBack(client, async () => {
    await seedOpenParents();
    await client.query("UPDATE provider_accounts SET timezone='Invalid/Fixture' WHERE id=$1::uuid", [scope.providerAccountRefId]);
    await invalid("campaign_daily", openScope);
    await invalid("adset_daily", openScope);
  });
  await withRolledBack(client, async () => {
    const open = await publishFixtureDay(client, scope, AS_OF, "provisional");
    const provisionalClock = `${AS_OF}T11:00:00.000Z`;
    await client.query(`UPDATE meta_authoritative_source_manifests
      SET created_at=$2, updated_at=$2, completed_at=$2 WHERE id=$1::uuid`, [open.manifest, provisionalClock]);
    await client.query(`UPDATE meta_authoritative_slice_versions
      SET created_at=$2, updated_at=$2, published_at=$2 WHERE id=ANY($1::uuid[])`, [[...open.slices.values()], provisionalClock]);
    await client.query(`UPDATE meta_authoritative_publication_pointers
      SET created_at=$2, updated_at=$2, published_at=$2 WHERE active_slice_version_id=ANY($1::uuid[])`,
    [[...open.slices.values()], provisionalClock]);
    const before = await readOpen();
    assert.equal(before.status, "observed");
    assert.equal(before.surfaces.find(row => row.surface === "ad_daily")?.provisional, 1);
    await seedOpenParents();
    assert.deepEqual(await readOpen(), before, "unused Today parents keep the existing provisional pointer identity");
    await seed("ad_daily", scope.businessId, AS_OF);
    await invalid("ad_daily", openScope);
  });
  await withRolledBack(client, async () => {
    await client.query("UPDATE meta_ad_daily SET updated_at=updated_at+interval '1 second' WHERE business_ref_id=$1::uuid",
      [scope.businessId]);
    await invalid("ad_daily");
  });
  await withRolledBack(client, async () => {
    await client.query("UPDATE meta_ad_daily SET finalized_at=NULL WHERE business_ref_id=$1::uuid", [scope.businessId]);
    await invalid("ad_daily");
  });
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    assert.deepEqual(await read(), baseline);
    await peer.query("UPDATE meta_ad_daily SET source_run_id=NULL WHERE business_ref_id=$1::uuid", [scope.businessId]);
    assert.deepEqual(await read(), baseline, "an owned producer keeps the pointers and facts of one database snapshot");
  } finally { await client.query("ROLLBACK"); }
  await invalid("ad_daily");
  await peer.query(`UPDATE meta_ad_daily SET source_run_id=(
      SELECT source_run_id FROM meta_authoritative_slice_versions WHERE id=$2::uuid
    ) WHERE business_ref_id=$1::uuid`, [scope.businessId, focal.slices.get("ad_daily")]);
  assert.deepEqual(await read(), baseline, "restoring the unchanged published facts restores the same proof");
  console.log("[native-publication-authority-seam] PASS actual warehouse ownership, staged counts, both business keys, clocks, and committed fact visibility");
}

async function verifyCalibrationReceipt(client: Client, peer: Client) {
  const { rows: [clock] } = await client.query<{ as_of: string; last_closed: string }>(`
    SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS as_of,
      to_char((now() AT TIME ZONE 'UTC')::date - 2, 'YYYY-MM-DD') AS last_closed`);
  assert(clock);
  const binding = await addBinding(client);
  const publication = await publishFixtureDay(client, binding, clock.last_closed);
  const db = queryClient(client);
  const defaults = { enabled: true, shadowOnly: true, surfaceVisible: false };
  const run = () => runAdCalibrationJob({ businessId: binding.businessId, asOf: clock.as_of }, {
    db,
    businessGuard: async () => null,
    resolveObservedAov: async () => undefined,
    resolveFlags: async () => ({ ...defaults, businessId: binding.businessId, presetOverride: null, envDefaults: defaults,
      source: { enabled: "env", shadowOnly: "env", surfaceVisible: "env", presetOverride: null } }),
    transaction: async (operation) => {
      await client.query("BEGIN");
      try {
        const result = await operation();
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
  });
  const readBatchReceipt = async (jobRunId: string) => {
    const { rows: [row] } = await client.query<{ metadata: { batches: Array<Record<string, unknown>> } }>(`
      SELECT error_json -> 'metadata' AS metadata FROM engine_v3_job_runs
      WHERE id=$1::uuid AND business_ref_id=$2::uuid AND status='success'`, [jobRunId, binding.businessId]);
    assert(row?.metadata?.batches?.length === 1, "real calibration did not retain a single per-account batch receipt");
    return row.metadata.batches[0]!;
  };

  const flag = "ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED";
  const reuseGate = "ENGINE_V3_NATIVE_CALIBRATION_PUBLICATION_GATE_ENABLED";
  const previous = process.env[flag];
  const previousGate = process.env[reuseGate];
  try {
    delete process.env[flag];
    delete process.env[reuseGate];
    const legacy = await run();
    assert.equal(legacy.status, "success", `flag-off calibration failed: ${legacy.errorMessage ?? "unknown"}`);
    const legacyReceipt = await readBatchReceipt(legacy.jobRunId);
    assert.equal(legacyReceipt.source_publication, undefined, "flag-off receipt acquired new authority");

    process.env[flag] = "true";
    const verified = await run();
    assert.equal(verified.status, "success", `flag-on calibration failed: ${verified.errorMessage ?? "unknown"}`);
    const batch = verified.batches[0]!;
    assert.equal(batch.batchId, legacy.batches[0]?.batchId, "observational proof must not rewrite a reusable immutable calibration batch");
    assert.equal(batch.idempotentReplay, true);
    const receipt = await readBatchReceipt(verified.jobRunId);
    assert.deepEqual({
      ref: receipt.provider_account_ref_id, account: receipt.provider_account_id, batch: receipt.batch_id,
      source: receipt.source_manifest_hash, cells: receipt.cell_set_hash, generation: receipt.generation_content_hash,
    }, {
      ref: binding.providerAccountRefId, account: binding.providerAccountId, batch: batch.batchId,
      source: batch.sourceManifestHash, cells: batch.cellSetHash, generation: batch.generationContentHash,
    }, "publication receipt must be attached to the exact account and complete batch");
    const observe = () => readNativePublicationObservation(db, {
      ...binding, asOfDate: clock.as_of, cutoff: new Date().toISOString(),
    });
    const expected = await observe();
    assert.equal(expected.status, "observed");
    assert.deepEqual(receipt.source_publication, expected);
    const selected = { providerAccountRefId: binding.providerAccountRefId, providerAccountId: binding.providerAccountId,
      batchId: batch.batchId, batchCellSetHash: batch.cellSetHash, batchInputManifestHash: batch.inputManifestHash,
      sourceManifestHash: batch.sourceManifestHash };
    assert.equal(compareNativePublicationWithCalibration(expected, selected, [receipt]), "matched");
    assert.equal(compareNativePublicationWithCalibration(expected, selected, [legacyReceipt]), "calibration_unverified");

    const reusable = { reusable: true, reason: "reusable" };
    const publicationMismatch = { reusable: false, reason: "source_publication_receipt_mismatch" };
    const readReuse = (calibrationRunId = verified.jobRunId) => readNativeCalibrationReuseReceipt({
      businessId: binding.businessId, asOf: clock.as_of, decisionCutoff: new Date().toISOString(), calibrationRunId,
    }, db);
    const hasScheduledCalibration = async () => (await readSuccessfulNativeJobs({
      businessIds: [binding.businessId], asOf: clock.as_of, decisionCutoff: new Date().toISOString(),
    }, db)).get(binding.businessId)?.has(AD_CALIBRATION_JOB_NAME);
    const setBatches = (batches: unknown[]) => client.query(
      "UPDATE engine_v3_job_runs SET error_json=$2 WHERE id=$1", [verified.jobRunId, { metadata: { batches } }],
    );
    const changeSlice = (connection: Client, surface: "campaign_daily" | "adset_daily") => connection.query(
      "UPDATE meta_authoritative_slice_versions SET validation_summary = '{\"review\":true}'::jsonb WHERE id=$1::uuid",
      [publication.slices.get(surface)],
    );
    await withRolledBack(client, async () => {
      await changeSlice(client, "campaign_daily");
      assert.deepEqual(await readReuse(), reusable, "gate-off legacy scheduler keeps its existing policy");
    });
    process.env[reuseGate] = "true";
    assert.deepEqual(await readReuse(), reusable, "matching receipt permits only previously eligible calibration reuse");
    const planDb = queryClient(client);
    planDb.query = async <Row extends Record<string, unknown>>(sql: string, args: unknown[] = []) => {
      const result = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`, args);
      const plan = JSON.stringify(result.rows[0]);
      assert.equal((plan.match(/"Subplan Name":"CTE manifest_proofs"/g) ?? []).length, 1,
        "the scheduler must plan the manifest proof once for both its verdict and reason");
      return db.query<Row>(sql, args);
    };
    assert.deepEqual(await readNativeCalibrationReuseReceipt({
      businessId: binding.businessId, asOf: clock.as_of, decisionCutoff: new Date().toISOString(),
      calibrationRunId: verified.jobRunId,
    }, planDb), reusable);
    assert.equal(await hasScheduledCalibration(), true, "the scheduler binds the latest selected successful run");
    assert.deepEqual(await readReuse(randomUUID()), { reusable: false, reason: "calibration_run_changed" });
    for (const surface of ["campaign_daily", "adset_daily"] as const) {
      await withRolledBack(client, async () => {
        await changeSlice(client, surface);
        assert.deepEqual(await readReuse(), publicationMismatch, `${surface} changed with the same clocks, IDs and Ad facts`);
        assert.equal(await hasScheduledCalibration(), false, `${surface} drift must reach the scheduler's normal scan`);
      });
    }
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_authoritative_publication_pointers SET updated_at=updated_at+interval '1 hour'
        WHERE active_slice_version_id=ANY($1::uuid[])`, [[...publication.slices.values()]]);
      assert.deepEqual(await readReuse(), reusable, "a clock-only republish keeps the same observation");
      await client.query(`UPDATE meta_authoritative_publication_pointers SET updated_at=now()+interval '1 hour'
        WHERE active_slice_version_id=$1::uuid`, [publication.slices.get("campaign_daily")]);
      assert.deepEqual(await readReuse(), publicationMismatch, "evidence beyond the supplied cutoff cannot certify reuse");
    });
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_authoritative_publication_pointers
        SET publication_reason='manifest_rebind_repair',
            updated_at=(SELECT started_at FROM engine_v3_job_runs WHERE id=$2::uuid)
        WHERE active_slice_version_id=$1::uuid`, [publication.slices.get("ad_daily"), verified.jobRunId]);
      assert.deepEqual(await readReuse(), { reusable: false, reason: "source_publication_changed" },
        "the existing authoritative repair veto takes priority");
    });
    await withRolledBack(client, async () => {
      await client.query("UPDATE business_provider_accounts SET is_selected=false WHERE business_id=$1", [binding.businessId]);
      assert.deepEqual(await readReuse(), { reusable: false, reason: "selected_accounts_changed" });
    });
    await withRolledBack(client, async () => {
      await setBatches([{ ...receipt, source_publication: { ...expected, contractVersion: "native-selected-publication.v2" } }]);
      assert.deepEqual(await readReuse(), publicationMismatch, "pointer-only proof cannot attest a v3 fingerprint");
      await setBatches([{ ...receipt, source_publication: { ...expected, surfaces: [] } }]);
      assert.deepEqual(await readReuse(), publicationMismatch, "malformed coverage cannot attest an equal digest");
      await setBatches([{ ...receipt, source_manifest_hash: "f".repeat(64) }]);
      assert.deepEqual(await readReuse(), publicationMismatch, "a receipt must bind the exact complete batch hashes");
      await setBatches([receipt, receipt]);
      assert.deepEqual(await readReuse(), publicationMismatch, "a duplicate receipt cannot certify the account");
    });
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      assert.deepEqual(await readReuse(), reusable);
      await changeSlice(peer, "adset_daily");
      assert.deepEqual(await readReuse(), reusable, "the scheduler proof and calibration receipt share a snapshot");
    } finally { await client.query("ROLLBACK"); }
    assert.deepEqual(await readReuse(), publicationMismatch, "a fresh statement sees the committed ad set proof change");

    await client.query(`UPDATE meta_authoritative_source_manifests SET meta_json=meta_json || '{"revision":"later proof"}'
      WHERE id=$1::uuid`, [publication.manifest]);
    assert.equal(compareNativePublicationWithCalibration(await observe(), selected, [receipt]), "publication_changed");
    console.log("[native-publication-authority-seam] PASS actual calibration, default-off replay, enabled same-batch publication receipt");
    console.log("[native-publication-authority-seam] PASS actual scheduler receipt: legacy behavior, exact physical batch, campaign/ad set drift, clock/cutoff and committed visibility");
  } finally {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
    if (previousGate === undefined) delete process.env[reuseGate];
    else process.env[reuseGate] = previousGate;
  }
}

async function insertReadFixture(client: Client, table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  assert([table, ...keys].every((name) => /^[a-z][a-z0-9_]*$/.test(name)));
  await client.query(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(",")})`, Object.values(row));
}

async function verifyReadAuthority(client: Client, peer: Client) {
  const { rows: [clock] } = await client.query<{ as_of: string; cutoff: Date }>(`
    SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS as_of,
      statement_timestamp() AS cutoff`);
  assert(clock);
  const binding = await addBinding(client);
  const scope = { ...binding, asOfDate: clock.as_of, cutoff: clock.cutoff.toISOString() };
  await client.query("UPDATE provider_accounts SET timezone='UTC' WHERE id=$1::uuid", [binding.providerAccountRefId]);
  await client.query(`
    WITH manifests AS (
      INSERT INTO meta_authoritative_source_manifests (business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,
        account_timezone,source_kind,source_window_kind,run_id,fetch_status,completed_at,created_at,updated_at)
      SELECT $1::text,$1::uuid,$2::uuid,$3,$4::date-n,'account_daily','UTC','finalize_day','historical',gen_random_uuid()::text,
        'completed',close,close,close FROM generate_series(1,89) n
      CROSS JOIN LATERAL (SELECT (($4::date-n+1)::timestamp AT TIME ZONE 'UTC') AS close) boundary
      RETURNING *
    ), slices AS (
      INSERT INTO meta_authoritative_slice_versions (business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,manifest_id,
        candidate_version,state,truth_state,validation_status,status,staged_row_count,source_run_id,published_at,created_at,updated_at)
      SELECT business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,g.surface,id,
        1,'finalized_verified','finalized','passed','published',0,run_id,completed_at,completed_at,completed_at
      FROM manifests CROSS JOIN unnest($5::text[]) AS g(surface) RETURNING *
    ) INSERT INTO meta_authoritative_publication_pointers (business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,
      active_slice_version_id,published_by_run_id,publication_reason,published_at,created_at,updated_at)
    SELECT business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,id,source_run_id,'authoritative_finalize',
      published_at,created_at,updated_at FROM slices`, [binding.businessId, binding.providerAccountRefId, binding.providerAccountId, scope.asOfDate, NATIVE_PUBLICATION_SURFACES]);

  const db = queryClient(client);
  const publication = await readNativePublicationObservation(db, scope);
  assert.equal(publication.status, "observed");
  assert(publication.surfaces.every((surface) => surface.finalized === 89 && surface.absent === 1));

  const jobRunId = randomUUID(), calibrationId = randomUUID(), batchId = randomUUID(), cellId = randomUUID();
  const snapshotId = randomUUID(), evaluationId = randomUUID(), contextId = randomUUID(), providerAccountId = binding.providerAccountId;
  const hash = "e".repeat(64);
  const owner = { business_ref_id: binding.businessId, business_id: binding.businessId };
  const account = { provider_account_ref_id: binding.providerAccountRefId, provider_account_id: providerAccountId };
  const job = { ...owner, as_of_date: scope.asOfDate, engine_version: NATIVE_AD_ENGINE_VERSION,
    status: "success", started_at: scope.cutoff, finished_at: scope.cutoff, row_count: 1 };
  const source = { ...account, batch_id: batchId, generation_content_hash: hash, input_manifest_hash: hash,
    source_manifest_hash: hash, cell_set_hash: computeNativeAdCalibrationCellSetHash([{
      key: { businessId: binding.businessId, providerAccountRefId: binding.providerAccountRefId, providerAccountId,
        accountTimezone: "UTC", accountCurrency: "USD", cellScope: "objective_cohort_context", objective: "sales",
        cohort: "purchase", optimizationContext: "fixture" }, inputManifestHash: hash, sourceManifestHash: hash,
    }]), source_publication: publication };
  await insertReadFixture(client, "engine_v3_job_runs", { ...job, id: calibrationId, job_name: AD_CALIBRATION_JOB_NAME,
    error_json: { metadata: { batches: [source] } } });
  const parent = { ...owner, ...account, as_of_date: scope.asOfDate, as_of_cutoff: scope.cutoff,
    computed_at: scope.cutoff, engine_version: NATIVE_AD_ENGINE_VERSION, policy_version: "publication-read-fixture", provider: "meta",
    contract_version: NATIVE_AD_CALIBRATION_CONTRACT_VERSION, source_manifest_hash: hash, job_run_id: calibrationId };
  const makeBatch = async (id: string, cell: string, generationHash: string, batchCutoff = scope.cutoff) => {
    const clockBoundParent = { ...parent, as_of_cutoff: batchCutoff, computed_at: batchCutoff };
    await insertReadFixture(client, "engine_v3_ad_account_calibration_batches", { ...clockBoundParent, id,
      transaction_isolation: "repeatable read", source_mode: "current_transaction_snapshot",
      source_provenance_json: { mode: "current_transaction_snapshot", transactionCutoff: batchCutoff,
        transactionIsolation: "repeatable read", providerAccountRefId: binding.providerAccountRefId, providerAccountId },
      expected_cell_count: 1, generation_content_hash: generationHash, input_manifest_hash: hash,
      cell_set_hash: source.cell_set_hash, completeness_status: "writing" });
    await insertReadFixture(client, "engine_v3_ad_account_calibration_daily", { ...clockBoundParent, id: cell, batch_id: id,
      account_timezone: "UTC", account_currency: "USD", cell_scope: "objective_cohort_context", objective: "sales",
      funnel_cohort: "purchase", optimization_context: "fixture", sample_window_start: scope.asOfDate,
      sample_window_end: scope.asOfDate, sample_window_days: 1, source_ad_count: 1, source_day_count: 1,
      eligible_ad_count: 1, mature_ad_count: 1, zero_conversion_ad_count: 0, account_cpa_sample_count: 1,
      meta_attributed_aov_purchase_count_90d: 1, meta_attributed_revenue_90d: 100, meta_aov_quality: "low_sample",
      funnel_calibration_json: {}, metric_sample_counts_json: {}, action_readiness_json: {}, quality_counts_json: {},
      config_authority_counts_json: {}, quality_status: "low_sample", target_authority_status: "missing",
      target_authority_hash: hash, batch_input_manifest_hash: hash, input_manifest_hash: hash });
    await client.query("UPDATE engine_v3_ad_account_calibration_batches SET completeness_status='complete',completed_at=$2 WHERE id=$1", [id, batchCutoff]);
  };
  await makeBatch(batchId, cellId, hash);

  const hydration = { ...account, expected_ad_count: 1, hydrated_ad_count: 1,
    expected_manifest_hash: hash, hydrated_manifest_hash: hash, authoritative_for_prune: true };
  const decision = { ...account, calibration_run_id: calibrationId, calibration_batch_id: batchId,
    status: "matched", source_publication: publication };
  const terminal = { metadata: { hydration_receipts: [hydration], source_publication_receipts: [decision] } };
  await insertReadFixture(client, "engine_v3_job_runs", { ...job, id: jobRunId, job_name: AD_DECISIONS_JOB_NAME,
    dependency_run_id: calibrationId, error_json: terminal });
  const lineage = { ...owner, ...account, as_of_date: scope.asOfDate, engine_version: NATIVE_AD_ENGINE_VERSION,
    scope_type: "account", scope_id: providerAccountId, job_run_id: jobRunId };
  const builder = { ...lineage, contract_version: AD_DECISION_EVALUATION_CONTRACT_VERSION, evaluated_at: scope.cutoff };
  const ad = { ...lineage, decision_entity_type: "ad", decision_entity_id: "fixture_ad_1", ad_id: "fixture_ad_1",
    creative_id: "fixture_creative_1", raw_label: "keep", input_hash: hash, decision_hash: hash };
  await insertReadFixture(client, "engine_v3_ad_decision_evaluation_contexts", { ...builder, id: contextId,
    context_hash: hash, context_json: {}, account_profile_json: {}, data_health_json: {}, flags_json: {} });
  await insertReadFixture(client, "engine_v3_ad_decision_evaluations", { ...builder, ...ad, id: evaluationId, context_id: contextId,
    creative_input_json: {}, campaign_context_json: {}, prior_hysteresis_json: {}, decision_output_json: {} });
  await insertReadFixture(client, "engine_v3_ad_decision_snapshots_daily", { ...ad, id: snapshotId, label: "keep", confidence: 40,
    truth_source: "commercial_truth", effective_target_roas: 2, reason: "Owned publication read fixture",
    calibration_row_id: cellId, evaluation_id: evaluationId, computed_at: scope.cutoff });

  const read = (overrides: Partial<typeof scope> = {}) => verifyNativePublicationRead(db, { ...scope, ...overrides, jobRunId });
  const action: NativePublicationActionScope = {
    businessId: scope.businessId, providerAccountRefId: scope.providerAccountRefId, providerAccountId,
    asOfDate: scope.asOfDate, jobRunId, snapshotId, evaluationId, adId: ad.ad_id, inputHash: hash, decisionHash: hash,
  };
  const alwaysExact = await makeAtomicClaimProbe(client, action);
  assert.equal(await read(), null, "current full account, publication, batch, and snapshot lineage must match");
  assert.equal(await verifyNativePublicationAction(db, action), null);
  assert.equal(await verifyNativePublicationAction(db, { ...action, evaluationId: randomUUID() }), "native_publication_lineage_mismatch");
  assert.equal(await verifyNativePublicationAction(db, { ...action, inputHash: "f".repeat(64) }), "native_publication_lineage_mismatch");
  assert.equal(await verifyNativePublicationAction(db, { ...action, providerAccountRefId: randomUUID() }), "native_publication_unavailable");
  assert.deepEqual(await alwaysExact.claim("before"), { refusal: null, claimed: 1 });
  assert.deepEqual(await alwaysExact.claim("before"), { refusal: null, claimed: 0 }, "an identical reattempt cannot claim a terminal row again");
  assert.equal(await alwaysExact.malformedClick(), "native_publication_lineage_mismatch");
  await verifyOwnedNativePublicationManualClaim(client, peer, action);
  await verifyOwnedNativePublicationAutomation(client, peer, action);
  assert.equal(await read({ providerAccountRefId: randomUUID() }), "native_publication_unavailable");
  assert.equal(await read({ providerAccountId: "act_foreign" }), "native_publication_unavailable");
  const updateTerminal = async (metadata: unknown) => client.query("UPDATE engine_v3_job_runs SET error_json=$2 WHERE id=$1", [jobRunId, { metadata }]);
  await withRolledBack(client, async () => {
    await updateTerminal({ hydration_receipts: [hydration] });
    assert.equal(await read(), "native_publication_unverified", "legacy job cannot acquire authority from today's pointers");
    await updateTerminal({ ...terminal.metadata, source_publication_receipts: {} });
    assert.equal(await read(), "native_publication_unverified", "malformed metadata cannot leak a cast or array exception");
    await updateTerminal({ ...terminal.metadata, source_publication_receipts: [decision, decision] });
    assert.equal(await read(), "native_publication_unverified", "duplicate receipts cannot establish the scope");
    await updateTerminal({ ...terminal.metadata, source_publication_receipts: [{ ...decision, calibration_batch_id: "forged" }] });
    assert.equal(await read(), "native_publication_unverified", "a different batch cannot inherit the receipt");
    await updateTerminal({ ...terminal.metadata, hydration_receipts: [{ ...hydration, expected_ad_count: 2 }] });
    assert.equal(await read(), "native_publication_unverified", "incomplete snapshot scope cannot inherit the receipt");
  });
  await withRolledBack(client, async () => {
    const legacy = { ...publication, contractVersion: "native-selected-publication.v2" };
    await client.query("UPDATE engine_v3_job_runs SET error_json=$2 WHERE id=$1", [calibrationId,
      { metadata: { batches: [{ ...source, source_publication: legacy }] } }]);
    await updateTerminal({ ...terminal.metadata, source_publication_receipts: [{ ...decision, source_publication: legacy }] });
    assert.equal(await read(), "native_publication_unverified", "matching legacy receipts cannot obtain current read authority");
    assert.equal(await verifyNativePublicationAction(db, action), "native_publication_unverified");
  });
  await withRolledBack(client, async () => {
    const otherCell = randomUUID();
    const otherCutoff = new Date(clock.cutoff.getTime() + 1).toISOString();
    await makeBatch(randomUUID(), otherCell, "f".repeat(64), otherCutoff);
    await client.query("UPDATE engine_v3_ad_decision_snapshots_daily SET calibration_row_id=$2 WHERE job_run_id=$1", [jobRunId, otherCell]);
    assert.equal(await read(), "native_publication_unverified", "a valid same-account cell in a different batch cannot inherit the original receipt");
  });
  await withRolledBack(client, async () => {
    await client.query("DELETE FROM meta_authoritative_publication_pointers WHERE business_ref_id=$1 AND day=$2::date-89",
      [scope.businessId, scope.asOfDate]);
    const sparse = await readNativePublicationObservation(db, scope);
    assert.equal(sparse.status, "observed");
    await client.query("UPDATE engine_v3_job_runs SET error_json=$2 WHERE id=$1", [calibrationId,
      { metadata: { batches: [{ ...source, source_publication: sparse }] } }]);
    await updateTerminal({ ...terminal.metadata, source_publication_receipts: [{ ...decision, source_publication: sparse }] });
    assert.equal(await read(), "native_publication_unavailable", "matching captured identities cannot authorize missing closed days");
    assert.equal(await verifyNativePublicationAction(db, action), "native_publication_unavailable");
  });
  await withRolledBack(client, async () => {
    await client.query(`UPDATE meta_authoritative_slice_versions
      SET state='live', truth_state='provisional', validation_status='pending'
      WHERE business_ref_id=$1 AND provider_account_ref_id=$2 AND day=$3::date-1 AND surface='ad_daily'`,
    [scope.businessId, scope.providerAccountRefId, scope.asOfDate]);
    const provisional = await readNativePublicationObservation(db, scope);
    assert.equal(provisional.status, "observed");
    assert.equal(provisional.surfaces.find((entry) => entry.surface === "ad_daily")?.provisional, 1);
    await client.query("UPDATE engine_v3_job_runs SET error_json=$2 WHERE id=$1", [calibrationId,
      { metadata: { batches: [{ ...source, source_publication: provisional }] } }]);
    await updateTerminal({ ...terminal.metadata, source_publication_receipts: [{ ...decision, source_publication: provisional }] });
    assert.equal(await read(), "native_publication_unavailable", "matching receipts cannot authorize a provisional closed day");
    assert.equal(await verifyNativePublicationAction(db, action), "native_publication_unavailable");
  });
  await withRolledBack(client, async () => {
    await insertReadFixture(client, "engine_v3_job_runs", { ...job, id: randomUUID(), job_name: AD_DECISIONS_JOB_NAME,
      status: "failed", started_at: new Date(), finished_at: new Date() });
    assert.equal(await read(), "native_publication_unverified", "a newer terminal generation removes the current claim");
  });

  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    assert.equal(await read(), null);
    assert.equal(await verifyNativePublicationAction(db, action), "native_publication_unavailable",
      "an older repeatable-read transaction cannot attest an action's freshness");
    await peer.query(`UPDATE meta_authoritative_slice_versions SET validation_summary='{"changed":true}'::jsonb
      WHERE business_ref_id=$1::uuid AND day=$2::date-1 AND surface='campaign_daily'`, [scope.businessId, scope.asOfDate]);
    assert.equal(await read(), null, "a single MVCC snapshot keeps the proof it actually read");
  } finally { await client.query("ROLLBACK"); }
  assert.equal(await read(), "native_publication_changed", "changed publication is detected on the next authority read even with the same job marker");
  assert.equal(await verifyNativePublicationAction(db, action), "native_publication_changed");
  assert.deepEqual(await alwaysExact.claim("after"), { refusal: "native_publication_changed", claimed: 0 },
    "atomic claim rechecks publication after preflight even when the exact clicked job has not changed");
  assert.equal(await alwaysExact.withdraw(), 1);
  assert.equal(await alwaysExact.withdraw(), 0, "withdrawal affects only the stale pending row once");
  console.log("[native-publication-authority-seam] PASS migrated current read, closed-day scope, exact batch and account, malformed/legacy receipts, newer terminal and concurrent publication changes");
  console.log("[native-publication-authority-seam] PASS action proof: exact tuple, stale transaction refusal, concurrent publication, atomic claim/withdraw predicates and replay");
}

async function makeAtomicClaimProbe(client: Client, action: NativePublicationActionScope) {
  await client.query(`CREATE TEMP TABLE publication_claim_probe (
    id text PRIMARY KEY, status text NOT NULL, business_id uuid, account_ref uuid, account_id text,
    as_of date, job_id uuid, snapshot_id uuid, evaluation_id uuid, ad_id text, input_hash text, decision_hash text
  )`);
  for (const probe of ["before", "after"]) {
    await client.query(`INSERT INTO publication_claim_probe VALUES ($1,'pending',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [probe, action.businessId, action.providerAccountRefId, action.providerAccountId, action.asOfDate,
        action.jobRunId, action.snapshotId, action.evaluationId, action.adId, action.inputHash, action.decisionHash]);
  }
  const generation = { businessId: "s.business_id", providerAccountRefId: "s.account_ref", providerAccountId: "s.account_id",
    asOfDate: "s.as_of", jobRunId: "s.job_id" };
  const click = { ...generation, snapshotId: "s.snapshot_id", evaluationId: "s.evaluation_id",
    adId: "s.ad_id", inputHash: "s.input_hash", decisionHash: "s.decision_hash" };
  const refusal = nativePublicationActionRefusalSql(click);
  return {
    async claim(id: string) {
      const { rows: [row] } = await client.query<{ refusal: string | null; claimed: number }>(`
        WITH checked AS MATERIALIZED (SELECT s.id, ${refusal} AS refusal FROM publication_claim_probe s WHERE s.id=$1),
        claimed AS (UPDATE publication_claim_probe target SET status='claimed' FROM checked
          WHERE target.id=checked.id AND target.status='pending' AND checked.refusal IS NULL RETURNING target.id)
        SELECT checked.refusal, (SELECT count(*)::int FROM claimed) AS claimed FROM checked`, [id]);
      return row;
    },
    async withdraw() {
      return (await client.query(`UPDATE publication_claim_probe s SET status='withdrawn'
        WHERE s.status='pending' AND NOT ${nativePublicationGenerationAllowedSql(generation)}`)).rowCount;
    },
    async malformedClick() {
      const malformed = nativePublicationActionRefusalSql({ ...click, snapshotId: "'malformed-id'" });
      const { rows: [row] } = await client.query<{ refusal: string }>(`SELECT ${malformed} AS refusal
        FROM publication_claim_probe s WHERE s.id='after'`);
      return row?.refusal;
    },
  };
}

export async function verifyNativePublicationAuthoritySeam(databaseUrl: string): Promise<void> {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, "127.0.0.1", "requires the dedicated loopback PostgreSQL instance");
  assert.equal(url.pathname, `/${DATABASE}`, "requires the migrated fixture database");
  const port = Number(url.port);
  assert(port > 1024 && port !== 5432 && port !== 15432, "refuses shared or production-tunnel ports");

  const client = new Client({ connectionString: databaseUrl });
  const peer = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows: [server] } = await client.query(`SELECT current_database() AS database,
      host(inet_server_addr()) AS address, inet_server_port() AS port,
      current_setting('server_version_num')::int / 10000 AS major`);
    assert(server?.database === DATABASE && server.address === "127.0.0.1" && server.port === port && server.major === 16,
      "publication seam requires the migrated owned PostgreSQL 16 database");
    await peer.connect();

    const primary = await addBinding(client);
    const outside = await addBinding(client);
    const db = queryClient(client);
    const read = (scope = primary) => readNativePublicationObservation(db, scope);
    const initial = await read();
    assert.equal(initial.status, "unavailable", "absence alone cannot establish source identity");
    assert.deepEqual(initial.surfaces, NATIVE_PUBLICATION_SURFACES.map(surface => ({ surface, finalized: 0, absent: 90, provisional: 0, invalid: 0 })));

    const focal = await publishFixtureDay(client, primary, FOCAL_DAY);
    await publishFixtureDay(client, primary, "2026-07-17");
    const outsideFocal = await publishFixtureDay(client, outside, FOCAL_DAY);
    const baseline = await read();
    assert.equal(baseline.status, "observed", "a proven zero-row publication still counts as finalized");
    assert.match(baseline.fingerprint ?? "", /^[a-f0-9]{64}$/u);
    assert.deepEqual(baseline.surfaces, NATIVE_PUBLICATION_SURFACES.map(surface => ({ surface, finalized: 1, absent: 89, provisional: 0, invalid: 0 })));

    await withRolledBack(client, async () => {
      await client.query("SET LOCAL DateStyle = 'SQL, DMY'; SET LOCAL TIME ZONE 'Pacific/Auckland'; SET LOCAL extra_float_digits = -3");
      assert.deepEqual(await read(), baseline, "session formatting must not change a source digest");
    });
    assert.equal((await read({ ...primary, businessId: outside.businessId })).status, "unavailable", "foreign tenant must not resolve the binding");
    assert.equal((await read({ ...primary, providerAccountRefId: outside.providerAccountRefId })).status, "unavailable", "foreign physical account must not resolve the binding");
    await peer.query(`UPDATE meta_authoritative_source_manifests SET meta_json=meta_json || '{"revision":"unrelated proof"}'
      WHERE id=$1::uuid`, [outsideFocal.manifest]);
    assert.deepEqual(await read(), baseline, "an unrelated account's committed proof cannot change this source fingerprint");
    await withRolledBack(client, async () => {
      await client.query("UPDATE business_provider_accounts SET is_selected=FALSE WHERE business_id=$1", [primary.businessId]);
      assert.equal((await read()).status, "unavailable", "deselection must revoke source observation");
    });
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_authoritative_publication_pointers SET active_slice_version_id=$1::uuid
        WHERE active_slice_version_id=$2::uuid`, [outsideFocal.slices.get("campaign_daily"), focal.slices.get("campaign_daily")]);
      const crossTenant = await read();
      assert.equal(crossTenant.status, "unavailable", "a foreign active slice is a broken chain, not an absent day");
      assert.equal(crossTenant.surfaces.find(row => row.surface === "campaign_daily")?.invalid, 1);
    });
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_authoritative_slice_versions SET manifest_id=$1::uuid
        WHERE id=$2::uuid`, [outsideFocal.manifest, focal.slices.get("adset_daily")]);
      const wrongManifest = await read();
      assert.equal(wrongManifest.status, "unavailable", "a foreign manifest cannot provide finalization proof");
      assert.equal(wrongManifest.surfaces.find(row => row.surface === "adset_daily")?.invalid, 1);
    });
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_authoritative_publication_pointers SET provider_account_ref_id=$1::uuid
        WHERE active_slice_version_id=$2::uuid`, [outside.providerAccountRefId, focal.slices.get("ad_daily")]);
      const wrongRef = await read();
      assert.equal(wrongRef.status, "unavailable", "a wrong physical ref cannot disappear from the account's range");
      assert.equal(wrongRef.surfaces.find(row => row.surface === "ad_daily")?.invalid, 1);
    });
    await withRolledBack(client, async () => {
      await publishFixtureDay(client, primary, AS_OF, "before_close");
      const early = await read();
      assert.equal(early.status, "unavailable", "published metadata cannot advance a provider-local day before close");
      assert(early.surfaces.every(row => row.invalid === 1));
    });
    await withRolledBack(client, async () => {
      const provisional = await publishFixtureDay(client, primary, AS_OF, "provisional");
      const withProvisional = await read();
      assert.equal(withProvisional.status, "observed", "verified history remains observable with live provisional coverage");
      assert(withProvisional.surfaces.every(row => row.absent === 88 && row.provisional === 1 && row.finalized === 1 && row.invalid === 0));
      assert.notEqual(withProvisional.fingerprint, baseline.fingerprint, "provisional publication identity is explicit");
      await client.query(`UPDATE meta_authoritative_slice_versions SET validation_summary='{"differentProof":true}'
        WHERE id=$1::uuid`, [provisional.slices.get("campaign_daily")]);
      assert.notEqual((await read()).fingerprint, withProvisional.fingerprint, "provisional proof drift must remain visible");
      await client.query(`UPDATE meta_authoritative_slice_versions SET manifest_id=$1::uuid WHERE id=$2::uuid`,
        [outsideFocal.manifest, provisional.slices.get("campaign_daily")]);
      assert.equal((await read()).status, "unavailable", "provisional scope cannot include a present foreign manifest");
    });
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_authoritative_slice_versions SET staged_row_count=NULL WHERE id=$1::uuid`, [focal.slices.get("ad_daily")]);
      assert.equal((await read()).status, "unavailable", "unknown row count is not a reported zero");
    });
    await withRolledBack(client, async () => {
      await client.query(`UPDATE meta_authoritative_slice_versions SET published_at=published_at+interval '1 hour', updated_at=updated_at+interval '1 hour'
        WHERE id=ANY($1::uuid[])`, [[...focal.slices.values()]]);
      await client.query(`UPDATE meta_authoritative_publication_pointers SET published_at=published_at+interval '1 hour', updated_at=updated_at+interval '1 hour'
        WHERE active_slice_version_id=ANY($1::uuid[])`, [[...focal.slices.values()]]);
      assert.deepEqual(await read(), baseline, "republishing the unchanged slice must not manufacture source change");
    });

    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      assert.deepEqual(await read(), baseline, "producer observes the pre-commit publication snapshot");
      await peer.query(`UPDATE meta_authoritative_source_manifests SET meta_json=meta_json || '{"revision":"new proof"}'
        WHERE id=$1::uuid`, [focal.manifest]);
      assert.deepEqual(await read(), baseline, "concurrent proof commits cannot enter a pinned calibration/decision snapshot");
    } finally { await client.query("ROLLBACK"); }
    const nextSnapshot = await read();
    assert.equal(nextSnapshot.status, "observed");
    assert.notEqual(nextSnapshot.fingerprint, baseline.fingerprint, "the next transaction detects a material manifest change without a new id or timestamp");
    assert.deepEqual(nextSnapshot.surfaces, baseline.surfaces, "equal publication counts do not mean identical proof");
    console.log("[native-publication-authority-seam] PASS real migrated PG16, three surfaces, closed dates, zero/absent/provisional coverage, scope refusal, stable clock-only republish and repeatable visibility");
    await verifyDailyFactOwnership(client, peer);
    await verifyCalibrationReceipt(client, peer);
    await verifyReadAuthority(client, peer);
  } finally {
    await peer.end();
    await client.end();
  }
}
