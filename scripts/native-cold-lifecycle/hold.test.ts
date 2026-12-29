import { expect,it } from "vitest";
import { prepareOwnerMembershipHold,validateColdOwnerHold } from "./hold";
import { archiveCanonical,archiveDigest } from "../../lib/business-archive-configuration";
import type { ColdControllerState,ColdUnitState } from "./types";
const generation={businessId:"00000000-0000-4000-8000-000000000001",jobRunId:"00000000-0000-4000-8000-000000000002",asOfDate:"2026-09-27",engineVersion:"engine"};
const intent={businessId:generation.businessId,jobRunId:generation.jobRunId,purpose:"a".repeat(12),sourceBuildId:"a".repeat(40),sourceInventorySha256:"f".repeat(64)};
function unit(){return {contract:"native-cold-unit-state.v1",businessId:generation.businessId,jobRunId:generation.jobRunId,purpose:intent.purpose,generation,sourceBuildId:intent.sourceBuildId,sourceInventorySha256:intent.sourceInventorySha256,
  phase:"owner_attention",failure:{phase:"published",code:"ACTUAL_HTTP_NO_STORE_REQUIRED"},publication:{rootSha256:"c".repeat(64)},capture:{proofSha256:"b".repeat(64)},
  hold:{contract:"native-cold-source-intact-hold.v1",observedAt:new Date().toISOString(),originalProofSha256:"b".repeat(64),previousUnitSha256:"d".repeat(64),sourceFullBytesMatch:true,privateCopiesMatch:true,retirementDispatched:false}} as ColdUnitState;}
it("keeps the exact proved pre-C3 original on hold across an execution build change",()=>{
  const s=unit();
  expect(validateColdOwnerHold(generation,s,intent)).toBe("SOURCE_INTACT_OWNER_HOLD");
  expect(s.phase).toBe("owner_attention");expect(s.retirement).toBeUndefined();
});
it.each(["dispatched","wrong_job","wrong_purpose","wrong_proof","unproved_source","no_copy","wrong_failure","future"])("refuses an invalid owner hold: %s",kind=>{
  const s=unit();
  if(kind==="dispatched")s.retirement={committed:true} as never;
  if(kind==="wrong_job")s.generation={...generation,jobRunId:"00000000-0000-4000-8000-000000000003"};
  if(kind==="wrong_purpose")s.purpose="f".repeat(12);
  if(kind==="wrong_proof")s.hold!.originalProofSha256="e".repeat(64);
  if(kind==="unproved_source")s.hold!.sourceFullBytesMatch=false as never;
  if(kind==="no_copy")s.hold!.privateCopiesMatch=false as never;
  if(kind==="wrong_failure")s.failure!.phase="retiring";
  if(kind==="future")s.hold!.observedAt=new Date(Date.now()+60_000).toISOString();
  expect(()=>validateColdOwnerHold(generation,s,intent)).toThrow("EXACT_SOURCE_INTACT_OWNER_HOLD_REQUIRED");
});

