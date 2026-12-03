import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, withPinnedDbClient } from "@/lib/db";
import { listUserBusinesses, findMembership } from "@/lib/access-membership";
import { archiveDigest } from "@/lib/business-archive-configuration";
import { BUSINESS_ARCHIVE_TENANT_POINTER_CONTRACT,activateBusinessArchivePointer,businessArchiveBaseFingerprint,
  resolveBusinessArchiveConfiguration } from "@/lib/business-archive-configuration";
import { buildNativeHistoricalCatalogRouting,nativeHistoricalGenerationBucket } from "@/lib/creative-decision-engine/native-historical-catalog-routing";
import { prepareTenantCatalogMigration,prepareTenantCatalogAppend } from "@/lib/creative-decision-engine/native-tenant-catalog";
import { persistTenantCatalogDelta } from "@/lib/creative-decision-engine/native-tenant-catalog-store";
import { persistLocalNativeArchive } from "@/lib/creative-decision-engine/native-historical-local-store";
import { assertNoBusinessNativeArchive } from "@/lib/business-deletion-files";
import { prepareBusinessArchiveErasurePlan } from "@/lib/business-archive-erasure";
import { runBusinessArchiveErasureTick } from "@/lib/business-archive-erasure-worker";
import { enqueueBusinessDeletion, restoreBusinessDeletion, retryBusinessDeletion, runBusinessDeletionWorkerTick } from "@/lib/business-deletion-jobs";
import { BUSINESS_ERASURE_LOCK_NAMESPACE, deleteBusinessWithData } from "@/lib/business-deletion";
import { businessArchiveFixture } from "../scripts/fixtures/business-archive-erasure";
import { addObservedProductionReferenceIndex, seedCalibration, seedGeneration, seedTenant } from "../scripts/native-storage-batch/owned-fixture";

