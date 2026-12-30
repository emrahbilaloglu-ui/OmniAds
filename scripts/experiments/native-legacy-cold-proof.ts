/** OWNED historical-only research. Never registered in runtime, archive or retirement.
 * Exact raw PostgreSQL originals, not a reconstruction of missing input evidence.
 * Actual owned engine_v3_ad_decision_evaluations / engine_v3_ad_decision_evaluation_contexts / engine_v3_ad_decision_input_evidence source consumers via shared aliases. */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { lstat, realpath, readdir, unlink, rmdir, mkdtemp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "pg";
import { readOnlyAdapter, readTargetCatalog, censusVeto } from "../native-storage-batch/capture";
import { DECLARED_CLOSURE_GAP, EXPECTED_INCOMING_FKS, NON_FK_CLASSES, CLOSED_DAY_BUFFER_MS, NATIVE_JOB, EVAL, CONTEXT, INPUT, UNIT_TABLES, type UnitTable, sha256, need, same, ident, rowSetHash, writeExclusive, readExact, UUID, SHA } from "../native-storage-batch/common";
import { readNativeEvaluationContextUnit, assessNativeEvaluationContextUnit } from "../../lib/creative-decision-engine/native-evaluation-context-unit";
import { readNativeArchivePinCensus } from "../../lib/creative-decision-engine/native-archive-pin-census";
import { readNativeJobEvaluationSelection } from "../../lib/creative-decision-engine/native-job-evaluation-selection";
import { readNativeJobSnapshotSelection } from "../../lib/creative-decision-engine/native-job-snapshot-selection";
import { readInputEvidenceCatalog } from "../native-storage-batch/input-evidence-lifecycle";
import { READ_COLD_HTTP_OWNER_SQL } from "../native-cold-lifecycle/owner-membership";
import { inspectLegacyStoredContext, compareLegacyStoredRows } from "./native-legacy-shape-proof";
import { sameNamedColumnSchema, sameForeignKeySchema } from "../native-storage-batch/restore";
import { inspectNativeRetainedReaderSources } from "../native-retained-reader-lifecycle-guard";
import type { NativeArchiveGeneration } from "../../lib/creative-decision-engine/native-evidence-archive";

const CONTRACT="owned-legacy-cold-stored-original.v1";
const NO_AUTH={historicalArchiveEligible:false,currentDecisionEligible:false,providerAuthority:false,retirementAuthorized:false,capacityCreditBytes:0,productionConsumerClosureProved:false} as const;
const CAP={evals:1134,contexts:4,batches:4,cells:64,parentJobs:4,raw:16*1024*1024,encrypted:4*1024*1024,deadlineMs:90_000};
const JOB="engine_v3_job_runs",BATCH="engine_v3_ad_account_calibration_batches",CELL="engine_v3_ad_account_calibration_daily",SNAP="engine_v3_ad_decision_snapshots_daily",OBJ="engine_v3_ad_campaign_context_objects";
const ALLOWED=new Set(["v3-ad-2026-07-18-decision-presentation-hardening-shadow","v3-ad-2026-09-07-held-verdict-authority-shadow"]);
const exact=(x:unknown):number=>{need(typeof x==="string"&&/^\d+$/.test(x)&&Number.isSafeInteger(Number(x)),"EXACT_COUNT_REQUIRED");return Number(x)};
const parse=(raw:string)=>JSON.parse(raw) as Record<string,any>; // raw strings are always retained, never recreated from this view
const contractFor=(g:NativeArchiveGeneration)=>g.engineVersion.startsWith("v3-ad-2026-07-18")?"engine-v3-canonical-ad-evaluation.v7":"engine-v3-canonical-ad-evaluation.v11";
export const ownedLegacyUrl=(raw:string,role:"source"|"restore_a"|"restore_b")=>{
 const u=new URL(raw);need(u.protocol==="postgresql:"&&u.hostname==="127.0.0.1"&&u.username==="fixture"&&!u.password&&!u.search&&!u.hash&&Number(u.port)>20000&&u.pathname===`/native_legacy_cold_${role}_fixture`,"OWNED_LEGACY_FIXTURE_ONLY");return u;
};
export async function openOwnedLegacyDb(raw:string,role:"source"|"restore_a"|"restore_b",marker:string){
 const u=ownedLegacyUrl(raw,role);need(SHA.test(marker),"OWNED_MARKER_REQUIRED");
 const c=new Client({connectionString:u.toString(),ssl:false,application_name:"owned-legacy-cold-proof"});await c.connect();
 try{
 const m=(await c.query("SELECT current_database() db,current_user usr,inet_server_addr()::text ip,inet_server_port() port, current_setting('server_version_num') v,marker FROM legacy_cold_fixture_marker")).rows;
 need(m.length===1&&m[0].db===u.pathname.slice(1)&&m[0].usr==="fixture"&&m[0].ip==="127.0.0.1/32"&&m[0].port===Number(u.port)&&Number(m[0].v)>=160000&&Number(m[0].v)<170000&&m[0].marker===marker,"OWNED_LEGACY_MARKER_MISMATCH");return c;
 }catch(e){await c.end();throw e}
}
type Rows=Record<UnitTable,string[]>;
async function schemaFor(q:(s:string,a?:unknown[])=>Promise<{rows:any[]}>) {
 const names=[...UNIT_TABLES];
 const cols=(await q(`SELECT c.relname "table",a.attname name,format_type(a.atttypid,a.atttypmod) type,NOT a.attnotnull nullable FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`,[names])).rows;
 const foreignKeys=(await q(`SELECT child.relname "childTable",parent.relname "parentTable",pg_get_constraintdef(con.oid) definition FROM pg_constraint con JOIN pg_class child ON child.oid=con.conrelid JOIN pg_class parent ON parent.oid=con.confrelid JOIN pg_namespace n ON n.oid=child.relnamespace WHERE n.nspname='public' AND child.relname=ANY($1::text[]) AND con.contype='f' ORDER BY child.relname,con.conname`,[names])).rows;
 return {tables:names.map(table=>({table,columns:cols.filter(c=>c.table===table).map(({name,type,nullable})=>({name,type,nullable}))})),foreignKeys};
}
const hashRows=(tables:Rows)=>Object.fromEntries(UNIT_TABLES.map(t=>[t,{rows:tables[t].length,rowByteSetSha256:rowSetHash(tables[t])}]));
function exactScope(row:Record<string,any>,g:NativeArchiveGeneration,account?:{ref:string;id:string}){
 need(row.business_ref_id===g.businessId&&row.business_id===g.businessId&&row.engine_version===g.engineVersion&&row.as_of_date===g.asOfDate,"LEGACY_FOREIGN_LINEAGE");
 if(account)need(row.provider_account_ref_id===account.ref&&row.provider_account_id===account.id,"LEGACY_FOREIGN_ACCOUNT");
}
export async function freezeLegacyOwnedOriginal(url:string,marker:string,g:NativeArchiveGeneration,expected:number,consumerInventorySha256:string){
 need(ALLOWED.has(g.engineVersion)&&UUID.test(g.businessId)&&UUID.test(g.jobRunId)&&/^\d{4}-\d{2}-\d{2}$/.test(g.asOfDate)&&SHA.test(consumerInventorySha256)&&Number.isInteger(expected)&&expected>=1&&expected<=CAP.evals,"LEGACY_FINITE_UNSUPPORTED");
 const inventory=inspectNativeRetainedReaderSources();need(inventory.sourceMatches&&inventory.sourceInventorySha256===consumerInventorySha256,"LEGACY_SOURCE_LEDGER_DRIFT");
 const db=await openOwnedLegacyDb(url,"source",marker);let began=false;
 try{
 await db.query("SET enable_seqscan=off"); // fixture-scale plan; existing hot-table veto still applies
 const ro=readOnlyAdapter(db),deadline=Date.now()+CAP.deadlineMs;
 const q=(s:string,a?:unknown[])=>{need(Date.now()<deadline,"LEGACY_SOURCE_DEADLINE");return ro.query(s,a)};
 let bytes=0;
 const rows=async(s:string,a:unknown[],cap:number)=>{
 const size=(await q(`SELECT count(*)::text n,coalesce(sum(octet_length(to_jsonb(r.bytes)::text)),0)::text bytes FROM (${s}) r`,a)).rows[0];
 const n=exact(size?.n);bytes+=exact(size?.bytes);need(n<=cap&&bytes<=CAP.raw,"LEGACY_SOURCE_CAP");
 const v=(await q(s,a)).rows.map(x=>x.bytes as string).sort();need(v.length===n&&v.every(x=>typeof x==="string"),"LEGACY_SNAPSHOT_COUNT");return v;
 };
 await q("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");began=true;await q("SET LOCAL statement_timeout='7500ms'");await q("SET LOCAL lock_timeout='1000ms'");await q("SET LOCAL timezone='UTC'");
 const mode=(await q("SELECT current_setting('transaction_read_only') readonly,current_setting('transaction_isolation') isolation,transaction_timestamp()::text observed")).rows[0];
 need(mode.readonly==="on"&&mode.isolation==="repeatable read","LEGACY_RO_RR_REQUIRED");
 need(Date.parse(mode.observed)>=Date.parse(g.asOfDate+"T00:00:00Z")+CLOSED_DAY_BUFFER_MS,"LEGACY_OPEN_DAY_VETO");
 const owners=(await q(READ_COLD_HTTP_OWNER_SQL,[g.businessId])).rows;need(owners.length===1&&UUID.test(owners[0].owner),"LEGACY_TRUE_OWNER_REQUIRED");
 const jobRows=await rows(`SELECT to_jsonb(j)::text bytes FROM public.${JOB} j WHERE j.id=$1::uuid LIMIT 2`,[g.jobRunId],1);
 need(jobRows.length===1,"LEGACY_ORIGINAL_MISSING");const job=parse(jobRows[0]!);
 exactScope(job,g);need(job.status==="success"&&job.job_name===NATIVE_JOB&&job.row_count===expected&&typeof job.finished_at==="string","LEGACY_SUCCESS_RECEIPT_REQUIRED");
 const later=await rows(`SELECT to_jsonb(j)::text bytes FROM public.${JOB} j WHERE j.business_ref_id=$1::uuid AND j.business_id=$1::text AND j.engine_version=$2 AND j.job_name=$3 AND j.status='success' AND j.as_of_date>$4::date AND j.finished_at>$5::timestamptz ORDER BY j.as_of_date,j.finished_at,j.id LIMIT 1`,[g.businessId,g.engineVersion,NATIVE_JOB,g.asOfDate,job.finished_at],1);
 need(later.length===1,"LEGACY_SUBSEQUENT_DISTINCT_DAY_REQUIRED");
 const catalog=await readTargetCatalog(async(s,a)=>(await q(s,a)).rows);
 const measured=await readNativeEvaluationContextUnit({query:q},{schema:"public",generation:g,consumerInventorySha256,unmodeledConsumers:[DECLARED_CLOSURE_GAP]});
 assessNativeEvaluationContextUnit(measured,g);
 need(measured.originalJobRowCount===String(expected)&&measured.evaluationCount===String(expected)&&measured.contextSharingCount==="0"&&same(measured.unknownReferences,[DECLARED_CLOSURE_GAP]),"LEGACY_UNIT_SCOPE");
 need(same(measured.incomingReferences.map(x=>x.constraint).sort(),EXPECTED_INCOMING_FKS)&&measured.incomingReferences.filter(x=>x.internalSelectedMembership&&x.count===String(expected)).length===1&&measured.incomingReferences.filter(x=>!x.internalSelectedMembership).every(x=>x.count==="0"),"LEGACY_RETAINED_FK_PIN_VETO");
 need(same(measured.nonFkCounts.map(x=>x.pinClass).sort(),NON_FK_CLASSES)&&measured.nonFkCounts.every(x=>x.count==="0"),"LEGACY_NON_FK_PIN_VETO");
 const census=await readNativeArchivePinCensus({query:q},{schema:"public",generation:g,unmodeledReferences:[]});
 const {dependents}=await censusVeto(q,census,g,mode.observed);
 // This narrower research format has no retained-dependent bundle codec.
 need(dependents.rows===0,"LEGACY_RETAINED_DEPENDENT_UNSUPPORTED");
 const sel=await readNativeJobEvaluationSelection({query:q},"public");need(sel.route==="validated_context_lineage","LEGACY_ENFORCED_LINEAGE");
 const ev=await rows(`SELECT to_jsonb(e)::text bytes FROM (${sel.sql}) e LIMIT ${CAP.evals+1}`,[g.jobRunId],CAP.evals);
 need(ev.length===expected,"LEGACY_COMPLETE_EVALUATIONS");const evals=ev.map(parse);
 const ids=[...new Set(evals.map(e=>e.context_id))];need(ids.length>0&&ids.length<=CAP.contexts,"LEGACY_CONTEXT_LIMIT");
 const contexts=await rows(`SELECT to_jsonb(c)::text bytes FROM public.${CONTEXT} c WHERE c.id=ANY($1::uuid[]) LIMIT 5`,[ids],CAP.contexts);
 need(contexts.length===ids.length&&String(contexts.length)===measured.selectedContextCount,"LEGACY_COMPLETE_CONTEXTS");
 const ctxMap=new Map(contexts.map(raw=>[parse(raw).id,parse(raw)]));const shapes:string[]=[];const accountRoots=new Map<string,{ref:string;id:string}>();
 for(const c of ctxMap.values()){
 exactScope(c,g);need(c.job_run_id===g.jobRunId&&c.contract_version===contractFor(g)&&SHA.test(c.context_hash)&&UUID.test(c.provider_account_ref_id),"LEGACY_CONTEXT_LINEAGE");
 const raw=(await q(`SELECT context_json::text raw,(account_profile_json=context_json->'accountProfile' AND data_health_json=context_json->'dataHealth' AND flags_json=context_json->'flags') exact FROM public.${CONTEXT} WHERE id=$1::uuid`,[c.id])).rows[0];
 need(raw?.exact===true&&typeof raw.raw==="string","LEGACY_CONTEXT_DUPLICATE_FIELDS");
 shapes.push(inspectLegacyStoredContext({rawContextJson:raw.raw,expectedRawSha256:sha256(raw.raw),engineVersion:g.engineVersion,contractVersion:c.contract_version}).shape);
 need(c.context_json.accountProfile.businessId===g.businessId&&c.context_json.flags.businessId===g.businessId&&c.context_json.scope.type===c.scope_type&&c.context_json.scope.id===c.scope_id,"LEGACY_CONTEXT_INNER_IDENTITY");
 accountRoots.set(c.provider_account_ref_id,{ref:c.provider_account_ref_id,id:c.provider_account_id});
 }
 for(const e of evals){const c=ctxMap.get(e.context_id);need(c,"LEGACY_CONTEXT_ABSENT");exactScope(e,g,{ref:c.provider_account_ref_id,id:c.provider_account_id});need(e.job_run_id===g.jobRunId&&e.contract_version===c.contract_version&&e.scope_type===c.scope_type&&e.scope_id===c.scope_id&&e.decision_entity_type==="ad"&&e.ad_id===e.decision_entity_id&&e.creative_input_json.businessId===g.businessId&&SHA.test(e.input_hash)&&SHA.test(e.decision_hash),"LEGACY_EVALUATION_IDENTITY");need(e.campaign_context_ref===null,"LEGACY_REFERENCE_OBJECT_UNSUPPORTED");}
 const keys=[...new Set(evals.map(e=>JSON.stringify([e.contract_version,e.input_hash])))].sort().map(x=>JSON.parse(x) as [string,string]);
 const input=await rows(`SELECT DISTINCT to_jsonb(i)::text bytes FROM public.${INPUT} i JOIN unnest($1::text[],$2::character(64)[]) k(contract_version,input_hash) ON i.contract_version=k.contract_version AND i.input_hash=k.input_hash LIMIT ${CAP.evals+1}`,[keys.map(x=>x[0]),keys.map(x=>x[1])],CAP.evals);
 need(input.length===0,"LEGACY_INPUT_MAPPING_PRESENT_UNSUPPORTED");
 const inputCatalog=await readInputEvidenceCatalog(q);
 const snap=await readNativeJobSnapshotSelection({query:q},"public");need(snap.route==="validated_evaluation_lineage","LEGACY_SNAPSHOT_LINEAGE");
 const snapshots=await rows(`SELECT to_jsonb(s)::text bytes FROM (${snap.sql}) s LIMIT ${CAP.evals+1}`,[g.jobRunId],CAP.evals);need(snapshots.length===0,"LEGACY_RETAINED_SNAPSHOT_VETO");
 // Narrow positive variant requires exact actual original calibration parents; absent/ambiguous parents veto.
 const batches=new Set<string>();
 for(const c of ctxMap.values()){
 const h=c.context_json.dataHealth?.calibration;need(typeof h?.computedAt==="string"&&typeof h?.asOfDate==="string"&&h.asOfDate===g.asOfDate,"LEGACY_CALIBRATION_PARENT_UNPROVEN");
 const b=await rows(`SELECT to_jsonb(b)::text bytes FROM public.${BATCH} b WHERE b.business_ref_id=$1::uuid AND b.provider_account_ref_id=$2::uuid AND b.provider_account_id=$3 AND b.as_of_date=$4::date AND b.engine_version=$5 AND b.computed_at=$6::timestamptz LIMIT 2`,[g.businessId,c.provider_account_ref_id,c.provider_account_id,h.asOfDate,g.engineVersion,h.computedAt],1);
 need(b.length===1,"LEGACY_ORIGINAL_PARENT_MISSING_AMBIGUOUS");const p=parse(b[0]!);exactScope(p,g,{ref:c.provider_account_ref_id,id:c.provider_account_id});need(p.completeness_status==="complete"&&Number.isInteger(p.expected_cell_count)&&p.expected_cell_count>0&&p.expected_cell_count<=CAP.cells,"LEGACY_COMPLETE_PARENT_REQUIRED");batches.add(b[0]!);
 }
 need(batches.size>0&&batches.size<=CAP.batches,"LEGACY_PARENT_BATCH_CAP");
 const bs=[...batches].sort(),bp=bs.map(parse);
 const cells=await rows(`SELECT to_jsonb(c)::text bytes FROM public.${CELL} c WHERE c.batch_id=ANY($1::uuid[]) LIMIT ${CAP.cells+1}`,[bp.map(x=>x.id)],CAP.cells);
 for(const b of bp){const cs=cells.map(parse).filter(x=>x.batch_id===b.id);need(cs.length===b.expected_cell_count,"LEGACY_PARENT_CELL_COUNT");for(const c of cs){exactScope(c,g,{ref:b.provider_account_ref_id,id:b.provider_account_id});need(c.job_run_id===b.job_run_id&&c.computed_at===b.computed_at,"LEGACY_PARENT_CELL_IDENTITY");}}
 const parentIds=[...new Set(bp.map(x=>x.job_run_id))];need(parentIds.length<=CAP.parentJobs&&parentIds.includes(job.dependency_run_id)&&!parentIds.includes(g.jobRunId),"LEGACY_ORIGINAL_PARENT_RECEIPT_IDENTITY");
 const parents=await rows(`SELECT to_jsonb(j)::text bytes FROM public.${JOB} j WHERE j.id=ANY($1::uuid[]) LIMIT ${CAP.parentJobs+1}`,[parentIds],CAP.parentJobs);
 need(parents.length===parentIds.length,"LEGACY_PARENT_RECEIPT_MISSING");for(const r of parents){const p=parse(r);exactScope(p,g);need(p.status==="success"&&p.job_name==="engine_v3_native_ad_calibration_shadow_job"&&p.finished_at!==null,"LEGACY_PARENT_RECEIPT_STATUS");}
 const schema=await schemaFor(q);
 const tables={[JOB]:[...jobRows,...parents].sort(),[CONTEXT]:contexts,[EVAL]:ev,[INPUT]:[],[SNAP]:[],[OBJ]:[],[BATCH]:bs,[CELL]:cells} as Rows;
 const original={contract:CONTRACT,generation:g,consumerInventorySha256,catalogFingerprint:catalog.fingerprint,inputCatalogFingerprint:inputCatalog.fingerprint,schema,tableHashes:hashRows(tables),tables,shapes:shapes.sort(),accountRoots:[...accountRoots.values()].sort((a,b)=>a.ref.localeCompare(b.ref)),laterReceipt:later[0]!,mappingAbsence:keys.map(key=>({key,observed:"no_matching_original_row" as const})),declaredClosureGap:DECLARED_CLOSURE_GAP,...NO_AUTH};
 need(Buffer.byteLength(JSON.stringify(original))<=CAP.raw,"LEGACY_BUNDLE_LIMIT");await q("ROLLBACK");began=false;return original;
 }finally{if(began)await db.query("ROLLBACK").catch(()=>undefined);await db.end()}
}
export type LegacyOwnedOriginal=Awaited<ReturnType<typeof freezeLegacyOwnedOriginal>>;
const originalBytes=(o:LegacyOwnedOriginal)=>Buffer.from(JSON.stringify(o),"utf8");
export const legacyProofSha=(o:LegacyOwnedOriginal)=>sha256(originalBytes(o));
function validateLegacyOriginal(o:LegacyOwnedOriginal,scope:NativeArchiveGeneration){
 need(o?.contract===CONTRACT&&same(o.generation,scope)&&ALLOWED.has(scope.engineVersion)&&UUID.test(scope.businessId)&&UUID.test(scope.jobRunId)&&same(Object.keys(o.tables).sort(),[...UNIT_TABLES].sort())&&same(hashRows(o.tables),o.tableHashes)&&Object.entries(NO_AUTH).every(([k,v])=>(o as Record<string,unknown>)[k]===v),"LEGACY_COPY_SCOPE_REFUSED");
 const ev=o.tables[EVAL],keys=[...new Set(ev.map(raw=>{const r=parse(raw);return JSON.stringify([r.contract_version,r.input_hash])}))].sort();
 need(ev.length>=1&&ev.length<=CAP.evals&&o.tables[CONTEXT].length>=1&&o.tables[CONTEXT].length<=CAP.contexts&&o.tables[BATCH].length>=1&&o.tables[BATCH].length<=CAP.batches&&o.tables[CELL].length<=CAP.cells&&o.tables[JOB].length<=CAP.parentJobs+1&&o.tables[INPUT].length===0&&o.tables[SNAP].length===0&&o.tables[OBJ].length===0&&same(o.mappingAbsence.map(x=>JSON.stringify(x.key)).sort(),keys)&&o.mappingAbsence.every(x=>x.observed==="no_matching_original_row"),"LEGACY_MAPPING_ABSENCE_REQUIRED");
 for(const raw of ev){const r=parse(raw);exactScope(r,scope);need(r.job_run_id===scope.jobRunId&&UUID.test(r.id)&&r.contract_version===contractFor(scope)&&SHA.test(r.input_hash)&&SHA.test(r.decision_hash),"LEGACY_ARCHIVED_ROW_IDENTITY");}
 need(originalBytes(o).length<=CAP.raw,"LEGACY_BUNDLE_LIMIT");
}

export function sealLegacyOwnedCopy(o:LegacyOwnedOriginal,key:Buffer){
 validateLegacyOriginal(o,o.generation);need(key.length===32,"LEGACY_KEY_REQUIRED");const plain=originalBytes(o);need(plain.length<=CAP.raw,"LEGACY_BUNDLE_LIMIT");const digest=sha256(plain);
 const compressed=gzipSync(plain,{level:9});const iv=randomBytes(12);const c=createCipheriv("aes-256-gcm",key,iv);
 c.setAAD(Buffer.from(`${CONTRACT}:${o.generation.businessId}:${o.generation.jobRunId}:${digest}`));
 const bytes=Buffer.concat([iv,c.update(compressed),c.final(),c.getAuthTag()]);
 need(bytes.length<=CAP.encrypted,"LEGACY_CIPHER_LIMIT");return {bytes,sha256:sha256(bytes),proofSha256:digest};
}
export function openLegacyOwnedCopy(bytes:Buffer,key:Buffer,scope:NativeArchiveGeneration,expectedCipher:string,expectedProof:string){
 need(bytes.length>28&&bytes.length<=CAP.encrypted&&key.length===32&&sha256(bytes)===expectedCipher&&SHA.test(expectedProof),"LEGACY_COPY_DIGEST_REFUSED");
 const d=createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));d.setAAD(Buffer.from(`${CONTRACT}:${scope.businessId}:${scope.jobRunId}:${expectedProof}`));d.setAuthTag(bytes.subarray(-16));
 const plain=gunzipSync(Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]),{maxOutputLength:CAP.raw});
 need(sha256(plain)===expectedProof,"LEGACY_ORIGINAL_DIGEST_REFUSED");const o=JSON.parse(plain.toString("utf8")) as LegacyOwnedOriginal;
 validateLegacyOriginal(o,scope);return {original:o,plain};
}
/** Exact stored rows independently restored into a second, migrated fixture DB.
 * Synthetic external identities are minimal restore scaffolding, not customer roots. */
