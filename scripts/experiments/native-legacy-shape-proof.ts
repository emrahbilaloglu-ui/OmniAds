/** Experimental classification only. NOT an archive eligibility or runtime
 * reader. Raw stored context remains byte exact; no missing input reconstructed. */
import {createHash} from "node:crypto";
const sha=(bytes:string)=>createHash("sha256").update(bytes).digest("hex");
const V7_ENGINE="v3-ad-2026-07-18-decision-presentation-hardening-shadow";
const V11_ENGINE="v3-ad-2026-09-07-held-verdict-authority-shadow";
const BASE_KEYS=["accountCpaP50","accountCpaSampleCount","breakEvenRoas","confidenceBeforeFreshness",
  "metaAttributedAovMean90d","metaAttributedAovPurchaseCount90d","metaAttributedRevenue90d",
  "operatorAovAssumption","targetCpa","targetRoas","warnings"].sort();
const SHOPIFY_KEYS=["observedShopifyAov","observedShopifyAovOrderCount","observedShopifyAovStatus"];
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==="object"&&!Array.isArray(x);
export function inspectLegacyStoredContext(input:{rawContextJson:string;expectedRawSha256:string;engineVersion:string;contractVersion:string}){
  if(!/^[a-f0-9]{64}$/.test(input.expectedRawSha256)||sha(input.rawContextJson)!==input.expectedRawSha256)
    throw new Error("EXACT_STORED_CONTEXT_BYTES_REQUIRED");
  const row:unknown=JSON.parse(input.rawContextJson);
  if(!object(row)||row.engineVersion!==input.engineVersion||row.contractVersion!==input.contractVersion||
    !object(row.accountProfile)||!object(row.accountProfile.spendUnitEvidence))
    throw new Error("UNKNOWN_HISTORICAL_CONTEXT_SHAPE");
  const keys=Object.keys(row.accountProfile.spendUnitEvidence).sort();
  const equal=(x:string[])=>JSON.stringify(keys)===JSON.stringify([...x].sort());
  const v7=input.engineVersion===V7_ENGINE&&input.contractVersion==="engine-v3-canonical-ad-evaluation.v7";
  const v11=input.engineVersion===V11_ENGINE&&input.contractVersion==="engine-v3-canonical-ad-evaluation.v11";
  const shape=v7&&equal(BASE_KEYS)?"v7-no-shopify-keys":v7&&equal([...BASE_KEYS,...SHOPIFY_KEYS])?
    "v7-three-shopify-keys":v11&&equal(BASE_KEYS)?"v11-projected-no-shopify-keys":null;
  if(!shape)throw new Error("UNKNOWN_HISTORICAL_CONTEXT_SHAPE");
  return {shape,rawContextJson:input.rawContextJson,rawSha256:input.expectedRawSha256,
    // Shape alone cannot prove full original schema/closure, source codec,
    // absence or existence of every historical input mapping, or authority.
    inputEvidence:"not_proven",historicalArchiveEligible:false,reclaimEligible:false,
    currentDecisionEligible:false,providerAuthority:false} as const;
}

/** Compare exact original and restored row bytes in an owned fixture. The
 * original set and digests must come from independent frozen evidence, not
 * from the restored payload. No current archive format is extended here. */
export function compareLegacyStoredRows(original:readonly {key:string;rowJson:string;sha256:string}[],
  restored:readonly {key:string;rowJson:string}[]){
  const before=new Map<string,{rowJson:string;sha256:string}>(),after=new Map<string,string>();
  for(const row of original){
    if(!row.key||before.has(row.key)||sha(row.rowJson)!==row.sha256)throw new Error("INVALID_FROZEN_ROW_SET");
    before.set(row.key,row);
  }
  for(const row of restored){
    if(!row.key||after.has(row.key))throw new Error("INVALID_RESTORED_ROW_SET");
    after.set(row.key,row.rowJson);
  }
  if(before.size===0||before.size!==after.size)throw new Error("RESTORE_ROW_SET_MISMATCH");
  for(const [key,row] of before)if(after.get(key)!==row.rowJson||sha(after.get(key)??"")!==row.sha256)
    throw new Error("RESTORE_ROW_BYTES_MISMATCH");
  return {exactStoredRows:before.size,storedRowBytesMatch:true,
    // An explicit negative observation, not a fabricated input record.
    exactOriginalInputEvidence:"unavailable_or_unproven",
    historicalArchiveEligible:false,currentDecisionEligible:false,providerAuthority:false,reclaimEligible:false} as const;
}
