import type { DbClient } from "@/lib/db";
import { AD_DECISION_EVALUATION_CONTRACT_VERSION } from "../evaluation-store";
import { NATIVE_AD_ENGINE_VERSION } from "../types";
import {
  NATIVE_AD_DECISION_REUSE_ATTEMPT_JOB_NAME,
  nativeGenerationReuseSlotStartSql,
  nativeReuseCompletionReadSql,
} from "./native-decision-reuse";

export const NATIVE_PUBLICATION_OBSERVATION_CONTRACT = "native-selected-publication.v3";
export const NATIVE_PUBLICATION_SURFACES = ["campaign_daily", "adset_daily", "ad_daily"] as const;
type PublicationSurface = (typeof NATIVE_PUBLICATION_SURFACES)[number];

export type NativePublicationScope = {
  businessId: string;
  providerAccountRefId: string;
  providerAccountId: string;
  asOfDate: string;
  cutoff: string;
};

type SurfaceCoverage = {
  surface: PublicationSurface;
  finalized: number;
  absent: number;
  provisional: number;
  invalid: number;
};

export type NativePublicationObservation = {
  contractVersion: typeof NATIVE_PUBLICATION_OBSERVATION_CONTRACT;
  status: "observed" | "unavailable";
  fingerprint: string | null;
  surfaces: SurfaceCoverage[];
};

export const nativePublicationReceiptsEnabled = () =>
  process.env.ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED === "true";

export const nativePublicationReadGateEnabled = () =>
  process.env.ENGINE_V3_NATIVE_PUBLICATION_READ_GATE_ENABLED === "true";

export const nativePublicationActionGateEnabled = () =>
  process.env.ENGINE_V3_NATIVE_PUBLICATION_ACTION_GATE_ENABLED === "true";

export type NativePublicationReadRefusal =
  | "native_publication_unavailable"
  | "native_publication_unverified"
  | "native_publication_changed";

type NativePublicationReadScope = Omit<NativePublicationScope, "cutoff"> & { jobRunId: string };

export type NativePublicationActionRefusal = NativePublicationReadRefusal | "native_publication_lineage_mismatch";

export function isNativePublicationActionRefusal(value: unknown): value is NativePublicationActionRefusal {
  return value === "native_publication_unavailable" || value === "native_publication_unverified" ||
    value === "native_publication_changed" || value === "native_publication_lineage_mismatch";
}

export type NativePublicationActionScope = NativePublicationReadScope & {
  snapshotId: string;
  evaluationId: string;
  adId: string;
  inputHash: string;
  decisionHash: string;
};

type SelectedCalibrationBatch = {
  providerAccountRefId: string;
  providerAccountId: string;
  batchId: string;
  batchInputManifestHash: string;
  sourceManifestHash: string;
  batchCellSetHash: string;
};

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const record = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : null;

function readCoverage(value: unknown): SurfaceCoverage[] | null {
  if (!Array.isArray(value) || value.length !== NATIVE_PUBLICATION_SURFACES.length) return null;
  for (const [index, coverage] of value.entries()) {
    const entry = record(coverage);
    if (entry?.surface !== NATIVE_PUBLICATION_SURFACES[index]) return null;
    const counts = [entry.finalized, entry.absent, entry.provisional, entry.invalid];
    if (!counts.every((count) => typeof count === "number" && Number.isInteger(count) && count >= 0) ||
      (counts as number[]).reduce((total, count) => total + count, 0) !== 90) return null;
  }
  return value as SurfaceCoverage[];
}

function readObservedFingerprint(value: unknown): string | null {
  const source = record(value);
  if (source?.contractVersion !== NATIVE_PUBLICATION_OBSERVATION_CONTRACT || source.status !== "observed" ||
    !isDigest(source.fingerprint)) return null;
  const surfaces = readCoverage(source.surfaces);
  return surfaces?.every((item) => item.invalid === 0 && item.finalized > 0) ? source.fingerprint : null;
}

// A later calibration run can attest an immutable batch it reused. Match the
// selected batch and its frozen hashes, rather than the batch's minting job or
// the account's latest successful job alone. This is a diagnostic receipt.
export function compareNativePublicationWithCalibration(
  observation: NativePublicationObservation,
  selected: SelectedCalibrationBatch | null,
  batches: unknown,
) {
  const currentFingerprint = readObservedFingerprint(observation);
  if (!currentFingerprint) return "source_unavailable";
  if (!selected || !Array.isArray(batches)) return "calibration_unverified";
  const scopeMatches = batches.map(record).filter((row) =>
    row?.provider_account_ref_id === selected.providerAccountRefId || row?.provider_account_id === selected.providerAccountId);
  const [batch] = scopeMatches;
  if (scopeMatches.length !== 1 || batch?.provider_account_ref_id !== selected.providerAccountRefId ||
    batch?.provider_account_id !== selected.providerAccountId || batch?.batch_id !== selected.batchId ||
    !isDigest(batch.generation_content_hash) || !isDigest(selected.batchInputManifestHash) ||
    !isDigest(selected.sourceManifestHash) || !isDigest(selected.batchCellSetHash) ||
    batch.input_manifest_hash !== selected.batchInputManifestHash || batch.source_manifest_hash !== selected.sourceManifestHash ||
    batch.cell_set_hash !== selected.batchCellSetHash) return "calibration_unverified";
  const previousFingerprint = readObservedFingerprint(batch.source_publication);
  if (!previousFingerprint) return "calibration_unverified";
  return previousFingerprint === currentFingerprint ? "matched" : "publication_changed";
}

