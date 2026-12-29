import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { NativeArchiveGeneration } from "../../lib/creative-decision-engine/native-evidence-archive";
import { archiveCanonical,archiveDigest,readSafeArchiveFile } from "../../lib/business-archive-configuration";
import { need,SHA } from "../native-storage-batch/common";
import { COLD_COPY_ROOT,coldJson,coldPath } from "./files";
import { verifyReplicaAck } from "./replica";
import type { ColdControllerState,ColdUnitState } from "./types";

type CopyIntent={purpose:string;businessId:string;jobRunId:string;sourceBuildId:string;sourceInventorySha256:string};
export const OWNER_MEMBERSHIP_HOLD_BEFORE_FILE="owner-hold-before.json";

/** A durable OWNER hold is a refusal, never retirement or restore authority.
 * The closed owner procedure preserves the source, both private copies and
 * published leaf; it does not reset/re-date an expired capture or replay C3. */
export function validateColdOwnerHold(g:NativeArchiveGeneration,s:ColdUnitState,intent:CopyIntent,
  previous?:{unitBytes:Buffer;preparedFileAbsent:boolean}){
  const h=s.hold;
  need(h&&h.sourceFullBytesMatch===true&&h.privateCopiesMatch===true&&
    h.retirementDispatched===false&&SHA.test(h.previousUnitSha256)&&h.originalProofSha256===s.capture?.proofSha256&&
    SHA.test(h.originalProofSha256)&&Number.isFinite(Date.parse(h.observedAt))&&Date.parse(h.observedAt)<=Date.now()&&
    s.phase==="owner_attention"&&s.failure?.phase==="published"&&
    !s.retirement&&!s.session&&!!s.publication&&archiveCanonical(s.generation)===archiveCanonical(g)&&
    s.businessId===g.businessId&&s.jobRunId===g.jobRunId&&intent.businessId===g.businessId&&intent.jobRunId===g.jobRunId&&
    intent.purpose===s.purpose&&intent.sourceBuildId===s.sourceBuildId&&intent.sourceInventorySha256===s.sourceInventorySha256,
    "EXACT_SOURCE_INTACT_OWNER_HOLD_REQUIRED");
  if(h.contract==="native-cold-source-intact-hold.v1"){
    need(s.failure.code==="ACTUAL_HTTP_NO_STORE_REQUIRED","EXACT_SOURCE_INTACT_OWNER_HOLD_REQUIRED");
  }else{
    // V2 is intentionally restricted to one additional, observed pre-C3
    // refusal. An expired unit cannot be adopted or relabeled as successful.
    need(h.contract==="native-cold-source-intact-hold.v2"&&h.failureCode==="ACTUAL_OWNER_MEMBERSHIP_REQUIRED"&&
      s.failure.code===h.failureCode&&s.failure.observedAt===h.failureObservedAt&&
      Number.isFinite(Date.parse(h.failureObservedAt))&&Date.parse(h.failureObservedAt)<=Date.parse(h.observedAt)&&
      Number.isFinite(Date.parse(s.deadlineAt))&&Date.parse(s.deadlineAt)<Date.parse(h.observedAt)&&
      h.publicationRootSha256===s.publication.rootSha256&&SHA.test(h.publicationRootSha256)&&
      h.ownerMembershipMissing===true&&h.preparedFileAbsent===true&&h.temporarySessionAbsent===true&&
      h.sourceRecollectedProofSha256===h.originalProofSha256&&h.primaryCopyProofSha256===h.originalProofSha256&&
      h.recoveryCopyProofSha256===h.originalProofSha256&&
      s.restore?.restored===true&&s.restore.frozenProofParity===true&&s.restore.completeOriginalCopiesMatch===true&&
      s.restore.plaintextRestoreDropped===true&&s.restore.privateSocketOnly===true&&SHA.test(s.restore.restoredProofSha256)&&
      s.replicaRequest?.kind==="copy"&&s.replicaRequest.businessId===s.businessId&&s.replicaRequest.jobRunId===s.jobRunId&&
      s.replicaRequest.purpose===s.purpose&&!!s.replicaAck&&previous?.preparedFileAbsent===true&&
      archiveDigest(previous.unitBytes)===h.previousUnitSha256,"EXACT_OWNER_MEMBERSHIP_HOLD_PROOF_REQUIRED");
    // Verify the recorded historical ACK at its original observation clock.
    // This does not claim it is fresh or authorize any new copy/retirement.
    need(Date.parse(s.replicaAck.observedAt)<=Date.parse(h.failureObservedAt),"EXACT_OWNER_MEMBERSHIP_HISTORICAL_ACK");
    verifyReplicaAck(s.replicaAck,s.replicaRequest,Date.parse(s.replicaAck.observedAt),false);
    const before=JSON.parse(previous.unitBytes.toString("utf8")) as ColdUnitState;
    const {hold:_,...unchanged}=s;
    need(!before.hold&&archiveCanonical(before)===archiveCanonical(unchanged),
      "EXACT_OWNER_MEMBERSHIP_HOLD_PRESTATE_DRIFT");
  }
  return "SOURCE_INTACT_OWNER_HOLD" as const;
}

