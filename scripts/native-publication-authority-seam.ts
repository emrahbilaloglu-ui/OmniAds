import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { DbClient } from "@/lib/db";
import { runAdCalibrationJob } from "@/lib/creative-decision-engine/jobs/ad-calibration-job";
import {
  NATIVE_PUBLICATION_SURFACES,
  compareNativePublicationWithCalibration,
  readNativePublicationObservation,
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

async function verifyCalibrationReceipt(client: Client) {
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
  const previous = process.env[flag];
  try {
    delete process.env[flag];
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
    await client.query(`UPDATE meta_authoritative_source_manifests SET meta_json=meta_json || '{"revision":"later proof"}'
      WHERE id=$1::uuid`, [publication.manifest]);
    assert.equal(compareNativePublicationWithCalibration(await observe(), selected, [receipt]), "publication_changed");
    console.log("[native-publication-authority-seam] PASS actual calibration, default-off replay, enabled same-batch publication receipt");
  } finally {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  }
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
    await verifyCalibrationReceipt(client);
  } finally {
    await peer.end();
    await client.end();
  }
}
