/** Experimental R1a codec contract, not imported by application runtime.
 * Three-state pair resolution: intact inline, intact tenant-bound reference,
 * otherwise SQL NULL. Consumers must treat NULL as unavailable authority. */
export const NATIVE_DECISION_COMPONENT_ENCODING="native-decision-component-pair-jsonb.v1";
export const NATIVE_DECISION_COMPONENT_MAX_BYTES=2*1024*1024;
export const NATIVE_DECISION_ORIGINAL_BINDING_VERSION="native-decision-original-persisted-projection.v1";
export const NATIVE_DECISION_ORIGINAL_SCHEMA_VERSION="native-ad-selected-persisted-fields.v1";
const sqlAlias=(value:string)=>{if(!/^[a-z_][a-z0-9_]*$/.test(value))throw new Error("invalid experimental alias");return value;};
/** Exact typed V1 persisted evaluation fields, including UTC clocks and
 * bytea hex. A reviewed future schema must select its own version; unrelated
 * additive columns do not change this projection. Not raw archive row text. */
export function experimentalOriginalBindingSql(alias:string,pairAlias:string){
  const e=sqlAlias(alias),p=sqlAlias(pairAlias);
  const keys=["id","context_id","business_ref_id","business_id","provider_account_ref_id","provider_account_id",
    "decision_entity_type","decision_entity_id","ad_id","creative_id","engine_version","scope_type","scope_id","contract_version",
    "creative_input_json","campaign_context_json","raw_label","hysteresis_suppressed","input_hash","decision_hash","job_run_id"];
  const values=keys.map(k=>`'${k}',${e}.${k}`).join(",");
  return `CASE WHEN isfinite(${e}.as_of_date) AND isfinite(${e}.evaluated_at) AND isfinite(${e}.created_at) THEN jsonb_build_object('bindingVersion','${NATIVE_DECISION_ORIGINAL_BINDING_VERSION}','schemaVersion','${NATIVE_DECISION_ORIGINAL_SCHEMA_VERSION}',${values},
    'as_of_date',to_char(${e}.as_of_date,'YYYY-MM-DD'),
    'campaign_context_ref',encode(${e}.campaign_context_ref,'hex'),
    'prior_hysteresis_json',${p}.pair->'prior_hysteresis','decision_output_json',${p}.pair->'decision_output',
    'evaluated_at',to_char(${e}.evaluated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'created_at',to_char(${e}.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) END`;
}
export function decisionComponentObjectShapeSql(pair:string){
  if(!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/.test(pair))throw new Error("invalid experimental pair column");
  return `(jsonb_typeof(${pair})='object'
    AND jsonb_typeof(${pair}->'decision_output')='object'
    AND jsonb_typeof(${pair}->'prior_hysteresis')='object'
    AND (${pair}-'decision_output'-'prior_hysteresis')='{}'::jsonb) IS TRUE`;
}
/** Experimental boundary before the workspace's existing lossy blocker
 * parser. Missing/malformed component evidence is a refusal, never []. */
export function requireExperimentalPredicateBlockers(value:unknown,keyPresent:boolean):unknown[]{
  if(keyPresent!==true)throw new Error("EXACT_COMPONENT_BLOCKERS_REQUIRED");
  // Actual canonical engine writes explicit null when no predicate blockers.
  if(value===null)return [];
  const scalar=(candidate:unknown)=>candidate===null||typeof candidate==="string"||
    (typeof candidate==="number"&&Number.isFinite(candidate));
  if(!Array.isArray(value)||value.some(entry=>{
    if(!entry||typeof entry!=="object"||Array.isArray(entry))return true;
    const r=entry as Record<string,unknown>;
    return typeof r.predicate!=="string"||!r.predicate.trim()||!scalar(r.observed)||!scalar(r.threshold)||
      !["passed","missing","failed"].includes(String(r.status))||!["info","warning"].includes(String(r.severity))||
      typeof r.reason!=="string";
  }))throw new Error("EXACT_COMPONENT_BLOCKERS_REQUIRED");
  return value;
}
export function requireExperimentalComponentBlockers(output:unknown):unknown[]{
  if(!output||typeof output!=="object"||Array.isArray(output))throw new Error("EXACT_COMPONENT_BLOCKERS_REQUIRED");
  return requireExperimentalPredicateBlockers((output as Record<string,unknown>).blockers,Object.prototype.hasOwnProperty.call(output,"blockers"));
}
