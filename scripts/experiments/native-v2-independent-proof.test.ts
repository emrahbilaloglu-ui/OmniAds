import {describe,it,expect} from "vitest";
import {mkdtemp,mkdir,writeFile,link,unlink,rm,symlink,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {inspectDistinctOwnedCopyFiles,classifyV2HoldRestart,independentlyVerifyColdCopies} from "./native-v2-independent-proof";
import type {CaptureInput} from "../native-storage-batch/capture";
import type {ColdUnitState,ColdControllerState} from "../native-cold-lifecycle/types";
import {archiveCanonical} from "../../lib/business-archive-configuration";

describe("owned V2 proof boundary (no runtime authority)",()=>{
  it("refuses same inode and symlinked files in otherwise separate copy directories",async()=>{
    const root=await realpath(await mkdtemp(join(tmpdir(),"owned-v2-inodes-")));
    try{
      const a=join(root,"primary"),b=join(root,"recovery"),part="a".repeat(64)+".bin";
      await mkdir(a,{mode:0o700});await mkdir(b,{mode:0o700});
      for(const dir of [a,b])for(const name of ["capture.json","config.json.gz","leaf-"+"b".repeat(64)+".json",part])
        await writeFile(join(dir,name),"synthetic",{mode:0o600});
      expect((await inspectDistinctOwnedCopyFiles(a,b)).primaryFiles).toHaveLength(4);
      await expect(inspectDistinctOwnedCopyFiles(a,a)).rejects.toThrow("DISTINCT_OWNED_COPY_DIRECTORIES");
      await unlink(join(b,part));await link(join(a,part),join(b,part));
      await expect(inspectDistinctOwnedCopyFiles(a,b)).rejects.toThrow("DISTINCT_OWNED_COPY_FILE");
      await unlink(join(b,part));await symlink(join(a,part),join(b,part));
      await expect(inspectDistinctOwnedCopyFiles(a,b)).rejects.toThrow("DISTINCT_OWNED_COPY_FILE");
    }finally{await rm(root,{recursive:true,force:true});}
  });
  it("refuses nonfixture source before opening any connection",async()=>{
    await expect(independentlyVerifyColdCopies("missing","missing",Buffer.alloc(32),
      "postgresql://fixture@127.0.0.1:25000/not_fixture",{} as CaptureInput,"a".repeat(64)))
      .rejects.toThrow("EXACT_OWNED_V2_FIXTURE_SOURCE");
  });
  it("never labels an unrelated unit original_status",()=>{
    const generation={businessId:"a",jobRunId:"b",asOfDate:"2026-12-01",engineVersion:"fixture"};
    const intent={businessId:"a",jobRunId:"b",purpose:"c",sourceBuildId:"d",sourceInventorySha256:"e"};
    const unit={contract:"native-cold-unit-state.v1",...intent,generation,phase:"captured"} as unknown as ColdUnitState;
    const global={contract:"native-cold-controller.v1",active:{businessId:"a",jobRunId:"b",purpose:"c"}} as ColdControllerState;
    expect(()=>classifyV2HoldRestart({generation,intent,originalController:global,currentController:global,
      originalUnitBytes:Buffer.from(archiveCanonical(unit)),currentUnit:unit,predecessorBytes:null,
      preparedFileAbsent:true,preparedPendingAbsent:true,sessionAbsent:true,retirementAbsent:true,outbox:"exact_completed",
      ownerMembershipCount:0,workspaceVisible:true})).toThrow("EXACT_V2_RESTART_PREDECESSOR");
  });
});