export async function restoreLegacyOwnedCopy(url:string,role:"restore_a"|"restore_b",marker:string,o:LegacyOwnedOriginal,expectedProof:string){
 validateLegacyOriginal(o,o.generation);need(legacyProofSha(o)===expectedProof&&o.retirementAuthorized===false&&o.capacityCreditBytes===0,"LEGACY_FROZEN_RESTORE_PROOF");
 const db=await openOwnedLegacyDb(url,role,marker);let began=false;
 try{
 const schema=await schemaFor((s,a)=>db.query(s,a));
 for(const t of o.schema.tables)need(sameNamedColumnSchema(t.columns,schema.tables.find(x=>x.table===t.table)?.columns),"LEGACY_RESTORE_SCHEMA_DRIFT");
 need(sameForeignKeySchema(o.schema.foreignKeys,schema.foreignKeys),"LEGACY_RESTORE_FK_DRIFT");
 for(const table of UNIT_TABLES)need((await db.query(`SELECT count(*)::text n FROM public.${ident(table)}`)).rows[0].n==="0","LEGACY_RESTORE_TARGET_NOT_EMPTY");
 await db.query("BEGIN");began=true;await db.query("SET LOCAL timezone='UTC'");await db.query("SET LOCAL statement_timeout='7500ms'");await db.query("SET LOCAL lock_timeout='1000ms'");
 const g=o.generation,owner="00000000-0000-4000-8000-000000000999";
 await db.query("INSERT INTO users(id,name,email,password_hash)VALUES($1,'Owned restore fixture',$2,'owned-only')",[owner,`${owner}@example.invalid`]);
 await db.query("INSERT INTO businesses(id,name,owner_id)VALUES($1,'Owned legacy restore',$2)",[g.businessId,owner]);
 for(const a of o.accountRoots){await db.query("INSERT INTO provider_accounts(id,provider,external_account_id)VALUES($1,'meta',$2)",[a.ref,a.id]);await db.query("INSERT INTO business_provider_accounts(business_id,provider,provider_account_ref_id,provider_account_id,is_selected)VALUES($1,'meta',$2,$3,true)",[g.businessId,a.ref,a.id]);}
 const insert=(t:UnitTable,raw:string)=>db.query(`INSERT INTO public.${ident(t)} SELECT * FROM jsonb_populate_record(NULL::public.${ident(t)},$1::jsonb)`,[raw]);
 for(const j of o.tables[JOB].filter(x=>parse(x).id!==g.jobRunId))await insert(JOB,j);
 for(const b of o.tables[BATCH])await db.query(`INSERT INTO public.${BATCH} SELECT * FROM jsonb_populate_record(NULL::public.${BATCH},jsonb_set(jsonb_set($1::jsonb,'{completeness_status}','"writing"'::jsonb),'{completed_at}','null'::jsonb))`,[b]);
 for(const c of o.tables[CELL])await insert(CELL,c);
 for(const b of o.tables[BATCH]){const r=parse(b);await db.query(`UPDATE public.${BATCH} SET completeness_status='complete',completed_at=$2 WHERE id=$1::uuid`,[r.id,r.completed_at]);}
 for(const j of o.tables[JOB].filter(x=>parse(x).id===g.jobRunId))await insert(JOB,j);
 for(const t of [CONTEXT,EVAL] as const)for(let i=0;i<o.tables[t].length;i+=100)await db.query(`INSERT INTO public.${ident(t)} SELECT * FROM jsonb_populate_recordset(NULL::public.${ident(t)},$1::jsonb)`,[`[${o.tables[t].slice(i,i+100).join(",")}]`]);
 let restoredRows=0;
 for(const t of UNIT_TABLES){const got=(await db.query(`SELECT to_jsonb(t)::text raw FROM public.${ident(t)} t`)).rows.map(r=>r.raw as string).sort();
 need(same(got,[...o.tables[t]].sort()),"LEGACY_RESTORE_BYTES_MISMATCH");restoredRows+=got.length;
 if(got.length)compareLegacyStoredRows(o.tables[t].map(rowJson=>({key:parse(rowJson).id,rowJson,sha256:sha256(rowJson)})),got.map(rowJson=>({key:parse(rowJson).id,rowJson})));
 }
 const matches=(await db.query(`SELECT count(*)::text n FROM public.${INPUT} i JOIN unnest($1::text[],$2::character(64)[]) k(contract_version,input_hash) ON i.contract_version=k.contract_version AND i.input_hash=k.input_hash`,[o.mappingAbsence.map(x=>x.key[0]),o.mappingAbsence.map(x=>x.key[1])])).rows[0].n;
 need(matches==="0","LEGACY_RESTORE_MAPPING_FABRICATED");await db.query("ROLLBACK");began=false;return {restoredRows,exactStoredRows:true,originalInputEvidence:"unavailable_original_mapping_absent",plaintextTransactionRolledBack:true,...NO_AUTH};
 }finally{if(began)await db.query("ROLLBACK").catch(()=>undefined);await db.end()}
}
export async function inspectOwnedLegacyCopies(dirs:[string,string],sealed:readonly [{sha256:string},{sha256:string}],key:Buffer,scope:NativeArchiveGeneration,proof:string){
 const identities=new Set<string>();need(await realpath(dirs[0])!==await realpath(dirs[1]),"LEGACY_COPY_PATH_REUSE");
 const open=async(dir:string,index:number)=>{
 const s=await lstat(dir);need(s.isDirectory()&&!s.isSymbolicLink()&&same(await readdir(dir),["original.bin"]),"LEGACY_EXACT_COPY_DIR");
 const file=join(dir,"original.bin"),before=await lstat(file),id=`${before.dev}:${before.ino}`;need(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1&&!identities.has(id)&&before.size<=CAP.encrypted,"LEGACY_COPY_INODE_REUSE");identities.add(id);
 const bytes=await readExact(file,CAP.encrypted);const after=await lstat(file);need(before.dev===after.dev&&before.ino===after.ino&&before.size===after.size&&before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs,"LEGACY_COPY_CHANGED");
 return openLegacyOwnedCopy(bytes,key,scope,sealed[index]!.sha256,proof);
 };
 const a=await open(dirs[0],0),b=await open(dirs[1],1);need(a.plain.equals(b.plain),"LEGACY_TWO_COPY_PARITY");return [a.original,b.original] as const;
}
/** Historical *stored* readback; no reconstructed input hash or authority. */
export function readLegacyHistoricalOnly(o:LegacyOwnedOriginal,scope:NativeArchiveGeneration,expectedProof:string,evaluationId:string){
 validateLegacyOriginal(o,scope);need(legacyProofSha(o)===expectedProof&&same(o.generation,scope)&&UUID.test(evaluationId),"LEGACY_HISTORICAL_IDENTITY_REFUSED");
 const hits=o.tables[EVAL].filter(raw=>parse(raw).id===evaluationId);need(hits.length===1,"LEGACY_HISTORICAL_ROW_MISSING");const raw=hits[0]!,row=parse(raw);
 need(o.mappingAbsence.some(x=>same(x.key,[row.contract_version,row.input_hash])&&x.observed==="no_matching_original_row"),"LEGACY_HISTORICAL_ABSENCE_UNPROVEN");
 return {rowJson:raw,rowSha256:sha256(raw),exactOriginalInputEvidence:"unavailable_original_mapping_absent",historicalStoredEvidenceOnly:true,...NO_AUTH};
}
export interface LegacyOwnedReceipt {contract:"owned-legacy-cold-restart.v1";generation:NativeArchiveGeneration;proofSha256:string;copies:[{sha256:string;bytes:number},{sha256:string;bytes:number}];retirementAuthorized:false;capacityCreditBytes:0}
export async function persistOwnedLegacyReceipt(root:OwnedCopyRoot,o:LegacyOwnedOriginal,copies:[ReturnType<typeof sealLegacyOwnedCopy>,ReturnType<typeof sealLegacyOwnedCopy>]){
 await checkRoot(root);need(copies.every(c=>c.proofSha256===legacyProofSha(o))&&copies[0].sha256!==copies[1].sha256,"LEGACY_RECEIPT_COPIES");
 const receipt:LegacyOwnedReceipt={contract:"owned-legacy-cold-restart.v1",generation:o.generation,proofSha256:legacyProofSha(o),copies:[{sha256:copies[0].sha256,bytes:copies[0].bytes.length},{sha256:copies[1].sha256,bytes:copies[1].bytes.length}],retirementAuthorized:false,capacityCreditBytes:0};
 const bytes=Buffer.from(JSON.stringify(receipt));await writeExclusive(join(root.path,o.generation.businessId,o.generation.jobRunId,"receipt.json"),bytes);return sha256(bytes);
}
export async function readOwnedLegacyReceipt(root:OwnedCopyRoot,g:NativeArchiveGeneration,expectedReceiptSha:string){
 await checkRoot(root);need(UUID.test(g.businessId)&&UUID.test(g.jobRunId)&&SHA.test(expectedReceiptSha),"LEGACY_RESTART_SCOPE");
 const raw=await readExact(join(root.path,g.businessId,g.jobRunId,"receipt.json"),8192);need(sha256(raw)===expectedReceiptSha,"LEGACY_RESTART_RECEIPT_DIGEST");
 const r=JSON.parse(raw.toString()) as LegacyOwnedReceipt;
 need(r.contract==="owned-legacy-cold-restart.v1"&&same(r.generation,g)&&SHA.test(r.proofSha256)&&r.retirementAuthorized===false&&r.capacityCreditBytes===0&&r.copies.length===2&&r.copies.every(x=>SHA.test(x.sha256)&&Number.isSafeInteger(x.bytes)&&x.bytes>28&&x.bytes<=CAP.encrypted)&&r.copies[0].sha256!==r.copies[1].sha256,"LEGACY_RESTART_RECEIPT_INVALID");
 return r;
}
/** Restart verifies independent actual fresh source before and after copies.
 * The caller supplies a previously frozen receipt digest, never a source object. */
