import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nativeCampaignContextSql, NATIVE_CAMPAIGN_CONTEXT_STORAGE_VERSION } from "@/lib/creative-decision-engine/native-campaign-context-storage";
import { decisionComponentObjectShapeSql, NATIVE_DECISION_COMPONENT_ENCODING, NATIVE_DECISION_COMPONENT_MAX_BYTES, requireExperimentalComponentBlockers, requireExperimentalPredicateBlockers, experimentalOriginalBindingSql, NATIVE_DECISION_ORIGINAL_BINDING_VERSION, NATIVE_DECISION_ORIGINAL_SCHEMA_VERSION } from "@/scripts/experiments/native-decision-components-codec";
import { openNativeHistoricalArchiveEnvelope, openNativeHistoricalArchiveEvidence, sealNativeHistoricalArchive } from "@/lib/creative-decision-engine/native-historical-archive";
import { buildNativeEvidenceArchive, NATIVE_ARCHIVE_TABLES } from "@/lib/creative-decision-engine/native-evidence-archive";
import { decideCreative } from "@/lib/creative-decision-engine/engine";
import { buildCanonicalEvaluationProvenance } from "@/lib/creative-decision-engine/canonical-evaluation";
import { makeCreativeInput,makeAccountDecisionProfile,makeDataHealth } from "@/lib/creative-decision-engine/__tests__/helpers";
import { buildNativeCalibrationParentArchive, NATIVE_CALIBRATION_PARENT_TABLES } from "@/lib/creative-decision-engine/native-calibration-parent-archive";

// Never use the repository's production DATABASE_URL outside a disposable seam.
const SEAM = process.env.ADSECUTE_EPHEMERAL_DB_SEAM === "1";

// Private fixture tables. Nothing imports this query from an application runtime.
function nativeEvidenceQueryWithPairReference(legacyQuery: string): string {
  const withPrior = legacyQuery.replace("evaluation.prior_hysteresis_json,", "resolved_pair.pair->'prior_hysteresis' AS prior_hysteresis_json, resolved_pair.reference_proof_status,");
  const withOutput = withPrior.replace("evaluation.decision_output_json,", "resolved_pair.pair->'decision_output' AS decision_output_json,");
  const query = withOutput.replace("LEFT JOIN engine_v3_ad_decision_input_evidence", `
    LEFT JOIN fixture_evaluation_component_ref component_ref ON component_ref.evaluation_id = evaluation.id
    LEFT JOIN fixture_evaluation_original_binding original_binding ON original_binding.evaluation_id=evaluation.id
    LEFT JOIN fixture_decision_component_object object
      ON object.business_ref_id = evaluation.business_ref_id
     AND object.business_ref_id = component_ref.business_ref_id
     AND object.digest = component_ref.digest
    LEFT JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(evaluation.decision_output_json)='object'
      AND jsonb_typeof(evaluation.prior_hysteresis_json)='object'
      THEN jsonb_build_object('decision_output',evaluation.decision_output_json,'prior_hysteresis',evaluation.prior_hysteresis_json) END pair) inline_pair ON true
    LEFT JOIN LATERAL (SELECT COALESCE(inline_pair.pair,object.pair) pair) candidate_pair ON true
    LEFT JOIN LATERAL (SELECT
      (component_ref.evaluation_id IS NULL OR component_ref.business_ref_id=evaluation.business_ref_id) AS ref_identity,
      (object.digest IS NULL OR (object.encoding='${NATIVE_DECISION_COMPONENT_ENCODING}'
        AND ${decisionComponentObjectShapeSql("object.pair")}
        AND object.byte_length=octet_length(convert_to(object.pair::text,'UTF8'))
        AND object.byte_length<=${NATIVE_DECISION_COMPONENT_MAX_BYTES}
        AND object.digest=sha256(convert_to(object.pair::text,'UTF8'))
        AND (inline_pair.pair IS NULL OR inline_pair.pair::text=object.pair::text))) AS object_valid,
      (original_binding.evaluation_id IS NULL OR (
        original_binding.business_ref_id=evaluation.business_ref_id
        AND original_binding.binding_version='${NATIVE_DECISION_ORIGINAL_BINDING_VERSION}'
        AND original_binding.original_schema_version='${NATIVE_DECISION_ORIGINAL_SCHEMA_VERSION}'
        AND (component_ref.evaluation_id IS NULL OR original_binding.digest=component_ref.digest)
        AND original_binding.digest=sha256(convert_to(candidate_pair.pair::text,'UTF8'))
        AND original_binding.original_row_sha256=sha256(convert_to((${experimentalOriginalBindingSql("evaluation","candidate_pair")})::text,'UTF8')))) AS binding_valid
      OFFSET 0) integrity ON true
    LEFT JOIN LATERAL (SELECT
      CASE WHEN integrity.ref_identity AND integrity.object_valid AND integrity.binding_valid
        THEN CASE WHEN inline_pair.pair IS NOT NULL THEN inline_pair.pair
          WHEN evaluation.decision_output_json IS NULL AND evaluation.prior_hysteresis_json IS NULL
            AND component_ref.evaluation_id IS NOT NULL AND original_binding.evaluation_id IS NOT NULL AND object.digest IS NOT NULL THEN object.pair END
      END AS pair,
      CASE WHEN NOT COALESCE(integrity.ref_identity AND integrity.object_valid AND integrity.binding_valid,false) THEN 'reference_refused'
        WHEN inline_pair.pair IS NOT NULL AND component_ref.evaluation_id IS NULL AND original_binding.evaluation_id IS NULL THEN 'legacy_inline_no_reference'
        WHEN inline_pair.pair IS NOT NULL AND (component_ref.evaluation_id IS NULL OR original_binding.evaluation_id IS NULL OR object.digest IS NULL) THEN 'legacy_inline_reference_unavailable'
        WHEN inline_pair.pair IS NOT NULL THEN 'legacy_inline_reference_verified'
        WHEN evaluation.decision_output_json IS NULL AND evaluation.prior_hysteresis_json IS NULL
          AND component_ref.evaluation_id IS NOT NULL AND original_binding.evaluation_id IS NOT NULL AND object.digest IS NOT NULL THEN 'reference_only_verified'
        ELSE 'reference_refused' END AS reference_proof_status
      ) resolved_pair ON true
    LEFT JOIN engine_v3_ad_decision_input_evidence`);
  if (withPrior === legacyQuery || withOutput === withPrior || query === withOutput) {
    throw new Error("Native evidence component projection changed");
  }
  return query;
}

