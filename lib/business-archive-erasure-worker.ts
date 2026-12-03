import { getDb, withPinnedDbClient } from "@/lib/db";
import { getDbSchemaReadiness } from "@/lib/db-schema-readiness";
import { assertSyncLaneEnabled } from "@/lib/sync/global-kill-switch";
import { DbGrowthFenceRefusal, evaluateDbGrowthFence } from "@/lib/sync/db-growth-fence";
import { BUSINESS_ERASURE_DUE_SQL, BUSINESS_ERASURE_LOCK_NAMESPACE, BUSINESS_ERASURE_PRISTINE_SQL,
  hasKnownBusinessErasureRunnerLease } from "@/lib/business-deletion";
import { isDemoBusinessId } from "@/lib/demo-business";
import { archiveNeed,resolveBusinessArchiveConfiguration,BUSINESS_ARCHIVE_TENANT_ROUTING_DIRECTORY } from "@/lib/business-archive-configuration";
import { prepareTenantArchiveErasurePlan,applyTenantArchiveErasurePlan,validateTenantArchiveErasurePlan,
  assertNoTenantArchiveRecords,TENANT_ERASURE_CONTRACT } from "@/lib/native-tenant-erasure";
import { finishColdBusinessErasure } from "@/lib/native-cold-erasure";
import { applyBusinessArchiveErasurePlan, BUSINESS_ARCHIVE_ERASURE_BOUNDS, prepareBusinessArchiveErasurePlan,
  validateBusinessArchiveErasurePlan, type BusinessArchiveErasureState } from "@/lib/business-archive-erasure";

/** Dedicated archive role only. It has the narrowly mounted writable archive;
 * web remains read-only and the provider worker has no archive filesystem. */
