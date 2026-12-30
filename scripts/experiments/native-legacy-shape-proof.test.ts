import {createHash} from "node:crypto";
import {describe,expect,it} from "vitest";
import v7base from "./fixtures/native-legacy-v7-base.json";
import v7shopify from "./fixtures/native-legacy-v7-shopify.json";
import v11 from "./fixtures/native-legacy-v11.json";
import {inspectLegacyStoredContext} from "./native-legacy-shape-proof";
import {buildNativeEvidenceArchive,openNativeEvidenceArchive,NATIVE_ARCHIVE_TABLES,type NativeArchiveTableInput} from "../../lib/creative-decision-engine/native-evidence-archive";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const fixtures=[v7base,v7shopify,v11];
describe("historical native shape evidence (owned old-codec fixture)",()=>{
 it.each(fixtures)("retains exact source-generated canonical bytes and named hashes: $tag", f=>{
   const v=f.value;
   expect(sha(v.contextJson)).toBe(v.contextHash);expect(sha(v.inputJson)).toBe(v.inputHash);expect(sha(v.decisionJson)).toBe(v.decisionHash);
   expect(JSON.parse(v.contextJson)).toEqual(v.contextPayload);
   const raw=v.contextJson;
   const observed=inspectLegacyStoredContext({rawContextJson:raw,expectedRawSha256:sha(raw),engineVersion:v.contextPayload.engineVersion,contractVersion:v.contractVersion});
   expect(observed.rawContextJson).toBe(raw);
   expect(observed).toMatchObject({inputEvidence:"not_proven",providerAuthority:false,currentDecisionEligible:false,historicalArchiveEligible:false,reclaimEligible:false});
 });
 it("distinguishes both exact v7 key lists despite same contract and v11 projection",()=>{
   const shapes=fixtures.map(f=>inspectLegacyStoredContext({rawContextJson:f.value.contextJson,expectedRawSha256:f.value.contextHash,engineVersion:f.value.contextPayload.engineVersion,contractVersion:f.value.contractVersion}).shape);
   expect(shapes).toEqual(["v7-no-shopify-keys","v7-three-shopify-keys","v11-projected-no-shopify-keys"]);
   expect(v7base.value.contractVersion).toBe(v7shopify.value.contractVersion);expect(v7base.value.contextHash).not.toBe(v7shopify.value.contextHash);
 });
 it("refuses unknown/partial variant and raw digest drift",()=>{
   const v=v7shopify.value;const row=JSON.parse(v.contextJson);delete row.accountProfile.spendUnitEvidence.observedShopifyAovOrderCount;
   const raw=JSON.stringify(row);
   expect(()=>inspectLegacyStoredContext({rawContextJson:raw,expectedRawSha256:sha(raw),engineVersion:v.contextPayload.engineVersion,contractVersion:v.contractVersion})).toThrow("UNKNOWN_HISTORICAL_CONTEXT_SHAPE");
   expect(()=>inspectLegacyStoredContext({rawContextJson:v.contextJson+" ",expectedRawSha256:v.contextHash,engineVersion:v.contextPayload.engineVersion,contractVersion:v.contractVersion})).toThrow("EXACT_STORED_CONTEXT_BYTES_REQUIRED");
 });
});
const business="00000000-0000-4000-8000-000000000001",job="00000000-0000-4000-8000-000000000002";
function archiveInput(f:typeof fixtures[number],mapping:boolean,contractOverride?:string){
 const v=f.value,contract=contractOverride??v.contractVersion;
 const generation={businessId:business,jobRunId:job,asOfDate:"2026-07-12",engineVersion:v.contextPayload.engineVersion};
 const common={business_ref_id:business,business_id:business,as_of_date:generation.asOfDate,
   engine_version:generation.engineVersion,job_run_id:job,provider_account_ref_id:v.identity.providerAccountRefId,
   provider_account_id:v.identity.providerAccountId,scope_type:"account",scope_id:"act-1"};
 const context={...common,id:"context",contract_version:contract,context_json:v.contextPayload,account_profile_json:v.contextPayload.accountProfile,
   data_health_json:v.contextPayload.dataHealth,flags_json:v.contextPayload.flags,context_hash:v.contextHash};
 const evaluation={...common,id:"evaluation",context_id:"context",contract_version:contract,input_hash:v.inputHash,decision_hash:v.decisionHash,
   decision_entity_type:"ad",decision_entity_id:"ad-1",ad_id:"ad-1",creative_input_json:v.inputPayload.creativeInput,campaign_context_json:v.inputPayload.campaignContext,
   prior_hysteresis_json:v.inputPayload.priorHysteresis,decision_output_json:v.decisionPayload.decision};
 const rows=[
   {...common,id:job,job_name:"engine_v3_native_ad_decisions_shadow_job",status:"success",row_count:1,finished_at:"2026-07-12T03:00:00Z"},
   context,evaluation,{contract_version:contract,input_hash:v.inputHash,input_evidence_json:{syntheticPositiveControl:true}},
   {...common,id:"snapshot",evaluation_id:evaluation.id,input_hash:v.inputHash,decision_hash:v.decisionHash,decision_entity_type:"ad",decision_entity_id:"ad-1",ad_id:"ad-1"}];
 const tables:NativeArchiveTableInput[]=NATIVE_ARCHIVE_TABLES.map((table,i)=>({table,rowJson:i===3&&!mapping?[]:[JSON.stringify(rows[i])]}));
 return {generation,capturedAt:"2026-12-29T00:00:00Z",sourceRevision:f.sourceRevision,sourceWorkspaceDirty:false,
   schema:{tables:tables.map((t,i)=>({table:t.table,columns:Object.keys(rows[i]!).map(name=>({name,type:"owned-fixture",nullable:true}))})),foreignKeys:[]},tables};
}
describe("existing exact-evidence archive refuses missing historic mapping",()=>{
 it.each(fixtures)("vetoes absent mapping even with real $tag old-codec output",f=>{
   expect(()=>buildNativeEvidenceArchive(archiveInput(f,false))).toThrow(/input evidence absent/);
 });
 it("continues to veto missing v12 mapping (structural fixture, not v12 codec replay)",()=>{
   expect(()=>buildNativeEvidenceArchive(archiveInput(v11,false,"engine-v3-canonical-ad-evaluation.v12"))).toThrow(/input evidence absent/);
 });
 it("positive structural control remains historical-only when mapping supplied",()=>{
   // Synthetic positive control tests existing reader only, never proposes
   // adding an input mapping for old rows or changing legacy eligibility.
   const input=archiveInput(v11,true,"engine-v3-canonical-ad-evaluation.v12");
   const archive=buildNativeEvidenceArchive(input);
   const reader=openNativeEvidenceArchive(archive.bundle,{generation:input.generation,manifestHash:archive.manifestHash,schemaHash:archive.bundle.manifest.schemaHash});
   expect(reader).toMatchObject({authority:"historical_read_only",providerAuthority:false,reclaimEligible:false});
 });
});