function membershipDisposition(){
  const previous=unit();
  delete previous.hold;
  previous.deadlineAt=new Date(Date.now()-60_000).toISOString();
  previous.failure={phase:"published",code:"ACTUAL_OWNER_MEMBERSHIP_REQUIRED",sqlState:null,observedAt:new Date(Date.now()-120_000).toISOString()};
  previous.restore={restored:true,frozenProofParity:true,completeOriginalCopiesMatch:true,plaintextRestoreDropped:true,
    privateSocketOnly:true,restoredProofSha256:"9".repeat(64)} as never;
  const observedAt=new Date(Date.now()-180_000).toISOString();
  previous.replicaRequest={contract:"native-cold-replica-request.v1",kind:"copy",businessId:generation.businessId,
    jobRunId:generation.jobRunId,purpose:intent.purpose,expiresAt:previous.deadlineAt,
    files:["capture.json","config.json.gz",`leaf-${"d".repeat(64)}.json`,`${"e".repeat(64)}.bin`]
      .map(name=>({name,sha256:"1".repeat(64),bytes:100}))};
  previous.replicaAck={contract:"native-cold-replica-ack.v1",kind:"copy",businessId:generation.businessId,
    jobRunId:generation.jobRunId,purpose:intent.purpose,manifestSha256:archiveDigest(archiveCanonical(previous.replicaRequest)),
    files:previous.replicaRequest.files,observedAt,verified:true,sourceDeleted:false,
    replicaVolume:{observedAt,availableBytes:17*1024**3,minimumFreeBytes:16*1024**3,device:"1",host:"87.99.149.56",scope:"db-root"}};
  const global:ColdControllerState={contract:"native-cold-controller.v1",
    cursor:{asOfDate:generation.asOfDate,jobRunId:generation.jobRunId},active:{businessId:generation.businessId,jobRunId:generation.jobRunId,purpose:intent.purpose},
    nextEligibleAt:null,archivedOriginals:10,vetoes:[{code:"previous"}],lastSuccess:{evaluations:2517},
    lastFailure:{businessId:generation.businessId,jobRunId:generation.jobRunId,purpose:intent.purpose,code:previous.failure.code,retryable:false},
    reads:[{businessId:generation.businessId,observedAt:previous.failure.observedAt,requests:8,downloadBytes:100}],
    observations:[]};
  return {global,unitBytes:Buffer.from(archiveCanonical(previous)),intent,observedAt:new Date().toISOString(),
    sourceRecollectedProofSha256:"b".repeat(64),primaryCopyProofSha256:"b".repeat(64),recoveryCopyProofSha256:"b".repeat(64),
    preparedFileAbsent:true,temporarySessionAbsent:true,retirementDispatched:false,ownerMembershipCount:0,
    publicationRootSha256:"c".repeat(64)};
}
it("plans a typed no-owner source-intact hold without changing any original fields, cursor, receipts or archive credit",()=>{
  const input=membershipDisposition(),frozen=archiveCanonical(input.global),bytes=Buffer.from(input.unitBytes);
  const result=prepareOwnerMembershipHold(input);
  const {hold,...unchanged}=result.unit;
  expect(archiveCanonical(unchanged)).toBe(bytes.toString());
  expect(hold?.contract).toBe("native-cold-source-intact-hold.v2");
  expect(validateColdOwnerHold(generation,result.unit,intent,{unitBytes:bytes,preparedFileAbsent:true})).toBe("SOURCE_INTACT_OWNER_HOLD");
  expect(result.controller).toEqual({...input.global,active:null});
  expect(result).toMatchObject({previousControllerSha256:archiveDigest(frozen),archiveSuccess:false,capacityCreditBytes:0,retirementAuthorized:false});
  expect(archiveCanonical(input.global)).toBe(frozen);expect(input.unitBytes.equals(bytes)).toBe(true);
});
it.each(["changed_source","changed_primary","changed_recovery","changed_leaf","wrong_active","wrong_failure","unexpired","session","prepared","retirement","owner_present","bad_ack","wrong_ack_identity"] as const)
("refuses unsafe no-owner disposition: %s",kind=>{
  const input=membershipDisposition();
  if(kind==="changed_source")input.sourceRecollectedProofSha256="e".repeat(64);
  if(kind==="changed_primary")input.primaryCopyProofSha256="e".repeat(64);
  if(kind==="changed_recovery")input.recoveryCopyProofSha256="e".repeat(64);
  if(kind==="changed_leaf")input.publicationRootSha256="e".repeat(64);
  if(kind==="wrong_active")input.global.active!.jobRunId="00000000-0000-4000-8000-000000000003";
  if(kind==="wrong_failure")input.global.lastFailure!.code="ACTUAL_HTTP_NO_STORE_REQUIRED";
  if(kind==="unexpired"){const s=JSON.parse(input.unitBytes.toString());s.deadlineAt=new Date(Date.now()+60_000).toISOString();input.unitBytes=Buffer.from(archiveCanonical(s));}
  if(kind==="session")input.temporarySessionAbsent=false;
  if(kind==="prepared")input.preparedFileAbsent=false;
  if(kind==="retirement")input.retirementDispatched=true;
  if(kind==="owner_present")input.ownerMembershipCount=1;
  if(kind==="bad_ack"||kind==="wrong_ack_identity"){const s=JSON.parse(input.unitBytes.toString());
    if(kind==="bad_ack")s.replicaAck.manifestSha256="f".repeat(64);
    else s.replicaAck.purpose="b".repeat(12);
    input.unitBytes=Buffer.from(archiveCanonical(s));}
  expect(()=>prepareOwnerMembershipHold(input)).toThrow();
});
it("refuses a changed saved unit or newly appearing prepared receipt when evaluating a durable v2 hold",()=>{
  const input=membershipDisposition(),result=prepareOwnerMembershipHold(input);
  expect(()=>validateColdOwnerHold(generation,result.unit,intent,{unitBytes:input.unitBytes,preparedFileAbsent:false})).toThrow();
  const drift={...result.unit,publication:{...result.unit.publication!,previousRootSha256:"e".repeat(64)}};
  expect(()=>validateColdOwnerHold(generation,drift,intent,{unitBytes:input.unitBytes,preparedFileAbsent:true})).toThrow();
  expect(()=>validateColdOwnerHold(generation,result.unit,intent,{unitBytes:Buffer.concat([input.unitBytes,Buffer.from(" ")]),preparedFileAbsent:true})).toThrow();
  expect(()=>validateColdOwnerHold(generation,result.unit,intent)).toThrow();
});
