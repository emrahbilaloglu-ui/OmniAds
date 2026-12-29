import type { DbClient } from "@/lib/db";

export const NATIVE_PUBLICATION_OBSERVATION_CONTRACT = "native-selected-publication.v1";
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

// Every active pointer in the account range is visible to the classifier,
// including inconsistent refs. Filtering those before the joins would hide a
// broken chain as an absent date. The three surfaces use the run's account
// manifest. Publication timestamps bound admissibility without making a
// clock-only republish a new source identity.
export const READ_NATIVE_PUBLICATION_OBSERVATION_SQL = `
WITH scope AS MATERIALIZED (
  SELECT b.business_id, b.provider_account_ref_id, b.provider_account_id,
    $4::date AS as_of_date, $5::timestamptz AS cutoff
  FROM business_provider_accounts b
  JOIN provider_accounts a ON a.id = b.provider_account_ref_id
    AND a.provider = b.provider AND a.external_account_id = b.provider_account_id
  WHERE b.business_id = $1::text AND b.provider = 'meta' AND b.is_selected
    AND b.provider_account_ref_id = $2::uuid AND b.provider_account_id = $3::text
), surfaces(surface, ordinal) AS (
  VALUES ('campaign_daily', 1), ('adset_daily', 2), ('ad_daily', 3)
), pointers AS MATERIALIZED (
  SELECT p.* FROM scope s
  JOIN meta_authoritative_publication_pointers p ON p.business_id = s.business_id
    AND p.provider_account_id = s.provider_account_id AND p.day BETWEEN s.as_of_date - 89 AND s.as_of_date
  JOIN surfaces g ON g.surface = p.surface
), timezone_names AS MATERIALIZED (
  SELECT name FROM pg_timezone_names
), chain AS (
  SELECT s.business_id, s.provider_account_ref_id, s.provider_account_id, s.as_of_date,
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
        AND (v.manifest_id IS NULL OR (m.business_id = s.business_id AND m.business_ref_id::text = s.business_id
          AND m.provider_account_ref_id = s.provider_account_ref_id AND m.provider_account_id = s.provider_account_id
          AND m.day = p.day AND m.surface = 'account_daily' AND m.run_id = v.source_run_id
          AND m.created_at <= s.cutoff AND m.updated_at <= s.cutoff)) THEN 'provisional'
      WHEN coalesce(v.state = 'finalized_verified' AND v.truth_state = 'finalized'
        AND v.validation_status = 'passed' AND v.status = 'published' AND v.staged_row_count >= 0
        AND m.business_id = s.business_id AND m.business_ref_id::text = s.business_id
        AND m.provider_account_ref_id = s.provider_account_ref_id AND m.provider_account_id = s.provider_account_id
        AND m.day = p.day AND m.surface = 'account_daily' AND m.run_id = v.source_run_id
        AND m.fetch_status = 'completed' AND tz.name IS NOT NULL
        AND m.created_at <= s.cutoff AND m.updated_at <= s.cutoff AND m.completed_at <= v.published_at
        AND m.completed_at >= ((p.day + 1)::timestamp AT TIME ZONE tz.name), false) THEN 'finalized'
      ELSE 'invalid'
    END AS state,
    p.id AS pointer_id, v.id AS slice_id, m.id AS manifest_id,
    jsonb_build_array(v.source_run_id, v.candidate_version, v.state, v.truth_state, v.validation_status,
      v.status, v.staged_row_count, encode(float8send(v.aggregated_spend), 'hex'), v.validation_summary,
      p.publication_reason = 'manifest_rebind_repair', m.run_id,
      m.surface, m.account_timezone, m.source_kind, m.source_window_kind, m.fetch_status,
      m.fresh_start_applied, m.checkpoint_reset_applied, m.raw_snapshot_watermark,
      encode(float8send(m.source_spend), 'hex'), m.validation_basis_version, m.meta_json) AS proof
  FROM scope s CROSS JOIN surfaces g CROSS JOIN generate_series(0, 89) AS offset_days(n)
  LEFT JOIN pointers p ON p.day = s.as_of_date - offset_days.n AND p.surface = g.surface
  LEFT JOIN meta_authoritative_slice_versions v ON v.id = p.active_slice_version_id
  LEFT JOIN meta_authoritative_source_manifests m ON m.id = v.manifest_id
  LEFT JOIN timezone_names tz ON tz.name = m.account_timezone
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
SELECT jsonb_agg(jsonb_build_object('surface', surface, 'finalized', finalized,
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
