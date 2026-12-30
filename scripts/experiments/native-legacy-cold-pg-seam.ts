/** Owned fixture only, actual migrated PG16 and exact historical codec outputs.
 * No application configuration, production URL, runtime archive or provider call.
 * Owned engine_v3_ad_decision_evaluations, engine_v3_ad_decision_evaluation_contexts and engine_v3_ad_decision_input_evidence fixture writes through shared aliases only. */
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, link, unlink, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import v7base from "./legacy-cold-fixtures/v7-base.json";
import v7shopify from "./legacy-cold-fixtures/v7-shopify.json";
import v7later from "./legacy-cold-fixtures/v7-later.json";
import v11 from "./legacy-cold-fixtures/v11.json";
import v11later from "./legacy-cold-fixtures/v11-later.json";
import foreign from "./legacy-cold-fixtures/foreign-v11.json";
import foreignLater from "./legacy-cold-fixtures/foreign-v11-later.json";
import { seedCalibration,addObservedProductionReferenceIndex,type OwnedTenant } from "../native-storage-batch/owned-fixture";
import { collectWholeOriginal } from "../native-storage-batch/capture";
import { EVAL,CONTEXT,INPUT,NATIVE_JOB,sha256,ident,readExact } from "../native-storage-batch/common";
import { inspectNativeRetainedReaderSources } from "../native-retained-reader-lifecycle-guard";
import { openOwnedLegacyDb,freezeLegacyOwnedOriginal,legacyProofSha,sealLegacyOwnedCopy,openLegacyOwnedCopy,createOwnedLegacyCopyRoot,makeOwnedLegacyCopyDirs,persistOwnedLegacyCopy,inspectOwnedLegacyCopies,restoreLegacyOwnedCopy,eraseOwnedLegacyCopies,persistOwnedLegacyReceipt,readOwnedLegacyReceipt,readLegacyHistoricalOnly,verifyOwnedLegacyRestart } from "./native-legacy-cold-proof";