async function measureLocalMs(run: () => unknown, measured=20): Promise<{ p50: number; p95: number }> {
  const ms: number[] = [];
  for (let index = 0; index < measured+3; index += 1) {
    const start = performance.now();
    await run();
    if (index >= 3) ms.push(performance.now() - start);
  }
  ms.sort((a, b) => a - b);
  return { p50: Number(ms[Math.ceil(measured*.5)-1]!.toFixed(3)), p95: Number(ms[Math.ceil(measured*.95)-1]!.toFixed(3)) };
}

describe.runIf(SEAM)("native evidence route SQL on real PostgreSQL", () => {
  let client: import("pg").Client;
  const business = "00000000-0000-4000-8000-000000000001";
  const ref = "00000000-0000-4000-8000-000000000002";
  const job = "00000000-0000-4000-8000-000000000003";
  const snapshot = "00000000-0000-4000-8000-000000000004";
  const evaluation = "00000000-0000-4000-8000-000000000005";
  const context = "00000000-0000-4000-8000-000000000006";
  const foreign = "00000000-0000-4000-8000-000000000099";
  const args = [business, "act_1", ref, "ad_1", snapshot, evaluation, job, "2026-10-07", "native-current", "a".repeat(64), "b".repeat(64)];
  // Execute the complete deployed query, including its real shared-object
  // expression. This intentionally fails if the route stops using this seam.
  const route = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
  const query = route.match(/return getDb\(\)\.query<NativeDecisionEvidenceDbRow>\(\s*`([\s\S]*?)`/u)?.[1]
    .replace('${nativeCampaignContextSql("evaluation")}', nativeCampaignContextSql("evaluation"));
  if (!query || query.includes("${")) throw new Error("Native evidence SQL seam changed");
  const referenceQuery = nativeEvidenceQueryWithPairReference(query);

  const exactRead = async (sql: string) => (await client.query(`SELECT (to_jsonb(r)-'reference_proof_status')::text AS bytes FROM (${sql}) r`, args)).rows;
  const referenceRead = async () => (await client.query(referenceQuery, args)).rows[0];
  const workspaceSource = readFileSync("lib/meta/decisions-workspace-read-model.ts","utf8");
  if(!workspaceSource.includes("evaluation.decision_output_json -> 'blockers' AS predicate_blockers"))throw new Error("Workspace blocker projection changed");
  // Candidate projection only: use the same SQL extraction, then refuse NULL
  // before passing into legacy workspace parser (which maps NULL to []).
  const workspaceBlockers = async () => {
    const row=(await client.query(`SELECT resolved.decision_output_json -> 'blockers' AS predicate_blockers, (resolved.decision_output_json ? 'blockers') AS blockers_key_present FROM (${referenceQuery}) resolved`,args)).rows[0];
    return requireExperimentalPredicateBlockers(row?.predicate_blockers,row?.blockers_key_present===true);
  };
  async function seedComponentReference() {
    await client.query(`
      INSERT INTO fixture_decision_component_object
      SELECT DISTINCT business_ref_id, sha256(convert_to(pair::text, 'UTF8')), $1,
             octet_length(convert_to(pair::text, 'UTF8')), pair
      FROM engine_v3_ad_decision_evaluations
      CROSS JOIN LATERAL (SELECT jsonb_build_object('decision_output', decision_output_json,
           'prior_hysteresis', prior_hysteresis_json) AS pair) encoded`, [NATIVE_DECISION_COMPONENT_ENCODING]);
    await client.query(`INSERT INTO fixture_evaluation_component_ref
      SELECT e.id, e.business_ref_id, o.digest FROM engine_v3_ad_decision_evaluations e
      JOIN fixture_decision_component_object o ON o.business_ref_id=e.business_ref_id
       AND o.digest=sha256(convert_to(jsonb_build_object('decision_output',e.decision_output_json,'prior_hysteresis',e.prior_hysteresis_json)::text,'UTF8'))`);
    await client.query(`INSERT INTO fixture_evaluation_original_binding
      SELECT e.id,e.business_ref_id,r.digest,sha256(convert_to((${experimentalOriginalBindingSql("e","original_pair")})::text,'UTF8')),
        '${NATIVE_DECISION_ORIGINAL_BINDING_VERSION}','${NATIVE_DECISION_ORIGINAL_SCHEMA_VERSION}'
      FROM engine_v3_ad_decision_evaluations e JOIN fixture_evaluation_component_ref r ON r.evaluation_id=e.id
      CROSS JOIN LATERAL (SELECT jsonb_build_object('decision_output',e.decision_output_json,'prior_hysteresis',e.prior_hysteresis_json) pair) original_pair`);
  }

  beforeAll(async () => {
    const { Client } = await import("pg");
    client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    // Temporary tables shadow any migrated tables and cannot affect them.
    await client.query(`
      CREATE TEMP TABLE engine_v3_ad_decision_snapshots_daily (
        id uuid, evaluation_id uuid, job_run_id uuid, business_ref_id uuid, business_id text,
        provider_account_ref_id uuid, provider_account_id text, ad_id text, creative_id text,
        decision_entity_type text, decision_entity_id text, raw_label text, label text,
        as_of_date date, engine_version text, scope_type text, scope_id text, input_hash text, decision_hash text
      );
      CREATE TEMP TABLE engine_v3_ad_decision_evaluations (
        LIKE engine_v3_ad_decision_snapshots_daily,
        context_id uuid, contract_version text, evaluated_at timestamptz,
        hysteresis_suppressed boolean, creative_input_json jsonb, campaign_context_json jsonb,
        campaign_context_ref bytea, prior_hysteresis_json jsonb, decision_output_json jsonb, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TEMP TABLE engine_v3_ad_decision_evaluation_contexts (
        id uuid, job_run_id uuid, business_ref_id uuid, business_id text, provider_account_ref_id uuid,
        provider_account_id text, as_of_date date, engine_version text, scope_type text, scope_id text,
        contract_version text, context_hash text, evaluated_at timestamptz, context_json jsonb,
        account_profile_json jsonb, data_health_json jsonb, flags_json jsonb
      );
      CREATE TEMP TABLE engine_v3_ad_decision_input_evidence (contract_version text, input_hash text, input_evidence_json jsonb);
      CREATE TEMP TABLE engine_v3_ad_campaign_context_objects (business_ref_id uuid, payload_sha256 bytea, storage_encoding_version text, payload_json jsonb);
      CREATE TEMP TABLE fixture_decision_component_object (
        business_ref_id uuid, digest bytea, encoding text, byte_length int, pair jsonb,
        PRIMARY KEY (business_ref_id, digest)
      );
      CREATE TEMP TABLE fixture_evaluation_original_binding (
        evaluation_id uuid PRIMARY KEY, business_ref_id uuid NOT NULL, digest bytea NOT NULL, original_row_sha256 bytea NOT NULL, binding_version text NOT NULL, original_schema_version text NOT NULL
      );
      CREATE TEMP TABLE fixture_evaluation_component_ref (
        evaluation_id uuid PRIMARY KEY, business_ref_id uuid NOT NULL, digest bytea NOT NULL
      );
    `);
  });
  beforeEach(async () => {
    await client.query(`TRUNCATE engine_v3_ad_decision_snapshots_daily, engine_v3_ad_decision_evaluations,
      engine_v3_ad_decision_evaluation_contexts, engine_v3_ad_decision_input_evidence, engine_v3_ad_campaign_context_objects,
      fixture_evaluation_component_ref, fixture_decision_component_object, fixture_evaluation_original_binding`);
    await client.query(`INSERT INTO engine_v3_ad_decision_snapshots_daily VALUES
      ($5::uuid,$6::uuid,$7::uuid,$1::uuid,$1::text,$3::uuid,$2,$4,'creative_1','ad',$4,'cut','keep',$8::date,$9,'account',$2,$10,$11)`, args);
    await client.query(`INSERT INTO engine_v3_ad_decision_evaluations
      SELECT $1::uuid, s.evaluation_id, s.job_run_id, s.business_ref_id, s.business_id, s.provider_account_ref_id,
        s.provider_account_id, s.ad_id, s.creative_id, s.decision_entity_type, s.decision_entity_id,
        s.raw_label, s.label, s.as_of_date, s.engine_version, s.scope_type, s.scope_id, s.input_hash, s.decision_hash,
        $2::uuid,'contract-v1',now(),false,'{"adId":"ad_1"}','{"kind":"main"}',NULL,'{}','{"label":"keep"}',now()
      FROM engine_v3_ad_decision_snapshots_daily s`, [evaluation, context]);
    await client.query(`INSERT INTO engine_v3_ad_decision_evaluation_contexts
      SELECT $1::uuid, job_run_id, business_ref_id, business_id, provider_account_ref_id, provider_account_id,
        as_of_date,engine_version,scope_type,scope_id,'contract-v1','context-hash',now(),'{}','{}','{}','{}'
      FROM engine_v3_ad_decision_snapshots_daily`, [context]);
    await client.query(`INSERT INTO engine_v3_ad_decision_input_evidence VALUES ('contract-v1',$1,'{"configEvidence":{"fullyVerified":false}}')`, [args[9]]);
  });
  afterAll(async () => { await client?.end(); });

  it("reads exact inline snapshot/evaluation/context and input evidence", async () => {
    const { rows } = await client.query(query!, args);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ snapshot_id: snapshot, evaluation_id: evaluation, context_id: context,
      campaign_context_json: { kind: "main" }, input_evidence_json: { configEvidence: { fullyVerified: false } } });
  });
  it("reads same-tenant reference context; never borrows foreign or absent objects", async () => {
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET campaign_context_json=NULL,campaign_context_ref=decode('aabb','hex')`);
    await client.query(`INSERT INTO engine_v3_ad_campaign_context_objects VALUES ($1::uuid,decode('aabb','hex'),$2,'{"kind":"main"}')`, [business, NATIVE_CAMPAIGN_CONTEXT_STORAGE_VERSION]);
    expect((await client.query(query!, args)).rows[0].campaign_context_json).toEqual({ kind: "main" });
    await client.query(`UPDATE engine_v3_ad_campaign_context_objects SET business_ref_id=$1::uuid`, [foreign]);
    expect((await client.query(query!, args)).rows[0].campaign_context_json).toBeNull();
    await client.query(`TRUNCATE engine_v3_ad_campaign_context_objects`);
    expect((await client.query(query!, args)).rows[0].campaign_context_json).toBeNull();
  });
  it("refuses foreign identity, wrong hashes and missing context lineage", async () => {
    for (const [index, value] of [
      [0, foreign], [1, "act_foreign"], [2, foreign], [3, "ad_foreign"],
      [4, foreign], [5, foreign], [6, foreign], [9, "c".repeat(64)], [10, "d".repeat(64)],
    ] as const) {
      const changed = [...args]; changed[index] = value;
      expect((await client.query(query!, changed)).rows).toEqual([]);
    }
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET input_hash='wrong'`);
    expect((await client.query(query!, args)).rows).toEqual([]);
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET input_hash=$1`, [args[9]]);
    await client.query(`DELETE FROM engine_v3_ad_decision_evaluation_contexts`);
    expect((await client.query(query!, args)).rows).toEqual([]);
  });
  it("detects the original UUID/text parameter failure rather than masking it", async () => {
    await expect(client.query(query!.replace("snapshot.business_id = $1::text", "snapshot.business_id = $1"), args))
      .rejects.toMatchObject({ code: "42883" });
  });

  it("preserves the entire evidence projection through an exact component reference", async () => {
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET
      decision_output_json='{"label":"keep","blockers":[],"number":1234567890123456789.120000,"text":"İçerik"}',
      prior_hysteresis_json='{"previous":"test_more","number":0.000000000000000000026}'`);
    const inline = await exactRead(query!);
    expect(inline).toHaveLength(1);
    expect(inline[0].bytes).toContain("1234567890123456789.120000");
    expect(inline[0].bytes).toContain("0.000000000000000000026");
    expect(await exactRead(referenceQuery)).toEqual(inline);

    await seedComponentReference();
    expect(await exactRead(referenceQuery)).toEqual(inline);
    expect(requireExperimentalComponentBlockers((await referenceRead()).decision_output_json)).toEqual([]);
    expect(await workspaceBlockers()).toEqual([]);
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET prior_hysteresis_json=NULL, decision_output_json=NULL`);
    expect(await exactRead(referenceQuery)).toEqual(inline);
    expect((await referenceRead()).decision_output_json.blockers).toEqual([]);
  });

  it("preserves trusted legacy inline projection when side proof is unavailable, without reference authority",async()=>{
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET decision_output_json='{"label":"keep","blockers":[]}'`);
    const inline=await exactRead(query!);await seedComponentReference();
    expect((await referenceRead()).reference_proof_status).toBe("legacy_inline_reference_verified");
    for(const sql of ["DELETE FROM fixture_evaluation_component_ref","DELETE FROM fixture_evaluation_original_binding","DELETE FROM fixture_decision_component_object"]){
      await client.query("BEGIN");try{
        await client.query(sql);
        expect(await exactRead(referenceQuery)).toEqual(inline);
        expect((await referenceRead()).reference_proof_status).toBe("legacy_inline_reference_unavailable");
        await client.query("UPDATE engine_v3_ad_decision_evaluations SET prior_hysteresis_json=NULL,decision_output_json=NULL");
        expect(await referenceRead()).toMatchObject({decision_output_json:null,prior_hysteresis_json:null,reference_proof_status:"reference_refused"});
      }finally{await client.query("ROLLBACK");}
    }
    await client.query(`UPDATE fixture_evaluation_original_binding SET binding_version='future-unknown'`);
    expect(await referenceRead()).toMatchObject({decision_output_json:null,prior_hysteresis_json:null,reference_proof_status:"reference_refused"});
  });

  it("binds stable typed V1 projection across timezone and additive nullable column changes",async()=>{
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET evaluated_at='2026-10-07T03:00:00.123456+00',created_at='2026-10-07T03:00:00.654321+00',
      decision_output_json='{"label":"keep","blockers":[],"cost":9007199254740993.010}'`);
    const original=await exactRead(query!);await seedComponentReference();
    await client.query("BEGIN");try{
      await client.query("SET LOCAL TIME ZONE 'America/Los_Angeles'; SET LOCAL DateStyle='SQL, DMY'");
      const localInline=await exactRead(query!);
      expect(await exactRead(referenceQuery)).toEqual(localInline);
      expect((await referenceRead()).reference_proof_status).toBe("legacy_inline_reference_verified");
      await client.query("ALTER TABLE engine_v3_ad_decision_evaluations ADD COLUMN fixture_future_nullable text");
      expect(await exactRead(referenceQuery)).toEqual(localInline);
      await client.query("UPDATE engine_v3_ad_decision_evaluations SET decision_output_json=NULL,prior_hysteresis_json=NULL");
      expect(await exactRead(referenceQuery)).toEqual(localInline);
      expect((await referenceRead()).reference_proof_status).toBe("reference_only_verified");
      await client.query("UPDATE engine_v3_ad_decision_evaluations SET created_at=created_at+interval '1 microsecond'");
      expect(await referenceRead()).toMatchObject({decision_output_json:null,prior_hysteresis_json:null});
    }finally{await client.query("ROLLBACK");}
    expect(await exactRead(referenceQuery)).toEqual(original);
  });

  it("accepts actual engine-normalized explicit null blockers but not absent key or pair",async()=>{
    const profile=makeAccountDecisionProfile({asOfDate:"2026-10-07",scope:{type:"account",id:"act_1"}});
    const creativeInput=makeCreativeInput({purchases:12,purchaseValue:1000,roas:2,cpa:500/12,recent7dRoas:2});
    const dataHealth=makeDataHealth();
    const decision=decideCreative(creativeInput,profile,dataHealth);
    const normalized=buildCanonicalEvaluationProvenance({
      engineVersion:decision.engineVersion,accountProfile:profile,dataHealth,
      flags:{businessId:profile.businessId,enabled:true,surfaceVisible:true,shadowOnly:false,presetOverride:null,
        source:{enabled:"env",surfaceVisible:"env",shadowOnly:"env",presetOverride:null},envDefaults:{enabled:true,surfaceVisible:true,shadowOnly:false}},
      scope:profile.scope,creativeInput,campaignContext:{mode:"automatic",source:"system_inferred",campaignId:creativeInput.campaignId,kind:"main",testDimension:null,contextTrust:"high",sourceRecordType:"engine_v3_campaign_context_daily",sourceRecordId:"owned-fixture",sourceAsOfDate:"2026-10-07",sourceUpdatedAt:"2026-10-07T02:00:00Z",sourceHash:"a".repeat(64)},
      priorHysteresis:null,decision,rawLabel:decision.label,publishedLabel:decision.label,hysteresisSuppressed:false,evaluatedAt:"2026-10-07T03:00:00Z"
    });
    const output=normalized.decisionPayload.decision;
    expect(output.blockers).toBeNull();
    await client.query("UPDATE engine_v3_ad_decision_evaluations SET decision_output_json=$1::jsonb",[JSON.stringify(output)]);
    expect(await workspaceBlockers()).toEqual([]);
    await seedComponentReference();
    await client.query("UPDATE engine_v3_ad_decision_evaluations SET decision_output_json=NULL,prior_hysteresis_json=NULL");
    expect(await workspaceBlockers()).toEqual([]);
    await client.query("DELETE FROM fixture_evaluation_original_binding");
    await expect(workspaceBlockers()).rejects.toThrow("EXACT_COMPONENT_BLOCKERS_REQUIRED");
    expect(()=>requireExperimentalComponentBlockers({})).toThrow("EXACT_COMPONENT_BLOCKERS_REQUIRED");
    expect(()=>requireExperimentalPredicateBlockers(null,false)).toThrow("EXACT_COMPONENT_BLOCKERS_REQUIRED");
  });

  it("keeps corrupt, missing and foreign pairs unavailable instead of inventing blockers", async () => {
    const blockers=[{predicate:"sample_incomplete",observed:1,threshold:5,status:"failed",severity:"warning",reason:"Thin sample"},
      {predicate:"authority_missing",observed:null,threshold:"required",status:"missing",severity:"warning",reason:"No authority"}];
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET
      decision_output_json=jsonb_set(decision_output_json,'{blockers}',$1::jsonb)`,[JSON.stringify(blockers)]);
    await seedComponentReference();
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET prior_hysteresis_json=NULL, decision_output_json=NULL`);
    const unavailable = { snapshot_id: snapshot, evaluation_id: evaluation, prior_hysteresis_json: null, decision_output_json: null };
    const refused = async (sql: string, params: string[] = []) => {
      await client.query("BEGIN");
      try {
        await client.query(sql, params);
        const actual=await referenceRead();
        expect(actual).toMatchObject(unavailable);
        expect(()=>requireExperimentalComponentBlockers(actual.decision_output_json)).toThrow("EXACT_COMPONENT_BLOCKERS_REQUIRED");
        await expect(workspaceBlockers()).rejects.toThrow("EXACT_COMPONENT_BLOCKERS_REQUIRED");
      } finally {
        await client.query("ROLLBACK");
      }
    };
    await refused("UPDATE fixture_evaluation_component_ref SET business_ref_id=$1::uuid", [foreign]);
    await refused("UPDATE fixture_decision_component_object SET business_ref_id=$1::uuid", [foreign]);
    await refused("UPDATE fixture_decision_component_object SET encoding='future-or-unknown'");
    await refused("UPDATE fixture_decision_component_object SET byte_length=byte_length+1");
    await refused(`UPDATE fixture_decision_component_object SET pair=jsonb_set(pair,'{decision_output,label}','"cut"'),
      byte_length=octet_length(convert_to(jsonb_set(pair,'{decision_output,label}','"cut"')::text,'UTF8'))`);
    await refused("DELETE FROM fixture_decision_component_object");
    await refused("DELETE FROM fixture_evaluation_component_ref");
    await refused("DELETE FROM fixture_evaluation_original_binding");
    await refused("UPDATE engine_v3_ad_decision_evaluations SET creative_input_json=jsonb_build_object('tampered',true)");
    await refused("UPDATE fixture_evaluation_original_binding SET original_row_sha256=decode(repeat('00',32),'hex')");
    await refused("UPDATE fixture_evaluation_original_binding SET original_schema_version='unknown'");
    await refused("UPDATE engine_v3_ad_decision_evaluations SET created_at='infinity'");
    // An internally valid, same-business object is not the original Ad pair.
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO fixture_decision_component_object SELECT business_ref_id,
        sha256(convert_to(p::text,'UTF8')),encoding,octet_length(convert_to(p::text,'UTF8')),p
        FROM fixture_decision_component_object CROSS JOIN LATERAL
        (SELECT jsonb_set(pair,'{decision_output,label}','"cut"') AS p) changed`);
      await client.query(`UPDATE fixture_evaluation_component_ref r SET digest=o.digest FROM fixture_decision_component_object o
        WHERE o.business_ref_id=r.business_ref_id AND o.pair#>>'{decision_output,label}'='cut'`);
      expect(await referenceRead()).toMatchObject(unavailable);
      await client.query(`UPDATE fixture_evaluation_original_binding b SET digest=r.digest FROM fixture_evaluation_component_ref r WHERE b.evaluation_id=r.evaluation_id`);
      expect(await referenceRead()).toMatchObject(unavailable);
    } finally { await client.query("ROLLBACK"); }
    const valid=await referenceRead();
    expect(valid.decision_output_json).toEqual({ label: "keep", blockers });
    expect(requireExperimentalComponentBlockers(valid.decision_output_json)).toEqual(blockers);
    expect(await workspaceBlockers()).toEqual(blockers);
    expect(()=>requireExperimentalPredicateBlockers(["bad"],true)).toThrow("EXACT_COMPONENT_BLOCKERS_REQUIRED");
  });

  it("refuses same-business swapped actual Ad references and dual inline drift", async () => {
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET decision_output_json='{"label":"keep","blockers":[]}'`);
    await client.query(`INSERT INTO engine_v3_ad_decision_evaluations
      SELECT r.* FROM engine_v3_ad_decision_evaluations e CROSS JOIN LATERAL jsonb_populate_record(NULL::engine_v3_ad_decision_evaluations,
        to_jsonb(e) || jsonb_build_object('id',gen_random_uuid(),'ad_id','other-ad','decision_entity_id','other-ad',
          'decision_output_json','{"label":"cut","blockers":["other-ad-blocker"]}'::jsonb)) r`);
    const inline=await exactRead(query!);
    await seedComponentReference();
    expect(await exactRead(referenceQuery)).toEqual(inline);
    await client.query("BEGIN");
    try {
      await client.query(`UPDATE fixture_evaluation_component_ref r SET digest=other.digest
        FROM fixture_evaluation_component_ref other JOIN engine_v3_ad_decision_evaluations e ON other.evaluation_id=e.id
        WHERE e.ad_id='other-ad' AND r.evaluation_id<>other.evaluation_id`);
      expect(await referenceRead()).toMatchObject({decision_output_json:null,prior_hysteresis_json:null});
      await client.query(`UPDATE fixture_evaluation_original_binding b SET digest=r.digest FROM fixture_evaluation_component_ref r WHERE b.evaluation_id=r.evaluation_id`);
      expect(await referenceRead()).toMatchObject({decision_output_json:null,prior_hysteresis_json:null});
      // Reference-only mode likewise rejects the wrong valid object after inline removal.
      await client.query(`UPDATE engine_v3_ad_decision_evaluations SET decision_output_json=NULL,prior_hysteresis_json=NULL`);
      expect(await referenceRead()).toMatchObject({decision_output_json:null,prior_hysteresis_json:null});
    } finally {await client.query("ROLLBACK");}
    expect(await exactRead(referenceQuery)).toEqual(inline);
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET decision_output_json=jsonb_set(decision_output_json,'{label}','"drift"') WHERE ad_id<>'other-ad'`);
    expect(await referenceRead()).toMatchObject({decision_output_json:null,prior_hysteresis_json:null});
    expect(()=>requireExperimentalComponentBlockers(null)).toThrow("EXACT_COMPONENT_BLOCKERS_REQUIRED");
    expect(()=>requireExperimentalComponentBlockers({blockers:null})).not.toThrow();
  });

  it("requires reference-first tenant erasure and keeps the identical foreign payload byte-for-byte", async () => {
    await seedComponentReference();
    await client.query("BEGIN");
    try {
      await client.query(`ALTER TABLE fixture_evaluation_component_ref ADD FOREIGN KEY (business_ref_id, digest)
        REFERENCES fixture_decision_component_object (business_ref_id, digest) ON DELETE RESTRICT;
        ALTER TABLE fixture_evaluation_original_binding ADD FOREIGN KEY (business_ref_id,digest)
        REFERENCES fixture_decision_component_object (business_ref_id,digest) ON DELETE RESTRICT`);
      await client.query(`INSERT INTO fixture_decision_component_object SELECT $1::uuid,digest,encoding,byte_length,pair
        FROM fixture_decision_component_object WHERE business_ref_id=$2::uuid`, [foreign, business]);
      await client.query(`INSERT INTO fixture_evaluation_component_ref
        SELECT gen_random_uuid(), business_ref_id, digest FROM fixture_decision_component_object`);
      await client.query(`INSERT INTO fixture_evaluation_original_binding SELECT r.evaluation_id,r.business_ref_id,r.digest,sha256(convert_to(r.evaluation_id::text,'UTF8')),'${NATIVE_DECISION_ORIGINAL_BINDING_VERSION}','${NATIVE_DECISION_ORIGINAL_SCHEMA_VERSION}'
        FROM fixture_evaluation_component_ref r WHERE NOT EXISTS (SELECT 1 FROM fixture_evaluation_original_binding b WHERE b.evaluation_id=r.evaluation_id)`);
      const foreignRows = async () => (await client.query(`SELECT to_jsonb(o)::text AS bytes, to_jsonb(r)::text AS reference,to_jsonb(b)::text AS binding
        FROM fixture_decision_component_object o INNER JOIN fixture_evaluation_component_ref r USING (business_ref_id,digest)
        JOIN fixture_evaluation_original_binding b ON b.evaluation_id=r.evaluation_id AND b.business_ref_id=r.business_ref_id AND b.digest=r.digest
        WHERE o.business_ref_id=$1::uuid`, [foreign])).rows;
      const preserved = await foreignRows();
      expect(preserved).toHaveLength(1);
      await client.query("SAVEPOINT immutable_root_guard");
      await expect(client.query("DELETE FROM fixture_decision_component_object WHERE business_ref_id=$1::uuid", [business]))
        .rejects.toMatchObject({ code: "23503" });
      await client.query("ROLLBACK TO SAVEPOINT immutable_root_guard");
      expect((await client.query("DELETE FROM fixture_evaluation_component_ref WHERE business_ref_id=$1::uuid", [business])).rowCount).toBe(2);
      await client.query("SAVEPOINT binding_root_guard");
      await expect(client.query("DELETE FROM fixture_decision_component_object WHERE business_ref_id=$1::uuid",[business])).rejects.toMatchObject({code:"23503"});
      await client.query("ROLLBACK TO SAVEPOINT binding_root_guard");
      expect((await client.query("DELETE FROM fixture_evaluation_original_binding WHERE business_ref_id=$1::uuid",[business])).rowCount).toBe(2);
      expect((await client.query("DELETE FROM fixture_decision_component_object WHERE business_ref_id=$1::uuid", [business])).rowCount).toBe(1);
      expect(await foreignRows()).toEqual(preserved);
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("keeps old archive row bytes with a sidecar and exposes the risk of a nullable base column", async () => {
    const readBytes = async () => (await client.query(`SELECT to_jsonb(e)::text bytes FROM engine_v3_ad_decision_evaluations e`)).rows;
    const oldArchive = await readBytes();
    await seedComponentReference();
    expect(await readBytes()).toEqual(oldArchive);
    await client.query("BEGIN");
    try {
      await client.query("ALTER TABLE engine_v3_ad_decision_evaluations ADD COLUMN fixture_component_ref bytea");
      const withNullableColumn = await readBytes();
      expect(withNullableColumn).not.toEqual(oldArchive);
      expect(withNullableColumn[0].bytes).toContain('"fixture_component_ref": null');
    } finally {
      await client.query("ROLLBACK");
    }
    expect(await readBytes()).toEqual(oldArchive);
  });

  it("reads the frozen legacy archive through the historical audit reader and rehydrates the exact original row", async () => {
    // This repository fixture contains only synthetic public bytes and a fixture key.
    const fixture = JSON.parse(readFileSync("scripts/fixtures/native-historical-worker.json", "utf8"));
    const ciphertext = Buffer.from(fixture.ciphertextBase64, "base64");
    const fixtureKey = Buffer.from(fixture.fixtureEncryptionKeyHex, "hex");
    const readOriginal = () => openNativeHistoricalArchiveEvidence(ciphertext, fixture.entry, fixtureKey, fixture.request);
    const audited = readOriginal();
    expect(audited).toMatchObject({ authority: "historical_read_only", providerAuthority: false, currentDecisionEligible: false });
    const archived = openNativeHistoricalArchiveEnvelope(ciphertext, fixture.entry, fixtureKey, fixture.request.generation);
    expect(JSON.parse(audited.rowJson.evaluation)).not.toHaveProperty("decision_output_json");
    const inlineWithPair = (await client.query(`SELECT ($1::jsonb ||
      '{"decision_output_json":{"blockers":[],"cost":9007199254740993.010},"prior_hysteresis_json":{"source":"none"}}'::jsonb)::text bytes`,
    [audited.rowJson.evaluation])).rows[0].bytes;

    const auditWithPair = (rawEvaluation: string) => {
      const manifest = archived.bundle.core.manifest;
      const schema = structuredClone(manifest.schema);
      const evaluations = schema.tables.find(table => table.table === "engine_v3_ad_decision_evaluations")!;
      evaluations.columns.push({ name: "decision_output_json", type: "jsonb", nullable: false },
        { name: "prior_hysteresis_json", type: "jsonb", nullable: false });
      const core = buildNativeEvidenceArchive({ ...manifest, schema, tables: NATIVE_ARCHIVE_TABLES.map(table => ({
        table, rowJson: table === "engine_v3_ad_decision_evaluations" ? [rawEvaluation] : archived.view.readCoreTable(table).map(row => row.rowJson),
      })) });
      const parent = buildNativeCalibrationParentArchive({ core: core.bundle, coreManifestHash: core.manifestHash,
        schema: archived.bundle.manifest.schema, tables: NATIVE_CALIBRATION_PARENT_TABLES.map(table => ({ table, rowJson: archived.view.readParentTable(table) })) });
      const sealed = sealNativeHistoricalArchive(parent.bundle, { manifestHash: parent.manifestHash,
        schemaHash: parent.bundle.manifest.schemaHash, generation: fixture.request.generation }, "public-r1b-fixture", fixtureKey);
      return () => openNativeHistoricalArchiveEvidence(sealed.bytes, sealed.trust, fixtureKey, fixture.request);
    };
    // A local proof of the future versioned restore projection. This is not a
    // published transport or an extension of the old archive contract.
    const pack = async (raw: string) => (await client.query(`
      WITH legacy AS (SELECT $1::jsonb AS row), packed AS (
        SELECT row-'decision_output_json'-'prior_hysteresis_json' AS remainder,
          jsonb_build_object('decision_output', row->'decision_output_json', 'prior_hysteresis', row->'prior_hysteresis_json') AS pair
        FROM legacy)
      SELECT remainder::text, pair::text, encode(sha256(convert_to(pair::text, 'UTF8')), 'hex') AS digest FROM packed`, [raw])).rows[0];
    const originalRawSha=createHash("sha256").update(inlineWithPair).digest("hex");
    const rehydrate = async (packed: Awaited<ReturnType<typeof pack>>) => (await client.query(`
      WITH bound AS (SELECT $1::jsonb AS remainder, $2::jsonb AS pair)
      SELECT (remainder || jsonb_build_object('decision_output_json', pair->'decision_output',
        'prior_hysteresis_json', pair->'prior_hysteresis'))::text AS bytes
      FROM bound WHERE encode(sha256(convert_to(pair::text, 'UTF8')), 'hex')=$3
        AND remainder->>'business_ref_id'=$4 AND remainder->>'id'=$5
        AND jsonb_typeof(pair->'decision_output')='object' AND jsonb_typeof(pair->'prior_hysteresis')='object'
        AND remainder->>'ad_id'=$6
        AND encode(sha256(convert_to((remainder || jsonb_build_object('decision_output_json',pair->'decision_output','prior_hysteresis_json',pair->'prior_hysteresis'))::text,'UTF8')),'hex')=$7`,
    [packed.remainder, packed.pair, packed.digest, audited.generation.businessId, audited.identity.evaluationId, audited.identity.adId, originalRawSha])).rows[0]?.bytes;
    expect(await rehydrate(await pack(audited.rowJson.evaluation))).toBeUndefined();
    const packed = await pack(inlineWithPair);
    const restored = await rehydrate(packed);
    expect(restored).toBe(inlineWithPair);
    expect(await rehydrate({ ...packed, digest: "0".repeat(64) })).toBeUndefined();
    const otherPair=await pack((await client.query(`SELECT jsonb_set($1::jsonb,'{decision_output_json,cost}','1')::text bytes`,[inlineWithPair])).rows[0].bytes);
    expect(await rehydrate({...packed,pair:otherPair.pair,digest:otherPair.digest})).toBeUndefined();
    expect(await rehydrate({...packed,remainder:(await client.query(`SELECT jsonb_set($1::jsonb,'{ad_id}','"other-ad"')::text bytes`,[packed.remainder])).rows[0].bytes})).toBeUndefined();
    expect(audited.identity).toMatchObject({ evaluationId: fixture.request.evaluationId, adId: fixture.request.adId });
    const inlineAudit = auditWithPair(inlineWithPair);
    const restoredAudit = auditWithPair(restored);
    expect(restoredAudit()).toEqual(inlineAudit());
    expect(restoredAudit().rowJson.evaluation).toContain("9007199254740993.010");

    const currentInline = await measureLocalMs(() => client.query(query!, args));
    await seedComponentReference();
    await client.query(`UPDATE engine_v3_ad_decision_evaluations SET prior_hysteresis_json=NULL, decision_output_json=NULL`);
    const currentReference = await measureLocalMs(referenceRead);
    const historicalLegacy = await measureLocalMs(readOriginal);
    const historicalInlineAudit = await measureLocalMs(inlineAudit);
    const historicalRestoredAudit = await measureLocalMs(restoredAudit);
    const historicalLocalProjection = await measureLocalMs(() => rehydrate(packed));
    console.info(JSON.stringify({ currentInline, currentReference, historicalLegacy, historicalInlineAudit, historicalRestoredAudit, historicalLocalProjection }));
  });

  it("measures a multi-tenant multi-Ad coexistence footprint including frozen row binding", async () => {
    await client.query(`
      CREATE TEMP TABLE fixture_footprint_inline (id uuid PRIMARY KEY, tenant uuid NOT NULL, ad int NOT NULL, revision int NOT NULL, input jsonb NOT NULL, output jsonb NOT NULL, prior jsonb NOT NULL);
      CREATE TEMP TABLE fixture_footprint_refs (id uuid PRIMARY KEY, tenant uuid NOT NULL, digest bytea NOT NULL);
      CREATE TEMP TABLE fixture_footprint_binding (id uuid PRIMARY KEY,tenant uuid NOT NULL,digest bytea NOT NULL,original_row_sha256 bytea NOT NULL);
      INSERT INTO fixture_footprint_inline
      SELECT gen_random_uuid(),tenant,ad,revision,
        jsonb_build_object('input',md5(tenant::text||ad||revision)),
        jsonb_build_object('data',payload), jsonb_build_object('prior',ad)
      FROM (SELECT gen_random_uuid() tenant UNION ALL SELECT gen_random_uuid()) tenants
      CROSS JOIN generate_series(1,40) ad CROSS JOIN generate_series(1,12) revision
      CROSS JOIN LATERAL (SELECT string_agg(md5(tenant::text||ad||n),'' ORDER BY n) AS payload FROM generate_series(1,160) n) payload;
    `);
    await client.query(`
      WITH pairs AS (SELECT DISTINCT tenant,jsonb_build_object('decision_output',output,'prior_hysteresis',prior) AS pair FROM fixture_footprint_inline)
      INSERT INTO fixture_decision_component_object
      SELECT tenant,sha256(convert_to(pair::text,'UTF8')),$1,octet_length(convert_to(pair::text,'UTF8')),pair FROM pairs`,
    [NATIVE_DECISION_COMPONENT_ENCODING]);
    await client.query(`INSERT INTO fixture_footprint_refs SELECT i.id,i.tenant,o.digest
      FROM fixture_footprint_inline i JOIN fixture_decision_component_object o
      ON o.business_ref_id=i.tenant AND o.digest=sha256(convert_to(jsonb_build_object('decision_output',i.output,'prior_hysteresis',i.prior)::text,'UTF8'));
      INSERT INTO fixture_footprint_binding SELECT i.id,i.tenant,r.digest,sha256(convert_to(to_jsonb(i)::text,'UTF8'))
      FROM fixture_footprint_inline i JOIN fixture_footprint_refs r USING(id)`);
    const allocations = (await client.query(`
      SELECT relname AS relation, pg_relation_size(oid)::int AS heap,
        pg_indexes_size(oid)::int AS indexes,
        CASE WHEN reltoastrelid=0 THEN 0 ELSE pg_total_relation_size(reltoastrelid)::int END AS toast,
        pg_total_relation_size(oid)::int AS total
      FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relname IN (
        'fixture_footprint_inline','fixture_footprint_refs','fixture_footprint_binding','fixture_decision_component_object') ORDER BY relname`)).rows;
    const original = allocations.find(row => row.relation === "fixture_footprint_inline")!;
    const referenceTables = allocations.filter(row => row !== original);
    const referenceTotal = referenceTables.reduce((total, row) => total + row.total, 0);
    expect(allocations).toHaveLength(4);
    expect(Number((await client.query("SELECT count(*) FROM fixture_decision_component_object")).rows[0].count)).toBe(80);
    console.info(JSON.stringify({ allocations, rows: 960, referenceTotal, coexistenceTotal: original.total + referenceTotal }));
    // Measure only the bound projection kernel at similar cardinality, not
    // the complete production workspace query or a production latency SLO.
    await client.query(`TRUNCATE fixture_decision_component_object, fixture_evaluation_component_ref, fixture_evaluation_original_binding;
      INSERT INTO engine_v3_ad_decision_evaluations
      SELECT r.* FROM engine_v3_ad_decision_evaluations e
      CROSS JOIN fixture_footprint_inline i
      CROSS JOIN LATERAL jsonb_populate_record(NULL::engine_v3_ad_decision_evaluations,
        to_jsonb(e)||jsonb_build_object('id',i.id,'business_ref_id',i.tenant,'business_id',i.tenant::text,
          'ad_id','owned-'||i.ad,'decision_entity_id','owned-'||i.ad,'creative_input_json',i.input,
          'decision_output_json',i.output||'{"blockers":null}'::jsonb,'prior_hysteresis_json',i.prior)) r;
      DELETE FROM engine_v3_ad_decision_evaluations WHERE ad_id='ad_1'`);
    const inlineBatchSql="SELECT count(*) FILTER(WHERE decision_output_json ? 'blockers') n FROM engine_v3_ad_decision_evaluations";
    const countInline=await client.query(inlineBatchSql);expect(Number(countInline.rows[0].n)).toBe(960);
    const batchInline=await measureLocalMs(()=>client.query(inlineBatchSql),8);
    await seedComponentReference();
    await client.query("UPDATE engine_v3_ad_decision_evaluations SET decision_output_json=NULL,prior_hysteresis_json=NULL");
    const joinStart=referenceQuery.indexOf("LEFT JOIN fixture_evaluation_component_ref");
    const joinEnd=referenceQuery.indexOf("LEFT JOIN engine_v3_ad_decision_input_evidence",joinStart);
    expect(joinStart).toBeGreaterThan(0);expect(joinEnd).toBeGreaterThan(joinStart);
    const batchReferenceSql=`SELECT count(*) FILTER(WHERE resolved_pair.pair->'decision_output' ? 'blockers'
      AND resolved_pair.reference_proof_status='reference_only_verified') n FROM engine_v3_ad_decision_evaluations evaluation
      ${referenceQuery.slice(joinStart,joinEnd)}`;
    const countReference=await client.query(batchReferenceSql);expect(Number(countReference.rows[0].n)).toBe(960);
    const batchReference=await measureLocalMs(()=>client.query(batchReferenceSql),8);
    console.info(JSON.stringify({batchRows:960,batchInline,batchReference,scope:"bound projection only, not production workspace"}));
  },30000);
});
