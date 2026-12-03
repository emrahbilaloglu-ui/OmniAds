import { randomUUID } from "node:crypto";
import { getDb, runDbTransaction, withPinnedDbClient } from "@/lib/db";
import { getDbSchemaReadiness } from "@/lib/db-schema-readiness";
import { assertSyncLaneEnabled } from "@/lib/sync/global-kill-switch";
import { isDemoBusinessId } from "@/lib/demo-business";
import { BUSINESS_ERASURE_DUE_SQL, BUSINESS_ERASURE_LOCK_NAMESPACE, BUSINESS_ERASURE_PRISTINE_SQL, BusinessDeletionError,
  deleteBusinessWithData, hasKnownBusinessErasureRunnerLease } from "@/lib/business-deletion";

export type BusinessDeletionJob = {
  business_ref_id: string; attempt_id: string; status: "queued" | "running" | "failed";
  error_code: string | null; error_tables: string[]; attempts: number;
  erasure_started_at?: string | null;
  restore_until_at: string | null;
};

function withRestoreDeadline(job: BusinessDeletionJob): BusinessDeletionJob {
  return { ...job, restore_until_at: job.restore_until_at == null ? null : new Date(job.restore_until_at).toISOString() };
}

/** The requesting route authorizes the administrator. Repeated requests keep
 * the original removal time and cannot restart an irreversible attempt. */
export async function enqueueBusinessDeletion(businessId: string) {
  assertSyncLaneEnabled("assignment_mutation");
  if (isDemoBusinessId(businessId)) throw new BusinessDeletionError("protected_history");
  const sql = getDb();
  const [job] = await sql.query<BusinessDeletionJob>(`INSERT INTO business_deletion_jobs AS existing
    (business_ref_id,attempt_id,status,hidden_at,restore_until_at)
    SELECT b.id,$2::uuid,'queued',statement_timestamp(),statement_timestamp()+interval '360 hours'
    FROM businesses b WHERE b.id=$1::uuid AND NOT b.is_demo_business
    ON CONFLICT(business_ref_id) DO UPDATE
    SET attempt_id=EXCLUDED.attempt_id,status='queued',error_code=NULL,error_tables='{}',
      hidden_at=EXCLUDED.hidden_at,restore_until_at=EXCLUDED.restore_until_at,updated_at=statement_timestamp()
    WHERE existing.hidden_at IS NULL AND existing.restore_until_at IS NULL
      AND existing.status IN ('queued','failed') AND existing.attempts=0 AND existing.archive_attempts=0
      AND existing.started_at IS NULL AND existing.erasure_started_at IS NULL AND existing.archive_state IS NULL
      AND existing.error_code IS NULL
    RETURNING *`, [businessId, randomUUID()]);
  if (job) return withRestoreDeadline(job);
  const [existing] = await sql.query<BusinessDeletionJob>(`SELECT * FROM business_deletion_jobs
    WHERE business_ref_id=$1::uuid AND hidden_at IS NOT NULL`, [businessId]);
  if (!existing) throw new BusinessDeletionError("not_found");
  return withRestoreDeadline(existing);
}

/** Owner repair of a committed or expired attempt. Keep its archive checkpoint
 * and removal deadline, even when starting a fresh bounded execution attempt. */
export async function retryBusinessDeletion(businessId: string) {
  assertSyncLaneEnabled("assignment_mutation");
  if (isDemoBusinessId(businessId)) throw new BusinessDeletionError("protected_history");
  const sql = getDb();
  const [job] = await sql.query<BusinessDeletionJob>(`UPDATE business_deletion_jobs
    SET attempt_id=$2::uuid,status='queued',attempts=0,archive_attempts=0,erasure_started_at=NULL,
      error_code=NULL,error_tables='{}',started_at=NULL,updated_at=statement_timestamp()
    WHERE business_ref_id=$1::uuid AND hidden_at IS NOT NULL AND ${BUSINESS_ERASURE_DUE_SQL}
      AND status='failed' RETURNING *`, [businessId, randomUUID()]);
  if (job) return withRestoreDeadline(job);
  const [active] = await sql.query<BusinessDeletionJob>(`SELECT * FROM business_deletion_jobs
    WHERE business_ref_id=$1::uuid AND hidden_at IS NOT NULL AND ${BUSINESS_ERASURE_DUE_SQL}
      AND status IN ('queued','running')`, [businessId]);
  if (!active) throw new BusinessDeletionError("not_found");
  return withRestoreDeadline(active);
}