function dailyFactOwnershipSql(surface: PublicationSurface): string {
  // Decision config reads use text ownership; the calibration Campaign and
  // AdSet joins use the physical binding. Inspect both routes to those rows.
  // The account/date bounds apply before aggregating to day and surface.
  const businessScope = surface === "ad_daily" ? "fact.business_id = metadata.business_id" : `
      (fact.business_id = metadata.business_id OR (fact.business_ref_id = metadata.business_id::uuid
        AND fact.provider_account_ref_id = metadata.provider_account_ref_id))`;
  const entityKey = surface === "campaign_daily" ? "campaign_id" : "adset_id";
  // Today views store daily parent rows without publication lineage. A row
  // with this shape can be excluded only on the account's open date and only
  // if neither native daily join can reach it. Keep all Ad rows as potential
  // witnesses, including rows outside the readers' state and clock filters.
  const excludeUnconsumedOpenParent = surface === "ad_daily" ? "" : `
        AND NOT coalesce((metadata.state IN ('absent', 'provisional')
          AND metadata.day = metadata.local_open_day
          AND fact.business_id = metadata.business_id AND fact.business_ref_id = metadata.business_id::uuid
          AND fact.provider_account_ref_id = metadata.provider_account_ref_id
          AND nullif(btrim(fact.account_timezone), '') = metadata.assigned_timezone
          AND fact.truth_state = 'finalized' AND fact.validation_status = 'passed'
          AND fact.source_run_id IS NULL AND fact.source_snapshot_id IS NULL AND fact.finalized_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM open_ad_parent_keys ad WHERE ad.${entityKey} = fact.${entityKey})), false)`;
  return `
    SELECT metadata.surface, metadata.day, stored.fact_count, stored.owns_facts
    FROM metadata_chain metadata
    CROSS JOIN LATERAL (
      SELECT count(*) AS fact_count, bool_and(coalesce(fact.business_id = metadata.business_id
        AND fact.business_ref_id = metadata.business_id::uuid AND fact.provider_account_ref_id = metadata.provider_account_ref_id
        AND fact.source_run_id = metadata.source_run_id AND nullif(btrim(fact.account_timezone), '') = metadata.manifest_timezone
        AND fact.truth_state = 'finalized' AND fact.validation_status = 'passed'
        AND fact.created_at <= metadata.slice_published_at AND fact.updated_at <= metadata.slice_published_at
        AND fact.finalized_at <= metadata.slice_published_at, false)) AS owns_facts
      FROM meta_${surface} fact
      WHERE fact.provider_account_id = metadata.provider_account_id AND fact.date = metadata.day AND ${businessScope}
        ${excludeUnconsumedOpenParent}
    ) stored
    WHERE metadata.surface = '${surface}' AND metadata.state <> 'invalid'`;
}

