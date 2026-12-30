/** Experimental owned fixture evidence only; no operational/runtime entrypoint. */
import { realpath, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { archiveCanonical } from "../../lib/business-archive-configuration";
import { canonicalSha,need,SHA } from "../native-storage-batch/common";
import { collectWholeOriginal,type CaptureInput } from "../native-storage-batch/capture";
import { verifyColdPrivateOriginal } from "../native-cold-lifecycle/private-original";
import { validateColdOwnerHold } from "../native-cold-lifecycle/hold";
import { verifyReplicaAck } from "../native-cold-lifecycle/replica";
import { readColdHttpOwnerId } from "../native-cold-lifecycle/owner-membership";
import type { ColdControllerState,ColdUnitState } from "../native-cold-lifecycle/types";
import type { NativeArchiveGeneration } from "../../lib/creative-decision-engine/native-evidence-archive";

/** Proof-local physical identity census. Reject hardlinks, symlinked or
 * duplicate directories/files, and any file identity change during proof.
 * Independent device/host/replica durability remains outside this experiment. */
export async function inspectDistinctOwnedCopyFiles(primary:string,recovery:string){
  const [p,r]=await Promise.all([realpath(primary),realpath(recovery)]);
  const [ps,rs]=await Promise.all([lstat(p,{bigint:true}),lstat(r,{bigint:true})]);
  need(p===primary&&r===recovery&&p!==r&&ps.isDirectory()&&rs.isDirectory()&&
    !(ps.dev===rs.dev&&ps.ino===rs.ino),"DISTINCT_OWNED_COPY_DIRECTORIES");
  const seen=new Set<string>();
  const inspect=async(dir:string)=>{
    const names=(await readdir(dir)).sort();
    need(names.length>=4&&names.length<=19,"FINITE_DISTINCT_COPY_FILES");
    return Promise.all(names.map(async name=>{
      need(/^(?:capture\.json|config\.json\.gz|leaf-[a-f0-9]{64}\.json|[a-f0-9]{64}\.bin)$/.test(name),"EXACT_DISTINCT_COPY_FILE_NAME");
      const path=join(dir,name),st=await lstat(path,{bigint:true});
      need(await realpath(path)===path&&st.isFile()&&st.nlink===BigInt(1)&&st.uid===BigInt(process.getuid?.()??-1)&&
        (st.mode&BigInt(0o022))===BigInt(0)&&st.size>BigInt(0)&&st.size<=BigInt(4*1024**2),"DISTINCT_OWNED_COPY_FILE");
      const identity=st.dev+":"+st.ino;
      need(!seen.has(identity),"DISTINCT_OWNED_COPY_FILE_INODES");seen.add(identity);
      return {name,identity,size:String(st.size),mtimeNs:String(st.mtimeNs),ctimeNs:String(st.ctimeNs)};
    }));
  };
  const primaryFiles=await inspect(p),recoveryFiles=await inspect(r);
  need(archiveCanonical(primaryFiles.map(x=>x.name))===archiveCanonical(recoveryFiles.map(x=>x.name)),"EXACT_DISTINCT_COPY_FILE_SET");
  return {primaryFiles,recoveryFiles} as const;
}

/** Own a new isolated connection and recollect from actual database rows,
 * before and after independently decrypting both copies. Caller cannot pass
 * a frozen archive config as source evidence. Restrict to the owned named
 * loopback fixture and explicit synthetic provenance, not production mode. */
export async function independentlyVerifyColdCopies(primary:string,recovery:string,key:Buffer,
  fixtureUrl:string,sourceInput:CaptureInput,expectedProof:string){
  const url=new URL(fixtureUrl);
  need(url.protocol==="postgresql:"&&url.hostname==="127.0.0.1"&&url.pathname==="/native_v2_fixture"&&
    url.username==="fixture"&&url.password===""&&url.search===""&&url.hash===""&&
    Number(url.port)>20000&&sourceInput.sourceRevision==="a".repeat(40)&&
    sourceInput.consumerInventorySha256==="b".repeat(64)&&sourceInput.expectedEvaluations<=32&&
    sourceInput.expectedContexts<=4&&SHA.test(expectedProof),"EXACT_OWNED_V2_FIXTURE_SOURCE");
  const identities=await inspectDistinctOwnedCopyFiles(primary,recovery);
  const db=new Client({connectionString:url.toString(),application_name:"native-v2-independent-owned-fixture",connectionTimeoutMillis:4000});
  await db.connect();
  try{
    const role=(await db.query("SELECT current_database() db,current_user usr,host(inet_server_addr()) addr")).rows[0];
    need(role?.db==="native_v2_fixture"&&role.usr==="fixture"&&role.addr==="127.0.0.1","EXACT_OWNED_V2_FIXTURE_ROLE");
    // Tiny synthetic tables require the existing indexed capture path.
    await db.query("SET enable_seqscan=off");
    const verifiesOwnerRefusal=async()=>{
      const visible=await db.query("SELECT 1 FROM businesses b WHERE b.id=$1::uuid AND NOT EXISTS(SELECT 1 FROM business_deletion_jobs d WHERE d.business_ref_id=b.id AND d.hidden_at IS NOT NULL)",[sourceInput.generation.businessId]);
      return visible.rows.length===1&&await readColdHttpOwnerId(db,sourceInput.generation.businessId)===null;
    };
    need(await verifiesOwnerRefusal(),"V2_FIXTURE_EXACT_OWNER_REFUSAL");
    const frozen=await collectWholeOriginal(db,sourceInput);
    need(frozen.proofSha256===expectedProof&&canonicalSha(frozen.config)===expectedProof,"FROZEN_SOURCE_PROOF_MISMATCH");
    // The existing verifier decrypts the first directory only. Reverse the
    // exact distinct copies to independently decrypt and reassemble both.
    const first=await verifyColdPrivateOriginal([primary,recovery],key,expectedProof);
    need(archiveCanonical(first.config)===archiveCanonical(frozen.config),"PRIMARY_FROZEN_SOURCE_MISMATCH");
    const second=await verifyColdPrivateOriginal([recovery,primary],key,expectedProof);
    need(archiveCanonical(second.config)===archiveCanonical(frozen.config)&&
      archiveCanonical(second.descriptor)===archiveCanonical(first.descriptor)&&
      archiveCanonical(second.whole.bundle)===archiveCanonical(first.whole.bundle),
      "RECOVERY_FROZEN_SOURCE_MISMATCH");
    const after=await collectWholeOriginal(db,sourceInput);
    need(after.proofSha256===expectedProof&&archiveCanonical(after.config)===archiveCanonical(frozen.config)&&
      await verifiesOwnerRefusal(),"RECOLLECTED_SOURCE_DRIFT");
    need(archiveCanonical(await inspectDistinctOwnedCopyFiles(primary,recovery))===archiveCanonical(identities),
      "DISTINCT_COPY_IDENTITY_DRIFT");
    return {primaryCopyProofSha256:canonicalSha(first.config),recoveryCopyProofSha256:canonicalSha(second.config),
      sourceRecollectedProofSha256:after.proofSha256,fixtureOnly:true,retirementAuthorized:false,capacityCreditBytes:0} as const;
  }finally{await db.end();}
}

type RestartInput={
  generation:NativeArchiveGeneration; intent:{purpose:string;businessId:string;jobRunId:string;sourceBuildId:string;sourceInventorySha256:string};
  originalController:ColdControllerState; currentController:ColdControllerState;
  originalUnitBytes:Buffer; currentUnit:ColdUnitState; predecessorBytes:Buffer|null;
  preparedFileAbsent:boolean; preparedPendingAbsent:boolean; sessionAbsent:boolean; retirementAbsent:boolean;
  ownerMembershipCount:number;workspaceVisible:boolean;
  outbox:"exact_completed"|"absent"|"unknown";
};
/** An interrupted disposition is status-only, never a retry command. Caller
 * must be the owned experiment; observations are not operational authority. */
export function classifyV2HoldRestart(input:RestartInput){
  need(input.preparedFileAbsent&&input.preparedPendingAbsent&&input.sessionAbsent&&input.retirementAbsent&&
    input.outbox!=="unknown"&&input.ownerMembershipCount===0&&input.workspaceVisible===true,"AMBIGUOUS_V2_RESTART_REFUSED");
  const before=JSON.parse(input.originalUnitBytes.toString("utf8")) as ColdUnitState;
  const active=input.originalController.active,failure=input.originalController.lastFailure;
  need(input.originalController.contract==="native-cold-controller.v1"&&before.contract==="native-cold-unit-state.v1"&&
    before.phase==="owner_attention"&&!before.hold&&!before.session&&!before.retirement&&!before.readback&&
    before.failure?.phase==="published"&&before.failure.code==="ACTUAL_OWNER_MEMBERSHIP_REQUIRED"&&
    Number.isFinite(Date.parse(before.deadlineAt))&&Date.parse(before.deadlineAt)<Date.now()&&
    Number.isFinite(Date.parse(before.failure.observedAt))&&Date.parse(before.failure.observedAt)<=Date.now()&&
    before.capture&&SHA.test(before.capture.proofSha256)&&before.publication&&SHA.test(before.publication.rootSha256)&&
    before.restore?.restored===true&&before.restore.frozenProofParity===true&&before.restore.completeOriginalCopiesMatch===true&&
    before.restore.plaintextRestoreDropped===true&&before.restore.privateSocketOnly===true&&SHA.test(before.restore.restoredProofSha256)&&
    before.replicaRequest?.kind==="copy"&&before.replicaAck&&
    before.replicaRequest.businessId===before.businessId&&before.replicaRequest.jobRunId===before.jobRunId&&before.replicaRequest.purpose===before.purpose&&
    archiveCanonical(before.generation)===archiveCanonical(input.generation)&&
    active?.businessId===before.businessId&&active.jobRunId===before.jobRunId&&active.purpose===before.purpose&&
    failure?.businessId===before.businessId&&failure.jobRunId===before.jobRunId&&failure.purpose===before.purpose&&
    failure.code==="ACTUAL_OWNER_MEMBERSHIP_REQUIRED"&&failure.retryable===false&&
    input.intent.businessId===before.businessId&&input.intent.jobRunId===before.jobRunId&&input.intent.purpose===before.purpose&&
    input.intent.sourceBuildId===before.sourceBuildId&&input.intent.sourceInventorySha256===before.sourceInventorySha256,
    "EXACT_V2_RESTART_PREDECESSOR");
  need(Date.parse(before.replicaAck.observedAt)<=Date.parse(before.failure.observedAt),"EXACT_V2_RESTART_HISTORICAL_ACK");
  verifyReplicaAck(before.replicaAck,before.replicaRequest,Date.parse(before.replicaAck.observedAt),false);
  const original=archiveCanonical(input.originalController),cleared=archiveCanonical({...input.originalController,active:null});
  const current=archiveCanonical(input.currentController);
  if(input.predecessorBytes)need(input.predecessorBytes.equals(input.originalUnitBytes),"V2_RESTART_PREDECESSOR_DRIFT");
  if(!input.currentUnit.hold){
    need(current===original&&archiveCanonical(input.currentUnit)===archiveCanonical(before)&&input.outbox==="exact_completed",
      "V2_RESTART_UNHELD_STATE_DRIFT");
    return input.predecessorBytes?"predecessor_only_status":"original_status";
  }
  need(input.predecessorBytes,"V2_RESTART_PREDECESSOR_REQUIRED");
  validateColdOwnerHold(input.generation,input.currentUnit,input.intent,{unitBytes:input.predecessorBytes,preparedFileAbsent:true});
  if(current===original)return input.outbox==="exact_completed"?"held_active_outbox_status":"held_active_outbox_absent_status";
  need(current===cleared&&input.outbox==="absent","V2_RESTART_CONTROLLER_OR_OUTBOX_DRIFT");
  return "held_complete_status";
}
