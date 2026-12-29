/** Experimental R1a codec contract, not imported by application runtime.
 * Three-state pair resolution: intact inline, intact tenant-bound reference,
 * otherwise SQL NULL. Consumers must treat NULL as unavailable authority. */
export const NATIVE_DECISION_COMPONENT_ENCODING="native-decision-component-pair-jsonb.v1";
export const NATIVE_DECISION_COMPONENT_MAX_BYTES=2*1024*1024;
const ident=(value:string)=>{
  if(!/^[a-z_][a-z0-9_]*$/.test(value))throw new Error("invalid experimental SQL alias");
  return value;
};
export function decisionComponentObjectShapeSql(pair:string){
  if(!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/.test(pair))throw new Error("invalid experimental pair column");
  return `(jsonb_typeof(${pair})='object'
    AND jsonb_typeof(${pair}->'decision_output')='object'
    AND jsonb_typeof(${pair}->'prior_hysteresis')='object'
    AND (${pair}-'decision_output'-'prior_hysteresis')='{}'::jsonb) IS TRUE`;
}
/** A closed SQL expression. Reference lookups bind tenant, digest and codec;
 * neither null nor a mixed representation is converted to '{}'. Object shape
 * is verified independently. Digest byte parity is enforced by storage CHECK
 * and writer conflict readback, not a lossy JS reserialization. */
export function experimentalDecisionPairSql(alias:string,table:string){
  const e=ident(alias),o=ident(table);
  return `(CASE
    WHEN ${e}.component_ref IS NULL
      AND jsonb_typeof(${e}.decision_output)='object'
      AND jsonb_typeof(${e}.prior_hysteresis)='object'
      THEN jsonb_build_object('decision_output',${e}.decision_output,'prior_hysteresis',${e}.prior_hysteresis)
    WHEN ${e}.component_ref IS NOT NULL AND ${e}.decision_output IS NULL
      AND ${e}.prior_hysteresis IS NULL THEN (
      SELECT object.pair FROM ${o} object
      WHERE object.tenant=${e}.tenant AND object.digest=${e}.component_ref
        AND object.encoding='${NATIVE_DECISION_COMPONENT_ENCODING}'
        AND ${decisionComponentObjectShapeSql("object.pair")}
    ) ELSE NULL END)`;
}

/** Keep three states distinct: valid exact pair with explicit empty array,
 * valid exact pair carrying blockers, and unavailable/malformed evidence.
 * Serving/submit adapters must refuse NULL rather than default it to []. */
export function experimentalDecisionBlockersSql(pairAlias:string){
  const p=ident(pairAlias);
  return `(CASE WHEN jsonb_typeof(${p}.pair->'decision_output'->'blockers')='array'
    THEN ${p}.pair->'decision_output'->'blockers' ELSE NULL END)`;
}