/** Source-only planning boundary for an explicitly reviewed OWNER disposition.
 * The caller MUST hold the existing publisher exclusion with writer disabled,
 * independently re-collect the exact full original and verify both private
 * packages, check the actual prepared-file absence and re-read the exact
 * current state before writing ANY receipt. This function does not open files,
 * mutate the controller, remove outboxes, create sessions or retire rows. */
export function prepareOwnerMembershipHold(input:{
  global:ColdControllerState;unitBytes:Buffer;intent:CopyIntent;observedAt:string;
  sourceRecollectedProofSha256:string;primaryCopyProofSha256:string;recoveryCopyProofSha256:string;
  preparedFileAbsent:boolean;temporarySessionAbsent:boolean;retirementDispatched:boolean;
  ownerMembershipCount:number;publicationRootSha256:string;
}){
  const original=JSON.parse(input.unitBytes.toString("utf8")) as ColdUnitState;
  const active=input.global.active;
  const failure=input.global.lastFailure;
  need(input.global.contract==="native-cold-controller.v1"&&active?.businessId===original.businessId&&
    active.jobRunId===original.jobRunId&&active.purpose===original.purpose&&
    failure?.businessId===original.businessId&&failure.jobRunId===original.jobRunId&&failure.purpose===original.purpose&&
    failure.code==="ACTUAL_OWNER_MEMBERSHIP_REQUIRED"&&failure.retryable===false&&
    original.contract==="native-cold-unit-state.v1"&&!original.hold&&original.failure?.code===failure.code&&
    input.ownerMembershipCount===0&&input.retirementDispatched===false&&input.preparedFileAbsent&&
    input.temporarySessionAbsent,"EXACT_ACTIVE_OWNER_MEMBERSHIP_DISPOSITION_REQUIRED");
  const unit:ColdUnitState={...original,hold:{contract:"native-cold-source-intact-hold.v2",observedAt:input.observedAt,
    failureCode:"ACTUAL_OWNER_MEMBERSHIP_REQUIRED",failureObservedAt:original.failure!.observedAt,
    originalProofSha256:original.capture?.proofSha256??"",previousUnitSha256:archiveDigest(input.unitBytes),
    sourceFullBytesMatch:true,privateCopiesMatch:true,retirementDispatched:false,
    publicationRootSha256:input.publicationRootSha256,sourceRecollectedProofSha256:input.sourceRecollectedProofSha256,
    primaryCopyProofSha256:input.primaryCopyProofSha256,recoveryCopyProofSha256:input.recoveryCopyProofSha256,
    preparedFileAbsent:true,temporarySessionAbsent:true,ownerMembershipMissing:true}};
  validateColdOwnerHold(original.generation,unit,input.intent,{unitBytes:input.unitBytes,preparedFileAbsent:true});
  return {unit,controller:{...input.global,active:null},previousUnitSha256:unit.hold!.previousUnitSha256,
    previousControllerSha256:archiveDigest(archiveCanonical(input.global)),
    archiveSuccess:false,capacityCreditBytes:0,retirementAuthorized:false} as const;
}

async function pathAbsent(path:string){
  try{await lstat(path);return false;}
  catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return true;throw e;}
}
export async function readColdOwnerHold(g:NativeArchiveGeneration){
  let intent:CopyIntent;
  try{intent=await coldJson(join(COLD_COPY_ROOT,g.businessId,g.jobRunId,"intent.json"));}
  catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return null;throw e;}
  need(/^[a-f0-9]{12}$/.test(intent.purpose),"EXACT_OWNED_HOLD_PURPOSE");
  const dir=coldPath("jobs",g.businessId,intent.purpose);
  const s=await coldJson<ColdUnitState>(join(dir,"state.json"));
  if(!s.hold)return null;
  if(s.hold.contract==="native-cold-source-intact-hold.v2"){
    const unitBytes=await readSafeArchiveFile(join(dir,OWNER_MEMBERSHIP_HOLD_BEFORE_FILE),4*1024**2,s.hold.previousUnitSha256);
    return validateColdOwnerHold(g,s,intent,{unitBytes,preparedFileAbsent:await pathAbsent(join(dir,"prepared.json"))});
  }
  return validateColdOwnerHold(g,s,intent);
}
