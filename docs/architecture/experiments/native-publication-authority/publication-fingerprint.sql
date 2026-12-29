-- Inert PG16 prototype, not a runtime migration. The selected account and input
-- cutoff are explicit. Capture this under the producer's REPEATABLE READ.
WITH scope AS MATERIALIZED (
 SELECT b.business_id, b.provider_account_ref_id, b.provider_account_id,
        $4::date AS as_of_date, $5::timestamptz AS cutoff
 FROM business_provider_accounts b JOIN provider_accounts a
 ON a.id=b.provider_account_ref_id AND a.provider=b.provider
 AND a.external_account_id=b.provider_account_id
 WHERE b.business_id=$1::text AND b.provider='meta' AND b.is_selected
 AND b.provider_account_ref_id=$2::uuid AND b.provider_account_id=$3::text
), pointer_rows AS MATERIALIZED (
 SELECT p.* FROM scope s JOIN meta_authoritative_publication_pointers p
 ON p.business_id=s.business_id AND p.provider_account_id=s.provider_account_id
 AND p.day BETWEEN s.as_of_date-89 AND s.as_of_date AND p.surface='ad_daily'
), spine AS MATERIALIZED (
 SELECT s.*, (s.as_of_date-89+n)::date AS day
 FROM scope s CROSS JOIN generate_series(0,89) n
), chains AS MATERIALIZED (
 SELECT d.day,d.business_id,d.provider_account_ref_id,d.provider_account_id,d.as_of_date,
 p.id AS pointer_id, v.id AS slice_id, m.id AS manifest_id,
 v.candidate_version, v.state,v.truth_state,v.validation_status,v.status,v.staged_row_count,v.aggregated_spend,v.validation_summary,
 p.published_by_run_id, (p.publication_reason='manifest_rebind_repair') AS historical_rebind,
 m.run_id AS manifest_run_id,m.surface AS manifest_surface,m.account_timezone,m.source_kind,m.source_window_kind,m.fetch_status,
 m.fresh_start_applied,m.checkpoint_reset_applied,m.raw_snapshot_watermark,m.source_spend,m.validation_basis_version,m.meta_json,
 CASE WHEN p.id IS NULL THEN 'absent'
 WHEN NOT COALESCE(p.business_ref_id=d.business_id::uuid AND p.provider_account_ref_id=d.provider_account_ref_id
   AND v.id IS NOT NULL AND v.business_ref_id=d.business_id::uuid AND v.business_id=d.business_id
   AND v.provider_account_ref_id=d.provider_account_ref_id AND v.provider_account_id=d.provider_account_id
   AND v.day=d.day AND v.surface=p.surface AND p.published_by_run_id=v.source_run_id AND nullif(btrim(v.source_run_id),'') IS NOT NULL
   AND p.created_at<=p.published_at AND p.updated_at<=d.cutoff AND p.published_at<=d.cutoff
   AND v.created_at<=v.published_at AND v.published_at<=p.published_at AND v.updated_at<=d.cutoff, false) THEN 'invalid'
 WHEN v.state='live' AND v.truth_state<>'finalized' AND v.status='published' THEN 'not_finalized'
 WHEN COALESCE(v.state='finalized_verified' AND v.truth_state='finalized' AND v.validation_status='passed' AND v.status='published'
   AND m.id IS NOT NULL AND m.business_ref_id=d.business_id::uuid AND m.business_id=d.business_id
   AND m.provider_account_ref_id=d.provider_account_ref_id AND m.provider_account_id=d.provider_account_id
   AND m.day=d.day AND m.surface='account_daily' AND m.run_id=v.source_run_id AND m.fetch_status='completed'
   AND nullif(btrim(m.account_timezone),'') IS NOT NULL AND m.completed_at IS NOT NULL
   AND m.created_at<=d.cutoff AND m.updated_at<=d.cutoff AND m.completed_at<=d.cutoff
   AND m.completed_at<=p.published_at AND m.completed_at<=v.published_at
   AND m.completed_at >= ((d.day+1)::timestamp AT TIME ZONE m.account_timezone)
   AND p.published_at >= ((d.day+1)::timestamp AT TIME ZONE m.account_timezone),false) THEN 'finalized'
 ELSE 'invalid' END AS authority_state
 FROM spine d LEFT JOIN pointer_rows p ON p.business_id=d.business_id AND p.provider_account_id=d.provider_account_id AND p.day=d.day
 LEFT JOIN meta_authoritative_slice_versions v ON v.id=p.active_slice_version_id
 LEFT JOIN meta_authoritative_source_manifests m ON m.id=v.manifest_id
), aggregate_identity AS (
 SELECT business_id,provider_account_ref_id,provider_account_id,as_of_date,
 COUNT(*) AS day_count,COUNT(*) FILTER (WHERE authority_state='finalized') AS finalized_count,
 COUNT(*) FILTER (WHERE authority_state='invalid') AS invalid_count,
 jsonb_agg(jsonb_build_array(to_char(day,'YYYY-MM-DD'),authority_state,CASE WHEN authority_state='finalized' THEN
 jsonb_build_array(slice_id,manifest_id,published_by_run_id,manifest_run_id,candidate_version,state,truth_state,validation_status,status,
 staged_row_count,encode(float8send(aggregated_spend),'hex'),validation_summary,historical_rebind,manifest_surface,account_timezone,source_kind,source_window_kind,
 fetch_status,fresh_start_applied,checkpoint_reset_applied,raw_snapshot_watermark,encode(float8send(source_spend),'hex'),validation_basis_version,meta_json) ELSE NULL END) ORDER BY day) AS day_identity
 FROM chains GROUP BY business_id,provider_account_ref_id,provider_account_id,as_of_date
)
SELECT day_count,finalized_count,invalid_count,
 CASE WHEN day_count=90 AND finalized_count>0 AND invalid_count=0 THEN
 encode(sha256(convert_to(jsonb_build_array('native-selected-publication.v1',business_id,provider_account_ref_id,provider_account_id,to_char(as_of_date,'YYYY-MM-DD'),day_identity)::text,'UTF8')),'hex') END AS fingerprint
 FROM aggregate_identity;