// Every active pointer in the account range is visible to the classifier,
// including inconsistent refs. Filtering those before the joins would hide a
// broken chain as an absent date. The three surfaces use the run's account
// manifest. Publication timestamps bound admissibility without making a
// clock-only republish a new source identity. The materialized manifest proof
// hashes the canonical fields once per scoped manifest in this statement.
export const READ_NATIVE_PUBLICATION_OBSERVATION_SQL = `
WITH timezone_names AS MATERIALIZED (
  SELECT name FROM pg_timezone_names
), scope AS MATERIALIZED (
  SELECT b.business_id, b.provider_account_ref_id, b.provider_account_id,
    $4::date AS as_of_date, coalesce($5::timestamptz, statement_timestamp()) AS cutoff,
    nullif(btrim(a.timezone), '') AS assigned_timezone,
    (coalesce($5::timestamptz, statement_timestamp()) AT TIME ZONE assigned_tz.name)::date AS local_open_day
  FROM business_provider_accounts b
  JOIN provider_accounts a ON a.id = b.provider_account_ref_id
    AND a.provider = b.provider AND a.external_account_id = b.provider_account_id
  LEFT JOIN timezone_names assigned_tz ON assigned_tz.name = nullif(btrim(a.timezone), '')
  WHERE b.business_id = $1::text AND b.provider = 'meta' AND b.is_selected
    AND b.provider_account_ref_id = $2::uuid AND b.provider_account_id = $3::text
), open_ad_parent_keys AS MATERIALIZED (
  SELECT DISTINCT ad.campaign_id, ad.adset_id
  FROM scope s JOIN meta_ad_daily ad ON ad.business_id = s.business_id
    AND ad.provider_account_id = s.provider_account_id AND ad.date = s.local_open_day
  WHERE s.local_open_day BETWEEN s.as_of_date - 89 AND s.as_of_date
), surfaces(surface, ordinal) AS (
  VALUES ('campaign_daily', 1), ('adset_daily', 2), ('ad_daily', 3)
), pointers AS MATERIALIZED (
  SELECT p.* FROM scope s
  JOIN meta_authoritative_publication_pointers p ON p.business_id = s.business_id
    AND p.provider_account_id = s.provider_account_id AND p.day BETWEEN s.as_of_date - 89 AND s.as_of_date
  JOIN surfaces g ON g.surface = p.surface
), active_slices AS MATERIALIZED (
  SELECT v.id, v.business_id, v.business_ref_id, v.provider_account_id, v.provider_account_ref_id,
    v.day, v.surface, v.source_run_id, v.created_at, v.published_at, v.updated_at, v.state, v.truth_state,
    v.status, v.manifest_id, v.validation_status, v.staged_row_count, v.candidate_version,
    v.aggregated_spend, v.validation_summary
  FROM meta_authoritative_slice_versions v
  JOIN (SELECT DISTINCT active_slice_version_id FROM pointers) ids ON ids.active_slice_version_id = v.id
), manifest_proofs AS MATERIALIZED (
  SELECT m.id, m.day, m.account_timezone, m.run_id, m.fetch_status, m.completed_at,
    encode(sha256(convert_to(jsonb_build_array(m.run_id, m.surface, m.account_timezone, m.source_kind,
      m.source_window_kind, m.fetch_status, m.fresh_start_applied, m.checkpoint_reset_applied,
      m.raw_snapshot_watermark, encode(float8send(m.source_spend), 'hex'), m.validation_basis_version,
      m.meta_json)::text, 'UTF8')), 'hex') AS manifest_digest
  FROM meta_authoritative_source_manifests m
  JOIN (SELECT DISTINCT manifest_id FROM active_slices WHERE manifest_id IS NOT NULL) ids ON ids.manifest_id = m.id
  JOIN scope s ON m.business_id = s.business_id AND m.business_ref_id::text = s.business_id
    AND m.provider_account_ref_id = s.provider_account_ref_id AND m.provider_account_id = s.provider_account_id
    AND m.day BETWEEN s.as_of_date - 89 AND s.as_of_date AND m.surface = 'account_daily'
    AND m.created_at <= s.cutoff AND m.updated_at <= s.cutoff
), metadata_chain AS MATERIALIZED (
  SELECT s.business_id, s.provider_account_ref_id, s.provider_account_id, s.as_of_date, s.cutoff,
    s.assigned_timezone, s.local_open_day, tz.name AS manifest_timezone,
    g.surface, g.ordinal, (s.as_of_date - offset_days.n)::date AS day,
    CASE
      WHEN p.id IS NULL THEN 'absent'
      WHEN NOT coalesce(p.business_ref_id::text = s.business_id
        AND p.provider_account_ref_id = s.provider_account_ref_id
        AND v.business_id = s.business_id AND v.business_ref_id::text = s.business_id
        AND v.provider_account_id = s.provider_account_id AND v.provider_account_ref_id = s.provider_account_ref_id
        AND v.day = p.day AND v.surface = p.surface AND v.source_run_id = p.published_by_run_id
        AND nullif(btrim(v.source_run_id), '') IS NOT NULL
        AND p.created_at <= p.published_at AND p.published_at <= s.cutoff AND p.updated_at <= s.cutoff
        AND v.created_at <= v.published_at AND v.published_at <= p.published_at AND v.updated_at <= s.cutoff, false)
        THEN 'invalid'
      WHEN v.state = 'live' AND v.truth_state <> 'finalized' AND v.status = 'published'
        AND (v.manifest_id IS NULL OR (m.day = p.day AND m.run_id = v.source_run_id)) THEN 'provisional'
      WHEN coalesce(v.state = 'finalized_verified' AND v.truth_state = 'finalized'
        AND v.validation_status = 'passed' AND v.status = 'published' AND v.staged_row_count >= 0
        AND m.day = p.day AND m.run_id = v.source_run_id
        AND m.fetch_status = 'completed' AND tz.name IS NOT NULL
        AND m.completed_at <= v.published_at
        AND m.completed_at >= ((p.day + 1)::timestamp AT TIME ZONE tz.name), false) THEN 'finalized'
      ELSE 'invalid'
    END AS state,
    p.id AS pointer_id, v.id AS slice_id, m.id AS manifest_id,
    v.source_run_id, v.published_at AS slice_published_at, v.staged_row_count,
    jsonb_build_array(v.source_run_id, v.candidate_version, v.state, v.truth_state, v.validation_status,
      v.status, v.staged_row_count, encode(float8send(v.aggregated_spend), 'hex'), v.validation_summary,
      p.publication_reason = 'manifest_rebind_repair', m.manifest_digest) AS proof
  FROM scope s CROSS JOIN surfaces g CROSS JOIN generate_series(0, 89) AS offset_days(n)
  LEFT JOIN pointers p ON p.day = s.as_of_date - offset_days.n AND p.surface = g.surface
  LEFT JOIN active_slices v ON v.id = p.active_slice_version_id
  LEFT JOIN manifest_proofs m ON m.id = v.manifest_id
  LEFT JOIN timezone_names tz ON tz.name = m.account_timezone
), fact_ownership AS MATERIALIZED (
  ${NATIVE_PUBLICATION_SURFACES.map(dailyFactOwnershipSql).join("\n    UNION ALL\n")}
), chain AS MATERIALIZED (
  SELECT metadata.business_id, metadata.provider_account_ref_id, metadata.provider_account_id,
    metadata.as_of_date, metadata.cutoff, metadata.assigned_timezone, metadata.manifest_timezone,
    metadata.surface, metadata.ordinal, metadata.day, metadata.pointer_id, metadata.slice_id, metadata.manifest_id,
    metadata.proof,
    CASE
      WHEN metadata.state = 'finalized' AND (
        coalesce(facts.fact_count, 0) <> metadata.staged_row_count OR NOT coalesce(facts.owns_facts, true)
      ) THEN 'invalid'
      -- Provisional/absent coverage can describe an empty day. Its facts
      -- cannot lend authority to a finalized calibration or decision.
      WHEN metadata.state IN ('provisional', 'absent') AND facts.fact_count > 0 THEN 'invalid'
      ELSE metadata.state
    END AS state
  FROM metadata_chain metadata
  LEFT JOIN fact_ownership facts ON facts.surface = metadata.surface AND facts.day = metadata.day
), closed_scope AS (
  SELECT min(as_of_date) AS as_of_date, min(cutoff) AS cutoff,
    min(manifest_timezone) FILTER (WHERE state = 'finalized') AS timezone
  FROM chain
  HAVING count(DISTINCT manifest_timezone) FILTER (WHERE state = 'finalized') = 1
    AND (min(assigned_timezone) IS NULL OR min(assigned_timezone) = min(manifest_timezone) FILTER (WHERE state = 'finalized'))
), closed_days AS (
  SELECT chain.day,
    count(*) = 3 AND bool_and(state = 'finalized') AND count(DISTINCT manifest_id) = 1 AS complete
  FROM chain CROSS JOIN closed_scope scope
  WHERE chain.day <= least(scope.as_of_date, (scope.cutoff AT TIME ZONE scope.timezone)::date - 1)
  GROUP BY chain.day
), per_surface AS (
  SELECT business_id, provider_account_ref_id, provider_account_id, as_of_date, surface, ordinal,
    count(*) FILTER (WHERE state = 'finalized')::int AS finalized,
    count(*) FILTER (WHERE state = 'absent')::int AS absent,
    count(*) FILTER (WHERE state = 'provisional')::int AS provisional,
    count(*) FILTER (WHERE state = 'invalid')::int AS invalid,
    jsonb_agg(jsonb_build_array(to_char(day,'YYYY-MM-DD'), state,
      CASE WHEN state IN ('finalized', 'provisional') THEN jsonb_build_array(pointer_id, slice_id, manifest_id, proof) END)
      ORDER BY day) AS identity
  FROM chain
  GROUP BY business_id, provider_account_ref_id, provider_account_id, as_of_date, surface, ordinal
)
SELECT (SELECT count(*) > 0 AND coalesce(bool_and(complete), false) FROM closed_days) AS complete_closed_coverage,
  jsonb_agg(jsonb_build_object('surface', surface, 'finalized', finalized,
    'absent', absent, 'provisional', provisional, 'invalid', invalid) ORDER BY ordinal) AS surfaces,
  CASE WHEN count(*) = 3 AND bool_and(finalized > 0 AND invalid = 0) THEN
    encode(sha256(convert_to(jsonb_build_array('${NATIVE_PUBLICATION_OBSERVATION_CONTRACT}', business_id,
      provider_account_ref_id, provider_account_id, to_char(as_of_date,'YYYY-MM-DD'),
      jsonb_agg(jsonb_build_array(surface, identity) ORDER BY ordinal))::text,'UTF8')), 'hex') END AS fingerprint
FROM per_surface
GROUP BY business_id, provider_account_ref_id, provider_account_id, as_of_date
`;