const BUSINESS_RESTORE_AUTHORIZED_SQL = `FROM business_deletion_jobs j
  JOIN businesses b ON b.id=j.business_ref_id
  JOIN memberships m ON m.business_id=b.id AND m.user_id=$1::uuid AND m.role='admin' AND m.status='active'
  JOIN users u ON u.id=m.user_id AND u.suspended_at IS NULL`;

const BUSINESS_RESTORE_PRISTINE_SQL = `j.status='queued' AND j.attempts=0 AND j.archive_attempts=0
  AND j.started_at IS NULL AND j.erasure_started_at IS NULL AND j.archive_state IS NULL`;

export async function listRestorableBusinessDeletions(userId: string, options?: { ownedName?: string }) {
  const rows = await getDb().query<{ id: string; name: string; restore_until_at: string }>(`SELECT b.id,b.name,j.restore_until_at
    ${BUSINESS_RESTORE_AUTHORIZED_SQL}
    WHERE NOT b.is_demo_business AND j.hidden_at IS NOT NULL
      AND j.restore_until_at>clock_timestamp() AND ${BUSINESS_RESTORE_PRISTINE_SQL}
      AND ($2::text IS NULL OR (b.owner_id=$1::uuid AND lower(trim(b.name))=lower(trim($2::text))))
    ORDER BY j.restore_until_at,b.id`, [userId, options?.ownedName ?? null]);
  return rows.map(row => ({ id: row.id, name: row.name, restoreUntil: new Date(row.restore_until_at).toISOString() }));
}

export async function restoreBusinessDeletion(input: { businessId: string; actorUserId: string }):
  Promise<"restored" | "not_found" | "not_restorable" | "busy"> {
  assertSyncLaneEnabled("assignment_mutation");
  if (isDemoBusinessId(input.businessId)) return "not_found";
  try {
    return await runDbTransaction(async () => {
      const sql = getDb();
      await sql.query("SET LOCAL lock_timeout='500ms'");
      const [job] = await sql.query<{ attempt_id: string }>(`SELECT j.attempt_id
        ${BUSINESS_RESTORE_AUTHORIZED_SQL}
        WHERE b.id=$2::uuid AND NOT b.is_demo_business AND j.hidden_at IS NOT NULL
        FOR UPDATE OF j FOR SHARE OF m,u`, [input.actorUserId, input.businessId]);
      if (!job) return "not_found";
      // The row lock serializes this compare-and-delete with both worker claims.
      // Use the new statement clock after locking. The backup receipt trigger
      // sees the same boundary even if this statement crosses the deadline.
      const [restored] = await sql.query(`DELETE FROM business_deletion_jobs j
        WHERE j.business_ref_id=$1::uuid AND j.attempt_id=$2::uuid AND j.hidden_at IS NOT NULL
          AND j.restore_until_at>statement_timestamp() AND ${BUSINESS_RESTORE_PRISTINE_SQL}
        RETURNING business_ref_id`, [input.businessId, job.attempt_id]);
      return restored ? "restored" : "not_restorable";
    }, { timeoutMs: 3000 });
  } catch (error) {
    if ((error as { code?: string })?.code === "55P03") return "busy";
    throw error;
  }
}

/** Called only after fresh physical admission in the long-lived WEB process,
 * which owns the actual media cache and mounted historical archive. The sync
 * worker has neither and must never infer their absence from its own filesystem.
 * One pinned PostgreSQL session owns the global exclusion AND the actual erasure
 * transaction: connection/process loss releases the lock and rolls it back.
 * A running row can then be reclaimed, at most three interrupted attempts. */
