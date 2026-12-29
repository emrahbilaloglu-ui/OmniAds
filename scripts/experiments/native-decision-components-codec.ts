/** Experimental R1a codec contract, not imported by application runtime.
 * Three-state pair resolution: intact inline, intact tenant-bound reference,
 * otherwise SQL NULL. Consumers must treat NULL as unavailable authority. */
export const NATIVE_DECISION_COMPONENT_ENCODING="native-decision-component-pair-jsonb.v1";
export const NATIVE_DECISION_COMPONENT_MAX_BYTES=2*1024*1024;
export function decisionComponentObjectShapeSql(pair:string){
  if(!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/.test(pair))throw new Error("invalid experimental pair column");
  return `(jsonb_typeof(${pair})='object'
    AND jsonb_typeof(${pair}->'decision_output')='object'
    AND jsonb_typeof(${pair}->'prior_hysteresis')='object'
    AND (${pair}-'decision_output'-'prior_hysteresis')='{}'::jsonb) IS TRUE`;
}
/** Experimental boundary before the workspace's existing lossy blocker
 * parser. Missing/malformed component evidence is a refusal, never []. */
export function requireExperimentalPredicateBlockers(value:unknown):unknown[]{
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
  return requireExperimentalPredicateBlockers((output as Record<string,unknown>).blockers);
}