export async function readNativePublicationObservation(
  db: DbClient,
  scope: NativePublicationScope,
): Promise<NativePublicationObservation> {
  const rows = await db.query<{ surfaces: unknown; fingerprint: string | null }>(
    READ_NATIVE_PUBLICATION_OBSERVATION_SQL,
    [scope.businessId, scope.providerAccountRefId, scope.providerAccountId, scope.asOfDate, scope.cutoff],
  );
  const [row] = rows;
  const surfaces = (rows.length === 1 ? readCoverage(row?.surfaces) : null) ?? [];
  const fingerprint = surfaces.length > 0 && surfaces.every((item) => item.invalid === 0 && item.finalized > 0) &&
    isDigest(row?.fingerprint) ? row.fingerprint : null;
  return { contractVersion: NATIVE_PUBLICATION_OBSERVATION_CONTRACT, status: fingerprint ? "observed" : "unavailable", fingerprint, surfaces };
}

const NATIVE_DECISION_JOB = "engine_v3_native_ad_decisions_shadow_job";
const NATIVE_CALIBRATION_JOB = "engine_v3_native_ad_calibration_shadow_job";
const UUID_TEXT = "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$";
const uuidText = new RegExp(UUID_TEXT);

// This last read observes the current pointers and original receipts together.
// A later request may see a different committed publication. This query
// grants neither action authority nor a reservation on that later state.
const READ_NATIVE_PUBLICATION_FACTS_SQL = `
WITH publication AS MATERIALIZED (${READ_NATIVE_PUBLICATION_OBSERVATION_SQL}),
generation AS (
  SELECT d.* FROM engine_v3_job_runs d
  WHERE d.id = $6::uuid AND d.business_ref_id = $1::uuid AND d.business_id = $1::text
    AND d.as_of_date = $4::date AND d.engine_version = $7 AND d.job_name = '${NATIVE_DECISION_JOB}'
    AND d.status = 'success' AND d.started_at <= statement_timestamp() AND d.finished_at <= statement_timestamp()
), latest AS (
  SELECT run.* FROM engine_v3_job_runs run
  WHERE run.business_ref_id = $1::uuid AND run.business_id = $1::text
    AND run.job_name IN ('${NATIVE_DECISION_JOB}', '${NATIVE_AD_DECISION_REUSE_ATTEMPT_JOB_NAME}')
    AND run.as_of_date BETWEEN $4::date AND (statement_timestamp() AT TIME ZONE 'UTC')::date
    AND run.started_at <= statement_timestamp() AND run.status <> 'running'
    AND NOT (run.status = 'skipped' AND coalesce(run.error_message, '') ILIKE 'Advisory lock not acquired%'
      AND EXISTS (SELECT 1 FROM engine_v3_job_runs holder
        WHERE holder.business_ref_id = run.business_ref_id AND holder.business_id = run.business_id
          AND holder.job_name = run.job_name AND holder.as_of_date = run.as_of_date AND holder.id <> run.id
          AND holder.status IN ('success', 'failed') AND holder.started_at <= coalesce(run.finished_at,run.started_at)
          AND holder.finished_at BETWEEN run.started_at AND statement_timestamp()))
  ORDER BY run.as_of_date DESC, run.started_at DESC, run.id DESC LIMIT 1
), current_generation AS (
  SELECT g.* FROM generation g CROSS JOIN latest
  WHERE latest.id = g.id OR (latest.job_name = '${NATIVE_AD_DECISION_REUSE_ATTEMPT_JOB_NAME}' AND EXISTS (
    ${nativeReuseCompletionReadSql([
      "g.id", "latest.id", "$1", "$7", nativeGenerationReuseSlotStartSql("latest.started_at"),
      "statement_timestamp()", `'${AD_DECISION_EVALUATION_CONTRACT_VERSION}'`, "latest.dependency_run_id",
    ])}
  ))
), scoped_receipts AS (
  SELECT g.id, g.dependency_run_id,
    ARRAY(SELECT r FROM jsonb_array_elements(CASE
      WHEN jsonb_typeof(g.error_json#>'{metadata,source_publication_receipts}') = 'array'
      THEN g.error_json#>'{metadata,source_publication_receipts}' ELSE '[]'::jsonb END) r
      WHERE r->>'provider_account_ref_id' = $2::text OR r->>'provider_account_id' = $3) AS decision_receipts,
    ARRAY(SELECT r FROM jsonb_array_elements(CASE
      WHEN jsonb_typeof(g.error_json#>'{metadata,hydration_receipts}') = 'array'
      THEN g.error_json#>'{metadata,hydration_receipts}' ELSE '[]'::jsonb END) r
      WHERE r->>'provider_account_ref_id' = $2::text OR r->>'provider_account_id' = $3) AS hydration_receipts
  FROM current_generation g
), scoped_batch AS (
  SELECT sr.*, run.error_json#>'{metadata,batches}' AS calibration_receipts,
    b.id AS calibration_batch_id, b.generation_content_hash AS generation_hash, b.input_manifest_hash AS input_hash,
    b.source_manifest_hash AS source_hash, b.cell_set_hash AS cell_hash
  FROM scoped_receipts sr
  JOIN engine_v3_job_runs run ON run.id = sr.dependency_run_id
    AND run.business_ref_id = $1::uuid AND run.business_id = $1::text AND run.as_of_date = $4::date
    AND run.engine_version = $7 AND run.job_name = '${NATIVE_CALIBRATION_JOB}' AND run.status = 'success'
    AND run.started_at <= statement_timestamp() AND run.finished_at <= statement_timestamp()
  JOIN engine_v3_ad_account_calibration_batches b ON b.id = CASE
      WHEN sr.decision_receipts[1]->>'calibration_batch_id' ~ '${UUID_TEXT}'
      THEN (sr.decision_receipts[1]->>'calibration_batch_id')::uuid END
    AND b.business_ref_id = $1::uuid AND b.business_id = $1::text AND b.provider = 'meta'
    AND b.provider_account_ref_id = $2::uuid AND b.provider_account_id = $3 AND b.as_of_date = $4::date
    AND b.engine_version = $7 AND b.completeness_status = 'complete' AND b.completed_at <= run.finished_at
), scope_ownership AS (
  SELECT b.id, count(s.id)::int AS snapshot_count, count(c.id)::int AS calibrated_count,
    bool_and(s.job_run_id = b.id AND (s.calibration_row_id IS NULL OR c.id IS NOT NULL)) AS owns_scope
  FROM scoped_batch b
  JOIN engine_v3_ad_decision_snapshots_daily s ON s.business_ref_id = $1::uuid AND s.business_id = $1::text
    AND s.provider_account_ref_id = $2::uuid AND s.provider_account_id = $3 AND s.as_of_date = $4::date
    AND s.engine_version = $7 AND s.scope_type = 'account' AND s.scope_id = $3
    AND s.decision_entity_type = 'ad' AND s.decision_entity_id = s.ad_id
  LEFT JOIN engine_v3_ad_account_calibration_daily c ON c.id = s.calibration_row_id AND c.batch_id = b.calibration_batch_id
    AND c.business_ref_id = s.business_ref_id AND c.provider_account_ref_id = s.provider_account_ref_id
    AND c.provider_account_id = s.provider_account_id AND c.as_of_date = s.as_of_date AND c.engine_version = s.engine_version
  GROUP BY b.id
)
SELECT p.*, sr.dependency_run_id::text, sr.decision_receipts, sr.hydration_receipts,
  b.calibration_receipts, b.calibration_batch_id::text, b.generation_hash, b.input_hash, b.source_hash, b.cell_hash,
  o.snapshot_count, o.calibrated_count, o.owns_scope
FROM publication p LEFT JOIN scoped_receipts sr ON true
LEFT JOIN scoped_batch b ON b.id = sr.id LEFT JOIN scope_ownership o ON o.id = sr.id
`;

