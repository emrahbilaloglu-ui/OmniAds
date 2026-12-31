/** Legacy job ledgers have no root FK. The INSERT must itself admit an
 * existing, non-hidden owner, not trust an earlier existence read. PostgreSQL
 * acquires the INSERT destination's writer lock before the root KEY SHARE,
 * matching erasure's destination-table-before-root exclusion. The lock lasts
 * for the actual job transaction (or the standalone skip receipt), so an
 * erased root cannot be followed by a new ledger row. */
export const LEGACY_JOB_RUN_OWNER_ADMISSION_SQL = `
  FROM public.businesses b
  WHERE b.id = $2::uuid AND NOT EXISTS (
    SELECT 1 FROM public.business_deletion_jobs j
    WHERE j.business_ref_id=b.id AND j.hidden_at IS NOT NULL
  )
  FOR KEY SHARE OF b
`;

export class LegacyJobOwnerAdmissionRefused extends Error {
  constructor() {
    super("Business removed or unavailable before job admission");
    this.name = "LegacyJobOwnerAdmissionRefused";
  }
}