// Only physical capacity observation is substituted. Schema, PostgreSQL locks,
// queue, source fingerprints, crypto/filesystem and deletion are real.
vi.mock("@/lib/sync/db-growth-fence", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/sync/db-growth-fence")>(),
  evaluateDbGrowthFence: vi.fn(async () => ({ allowed: false, reason: "database_budget_exceeded",
    physical: { admitted: true }, overridden: false })),
}));
const seam = process.env.ADSECUTE_EPHEMERAL_DB_SEAM === "1";
if (seam) {
  const u = new URL(process.env.DATABASE_URL!);
  if (u.hostname !== "127.0.0.1" || ["", "5432", "15432"].includes(u.port)) throw Error("Unsafe archive erasure database");
}
let base: string, root: string; let owned: string[] = [];
async function tenant() {
  const db = getDb(), [user] = await db`INSERT INTO users(name,email,password_hash)
    VALUES('Owned archive QA',${`${randomUUID()}@example.invalid`},'fixture') RETURNING id`;
  const [business] = await db`INSERT INTO businesses(name,owner_id) VALUES('Owned archive QA',${user!.id}) RETURNING id`;
  const id = String(business!.id); owned.push(id);
  await db`INSERT INTO memberships(user_id,business_id,role,status) VALUES(${user!.id},${id},'admin','active')`;
  return { id, user: String(user!.id) };
}
async function hotInput() {
  const hash = randomBytes(32).toString("hex"), db = getDb();
  await db`INSERT INTO engine_v3_ad_decision_input_evidence(contract_version,input_hash,input_evidence_json)
    VALUES('fixture.v1',${hash},'{}'::jsonb)`;
  return (await db.query<{row_json:string}>("SELECT to_jsonb(i)::text AS row_json FROM engine_v3_ad_decision_input_evidence i WHERE contract_version='fixture.v1' AND input_hash=$1::character(64)",[hash]))[0]!.row_json;
}
async function archive(business: string, inputEvidenceRowJson?: string) {
  const f = await businessArchiveFixture(business,{inputEvidenceRowJson});
  vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_ENCRYPTION_KEY_ID", f.keyId);
  vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_ENCRYPTION_KEY_HEX", f.key.toString("hex"));
  await mkdir(dirname(join(root,f.entry.object.key)),{recursive:true,mode:0o700});
  await writeFile(join(root,f.entry.object.key),f.bytes,{mode:0o440});
  const bytes=Buffer.from(JSON.stringify({contract:"native-historical-archive-catalog.v2",entries:[f.entry]}));
  const filename=join(root,"catalogs",`${archiveDigest(bytes)}.json`);
  await mkdir(dirname(filename),{mode:0o700});await writeFile(filename,bytes,{mode:0o600});
  vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_CATALOG_PATH",filename);
  vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_CATALOG_SHA256",archiveDigest(bytes));
  return f;
}
async function tenantArchives(businessId:string,rows:(string|undefined)[],foreignId:string){
  const store=join(root,"routing-cas-v1");await mkdir(store,{mode:0o700});
  const legacy=Buffer.from(JSON.stringify({contract:"native-historical-archive-catalog.v1",entries:[]})),sha=archiveDigest(legacy);
  const old=buildNativeHistoricalCatalogRouting({legacy:{content:legacy,sha256:sha},leaves:[]});
  let delta=prepareTenantCatalogMigration({root:old.files.find(f=>f.kind==="root")!.content,rootSha256:old.root.sha256,legacy,shards:[],leaves:[]});
  await persistTenantCatalogDelta(store,delta,"a".repeat(12));
  let foreign:Awaited<ReturnType<typeof businessArchiveFixture>>|undefined;
  for(let i=0;i<=rows.length;i++){
    const f=await businessArchiveFixture(i===rows.length?foreignId:businessId,{compactRoot:true,tenantObjects:true,inputEvidenceRowJson:rows[i]});
    if(i===rows.length)foreign=f;
    vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_ENCRYPTION_KEY_ID",f.keyId);vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_ENCRYPTION_KEY_HEX",f.key.toString("hex"));
    await persistLocalNativeArchive(root,f.bytes,f.entry,{layout:"tenant.v1"});
    const content=delta.files.find(f=>f.kind==="root")!.content,raw=JSON.parse(content.toString("utf8"));
    const ref=raw.shards.find((s:{bucket:string})=>s.bucket===nativeHistoricalGenerationBucket(f.generation.jobRunId));
    delta=prepareTenantCatalogAppend({root:content,rootSha256:delta.root.sha256,legacySha256:sha,
      shard:ref?await readFile(join(store,"shard",`${ref.sha256}.json`)):null,leaf:f.leaf!});
    await persistTenantCatalogDelta(store,delta,`b${String(i).padStart(11,"0")}`);
  }
  const filename=join(root,"filtered",`${sha}.json`);await mkdir(dirname(filename),{mode:0o700});await writeFile(filename,legacy,{mode:0o600});
  vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_CATALOG_PATH",filename);vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_CATALOG_SHA256",sha);
  vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_CATALOG_ROUTING_ENABLED","true");vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_ROUTING_ROOT",store);
  vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_ROUTING_ROOT_SHA256",delta.root.sha256);
  await activateBusinessArchivePointer({contract:BUSINESS_ARCHIVE_TENANT_POINTER_CONTRACT,baseFingerprint:businessArchiveBaseFingerprint(),
    catalog:{path:`filtered/${sha}.json`,sha256:sha},routing:{directory:"routing-cas-v1",sha256:delta.root.sha256}},await resolveBusinessArchiveConfiguration());
  return foreign!;
}
async function enqueueExpiredRemoval(businessId: string) {
  await enqueueBusinessDeletion(businessId);
  await getDb().query(`UPDATE business_deletion_jobs SET
    hidden_at=statement_timestamp()-interval '361 hours',restore_until_at=statement_timestamp()-interval '1 hour'
    WHERE business_ref_id=$1::uuid`, [businessId]);
}