function observedFingerprintSql(source: string) {
  return `(SELECT item->>'fingerprint' FROM (VALUES (${source})) AS stored(item)
    WHERE item->>'contractVersion' = '${NATIVE_PUBLICATION_OBSERVATION_CONTRACT}' AND item->>'status' = 'observed'
      AND jsonb_typeof(item->'fingerprint') = 'string' AND item->>'fingerprint' ~ '^[a-f0-9]{64}$'
      AND (SELECT count(*) = 3 AND coalesce(bool_and(
        entry->>'surface' = (ARRAY['campaign_daily','adset_daily','ad_daily'])[ordinal::int]
        AND counts.valid = 4 AND counts.total = 90 AND counts.finalized > 0 AND counts.invalid = 0), false)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item->'surfaces') = 'array'
        THEN item->'surfaces' ELSE '[]'::jsonb END) WITH ORDINALITY AS surface(entry, ordinal)
      CROSS JOIN LATERAL (
        SELECT count(amount) AS valid, sum(amount) AS total,
          max(amount) FILTER (WHERE key = 'finalized') AS finalized,
          max(amount) FILTER (WHERE key = 'invalid') AS invalid
        FROM (SELECT key, CASE WHEN jsonb_typeof(entry->key) = 'number' AND entry->>key ~ '^[0-9]{1,2}$'
          THEN (entry->>key)::int END AS amount
          FROM unnest(ARRAY['finalized','absent','provisional','invalid']) AS fields(key)) coverage
      ) counts))`;
}