export async function verifyOwnedLegacyRestart(input:{root:OwnedCopyRoot;generation:NativeArchiveGeneration;receiptSha:string;key:Buffer;sourceUrl:string;marker:string;consumerInventorySha256:string;expectedEvaluations:number}){
 const r=await readOwnedLegacyReceipt(input.root,input.generation,input.receiptSha);
 const freeze=()=>freezeLegacyOwnedOriginal(input.sourceUrl,input.marker,input.generation,input.expectedEvaluations,input.consumerInventorySha256);
 need(legacyProofSha(await freeze())===r.proofSha256,"LEGACY_RESTART_SOURCE_CHANGED");
 const base=join(input.root.path,input.generation.businessId,input.generation.jobRunId);
 const copies=await inspectOwnedLegacyCopies([join(base,"primary"),join(base,"recovery")],r.copies,input.key,input.generation,r.proofSha256);
 need(legacyProofSha(await freeze())===r.proofSha256,"LEGACY_RESTART_SOURCE_CHANGED");
 return {copies,sourceFreshBeforeAndAfter:true,proofSha256:r.proofSha256,...NO_AUTH};
}
export async function persistOwnedLegacyCopy(dir:string,copy:ReturnType<typeof sealLegacyOwnedCopy>){await writeExclusive(join(dir,"original.bin"),copy.bytes)}
/** Externally owned in-memory test root + exact job/tenant path, never a real cold directory.
 * Read guards require expected source receipt and explicit synthetic erasure authorization. */