type Fixture=typeof v7base|typeof v7shopify|typeof v7later|typeof v11|typeof v11later|typeof foreign|typeof foreignLater;
const marker=process.env.NATIVE_LEGACY_COLD_MARKER??"";
const source=process.env.NATIVE_LEGACY_COLD_SOURCE_FIXTURE??"";
const restoreA=process.env.NATIVE_LEGACY_COLD_RESTORE_A_FIXTURE??"";
const restoreB=process.env.NATIVE_LEGACY_COLD_RESTORE_B_FIXTURE??"";
const inventory=inspectNativeRetainedReaderSources();assert.equal(inventory.sourceMatches,true,inventory.issues.join("\n"));const consumer=inventory.sourceInventorySha256;
const insert=(db:Client,t:string,r:Record<string,unknown>)=>{const cols=Object.keys(r);return db.query(`INSERT INTO public.${ident(t)} (${cols.map(ident).join(",")}) VALUES (${cols.map((_,i)=>"$"+(i+1)).join(",")})`,Object.values(r))};
const rawInsert=(db:Client,t:string,r:Record<string,unknown>)=>db.query(`INSERT INTO public.${ident(t)} SELECT * FROM jsonb_populate_record(NULL::public.${ident(t)},$1::jsonb)`,[JSON.stringify(r)]);
async function seedRoot(db:Client,f:Fixture):Promise<OwnedTenant>{
 const c=f.config,owner=randomUUID();
 await insert(db,"users",{id:owner,name:"Owned legacy fixture",email:owner+"@example.invalid",password_hash:"owned-fixture-only"});
 await insert(db,"businesses",{id:c.business,name:"Owned legacy fixture",owner_id:owner});
 await insert(db,"memberships",{user_id:owner,business_id:c.business,role:"admin",status:"active"});
 await insert(db,"provider_accounts",{id:c.accountRef,provider:"meta",external_account_id:c.account});
 await insert(db,"business_provider_accounts",{business_id:c.business,provider:"meta",provider_account_ref_id:c.accountRef,provider_account_id:c.account,is_selected:true});
 return {business:c.business,accounts:[{id:c.account,ref:c.accountRef}]};
}
async function seedLegacyParent(db:Client,t:OwnedTenant,f:Fixture){
 // Synthetic parent values through shipped migrated calibration fixture, then
 // create separate legacy-epoch parent originals in real DDL. No claim these
 // are old production producer payloads or reconstructed old originals.
 const c=f.config,clock=c.date+"T03:00:00.000Z";
 const template=await seedCalibration(db,t,c.date,clock);
 const oldJob=(await db.query("SELECT to_jsonb(j) r FROM engine_v3_job_runs j WHERE id=$1",[template])).rows[0].r;
 const oldBatch=(await db.query("SELECT to_jsonb(b) r FROM engine_v3_ad_account_calibration_batches b WHERE job_run_id=$1",[template])).rows[0].r;
 const oldCell=(await db.query("SELECT to_jsonb(c) r FROM engine_v3_ad_account_calibration_daily c WHERE job_run_id=$1",[template])).rows[0].r;
 const job=randomUUID(),batch=randomUUID(),cell=randomUUID();
 await rawInsert(db,"engine_v3_job_runs",{...oldJob,id:job,engine_version:c.engine});
 await db.query("BEGIN");
 try{
  await rawInsert(db,"engine_v3_ad_account_calibration_batches",{...oldBatch,id:batch,job_run_id:job,engine_version:c.engine,completeness_status:"writing",completed_at:null});
  await db.query("INSERT INTO public.engine_v3_ad_account_calibration_daily SELECT * FROM jsonb_populate_record(NULL::public.engine_v3_ad_account_calibration_daily,jsonb_set($1::jsonb,'{quality_counts_json,fixture_precision}','9007199254740993.123456789'::jsonb))",[JSON.stringify({...oldCell,id:cell,batch_id:batch,job_run_id:job,engine_version:c.engine})]);
  await db.query("UPDATE engine_v3_ad_account_calibration_batches SET completeness_status='complete',completed_at=$2 WHERE id=$1",[batch,oldBatch.completed_at]);await db.query("COMMIT");
 }catch(e){await db.query("ROLLBACK");throw e}
 return job;
}
async function seedOld(db:Client,t:OwnedTenant,f:Fixture){
 const c=f.config,clock=c.date+"T03:00:00.000Z",parent=await seedLegacyParent(db,t,f),job=randomUUID(),context=randomUUID(),v=f.values[0]!;
 await insert(db,"engine_v3_job_runs",{id:job,job_name:NATIVE_JOB,business_ref_id:c.business,business_id:c.business,as_of_date:c.date,engine_version:c.engine,status:"success",started_at:clock,finished_at:c.date+"T04:00:00.000Z",row_count:f.values.length,dependency_run_id:parent});
 const common={business_ref_id:c.business,business_id:c.business,provider_account_ref_id:c.accountRef,provider_account_id:c.account,as_of_date:c.date,engine_version:c.engine,scope_type:"account",scope_id:c.account,contract_version:v.contractVersion,job_run_id:job,evaluated_at:clock};
 assert.equal(sha256(v.contextJson),v.contextHash);
 await insert(db,CONTEXT,{...common,id:context,context_json:v.contextJson,context_hash:v.contextHash,account_profile_json:v.contextPayload.accountProfile,data_health_json:v.contextPayload.dataHealth,flags_json:v.contextPayload.flags});
 for(const e of f.values){
  assert.equal(e.contextHash,v.contextHash);assert.equal(sha256(e.inputJson),e.inputHash);assert.equal(sha256(e.decisionJson),e.decisionHash);
  await insert(db,EVAL,{...common,id:randomUUID(),context_id:context,decision_entity_type:"ad",decision_entity_id:e.identity.adId,ad_id:e.identity.adId,creative_id:e.identity.creativeId,creative_input_json:e.inputPayload.creativeInput,campaign_context_json:e.inputPayload.campaignContext,prior_hysteresis_json:e.inputPayload.priorHysteresis,decision_output_json:e.decisionPayload.decision,raw_label:e.rawLabel,hysteresis_suppressed:e.hysteresisSuppressed,input_hash:e.inputHash,decision_hash:e.decisionHash});
 }
 return {businessId:c.business,jobRunId:job,asOfDate:c.date,engineVersion:c.engine};
}