/** Compare one selected account's observation in the scheduler statement.
 * SQL expressions come from the caller's typed rows and bound parameters. */
export function nativeCalibrationPublicationMatchesSql(scope: NativePublicationScope, receipt: string): string {
  const parameters = [scope.businessId, scope.providerAccountRefId, scope.providerAccountId, scope.asOfDate, scope.cutoff];
  const observation = READ_NATIVE_PUBLICATION_OBSERVATION_SQL.replace(/\$(\d+)\b/g,
    (_whole, index: string) => `(${parameters[Number(index) - 1]})`);
  return `(SELECT count(*) = 1 AND coalesce(bool_and(
      ${observedFingerprintSql(receipt)} = publication.fingerprint), false)
    FROM (${observation}) publication)`;
}

// One decision for both the reader and the write statement. Returning a
// typed refusal in SQL keeps a preflight read and an atomic claim from
// disagreeing about the shape or completeness of the same receipt.
export const VERIFY_NATIVE_PUBLICATION_READ_SQL = `
WITH facts AS (${READ_NATIVE_PUBLICATION_FACTS_SQL}), qualified AS (
  SELECT facts.*, decision_receipts[1] AS decision, hydration_receipts[1] AS hydration,
    CASE WHEN calibration.count = 1 THEN calibration.receipt END AS calibration
  FROM facts LEFT JOIN LATERAL (
    SELECT count(*) AS count, (array_agg(item))[1] AS receipt
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(facts.calibration_receipts) = 'array'
      THEN facts.calibration_receipts ELSE '[]'::jsonb END) item
    WHERE item->>'provider_account_ref_id' = $2::text OR item->>'provider_account_id' = $3
  ) calibration ON true
), proofs AS (
  SELECT qualified.*,
    ${observedFingerprintSql("decision->'source_publication'")} AS bound_publication,
    ${observedFingerprintSql("calibration->'source_publication'")} AS calibrated_publication
  FROM qualified
)
SELECT CASE
  WHEN fingerprint IS NULL THEN 'native_publication_unavailable'
  WHEN NOT coalesce(
    cardinality(decision_receipts) = 1 AND cardinality(hydration_receipts) = 1
    AND decision->>'provider_account_ref_id' = $2::text AND decision->>'provider_account_id' = $3
    AND hydration->>'provider_account_ref_id' = $2::text AND hydration->>'provider_account_id' = $3
    AND calibration->>'provider_account_ref_id' = $2::text AND calibration->>'provider_account_id' = $3
    AND decision->>'status' = 'matched' AND decision->>'calibration_run_id' = dependency_run_id
    AND decision->>'calibration_batch_id' = calibration_batch_id
    AND hydration->'authoritative_for_prune' = 'true'::jsonb
    AND jsonb_typeof(hydration->'expected_manifest_hash') = 'string'
    AND hydration->>'expected_manifest_hash' ~ '^[a-f0-9]{64}$'
    AND hydration->'hydrated_manifest_hash' = hydration->'expected_manifest_hash'
    AND hydration->'hydrated_ad_count' = to_jsonb(snapshot_count)
    AND hydration->'expected_ad_count' = to_jsonb(snapshot_count) AND owns_scope AND calibrated_count > 0
    AND calibration->>'batch_id' = calibration_batch_id AND calibration->>'input_manifest_hash' = input_hash
    AND calibration->>'source_manifest_hash' = source_hash AND calibration->>'cell_set_hash' = cell_hash
    AND calibration->>'generation_content_hash' = generation_hash AND bound_publication = calibrated_publication,
    false) THEN 'native_publication_unverified'
  WHEN bound_publication <> fingerprint THEN 'native_publication_changed'
  WHEN complete_closed_coverage IS NOT TRUE THEN 'native_publication_unavailable'
  ELSE NULL::text END AS refusal
FROM proofs
`;