export async function runBusinessDeletionWorkerTick() {
  assertSyncLaneEnabled("assignment_mutation");
  const ready = await getDbSchemaReadiness({ tables: ["business_deletion_jobs"] });
  if (!ready.ready) return { outcome: "schema_not_ready" };
  return withPinnedDbClient(async (client) => {
    const { rows: [lock] } = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1::int,0) AS acquired", [BUSINESS_ERASURE_LOCK_NAMESPACE]);
    if (!lock?.acquired) return { outcome: "busy" };
    try {
      const archiveRequired = process.env.BUSINESS_ARCHIVE_ERASURE_ENABLED === "true" || process.env.NATIVE_COLD_REPLICA_REQUIRED === "true";
      const { rows: [due] } = await client.query<{ business_ref_id: string; attempt_id: string; pristine: boolean }>(`SELECT business_ref_id,attempt_id,
          ${BUSINESS_ERASURE_PRISTINE_SQL} AS pristine FROM business_deletion_jobs
        WHERE status IN ('queued','running') AND ${BUSINESS_ERASURE_DUE_SQL}
          AND (error_code IS DISTINCT FROM 'business_busy' OR updated_at<=statement_timestamp()-interval '2 minutes')
          AND (($1::boolean=false AND archive_state IS NULL) OR COALESCE((archive_state->>'prepared')::boolean,false)=true)
        ORDER BY created_at,business_ref_id LIMIT 1`, [archiveRequired]);
      if (!due) return { outcome: "idle" };
      if (due.pristine && await hasKnownBusinessErasureRunnerLease(client)) return { outcome: "busy" };
      const { rows: [job] } = await client.query<BusinessDeletionJob>(`UPDATE business_deletion_jobs
        SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'running' END,
          error_code=CASE WHEN attempts>=3 THEN 'interrupted' ELSE NULL END,
          attempts=attempts+1,started_at=now(),erasure_started_at=COALESCE(erasure_started_at,clock_timestamp()),updated_at=now()
        WHERE business_ref_id=$1::uuid AND attempt_id=$2::uuid AND status IN ('queued','running') AND ${BUSINESS_ERASURE_DUE_SQL}
          AND (($3::boolean=false AND archive_state IS NULL) OR COALESCE((archive_state->>'prepared')::boolean,false)=true)
        RETURNING *`, [due.business_ref_id, due.attempt_id, archiveRequired]);
      if (!job) return { outcome: "idle" };
      if (job.status === "failed") return { outcome: "interrupted" };
      try {
        if (isDemoBusinessId(job.business_ref_id)) throw new BusinessDeletionError("protected_history");
        await deleteBusinessWithData(job.business_ref_id, { client,
          deadlineAtMs: job.erasure_started_at ? new Date(job.erasure_started_at).getTime() + 30 * 60_000 : undefined });
        // The job is erased in the same COMMIT as its business. The backup
        // intent retains only a hash and dates, independently of the job.
        console.info("[business erasure worker] completed");
        return { outcome: "completed" };
      } catch (error) {
        const code = error instanceof BusinessDeletionError ? error.code : "delete_failed";
        const tables = error instanceof BusinessDeletionError ? error.tables : [];
        const retry = code === "business_busy" && !tables.includes("erasure_deadline") && job.attempts < 3;
        await client.query(`UPDATE business_deletion_jobs SET status=$5,error_code=$3,error_tables=$4::text[],updated_at=now()
          WHERE business_ref_id=$1::uuid AND attempt_id=$2::uuid`, [job.business_ref_id,job.attempt_id,code,tables,retry ? "queued" : "failed"]);
        if (retry) return { outcome: "retry_scheduled", code };
        console.error("[business erasure worker] failed", { code });
        return { outcome: "failed", code };
      }
    } finally {
      const { rows: [unlocked] } = await client.query<{ released: boolean }>(
        "SELECT pg_advisory_unlock($1::int,0) AS released", [BUSINESS_ERASURE_LOCK_NAMESPACE]);
      if (!unlocked?.released) throw new Error("business_erasure_lock_lost");
    }
  }, { timeoutMs: 30_000 });
}

