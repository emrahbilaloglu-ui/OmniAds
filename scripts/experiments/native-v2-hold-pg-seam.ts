/** Synthetic owned PostgreSQL fixture only, never source/runtime operation. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp,mkdir,rm,writeFile,readFile,readdir,chmod,link,unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "pg";
import { seedTenant,seedCalibration,seedGeneration,addObservedProductionReferenceIndex } from "../native-storage-batch/owned-fixture";
import { collectWholeOriginal,sealWholeOriginal } from "../native-storage-batch/capture";
import { NATIVE_ARCHIVE_ROOT_ENCODING } from "../../lib/creative-decision-engine/native-archive-root-codec";
import { NATIVE_HISTORICAL_TENANT_OBJECT_LAYOUT } from "../../lib/creative-decision-engine/native-historical-archive";
import { NATIVE_AD_ENGINE_VERSION } from "../../lib/creative-decision-engine/types";
import { persistColdPrivateOriginal } from "../native-cold-lifecycle/private-original";
import { prepareOwnerMembershipHold,validateColdOwnerHold } from "../native-cold-lifecycle/hold";
import { readColdHttpOwnerId } from "../native-cold-lifecycle/owner-membership";
import { archiveCanonical,archiveDigest } from "../../lib/business-archive-configuration";
import { independentlyVerifyColdCopies,classifyV2HoldRestart } from "./native-v2-independent-proof";
import type { ColdUnitState,ColdControllerState } from "../native-cold-lifecycle/types";

const url=new URL(process.env.NATIVE_V2_FIXTURE_URL??"invalid:");
assert.equal(url.protocol,"postgresql:");assert.equal(url.hostname,"127.0.0.1");assert.equal(url.pathname,"/native_v2_fixture");
assert.equal(url.username,"fixture");assert.ok(Number(url.port)>20000);assert.equal(url.search,"");
const db=new Client({connectionString:url.toString(),application_name:"native-v2-owned-fixture"});
const day=(n:number)=>new Date(Date.now()-n*86400000).toISOString().slice(0,10);
const clock=(d:string,h:number)=>`${d}T${String(h).padStart(2,"0")}:00:00.000001Z`;
async function main(){
 const dir=await mkdtemp(join(tmpdir(),"native-v2-proof-"));const key=randomBytes(32);
 try{
  await db.connect();await db.query("SET enable_seqscan=off");
  await addObservedProductionReferenceIndex(db);
  const t=await seedTenant(db,1);
  // Genuine existing collaborator, not a missing owner relationship.
  await db.query("INSERT INTO memberships(user_id,business_id,role,status) SELECT owner_id,id,'collaborator','active' FROM businesses WHERE id=$1",[t.business]);
  assert.equal(await readColdHttpOwnerId(db,t.business),null);
  const d=day(7),later=day(5),a=await seedCalibration(db,t,d,clock(d,1)),b=await seedCalibration(db,t,later,clock(later,1));
  const g=await seedGeneration(db,t,{date:d,clock:clock(d,1),finishedAt:clock(d,2),producer:a,perAccount:[23],tag:"hold"});
  await seedGeneration(db,t,{date:later,clock:clock(later,1),finishedAt:clock(later,2),producer:b,perAccount:[3],tag:"later"});
  const generation={businessId:t.business,jobRunId:g.jobRunId,asOfDate:d,engineVersion:NATIVE_AD_ENGINE_VERSION};
  const input={generation,expectedEvaluations:g.evaluations,expectedContexts:1,sourceRevision:"a".repeat(40),consumerInventorySha256:"b".repeat(64),archiveMetadataEncoding:NATIVE_ARCHIVE_ROOT_ENCODING} as const;
  const frozen=await collectWholeOriginal(db,input);
  const sealed=sealWholeOriginal(frozen,"owned-v2-fixture",key,{metadataEncoding:NATIVE_ARCHIVE_ROOT_ENCODING,objectLayout:NATIVE_HISTORICAL_TENANT_OBJECT_LAYOUT});
  const primary=join(dir,"primary"),recovery=join(dir,"recovery");
  await mkdir(primary,{mode:0o700});await mkdir(recovery,{mode:0o700});
  await persistColdPrivateOriginal(primary,sealed,frozen.config);await persistColdPrivateOriginal(recovery,sealed,frozen.config);
  const recollected=await collectWholeOriginal(db,input);
  assert.equal(recollected.proofSha256,frozen.proofSha256);
  const proof=await independentlyVerifyColdCopies(primary,recovery,key,url.toString(),input,frozen.proofSha256);
  assert.equal(proof.primaryCopyProofSha256,proof.recoveryCopyProofSha256);
  await assert.rejects(independentlyVerifyColdCopies(primary,primary,key,url.toString(),input,frozen.proofSha256));
  await assert.rejects(independentlyVerifyColdCopies(primary,recovery,randomBytes(32),url.toString(),input,frozen.proofSha256));
  const expired=new Date(Date.now()-60_000).toISOString(),failureAt=new Date(Date.now()-120_000).toISOString(),ackAt=new Date(Date.now()-180_000).toISOString();
  const intent={...generation,purpose:"a".repeat(12),sourceBuildId:input.sourceRevision,sourceInventorySha256:input.consumerInventorySha256};
  const files=await Promise.all((await readdir(primary)).sort().map(async name=>{const bytes=await readFile(join(primary,name));return {name,sha256:archiveDigest(bytes),bytes:bytes.length};}));
  const request={contract:"native-cold-replica-request.v1",kind:"copy",businessId:t.business,jobRunId:g.jobRunId,purpose:intent.purpose,expiresAt:expired,files} as const;
  // Historical ACK shape is synthetic, not a real replica claim. Actual
  // independently decrypted source/copy proof above uses migrated rows.
  const previous={...intent,generation,contract:"native-cold-unit-state.v1",phase:"owner_attention",deadlineAt:expired,
    failure:{phase:"published",code:"ACTUAL_OWNER_MEMBERSHIP_REQUIRED",observedAt:failureAt,sqlState:null},
    capture:{proofSha256:frozen.proofSha256},publication:{rootSha256:"c".repeat(64)},
    restore:{restored:true,frozenProofParity:true,completeOriginalCopiesMatch:true,plaintextRestoreDropped:true,privateSocketOnly:true,restoredProofSha256:"9".repeat(64)},
    replicaRequest:request,replicaAck:{contract:"native-cold-replica-ack.v1",kind:"copy",businessId:t.business,jobRunId:g.jobRunId,purpose:intent.purpose,
      manifestSha256:archiveDigest(archiveCanonical(request)),files,observedAt:ackAt,verified:true,sourceDeleted:false,
      replicaVolume:{observedAt:ackAt,availableBytes:17*1024**3,minimumFreeBytes:16*1024**3,device:"1",host:"87.99.149.56",scope:"db-root"}}} as unknown as ColdUnitState;
  const global={contract:"native-cold-controller.v1",cursor:{asOfDate:d,jobRunId:g.jobRunId},active:{businessId:t.business,jobRunId:g.jobRunId,purpose:intent.purpose},nextEligibleAt:null,archivedOriginals:10,vetoes:[],lastSuccess:{evaluations:99},lastFailure:{...intent,code:previous.failure!.code,retryable:false},reads:[],observations:[]} as ColdControllerState;
  const before=Buffer.from(archiveCanonical(previous));
  const restart={generation,intent,originalController:global,currentController:global,originalUnitBytes:before,currentUnit:previous,predecessorBytes:null as Buffer|null,preparedFileAbsent:true,preparedPendingAbsent:true,sessionAbsent:true,retirementAbsent:true,ownerMembershipCount:0,workspaceVisible:true,outbox:"exact_completed" as "exact_completed"|"absent"|"unknown"};
  assert.equal(classifyV2HoldRestart(restart),"original_status");
  for(const change of [{phase:"captured"},{failure:{...previous.failure!,code:"ACTUAL_HTTP_NO_STORE_REQUIRED"}},{deadlineAt:new Date(Date.now()+60000).toISOString()}]){
    const altered={...previous,...change} as ColdUnitState;
    assert.throws(()=>classifyV2HoldRestart({...restart,originalUnitBytes:Buffer.from(archiveCanonical(altered)),currentUnit:altered}));
  }
  assert.throws(()=>classifyV2HoldRestart({...restart,ownerMembershipCount:1}));
  assert.throws(()=>classifyV2HoldRestart({...restart,workspaceVisible:false}));
  const planned=prepareOwnerMembershipHold({global,unitBytes:before,intent,observedAt:new Date().toISOString(),...proof,
    preparedFileAbsent:true,temporarySessionAbsent:true,retirementDispatched:false,ownerMembershipCount:0,publicationRootSha256:previous.publication!.rootSha256});
  assert.equal(planned.capacityCreditBytes,0);assert.equal(planned.archiveSuccess,false);assert.equal(planned.retirementAuthorized,false);
  assert.deepEqual(planned.controller,{...global,active:null});
  // Synthetic interruption boundaries: predecessor-only stays owner_attention,
  // durable hold with active pointer remains blocked, clear pointer last.
  await writeFile(join(dir,"before.json"),before,{mode:0o600});assert.equal(global.active!.jobRunId,g.jobRunId);
  restart.predecessorBytes=await readFile(join(dir,"before.json"));assert.equal(classifyV2HoldRestart(restart),"predecessor_only_status");
  await writeFile(join(dir,"held.json"),archiveCanonical(planned.unit),{mode:0o600});
  const reread=JSON.parse((await readFile(join(dir,"held.json"))).toString()) as ColdUnitState;
  assert.equal(validateColdOwnerHold(generation,reread,intent,{unitBytes:await readFile(join(dir,"before.json")),preparedFileAbsent:true}),"SOURCE_INTACT_OWNER_HOLD");
  restart.currentUnit=reread;assert.equal(classifyV2HoldRestart(restart),"held_active_outbox_status");
  restart.outbox="absent";assert.equal(classifyV2HoldRestart(restart),"held_active_outbox_absent_status");
  assert.equal(global.active!.jobRunId,g.jobRunId);assert.equal(planned.controller.active,null);
  // Persist synthetic controller last, then restart reads only the exact hold.
  await writeFile(join(dir,"controller.json"),archiveCanonical(planned.controller),{mode:0o600});
  assert.deepEqual(JSON.parse((await readFile(join(dir,"controller.json"))).toString()),{...global,active:null});
  restart.currentController=JSON.parse((await readFile(join(dir,"controller.json"))).toString());assert.equal(classifyV2HoldRestart(restart),"held_complete_status");
  assert.throws(()=>classifyV2HoldRestart({...restart,preparedPendingAbsent:false}));
  assert.throws(()=>classifyV2HoldRestart({...restart,outbox:"exact_completed"}));
  assert.throws(()=>classifyV2HoldRestart({...restart,currentController:{...restart.currentController,archivedOriginals:11}}));
  assert.throws(()=>validateColdOwnerHold(generation,reread,intent,{unitBytes:Buffer.concat([before,Buffer.from(" ")]),preparedFileAbsent:true}));
  assert.throws(()=>validateColdOwnerHold(generation,reread,intent,{unitBytes:before,preparedFileAbsent:false}));
  assert.equal((await collectWholeOriginal(db,input)).proofSha256,frozen.proofSha256);
  // Corrupt only owned fixture ciphertext, verify independent copy refusal.
  const part=files.find(f=>f.name.endsWith(".bin"))!;const good=await readFile(join(recovery,part.name));
  // Two separate directories containing a hard-linked part are not independent copies.
  await unlink(join(recovery,part.name));await link(join(primary,part.name),join(recovery,part.name));
  await assert.rejects(independentlyVerifyColdCopies(primary,recovery,key,url.toString(),input,frozen.proofSha256),/DISTINCT_OWNED_COPY_FILE/);
  await unlink(join(recovery,part.name));await writeFile(join(recovery,part.name),good,{mode:0o400});
  const corrupted=Buffer.from(good);corrupted[0]^=1;await chmod(join(recovery,part.name),0o600);await writeFile(join(recovery,part.name),corrupted);await chmod(join(recovery,part.name),0o400);
  await assert.rejects(independentlyVerifyColdCopies(primary,recovery,key,url.toString(),input,frozen.proofSha256));
  await chmod(join(recovery,part.name),0o600);await writeFile(join(recovery,part.name),good);await chmod(join(recovery,part.name),0o400);
  assert.equal((await independentlyVerifyColdCopies(primary,recovery,key,url.toString(),input,frozen.proofSha256)).recoveryCopyProofSha256,frozen.proofSha256);
  await assert.rejects(independentlyVerifyColdCopies(primary,recovery,key,url.toString(),input,"0".repeat(64)),/FROZEN_SOURCE_PROOF_MISMATCH/);
  // Change only the isolated producer receipt after the original frozen proof.
  // The proof helper must independently query the changed source, not accept
  // matching archive config from a caller or report historical parity.
  const priorError=(await db.query("SELECT error_message FROM engine_v3_job_runs WHERE id=$1",[g.jobRunId])).rows[0].error_message;
  await db.query("UPDATE engine_v3_job_runs SET error_message='owned fixture drift' WHERE id=$1",[g.jobRunId]);
  await assert.rejects(independentlyVerifyColdCopies(primary,recovery,key,url.toString(),input,frozen.proofSha256),/FROZEN_SOURCE_PROOF_MISMATCH/);
  await db.query("UPDATE engine_v3_job_runs SET error_message=$2 WHERE id=$1",[g.jobRunId,priorError]);
  assert.equal((await independentlyVerifyColdCopies(primary,recovery,key,url.toString(),input,frozen.proofSha256)).sourceRecollectedProofSha256,frozen.proofSha256);
  assert.equal(await readColdHttpOwnerId(db,t.business),null);
  console.log("PASS migrated actual producer, two independent decrypt/reassemblies, frozen source repeat equality, V2 hold restart receipts, zero retirement/credit");
 }finally{key.fill(0);await db.end();await rm(dir,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