// Resolve the clicked tuple inside the same statement as the source proof.
// The optional gate adds a requirement to existing authorization predicates.
const VERIFY_NATIVE_PUBLICATION_ACTION_SQL = `
SELECT CASE WHEN current_setting('transaction_isolation') <> 'read committed' THEN 'native_publication_unavailable'
  WHEN generation_proof.refusal IS NOT NULL THEN generation_proof.refusal
  WHEN EXISTS (
    SELECT 1 FROM engine_v3_ad_decision_snapshots_daily s
    JOIN engine_v3_ad_decision_evaluations e ON e.id = s.evaluation_id AND e.job_run_id = s.job_run_id
      AND e.business_ref_id = s.business_ref_id AND e.provider_account_ref_id = s.provider_account_ref_id
      AND e.provider_account_id = s.provider_account_id AND e.ad_id = s.ad_id
      AND e.input_hash = s.input_hash AND e.decision_hash = s.decision_hash
    WHERE s.id = $8::uuid AND s.evaluation_id = $9::uuid AND s.ad_id = $10::text
      AND s.input_hash = $11::text AND s.decision_hash = $12::text AND s.job_run_id = $6::uuid
      AND s.business_ref_id = $1::uuid AND s.business_id = $1::text
      AND s.provider_account_ref_id = $2::uuid AND s.provider_account_id = $3
      AND s.as_of_date = $4::date AND s.engine_version = $7
      AND s.scope_type = 'account' AND s.scope_id = $3
      AND s.decision_entity_type = 'ad' AND s.decision_entity_id = s.ad_id AND s.calibration_row_id IS NOT NULL
  ) THEN NULL::text ELSE 'native_publication_lineage_mismatch' END AS refusal
FROM (${VERIFY_NATIVE_PUBLICATION_READ_SQL}) generation_proof
`;