async function main(){
 const db=await openOwnedLegacyDb(source,"source",marker),root=await createOwnedLegacyCopyRoot(),keys=new Map<string,Buffer>();
 try{
 await addObservedProductionReferenceIndex(db);
 const t=await seedRoot(db,v7base),f=await seedRoot(db,foreign);
 const g1=await seedOld(db,t,v7base),g2=await seedOld(db,t,v7shopify),g3=await seedOld(db,t,v11),g4=await seedOld(db,f,foreign);
 await seedOld(db,t,v7later);await seedOld(db,t,v11later);await seedOld(db,f,foreignLater);
 const units=[g1,g2,g3,g4].map(g=>({g,n:2}));
 const stressPath=process.env.NATIVE_LEGACY_COLD_STRESS_FIXTURE;
 if(stressPath){
  assert.match(stressPath,/^\/tmp\/owned-legacy-stress-[a-zA-Z0-9]+\/stress.json$/);assert.equal(await realpath(stressPath),stressPath);
  const bytes=await readExact(stressPath,64*1024*1024);assert.equal(sha256(bytes),process.env.NATIVE_LEGACY_COLD_STRESS_SHA256);
  const stress=JSON.parse(bytes.toString()) as Fixture;assert.equal(stress.values.length,1000);assert.equal(stress.config.sourceRevision,"20165ac32869d0b39232af2721885507bac4ab40");assert.equal(stress.config.tag,"v11-stress");assert.equal(stress.config.business,t.business);assert.equal(stress.config.accountRef,t.accounts[0]!.ref);
  units.push({g:await seedOld(db,t,stress),n:1000});
 }
 let restored=0,totalPlain=0,totalCipher=0;const archive=[];
 for(const {g,n} of units){
  const start=Date.now();
  await assert.rejects(collectWholeOriginal(db,{generation:g,expectedEvaluations:n,expectedContexts:1,sourceRevision:"a".repeat(40),consumerInventorySha256:consumer}),/ARCHIVE_ENGINE_UNSUPPORTED/);
  const freeze=()=>freezeLegacyOwnedOriginal(source,marker,g,n,consumer);
  const before=await freeze(),proof=legacyProofSha(before);
  assert.equal(before.mappingAbsence.length,n);assert.equal(before.tables[INPUT].length,0);assert.equal(before.retirementAuthorized,false);assert.equal(before.capacityCreditBytes,0);
  const key=keys.get(g.businessId)??randomBytes(32);keys.set(g.businessId,key);
  const a=sealLegacyOwnedCopy(before,key),b=sealLegacyOwnedCopy(before,key),dirs=await makeOwnedLegacyCopyDirs(root,g);
  assert.notEqual(a.sha256,b.sha256);const receiptSha=await persistOwnedLegacyReceipt(root,before,[a,b]);await persistOwnedLegacyCopy(dirs[0],a);
  const receipt=await readOwnedLegacyReceipt(root,g,receiptSha);assert.equal(receipt.retirementAuthorized,false);assert.equal(receipt.capacityCreditBytes,0);assert.equal(receipt.proofSha256,proof);
  // Interruption before copy B: no proof, retirement or credit.
  await assert.rejects(inspectOwnedLegacyCopies(dirs,receipt.copies,key,g,receipt.proofSha256));await persistOwnedLegacyCopy(dirs[1],b);
  const verified=await verifyOwnedLegacyRestart({root,generation:g,receiptSha,key,sourceUrl:source,marker,consumerInventorySha256:consumer,expectedEvaluations:n});
  assert.equal(verified.sourceFreshBeforeAndAfter,true);assert.equal(verified.capacityCreditBytes,0);const copies=verified.copies;
  assert(before.tables.engine_v3_ad_account_calibration_daily.some(raw=>raw.includes("9007199254740993.123456789")));
  const aRestore=await restoreLegacyOwnedCopy(restoreA,"restore_a",marker,copies[0],proof);
  const bRestore=await restoreLegacyOwnedCopy(restoreB,"restore_b",marker,copies[1],proof);
  assert.deepEqual(aRestore,bRestore);const historical=readLegacyHistoricalOnly(copies[0],g,proof,JSON.parse(before.tables[EVAL][0]!).id);assert.equal(historical.rowJson,before.tables[EVAL][0]);assert.equal(historical.exactOriginalInputEvidence,"unavailable_original_mapping_absent");assert.equal(historical.providerAuthority,false);assert.equal(aRestore.originalInputEvidence,"unavailable_original_mapping_absent");assert.equal(aRestore.plaintextTransactionRolledBack,true);
  restored+=aRestore.restoredRows+bRestore.restoredRows;totalPlain+=Buffer.byteLength(JSON.stringify(before));totalCipher+=a.bytes.length+b.bytes.length;
  if(n===1000)console.log(JSON.stringify({stressEvaluations:n,rawBundleBytes:Buffer.byteLength(JSON.stringify(before)),twoCipherCopyBytes:a.bytes.length+b.bytes.length,exactRestoreRowsPerCopy:aRestore.restoredRows,elapsedMs:Date.now()-start,capacityCreditBytes:0,providerAuthority:false}));
  if(n!==1000){
  const wrong={...g,businessId:g.businessId===g4.businessId?g1.businessId:g4.businessId};
  assert.throws(()=>openLegacyOwnedCopy(a.bytes,key,wrong,a.sha256,proof));assert.throws(()=>readLegacyHistoricalOnly(copies[0],wrong,proof,JSON.parse(before.tables[EVAL][0]!).id));
  assert.throws(()=>openLegacyOwnedCopy(a.bytes,randomBytes(32),g,a.sha256,proof));
  const corrupt=Buffer.from(b.bytes);corrupt[corrupt.length-1]^=1;assert.throws(()=>openLegacyOwnedCopy(corrupt,key,g,sha256(corrupt),proof));
  // Recoverability after a bad copy cannot rely on the other copy or old receipt.
  await unlink(join(dirs[1],"original.bin"));await link(join(dirs[0],"original.bin"),join(dirs[1],"original.bin"));
  await assert.rejects(inspectOwnedLegacyCopies(dirs,receipt.copies,key,g,receipt.proofSha256),/LEGACY_COPY_INODE_REUSE/);
  await unlink(join(dirs[1],"original.bin"));await persistOwnedLegacyCopy(dirs[1],b);
  assert.equal(legacyProofSha((await inspectOwnedLegacyCopies(dirs,receipt.copies,key,g,receipt.proofSha256))[1]),proof);
  } archive.push({g,dirs,key,a,b,proof,before,receiptSha});
 }
 // The narrow old mapping absence observation is explicit: a newly appeared
 // row (even a fake empty test-only object) must cause refusal, never fill it.
 const sample=archive[0]!,k=sample.before.mappingAbsence[0]!.key;
 await insert(db,INPUT,{contract_version:k[0],input_hash:k[1],input_evidence_json:{}});
 await assert.rejects(freezeLegacyOwnedOriginal(source,marker,sample.g,2,consumer),/LEGACY_INPUT_MAPPING_PRESENT_UNSUPPORTED/);
 await assert.rejects(verifyOwnedLegacyRestart({root,generation:sample.g,receiptSha:sample.receiptSha,key:sample.key,sourceUrl:source,marker,consumerInventorySha256:consumer,expectedEvaluations:2}),/LEGACY_INPUT_MAPPING_PRESENT_UNSUPPORTED/);
 await db.query(`DELETE FROM ${INPUT} WHERE contract_version=$1 AND input_hash=$2`,k);
 assert.equal(legacyProofSha(await freezeLegacyOwnedOriginal(source,marker,sample.g,2,consumer)),sample.proof);
 await assert.rejects(freezeLegacyOwnedOriginal(source,marker,{...sample.g,jobRunId:randomUUID()},2,consumer),/LEGACY_ORIGINAL_MISSING/);
 await assert.rejects(freezeLegacyOwnedOriginal(source,marker,sample.g,1,consumer),/LEGACY_SUCCESS_RECEIPT_REQUIRED/);
 const membership=(await db.query("SELECT user_id FROM memberships WHERE business_id=$1",[g1.businessId])).rows[0].user_id;
 await db.query("UPDATE memberships SET role='collaborator' WHERE user_id=$1 AND business_id=$2",[membership,g1.businessId]);
 await assert.rejects(freezeLegacyOwnedOriginal(source,marker,sample.g,2,consumer),/LEGACY_TRUE_OWNER_REQUIRED/);
 await db.query("UPDATE memberships SET role='admin' WHERE user_id=$1 AND business_id=$2",[membership,g1.businessId]);
 const evalRow=JSON.parse(sample.before.tables[EVAL][0]!);const calibration=JSON.parse(sample.before.tables.engine_v3_ad_account_calibration_daily[0]!);
 const snapId=randomUUID();
 await insert(db,"engine_v3_ad_decision_snapshots_daily",{id:snapId,business_ref_id:evalRow.business_ref_id,business_id:evalRow.business_id,provider_account_ref_id:evalRow.provider_account_ref_id,provider_account_id:evalRow.provider_account_id,decision_entity_type:"ad",decision_entity_id:evalRow.ad_id,ad_id:evalRow.ad_id,creative_id:evalRow.creative_id,as_of_date:evalRow.as_of_date,engine_version:evalRow.engine_version,scope_type:evalRow.scope_type,scope_id:evalRow.scope_id,label:"keep",raw_label:"keep",confidence:40,truth_source:"commercial_truth",effective_target_roas:2,badges:"[]",reason:"Owned pin fixture",job_run_id:evalRow.job_run_id,calibration_row_id:calibration.id,evaluation_id:evalRow.id,input_hash:evalRow.input_hash,decision_hash:evalRow.decision_hash,computed_at:evalRow.evaluated_at});
 await assert.rejects(freezeLegacyOwnedOriginal(source,marker,sample.g,2,consumer),/LEGACY_RETAINED_FK_PIN_VETO|RETAINED_SNAPSHOT_VETO/);
 await db.query("DELETE FROM engine_v3_ad_decision_snapshots_daily WHERE id=$1",[snapId]);
 assert.equal(legacyProofSha(await freezeLegacyOwnedOriginal(source,marker,sample.g,2,consumer)),sample.proof);
 const other=archive[3]!,otherBytes=await readFile(join(other.dirs[0],"original.bin"));
 // Refuse substituted tenant/path; successful *fixture-only* cleanup removes
 // only exact private files. Source is still intact; real erasure registration unproved.
 await assert.rejects(eraseOwnedLegacyCopies(root,g1.businessId,g4.businessId,g1,sample.dirs,sample.receiptSha));
 await assert.rejects(eraseOwnedLegacyCopies(root,g1.businessId,g1.businessId,g1,other.dirs,sample.receiptSha));
 const erased=await eraseOwnedLegacyCopies(root,g1.businessId,g1.businessId,g1,sample.dirs,sample.receiptSha);
 assert.equal(erased.capacityCreditBytes,0);
 assert.deepEqual(await readFile(join(other.dirs[0],"original.bin")),otherBytes);
 assert.equal(legacyProofSha(await freezeLegacyOwnedOriginal(source,marker,sample.g,2,consumer)),sample.proof);
 await assert.rejects(readOwnedLegacyReceipt(root,sample.g,sample.receiptSha));assert.equal((await readOwnedLegacyReceipt(root,other.g,other.receiptSha)).proofSha256,other.proof);
 await assert.rejects(inspectOwnedLegacyCopies(sample.dirs,[sample.a,sample.b],sample.key,sample.g,sample.proof));
 for(const original of archive)assert.equal(legacyProofSha(await freezeLegacyOwnedOriginal(source,marker,original.g,original.before.tables[EVAL].length,consumer)),original.proof);
 console.log(JSON.stringify({status:"PASS",units:units.length,restoredRowsAcrossIndependentCopies:restored,rawBundleBytes:totalPlain,twoCipherCopyBytes:totalCipher,
  proof:"historical_stored_only",actualSourceRowsPreserved:true,originalInputMappingAbsence:true,currentDecisionEligible:false,providerAuthority:false,retirementAuthorized:false,capacityCreditBytes:0,
  independentHostsProved:false,physicalCapacityProved:false}));
 }finally{await db.end();await rm(root.path,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1});