type OwnedCopyRoot=Readonly<{path:string;marker:string}>;
const ownedRoots=new WeakSet<OwnedCopyRoot>();
export async function createOwnedLegacyCopyRoot(){
 const path=await realpath(await mkdtemp(join(tmpdir(),"owned-legacy-cold-copy-")));
 const root=Object.freeze({path,marker:randomBytes(32).toString("hex")});await writeExclusive(join(path,"owned-marker"),root.marker);
 ownedRoots.add(root);return root;
}
async function checkRoot(root:OwnedCopyRoot){
 need(ownedRoots.has(root)&&await realpath(root.path)===root.path&&(await readExact(join(root.path,"owned-marker"),64)).toString()===root.marker,"LEGACY_ERASURE_OWNED_CAPABILITY");
}
export async function makeOwnedLegacyCopyDirs(root:OwnedCopyRoot,g:NativeArchiveGeneration):Promise<[string,string]>{
 await checkRoot(root);need(UUID.test(g.businessId)&&UUID.test(g.jobRunId),"LEGACY_COPY_SCOPE");const base=join(root.path,g.businessId,g.jobRunId);
 await mkdir(base,{recursive:true,mode:0o700});const p=join(base,"primary"),r=join(base,"recovery");await mkdir(p,{mode:0o700});await mkdir(r,{mode:0o700});return [p,r];
}
export async function eraseOwnedLegacyCopies(root:OwnedCopyRoot,tenant:string,expectedTenant:string,g:NativeArchiveGeneration,dirs:[string,string],receiptSha:string){
 await checkRoot(root);
 need(UUID.test(tenant)&&tenant===expectedTenant&&g.businessId===tenant&&UUID.test(g.jobRunId)&&await realpath(root.path)===root.path,"LEGACY_ERASURE_SCOPE_REFUSED");
 const expected=[join(root.path,tenant,g.jobRunId,"primary"),join(root.path,tenant,g.jobRunId,"recovery")];
 need(same(dirs,expected),"LEGACY_ERASURE_FOREIGN_PATH");
 const base=join(root.path,tenant,g.jobRunId);await readOwnedLegacyReceipt(root,g,receiptSha);need(same((await readdir(base)).sort(),["primary","receipt.json","recovery"]),"LEGACY_ERASURE_UNIT_INCOMPLETE");
 // Preflight both before any unlink, no symlinks/hardlinks/foreign path or arbitrary recursion.
 for(const dir of dirs){need(await realpath(dir)===dir&&same(await readdir(dir),["original.bin"]),"LEGACY_ERASURE_EXACT_DIRECTORY");const st=await lstat(join(dir,"original.bin"));need(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1,"LEGACY_ERASURE_EXACT_FILE");}
 for(const dir of dirs){await unlink(join(dir,"original.bin"));await rmdir(dir)}
 await unlink(join(base,"receipt.json"));await rmdir(base);
 return {fixtureCopiesAbsent:true,...NO_AUTH};
}