export async function runBusinessArchiveErasureTick() {
  if (process.env.BUSINESS_ARCHIVE_ERASURE_ENABLED !== "true") return { outcome: "disabled" };
  archiveNeed(process.env.BUSINESS_ARCHIVE_ERASURE_ROLE === "1");
  assertSyncLaneEnabled("assignment_mutation");
  const ready = await getDbSchemaReadiness({ tables: ["business_deletion_jobs"] });
  if (!ready.ready) return { outcome: "schema_not_ready" };
  // No disk/DB capacity census on an empty queue. This read grants no admission
  // or claim: both are checked again below on the lock-owning backend.
  if (!(await getDb().query(`SELECT 1 FROM business_deletion_jobs
    WHERE hidden_at IS NOT NULL AND ${BUSINESS_ERASURE_DUE_SQL} LIMIT 1`)).length)
    return {outcome:"idle"};
  const capacity = await evaluateDbGrowthFence();
  if (capacity.physical?.admitted !== true || capacity.overridden
    || !capacity.allowed && !["database_budget_exceeded", "table_budget_exceeded"].includes(capacity.reason))
    throw new DbGrowthFenceRefusal(capacity, "business_archive_erasure");
  return withPinnedDbClient(async client => {
    const { rows: [lock] } = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1::int,0) AS acquired", [BUSINESS_ERASURE_LOCK_NAMESPACE]);
    if (!lock?.acquired) return { outcome: "busy" };
    try {
      // This raw pinned backend bypasses the scoped executor's JIT guard.
      // Discouraged scans on this tiny control queue can otherwise spend the
      // complete statement budget compiling instead of reading its first row.
      await client.query("SET jit=off; SET statement_timeout='3000ms'; SET lock_timeout='1500ms'; SET enable_seqscan=off; SET enable_bitmapscan=off");
      // Serialize the entire archive -> DB saga, including owner-blocked jobs.
      // A later erasure must not collect an archived-only shared key while an
      // earlier durable checkpoint still needs its original frozen-row proof.
      const {rows:[first]}=await client.query<{business_ref_id:string;attempt_id:string;status:string;prepared:boolean;pristine:boolean}>(
        `SELECT business_ref_id,attempt_id,status,COALESCE((archive_state->>'prepared')::boolean,false) AS prepared,
           ${BUSINESS_ERASURE_PRISTINE_SQL} AS pristine
         FROM business_deletion_jobs WHERE hidden_at IS NOT NULL AND ${BUSINESS_ERASURE_DUE_SQL}
         ORDER BY created_at,business_ref_id LIMIT 1`);
      if(!first)return {outcome:"idle"};
      if(first.status==="failed")return {outcome:"owner_attention"};
      if(first.prepared)return {outcome:"awaiting_database"};
      if(first.pristine && await hasKnownBusinessErasureRunnerLease(client))return {outcome:"busy"};
      const { rows: [job] } = await client.query<{ business_ref_id: string; attempt_id: string; archive_state: BusinessArchiveErasureState | null; erasure_started_at: string; archive_attempts: number }>(
        `UPDATE business_deletion_jobs SET status='running',archive_attempts=archive_attempts+1,
          erasure_started_at=COALESCE(erasure_started_at,clock_timestamp()),updated_at=now(),error_code=NULL,error_tables='{}'
         WHERE business_ref_id=$1::uuid AND attempt_id=$2::uuid AND hidden_at IS NOT NULL AND ${BUSINESS_ERASURE_DUE_SQL}
           AND status IN ('queued','running') AND archive_attempts<3
           AND COALESCE((archive_state->>'prepared')::boolean,false)=false RETURNING *`,[first.business_ref_id,first.attempt_id]);
      if (!job) return { outcome: "idle" };
      let phase = "planning";
      try {
        archiveNeed(!isDemoBusinessId(job.business_ref_id));
        const [started] = [new Date(job.erasure_started_at).getTime()];
        archiveNeed(Number.isFinite(started));
        const deadlineAtMs = Math.min(Date.now() + BUSINESS_ARCHIVE_ERASURE_BOUNDS.phaseMs, started + 30 * 60_000);
        const config=await resolveBusinessArchiveConfiguration();
        const tenant=config.routingDirectory===`${config.localRoot}/${BUSINESS_ARCHIVE_TENANT_ROUTING_DIRECTORY}`;
        const plan = job.archive_state?.plan&&!job.archive_state.nextPage?job.archive_state.plan:
          tenant?await prepareTenantArchiveErasurePlan(job.business_ref_id,client,deadlineAtMs,job.archive_state?.plan.inputKeys):
          await prepareBusinessArchiveErasurePlan(job.business_ref_id, client, deadlineAtMs);
        if(plan.contract===TENANT_ERASURE_CONTRACT)validateTenantArchiveErasurePlan(plan,job.business_ref_id);
        else validateBusinessArchiveErasurePlan(plan, job.business_ref_id);
        archiveNeed(Date.now() < deadlineAtMs);
        // This checkpoint COMMIT precedes EVERY publication/unlink. Restarting
        // the process cannot lose the frozen input hashes or exact file proofs.
        const saved = await client.query(`UPDATE business_deletion_jobs SET archive_state=$3::jsonb,updated_at=now()
          WHERE business_ref_id=$1::uuid AND attempt_id=$2::uuid`,
        [job.business_ref_id, job.attempt_id, JSON.stringify({ plan, prepared: false })]);
        archiveNeed(saved.rowCount === 1);
        let remaining=false;
        if(plan.contract===TENANT_ERASURE_CONTRACT){
          remaining=(await applyTenantArchiveErasurePlan(plan,deadlineAtMs,async next=>{phase=next;})).remaining;
          if(!remaining)await assertNoTenantArchiveRecords(job.business_ref_id);
        }else await applyBusinessArchiveErasurePlan(plan, deadlineAtMs, async next => { phase = next; });
        phase="cold_replica";
        const cold=remaining?{waiting:false,proof:null}:await finishColdBusinessErasure(job.business_ref_id,job.attempt_id,deadlineAtMs,client);
        const pending=remaining||cold.waiting;
        const completed = await client.query(`UPDATE business_deletion_jobs SET archive_state=$3::jsonb,
          archive_attempts=CASE WHEN $4::boolean THEN 0 ELSE archive_attempts END,
          status='queued',error_code=NULL,error_tables='{}',updated_at=now()
          WHERE business_ref_id=$1::uuid AND attempt_id=$2::uuid`,
        [job.business_ref_id, job.attempt_id, JSON.stringify({ plan, prepared: !pending,...(remaining?{nextPage:true}:{}),
          ...(cold.waiting?{awaitingColdReplica:true}:{}),...(cold.proof?{coldProof:cold.proof}:{}) }),pending]);
        archiveNeed(completed.rowCount === 1);
        console.info("[business archive erasure]",{outcome:remaining?"page_completed":cold.waiting?"waiting_replica":"prepared"});
        return { outcome: remaining?"archive_page_completed":cold.waiting?"awaiting_cold_replica":"prepared" };
      } catch {
        await client.query(`UPDATE business_deletion_jobs SET status='failed',error_code='external_cleanup_required',
          error_tables=$3::text[],updated_at=now() WHERE business_ref_id=$1::uuid AND attempt_id=$2::uuid`,
        [job.business_ref_id, job.attempt_id, [`native_archive:${phase}`]]);
        console.error("[business archive erasure] failed", { phase });
        return { outcome: "failed", phase };
      }
    } finally {
      // Interrupted preparation is finite; never leave a forever-running row
      // once its last automatic crash recovery has been consumed.
      await client.query(`UPDATE business_deletion_jobs SET status='failed',error_code='interrupted',updated_at=now()
        WHERE status='running' AND archive_attempts>=3 AND COALESCE((archive_state->>'prepared')::boolean,false)=false`);
      await client.query("RESET statement_timeout; RESET lock_timeout; RESET enable_seqscan; RESET enable_bitmapscan; RESET jit");
      const { rows: [unlocked] } = await client.query<{ released: boolean }>(
        "SELECT pg_advisory_unlock($1::int,0) AS released", [BUSINESS_ERASURE_LOCK_NAMESPACE]);
      if (!unlocked?.released) throw new Error("business_archive_erasure_lock_lost");
    }
  }, { timeoutMs: 30_000 });
}
