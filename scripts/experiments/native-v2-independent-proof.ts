/** Experimental hold evidence only; no operator/runtime entrypoint and no writes. */
import { realpath, lstat } from "node:fs/promises";
import { archiveCanonical } from "../../lib/business-archive-configuration";
import { canonicalSha,need } from "../native-storage-batch/common";
import { verifyColdPrivateOriginal } from "../native-cold-lifecycle/private-original";
import type { UnitConfig } from "../native-storage-batch/capture";

export async function independentlyVerifyColdCopies(primary:string,recovery:string,key:Buffer,frozen:UnitConfig,expectedProof:string){
  const [p,r]=await Promise.all([realpath(primary),realpath(recovery)]);
  const [ps,rs]=await Promise.all([lstat(p),lstat(r)]);
  need(p===primary&&r===recovery&&p!==r&&ps.isDirectory()&&rs.isDirectory()&&
    !(ps.dev===rs.dev&&ps.ino===rs.ino),"DISTINCT_OWNED_COPY_DIRECTORIES");
  need(canonicalSha(frozen)===expectedProof,"FROZEN_SOURCE_PROOF_MISMATCH");
  // The existing verifier decrypts the FIRST directory only while checking
  // both file sets and hashes. Reverse the exact independently read copies
  // to exercise actual decrypt+reassembly of each, not merely two hash checks.
  const first=await verifyColdPrivateOriginal([p,r],key,expectedProof);
  need(archiveCanonical(first.config)===archiveCanonical(frozen),"PRIMARY_FROZEN_SOURCE_MISMATCH");
  const second=await verifyColdPrivateOriginal([r,p],key,expectedProof);
  need(archiveCanonical(second.config)===archiveCanonical(frozen)&&
    archiveCanonical(second.descriptor)===archiveCanonical(first.descriptor)&&
    archiveCanonical(second.whole.bundle)===archiveCanonical(first.whole.bundle),
    "RECOVERY_FROZEN_SOURCE_MISMATCH");
  return {primaryCopyProofSha256:canonicalSha(first.config),recoveryCopyProofSha256:canonicalSha(second.config),
    sourceRecollectedProofSha256:canonicalSha(frozen),retirementAuthorized:false,capacityCreditBytes:0} as const;
}

import { validateColdOwnerHold } from "../native-cold-lifecycle/hold";
import type { ColdControllerState,ColdUnitState } from "../native-cold-lifecycle/types";
import type { NativeArchiveGeneration } from "../../lib/creative-decision-engine/native-evidence-archive";

/** An interrupted disposition is status-only, never a retry command. Caller
 * holds exact existing exclusion and verifies current disk evidence. */
export function classifyV2HoldRestart(input:{
  generation:NativeArchiveGeneration; intent:{purpose:string;businessId:string;jobRunId:string;sourceBuildId:string;sourceInventorySha256:string};
  originalController:ColdControllerState; currentController:ColdControllerState;
  originalUnitBytes:Buffer; currentUnit:ColdUnitState; predecessorBytes:Buffer|null;
  preparedFileAbsent:boolean; preparedPendingAbsent:boolean; sessionAbsent:boolean; retirementAbsent:boolean;
  outbox:"exact_completed"|"absent"|"unknown";
}){
  need(input.preparedFileAbsent&&input.preparedPendingAbsent&&input.sessionAbsent&&input.retirementAbsent&&
    input.outbox!=="unknown","AMBIGUOUS_V2_RESTART_REFUSED");
  const before=JSON.parse(input.originalUnitBytes.toString("utf8")) as ColdUnitState;
  const active=input.originalController.active;
  need(active?.businessId===before.businessId&&active.jobRunId===before.jobRunId&&active.purpose===before.purpose,
    "EXACT_V2_RESTART_PREDECESSOR");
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