describe.skipIf(!seam)("automatic archive erasure on the actual migrated PostgreSQL schema",()=>{
  let observedIndexAdded=false;
  beforeAll(async()=>{
    // The GLOBAL lookup index exists in the observed production catalog but
    // is intentionally not created by run-migrations. Reproduce that exact
    // existing prerequisite only on this disposable localhost cluster.
    const db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();
    try{
      await addObservedProductionReferenceIndex(db);observedIndexAdded=true;
      // PostgreSQL, not a mock of the SET string, observes the actual claiming
      // backend before any archive plan can be prepared. Localhost fixture only.
      await db.query(`CREATE FUNCTION owned_archive_claim_jit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.archive_attempts>OLD.archive_attempts
          AND NEW.archive_state IS NOT DISTINCT FROM OLD.archive_state
          AND current_setting('jit')<>'off' THEN
          RAISE EXCEPTION 'archive claim backend must disable JIT'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER owned_archive_claim_jit_guard BEFORE UPDATE ON business_deletion_jobs
          FOR EACH ROW EXECUTE FUNCTION owned_archive_claim_jit_guard();`);
    }finally{await db.end();}
  });
  afterAll(async()=>{
    await getDb().query("DROP TRIGGER IF EXISTS owned_archive_claim_jit_guard ON business_deletion_jobs; DROP FUNCTION IF EXISTS owned_archive_claim_jit_guard()");
    if(observedIndexAdded)await getDb().query("DROP INDEX public.idx_engine_v3_ad_evaluations_contract_input");
  });
  beforeEach(async()=>{
    owned=[];base=await realpath(await mkdtemp(join(tmpdir(),"archive-erasure-db-")));root=join(base,"archive");
    await mkdir(root,{mode:0o700});await mkdir(join(base,"control"),{mode:0o700});
    vi.stubEnv("BUSINESS_ARCHIVE_ERASURE_ENABLED","true");vi.stubEnv("BUSINESS_ARCHIVE_ERASURE_ROLE","1");
    vi.stubEnv("ADSECUTE_SYNC_GLOBAL_ENABLED","enabled");vi.stubEnv("ADSECUTE_SYNC_LANE_ASSIGNMENT_MUTATION_ENABLED","enabled");
    vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_TRANSPORT","filesystem");vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_LOCAL_ROOT",root);
    vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_CATALOG_ROUTING_ENABLED","false");
    vi.stubEnv("ENGINE_V3_NATIVE_ARCHIVE_ACTIVE_POINTER",join(base,"control","active.json"));
  });
  afterEach(async()=>{
    vi.unstubAllEnvs();await rm(base,{recursive:true,force:true});
    process.env.ADSECUTE_SYNC_GLOBAL_ENABLED="enabled";process.env.ADSECUTE_SYNC_LANE_ASSIGNMENT_MUTATION_ENABLED="enabled";
    for(const id of owned) if((await getDb().query("SELECT 1 FROM businesses WHERE id=$1::uuid",[id])).length){
      // Disposal of deliberately blocked fixtures on this localhost-only DB,
      // not a production retry: never discard a real persisted archive plan.
      await getDb().query("DELETE FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[id]);
      await deleteBusinessWithData(id);
    }
  });
  it("leaves the archive untouched until expiry and keeps a repeated request restorable",async()=>{
    const t=await tenant(),f=await archive(t.id);const first=await enqueueBusinessDeletion(t.id),second=await enqueueBusinessDeletion(t.id);
    expect(second.attempt_id).toBe(first.attempt_id);
    expect(second.restore_until_at).toBe(first.restore_until_at);
    expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"idle"});
    const [row]=await getDb().query("SELECT archive_state,archive_attempts,erasure_started_at,hidden_at IS NOT NULL AS hidden FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id]);
    expect(row).toMatchObject({archive_state:null,archive_attempts:0,erasure_started_at:null,hidden:true});
    expect(await restoreBusinessDeletion({businessId:t.id,actorUserId:t.user})).toBe("restored");
    expect(await readFile(join(root,f.entry.object.key))).toEqual(f.bytes);
  });
  it("drains tenant pages before DB erasure, carries actual live orphan/shared keys and preserves foreign original bytes",async()=>{
    const t=await tenant(),db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();
    try{
      const foreign=await seedTenant(db,1);owned.push(foreign.business);
      const producer=await seedCalibration(db,foreign,"2026-09-23","2026-09-23T12:00:00Z");
      await seedGeneration(db,foreign,{date:"2026-09-23",clock:"2026-09-23T12:01:00Z",finishedAt:"2026-09-23T12:02:00Z",producer,perAccount:[1],tag:"tenant-shared"});
      const {rows:[shared]}=await db.query("SELECT to_jsonb(i)::text b FROM engine_v3_ad_decision_input_evidence i JOIN engine_v3_ad_decision_evaluations e USING(contract_version,input_hash) WHERE e.business_ref_id=$1::uuid LIMIT 1",[foreign.business]);
      const orphan=await hotInput(),foreignBefore=(await db.query("SELECT to_jsonb(e)::text b FROM engine_v3_ad_decision_evaluations e WHERE business_ref_id=$1::uuid ORDER BY id",[foreign.business])).rows;
      const f=await tenantArchives(t.id,[orphan,shared.b,undefined,undefined,undefined],foreign.business);
      const cipherBefore=await readFile(join(root,f.entry.object.key));await enqueueExpiredRemoval(t.id);
      expect(await findMembership({userId:t.user,businessId:t.id})).toBeNull();
      expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"archive_page_completed"});
      expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"idle"});
      const [page]=await getDb().query("SELECT archive_attempts,archive_state FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id]);
      expect(page!.archive_attempts).toBe(0);expect(page!.archive_state).toMatchObject({prepared:false,nextPage:true});
      expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});await assertNoBusinessNativeArchive(t.id);
      expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
      const key=JSON.parse(orphan);expect((await db.query("SELECT 1 FROM engine_v3_ad_decision_input_evidence WHERE contract_version=$1 AND input_hash=$2::character(64)",[key.contract_version,key.input_hash])).rows).toEqual([]);
      const sk=JSON.parse(shared.b);expect((await db.query("SELECT to_jsonb(i)::text b FROM engine_v3_ad_decision_input_evidence i WHERE contract_version=$1 AND input_hash=$2::character(64)",[sk.contract_version,sk.input_hash])).rows).toEqual([shared]);
      expect((await db.query("SELECT to_jsonb(e)::text b FROM engine_v3_ad_decision_evaluations e WHERE business_ref_id=$1::uuid ORDER BY id",[foreign.business])).rows).toEqual(foreignBefore);
      expect(await readFile(join(root,f.entry.object.key))).toEqual(cipherBefore);
    }finally{await db.end();}
  },30_000);
  it("hides immediately, skips unprepared jobs, automatically purges archived-only hot inputs and cascades the checkpoint",async()=>{
    const t=await tenant(),input=JSON.parse(await hotInput()),f=await archive(t.id,JSON.stringify(input));
    await enqueueExpiredRemoval(t.id);
    expect((await listUserBusinesses(t.user)).some(b=>b.id===t.id)).toBe(false);expect(await findMembership({userId:t.user,businessId:t.id})).toBeNull();
    expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"idle"});
    expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});
    await expect(readFile(join(root,f.entry.object.key))).rejects.toMatchObject({code:"ENOENT"});
    const [checkpoint]=await getDb().query("SELECT archive_state FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id]);
    expect(checkpoint!.archive_state.prepared).toBe(true);expect(checkpoint!.archive_state.plan.inputKeys[0].frozenRowSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
    expect(await getDb().query("SELECT 1 FROM businesses WHERE id=$1::uuid",[t.id])).toEqual([]);
    expect(await getDb().query("SELECT 1 FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id])).toEqual([]);
    expect(await getDb().query("SELECT 1 FROM engine_v3_ad_decision_input_evidence WHERE contract_version=$1 AND input_hash=$2::character(64)",[input.contract_version,input.input_hash])).toEqual([]);
  });
  it("preserves an archived key and foreign evaluations byte for byte when a GLOBAL hot reference still exists",async()=>{
    const t=await tenant(),db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();
    try{
      const foreign=await seedTenant(db,1);owned.push(foreign.business);
      const producer=await seedCalibration(db,foreign,"2026-09-23","2026-09-23T12:00:00Z");
      await seedGeneration(db,foreign,{date:"2026-09-23",clock:"2026-09-23T12:01:00Z",finishedAt:"2026-09-23T12:02:00Z",producer,perAccount:[1],tag:"archive-shared"});
      const {rows:[row]}=await db.query("SELECT to_jsonb(i)::text AS row_json FROM engine_v3_ad_decision_input_evidence i JOIN engine_v3_ad_decision_evaluations e USING(contract_version,input_hash) WHERE e.business_ref_id=$1::uuid LIMIT 1",[foreign.business]);
      const evaluations=(await db.query("SELECT to_jsonb(e)::text AS bytes FROM engine_v3_ad_decision_evaluations e WHERE business_ref_id=$1::uuid ORDER BY id",[foreign.business])).rows;
      await archive(t.id,row.row_json);await enqueueExpiredRemoval(t.id);
      expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
      const input=JSON.parse(row.row_json);
      expect((await db.query("SELECT to_jsonb(i)::text AS row_json FROM engine_v3_ad_decision_input_evidence i WHERE contract_version=$1 AND input_hash=$2::character(64)",[input.contract_version,input.input_hash])).rows).toEqual([row]);
      expect((await db.query("SELECT to_jsonb(e)::text AS bytes FROM engine_v3_ad_decision_evaluations e WHERE business_ref_id=$1::uuid ORDER BY id",[foreign.business])).rows).toEqual(evaluations);
    }finally{await db.end();}
  });
  it("refuses newly introduced input drift after archive preparation, keeps access closed, and preserves the plan on owner retry",async()=>{
    const t=await tenant();await archive(t.id);await enqueueExpiredRemoval(t.id);expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});
    const [before]=await getDb().query("SELECT archive_state FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id]);
    const key=before!.archive_state.plan.inputKeys[0];
    await getDb().query("INSERT INTO engine_v3_ad_decision_input_evidence(contract_version,input_hash,input_evidence_json) VALUES($1,$2::character(64),'{}'::jsonb)",[key.contractVersion,key.inputHash]);
    expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"failed"});
    const [failed]=await getDb().query("SELECT status,error_code,error_tables,archive_state FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id]);
    expect(failed).toMatchObject({status:"failed",error_code:"scope_conflict",error_tables:["archived_input_source_drift"]});
    expect(await findMembership({userId:t.user,businessId:t.id})).toBeNull();
    expect(await restoreBusinessDeletion({businessId:t.id,actorUserId:t.user})).toBe("not_restorable");
    await retryBusinessDeletion(t.id);
    const [retried]=await getDb().query("SELECT archive_state,archive_attempts,erasure_started_at FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id]);
    expect(retried).toEqual({...before,archive_attempts:0,erasure_started_at:null});
  });
  it("resumes the durable plan after publication/unlink interruption without losing archived input keys",async()=>{
    const t=await tenant();await archive(t.id,await hotInput());await enqueueExpiredRemoval(t.id);
    const plan=await withPinnedDbClient(client=>prepareBusinessArchiveErasurePlan(t.id,client));
    // This fixture installation also replaces archive_state; the guard above
    // observes real claims, which leave their existing checkpoint unchanged.
    await getDb().query("UPDATE business_deletion_jobs SET status='running',archive_attempts=1,archive_state=$2::jsonb,erasure_started_at=now() WHERE business_ref_id=$1::uuid",[t.id,JSON.stringify({plan,prepared:false})]);
    // Simulates a process loss before publication; persisted source proof must
    // be reused, not rediscovered from possibly incomplete files.
    expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});
    expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
    expect(await getDb().query("SELECT 1 FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[t.id])).toEqual([]);
  });
  it("honors the shared global lock and aggregate deadline before any archive mutation",async()=>{
    const t=await tenant(),f=await archive(t.id);await enqueueExpiredRemoval(t.id);
    const blocker=new Client({connectionString:process.env.DATABASE_URL});await blocker.connect();
    try{await blocker.query("SELECT pg_advisory_lock($1::int,0)",[BUSINESS_ERASURE_LOCK_NAMESPACE]);expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"busy"});}
    finally{await blocker.query("SELECT pg_advisory_unlock($1::int,0)",[BUSINESS_ERASURE_LOCK_NAMESPACE]);await blocker.end();}
    const sql=getDb();
    await sql`INSERT INTO sync_runner_leases (business_id,provider_scope,lease_owner,lease_expires_at)
      VALUES (${t.id},'meta','disposable-archive-preflight',now()+interval '1 minute')`;
    try {
      expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"busy"});
      const [pending]=await sql`SELECT status,archive_attempts,erasure_started_at,archive_state FROM business_deletion_jobs WHERE business_ref_id=${t.id}`;
      expect(pending).toMatchObject({status:"queued",archive_attempts:0,erasure_started_at:null,archive_state:null});
      expect(await readFile(join(root,f.entry.object.key))).toEqual(f.bytes);
    } finally { await sql`DELETE FROM sync_runner_leases WHERE business_id=${t.id}`; }
    await getDb().query("UPDATE business_deletion_jobs SET erasure_started_at=now()-interval '31 minutes' WHERE business_ref_id=$1::uuid",[t.id]);
    expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"failed",phase:"planning"});
    expect(await readFile(join(root,f.entry.object.key))).toEqual(f.bytes);
    await retryBusinessDeletion(t.id);expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
  });
  it("serializes whole sagas so later preparation cannot consume an earlier frozen archived-only key",async()=>{
    const first=await tenant(),second=await tenant();await archive(first.id,await hotInput());
    await enqueueExpiredRemoval(first.id);await enqueueExpiredRemoval(second.id);
    expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});
    expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"awaiting_database"});
    const [waiting]=await getDb().query("SELECT archive_state FROM business_deletion_jobs WHERE business_ref_id=$1::uuid",[second.id]);
    expect(waiting!.archive_state).toBeNull();expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
    expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
  });
  it("retains frozen archived-only keys when preparation is disabled for rollback and refuses unprepared persisted plans",async()=>{
    const t=await tenant(),input=JSON.parse(await hotInput());await archive(t.id,JSON.stringify(input));await enqueueExpiredRemoval(t.id);
    const plan=await withPinnedDbClient(client=>prepareBusinessArchiveErasurePlan(t.id,client));
    await getDb().query("UPDATE business_deletion_jobs SET archive_state=$2::jsonb WHERE business_ref_id=$1::uuid",[t.id,JSON.stringify({plan,prepared:false})]);
    vi.stubEnv("BUSINESS_ARCHIVE_ERASURE_ENABLED","false");
    expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"idle"});
    await expect(deleteBusinessWithData(t.id)).rejects.toMatchObject({code:"external_cleanup_required"});
    vi.stubEnv("BUSINESS_ARCHIVE_ERASURE_ENABLED","true");expect(await runBusinessArchiveErasureTick()).toMatchObject({outcome:"prepared"});
    vi.stubEnv("BUSINESS_ARCHIVE_ERASURE_ENABLED","false");expect(await runBusinessDeletionWorkerTick()).toMatchObject({outcome:"completed"});
    expect(await getDb().query("SELECT 1 FROM engine_v3_ad_decision_input_evidence WHERE contract_version=$1 AND input_hash=$2::character(64)",[input.contract_version,input.input_hash])).toEqual([]);
  });
});
