/** Disposable PostgreSQL fixture of old persisted component shape, not full
 * native DDL/restore/permission proof and never a production reader. */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {Client} from "pg";
import v7base from "./fixtures/native-legacy-v7-base.json";
import v7shopify from "./fixtures/native-legacy-v7-shopify.json";
import v11 from "./fixtures/native-legacy-v11.json";
import {compareLegacyStoredRows,inspectLegacyStoredContext} from "./native-legacy-shape-proof";
const url=new URL(process.env.NATIVE_LEGACY_FIXTURE_URL??"invalid:");
assert.equal(url.protocol,"postgresql:");assert.equal(url.hostname,"127.0.0.1");assert.equal(url.pathname,"/native_legacy_fixture");
assert.equal(url.username,"fixture");assert.ok(Number(url.port)>20000);assert.equal(url.search,"");
const db=new Client({connectionString:url.toString(),statement_timeout:5000});
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
async function main(){
 await db.connect();
 try{
  await db.query("BEGIN");
  await db.query(`CREATE TEMP TABLE legacy_context(id text PRIMARY KEY,engine_version text,contract_version text,context_json jsonb,context_hash text);
    CREATE TEMP TABLE legacy_evaluation(id text PRIMARY KEY,context_id text REFERENCES legacy_context(id),engine_version text,contract_version text,
      input_hash text,decision_hash text,creative_input_json jsonb,campaign_context_json jsonb,prior_hysteresis_json jsonb,decision_output_json jsonb);
    CREATE TEMP TABLE legacy_input_mapping(contract_version text,input_hash text,input_evidence_json jsonb);
    CREATE TEMP TABLE restored_context(LIKE legacy_context INCLUDING ALL);
    CREATE TEMP TABLE restored_evaluation(LIKE legacy_evaluation INCLUDING ALL);
    ALTER TABLE restored_evaluation ADD FOREIGN KEY(context_id) REFERENCES restored_context(id);`);
  for(const f of [v7base,v7shopify,v11]){
   const v=f.value,id=f.tag;
   await db.query("INSERT INTO legacy_context VALUES($1,$2,$3,$4::jsonb,$5)",[id,v.contextPayload.engineVersion,v.contractVersion,v.contextJson,v.contextHash]);
   await db.query("INSERT INTO legacy_evaluation VALUES($1,$1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb)",
    [id,v.contextPayload.engineVersion,v.contractVersion,v.inputHash,v.decisionHash,JSON.stringify(v.inputPayload.creativeInput),
      JSON.stringify(v.inputPayload.campaignContext),JSON.stringify(v.inputPayload.priorHysteresis),JSON.stringify(v.decisionPayload.decision)]);
  }
  // Exercise PostgreSQL's actual JSONB round-trip with a synthetic precise
  // numeric value outside JS precision: never parse/re-serialize row bytes.
  // This marker is separate from old hash-bound components, not attributed
  // to the exact historical codec or any real source row.
  await db.query("ALTER TABLE legacy_evaluation ADD COLUMN fixture_precision numeric; ALTER TABLE restored_evaluation ADD COLUMN fixture_precision numeric");
  await db.query("UPDATE legacy_evaluation SET fixture_precision=9007199254740993.123456789");
  const read=async(table:string)=>((await db.query(`SELECT id AS key,to_jsonb(t)::text "rowJson" FROM ${table} t ORDER BY id`)).rows as {key:string;rowJson:string}[]);
  const ctx=(await read("legacy_context")).map(r=>({...r,sha256:sha(r.rowJson)}));
  const ev=(await read("legacy_evaluation")).map(r=>({...r,sha256:sha(r.rowJson)}));
  for(const r of ctx){
   const full=JSON.parse(r.rowJson);
   // Read exact PG JSONB text separately, no JS reserialization.
   const raw=(await db.query("SELECT context_json::text raw FROM legacy_context WHERE id=$1",[r.key])).rows[0].raw as string;
   assert.equal(inspectLegacyStoredContext({rawContextJson:raw,expectedRawSha256:sha(raw),engineVersion:full.engine_version,contractVersion:full.contract_version}).reclaimEligible,false);
   await db.query("INSERT INTO restored_context SELECT * FROM jsonb_populate_record(NULL::restored_context,$1::jsonb)",[r.rowJson]);
  }
  for(const r of ev)await db.query("INSERT INTO restored_evaluation SELECT * FROM jsonb_populate_record(NULL::restored_evaluation,$1::jsonb)",[r.rowJson]);
  assert.equal(compareLegacyStoredRows(ctx,await read("restored_context")).exactStoredRows,3);
  const result=compareLegacyStoredRows(ev,await read("restored_evaluation"));
  assert.equal(result.exactStoredRows,3);assert.equal(result.providerAuthority,false);
  assert.equal((await db.query("SELECT count(*)::int n FROM legacy_input_mapping")).rows[0].n,0);
  assert.ok(ev.every(r=>r.rowJson.includes("9007199254740993.123456789")));
  await db.query("UPDATE restored_evaluation SET fixture_precision=0 WHERE id='v7-base'");
  assert.throws(()=>compareLegacyStoredRows(ev,[]));
  const mutated=await read("restored_evaluation");assert.throws(()=>compareLegacyStoredRows(ev,mutated));
  await db.query("ROLLBACK");
  console.log("PASS 3 exact old-codec shape context + 3 evaluation PG JSONB stored-row byte roundtrips; arbitrary precision preserved; missing mapping unfilled; mutated restore refused; no authority/eligibility");
 }finally{await db.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1});