function bindNativePublicationSql(sql: string, input: NativePublicationReadScope | NativePublicationActionScope) {
  const parameters = [input.businessId, input.providerAccountRefId, input.providerAccountId, input.asOfDate,
    "NULL::timestamptz", input.jobRunId, `'${NATIVE_AD_ENGINE_VERSION}'::text`];
  if ("snapshotId" in input) parameters.push(input.snapshotId, input.evaluationId, input.adId, input.inputHash, input.decisionHash);
  // Capture outer expressions before entering the proof's own SQL aliases.
  // Text carried by a legacy row can be malformed. Refuse its scope locally
  // without turning one bad proposal into a cast error for the entire queue.
  const values = parameters.map((expression, index) => `(${expression}) AS value${index + 1}`).join(", ");
  const bindings = parameters.map((_, index) => {
    const number = index + 1;
    const value = `publication_values.value${number}`;
    if ([1, 2, 6, 8, 9].includes(number)) {
      return `CASE WHEN ${value}::text ~ '${UUID_TEXT}' THEN ${value}::text END AS arg${number}`;
    }
    if (number === 4) return `CASE WHEN pg_input_is_valid(${value}::text, 'date') THEN ${value}::date END AS arg${number}`;
    return `${value} AS arg${number}`;
  }).join(", ");
  const query = sql.replace(/\$(\d+)\b/g, (_whole, number: string) => `(publication_parameters.arg${number})`);
  return `(SELECT CASE WHEN count(*) = 1 THEN max(publication_result.refusal) ELSE 'native_publication_unavailable' END
    FROM (SELECT ${bindings} FROM (SELECT ${values}) publication_values) publication_parameters
    CROSS JOIN LATERAL (${query}) publication_result)`;
}

/** The expressions are supplied by query authors. Request values must be bound parameters. */
export function nativePublicationGenerationAllowedSql(expressions: NativePublicationReadScope): string {
  return `(current_setting('transaction_isolation') = 'read committed'
    AND ${bindNativePublicationSql(VERIFY_NATIVE_PUBLICATION_READ_SQL, expressions)} IS NULL)`;
}

/** The expressions are supplied by query authors. Request values must be bound parameters. */
export function nativePublicationActionAllowedSql(expressions: NativePublicationActionScope): string {
  return `(${nativePublicationActionRefusalSql(expressions)} IS NULL)`;
}

/** A null scalar is the positive observation. An empty query is unavailable. */
export function nativePublicationActionRefusalSql(expressions: NativePublicationActionScope): string {
  return bindNativePublicationSql(VERIFY_NATIVE_PUBLICATION_ACTION_SQL, expressions);
}

export async function verifyNativePublicationRead(
  db: DbClient,
  scope: NativePublicationReadScope,
): Promise<NativePublicationReadRefusal | null> {
  if (![scope.businessId, scope.providerAccountRefId, scope.jobRunId].every((value) => uuidText.test(value)) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(scope.asOfDate)) return "native_publication_unverified";
  const result = await readPublicationRefusal(db, VERIFY_NATIVE_PUBLICATION_READ_SQL, publicationReadParameters(scope));
  return result === "native_publication_lineage_mismatch" ? "native_publication_unverified" : result;
}

export async function verifyNativePublicationAction(
  db: DbClient,
  scope: NativePublicationActionScope,
): Promise<NativePublicationActionRefusal | null> {
  if (![scope.businessId, scope.providerAccountRefId, scope.jobRunId, scope.snapshotId, scope.evaluationId].every((value) => uuidText.test(value)) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(scope.asOfDate) || !scope.adId || !scope.providerAccountId ||
    !isDigest(scope.inputHash) || !isDigest(scope.decisionHash)) return "native_publication_lineage_mismatch";
  return readPublicationRefusal(db, VERIFY_NATIVE_PUBLICATION_ACTION_SQL,
    [...publicationReadParameters(scope), scope.snapshotId, scope.evaluationId, scope.adId, scope.inputHash, scope.decisionHash]);
}

function publicationReadParameters(scope: NativePublicationReadScope) {
  return [scope.businessId, scope.providerAccountRefId, scope.providerAccountId, scope.asOfDate, null, scope.jobRunId, NATIVE_AD_ENGINE_VERSION];
}

async function readPublicationRefusal(db: DbClient, sql: string, params: unknown[]): Promise<NativePublicationActionRefusal | null> {
  try {
    const rows = await db.query<{ refusal: unknown }>(sql, params);
    if (rows.length !== 1) return "native_publication_unavailable";
    const refusal = rows[0]?.refusal;
    if (refusal === null || isNativePublicationActionRefusal(refusal)) return refusal;
    return "native_publication_unavailable";
  } catch {
    return "native_publication_unavailable";
  }
}