export function businessDeletionFailureMessage(code: string, tr: boolean, tables: string[] = [], offboarded = false) {
  if(offboarded){
    const reasons:Record<string,string>={
      protected_history:tr?"İncelenmemiş bir koruma kuralı temizliği engelliyor.":"An unreviewed protection rule blocks cleanup.",
      schema_not_ready:tr?"Mevcut şema güvenli temizliğe uygun değil.":"The current schema is not ready for safe cleanup.",
      scope_conflict:tr?"Sahiplik veya dondurulmuş kaynak kanıtı değişti; kanıt yeniden incelenmeli.":"Ownership or frozen source evidence changed; review the evidence.",
      business_busy:tr?"Aktif iş veya kilit var; işler kapandıktan sonra yeniden deneyin.":"Active work or a lock remains; retry after it closes.",
      control_reference_in_use:tr?"Canlı yapılandırma veya worker referansı kaldırılmadan temizlik tamamlanamaz.":"Cleanup requires removal of the live runtime or worker reference.",
      external_cleanup_required:tr?"Arşiv/dosya temizliği doğrulanamadı; owner hata aşamasını incelemeli.":"Archive/file cleanup could not be verified; review the owner error phase.",
      interrupted:tr?"Otomatik kesinti toparlama sınırına ulaşıldı; uygulama sahibi yeniden denemeli.":"Automatic interruption recovery is exhausted; the application owner must retry.",
    };
    return (tr?"İşletme erişime kapalı; arka plan temizliği tamamlanmadı. ":"Business access is closed; background cleanup is incomplete. ")
      +(reasons[code]??(tr?"İş kaydı uygulama sahibi tarafından incelenmeli.":"The application owner must inspect the job."));
  }
  const messages: Record<string, string> = {
    not_found: tr ? "İşletme bulunamadı." : "Business not found.",
    protected_history: tr ? "İncelenmemiş bir veri koruma kuralı silmeyi engelliyor. İşletme ve veritabanı kayıtları korundu. Destek ile iletişime geçin."
      : "An unreviewed data protection rule prevents deletion. The business and database records were preserved. Contact support.",
    schema_not_ready: tr ? "İşletmenin tüm verileri güvenle kaldırılamıyor. Hiçbir veri silinmedi. Destek ile iletişime geçin."
      : "The business data cannot be safely removed with the current schema. No data was deleted. Contact support.",
    scope_conflict: tr ? "İşletme verilerindeki sahiplik uyuşmazlığı silmeyi engelliyor. Hiçbir veri silinmedi. Destek ile iletişime geçin."
      : "Conflicting business ownership prevents deletion. No data was deleted. Contact support.",
    business_busy: tr ? "Aktif bir veri işi veya kilit kaydı silmeyi engelliyor. Hiçbir veri silinmedi. İşler kapandığında yeniden deneyin."
      : "Active data work or a lease prevents deletion. No data was deleted. Try again after the work is closed.",
    control_reference_in_use: tables.includes("sync_runtime_instances")
      ? tr ? "İşletme güncel canlı yapılandırmada referans alınıyor. İlgili yapılandırma referansı kaldırılmadan silinemez. İşletme ve veritabanı kayıtları korundu."
        : "A current runtime configuration references this business. Remove that configuration reference before deleting. The business and database records were preserved."
      : tr ? "Son 5 dakika içinde çalışan bir worker bu işletmeye işaret ediyor. İşletme ve veritabanı kayıtları korundu; iş kapandıktan sonra yeniden deneyin."
        : "A running worker seen within the last 5 minutes references this business. The business and database records were preserved; retry after the work is closed.",
    external_cleanup_required: tr ? "İşletme erişime kapalı. Arşiv veya dosya temizliği doğrulanamadı; uygulama sahibinin müdahalesi gerekiyor."
      : "Business access is closed. Archive or file cleanup could not be verified; application-owner intervention is required.",
    interrupted: tr ? "İşletme erişime kapalı. Arka plan temizliği tekrar tekrar kesildi; uygulama sahibi işi yeniden denemeli."
      : "Business access is closed. Background cleanup was repeatedly interrupted; the application owner must retry the job.",
  };
  return messages[code] ?? (tr ? "İşletme silme sonucu doğrulanamadı. Listeyi yenileyerek işletmenin durumunu kontrol edin."
    : "Business deletion could not be confirmed. Refresh the business list to check its status.");
}
