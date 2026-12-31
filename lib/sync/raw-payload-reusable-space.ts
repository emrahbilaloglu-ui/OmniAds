import { toSafeByteCount } from "./state-history-effective-size";
import { RAW_PAYLOAD_STORAGE_TABLES, type RawPayloadStorageTable } from "./raw-payload-storage";
import type { NativeReusableHeapAccounting } from "./native-reusable-heap";

export interface RawPayloadReusableTable {
  rawBytes: number; reusableBytes: number; effectiveBytes: number;
  measuredDatabaseBytes?: number;
  measurementPolicy?: "shopify_toast_recovery_prefix";
  metric: "visible_map_free" | "raw_fallback"; fallbackReason: string | null;
  heaps: { kind: "main" | "toast"; oid: number; heapBytes: number; visibleFreeBytes: number }[];
}
export type RawPayloadReusableSpace = Record<RawPayloadStorageTable, RawPayloadReusableTable>;

// A lower bound from at most the first4GiB of each heap. Work must not grow
// with a legacy TOAST relation; unmeasured pages never receive any credit.
export const RAW_PAYLOAD_MAP_PAGE_LIMIT = 524_288;

/** Only visibility/free-space maps, not payloads/heap tuples or indexes. Credit
 * only all-visible pages with at least half a block free; ignore all other
 * pages. Never extrapolate this bounded prefix or count dead/unvacuumed tuples. */
export const RAW_PAYLOAD_REUSABLE_SPACE_SQL = `
 WITH owner AS MATERIALIZED (
   SELECT c.oid,c.reltoastrelid,pg_total_relation_size(c.oid)::bigint raw_bytes
   FROM pg_class c WHERE c.oid=to_regclass($1) AND c.relkind='r'
 ), heaps AS MATERIALIZED (
   SELECT 'main'::text kind,oid,pg_relation_size(oid)::bigint heap_bytes FROM owner
   UNION ALL
   SELECT 'toast',reltoastrelid,pg_relation_size(reltoastrelid)::bigint FROM owner WHERE reltoastrelid<>0
 ), proof AS MATERIALIZED (
   SELECT h.*,CASE WHEN h.heap_bytes<=64::bigint*1024*1024*1024 THEN
     (SELECT COALESCE(sum(CASE WHEN f.avail>=4096 THEN
       CASE WHEN (public.pg_visibility_map(h.oid::regclass,f.blkno)).all_visible THEN f.avail ELSE 0 END
       ELSE 0 END),0)::bigint FROM (
         SELECT g AS blkno,public.pg_freespace(h.oid::regclass,g) AS avail
         FROM generate_series(0::bigint,LEAST(h.heap_bytes/8192-1,${RAW_PAYLOAD_MAP_PAGE_LIMIT - 1}::bigint)) g
         OFFSET 0
       ) f)
     ELSE NULL END visible_free_bytes
   FROM heaps h
 ) SELECT (SELECT raw_bytes FROM owner) raw_bytes,pg_database_size(current_database())::bigint database_bytes,
   jsonb_agg(jsonb_build_object('kind',kind,'oid',oid,'heap_bytes',heap_bytes,'visible_free_bytes',visible_free_bytes)) heaps
 FROM proof`;

// Extend only the measured Shopify TOAST prefix by 131,072 pages.
export const RAW_PAYLOAD_EXTENDED_TOAST_PAGE_LIMIT = 655_360;
const RECOVERY_RAW_PAYLOAD_OWNER = "shopify_raw_snapshots";
export const RAW_PAYLOAD_EXTENDED_TOAST_SQL = `
 WITH owner AS MATERIALIZED (
   SELECT c.oid,c.relname owner_name,c.reltoastrelid,pg_relation_filenode(c.oid) filenode,pg_total_relation_size(c.oid)::bigint raw_bytes
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE c.oid=to_regclass($1) AND n.nspname='public' AND c.relkind='r' AND c.relname='${RECOVERY_RAW_PAYLOAD_OWNER}'
 ), heaps AS MATERIALIZED (
   SELECT 'main'::text kind,oid,filenode,pg_relation_size(oid)::bigint heap_bytes,${RAW_PAYLOAD_MAP_PAGE_LIMIT}::bigint page_limit FROM owner
   UNION ALL
   SELECT 'toast',t.oid,pg_relation_filenode(t.oid),pg_relation_size(t.oid)::bigint,${RAW_PAYLOAD_EXTENDED_TOAST_PAGE_LIMIT}::bigint
   FROM owner o JOIN pg_class t ON t.oid=o.reltoastrelid AND t.relkind='t'
 ), proof AS MATERIALIZED (
   SELECT h.*,p.pages,p.eligible_pages,p.visible_free_bytes FROM heaps h
   CROSS JOIN LATERAL (
     SELECT count(*)::bigint pages,count(*) FILTER(WHERE f.eligible)::bigint eligible_pages,
       coalesce(sum(CASE WHEN f.eligible THEN f.avail ELSE 0 END),0)::bigint visible_free_bytes FROM (
       SELECT a.avail,CASE WHEN a.avail>=4096 THEN (public.pg_visibility_map(h.oid::regclass,a.blkno)).all_visible ELSE false END eligible
       FROM (SELECT g blkno,public.pg_freespace(h.oid::regclass,g) avail FROM generate_series(
        0::bigint,LEAST(h.heap_bytes/8192-1,h.page_limit-1)) g
        WHERE h.heap_bytes<=64::bigint*1024*1024*1024 AND current_setting('block_size')::int=8192 OFFSET 0) a OFFSET 0
     ) f
   ) p
 ), verified AS MATERIALIZED (
   SELECT p.*,pg_relation_filenode(p.oid) after_filenode,pg_relation_size(p.oid)::bigint after_heap_bytes FROM proof p
 )
 SELECT (SELECT raw_bytes FROM owner) raw_bytes,
   pg_database_size(current_database())::bigint database_bytes,
   current_setting('block_size')::int block_size,
   (SELECT owner_name FROM owner) owner_name,(SELECT oid FROM owner) owner_oid,(SELECT reltoastrelid FROM owner) toast_oid,
   (SELECT c.reltoastrelid FROM owner o JOIN pg_class c ON c.oid=o.oid) after_toast_oid,
   (SELECT pg_relation_filenode(oid) FROM owner) after_owner_filenode,
   jsonb_agg(jsonb_build_object('kind',kind,'oid',oid,'filenode',filenode,'after_filenode',after_filenode,
    'heap_bytes',heap_bytes,'after_heap_bytes',after_heap_bytes,'page_limit',page_limit,'pages',pages,
    'eligible_pages',eligible_pages,'visible_free_bytes',visible_free_bytes)) heaps
 FROM verified`;

function extendedIdentityValid(row: Record<string, unknown>, expectedOwner: RawPayloadStorageTable | undefined): boolean {
  const owner = toSafeByteCount(row.owner_oid);
  const toast = toSafeByteCount(row.toast_oid);
  const ownerFilenode = toSafeByteCount(row.after_owner_filenode);
  if (
    expectedOwner !== RECOVERY_RAW_PAYLOAD_OWNER || row.owner_name !== expectedOwner ||
    row.block_size !== 8192 || !owner || !toast || owner === toast || !ownerFilenode ||
    toSafeByteCount(row.after_toast_oid) !== toast || !Array.isArray(row.heaps) || row.heaps.length !== 2
  ) return false;

  const seen = new Set<number>();
  for (const value of row.heaps) {
    if (!value || typeof value !== "object") return false;
    const heap = value as Record<string, unknown>;
    if (heap.kind !== "main" && heap.kind !== "toast") return false;
    const isMain = heap.kind === "main";
    const oid = isMain ? owner : toast;
    const limit = isMain ? RAW_PAYLOAD_MAP_PAGE_LIMIT : RAW_PAYLOAD_EXTENDED_TOAST_PAGE_LIMIT;
    const filenode = toSafeByteCount(heap.filenode);
    const length = toSafeByteCount(heap.heap_bytes);
    const pages = toSafeByteCount(heap.pages);
    const eligible = toSafeByteCount(heap.eligible_pages);
    const free = toSafeByteCount(heap.visible_free_bytes);
    if (
      toSafeByteCount(heap.oid) !== oid || seen.has(oid) || !filenode ||
      toSafeByteCount(heap.after_filenode) !== filenode || (isMain && filenode !== ownerFilenode) ||
      length === null || length !== toSafeByteCount(heap.after_heap_bytes) || length % 8192 !== 0 || length > 64 * 1024 ** 3 ||
      toSafeByteCount(heap.page_limit) !== limit || pages !== Math.min(length / 8192, limit) ||
      eligible === null || eligible > pages || free === null || free < eligible * 4096 || free > eligible * 8192
    ) return false;
    seen.add(oid);
  }
  return true;
}

export function deriveRawPayloadReusableTable(rawBytes: number, row: Record<string, unknown> | null,
  error = "measurement_unavailable", extendedToast = false, expectedOwner?: RawPayloadStorageTable): RawPayloadReusableTable {
  const fallback = (reason: string): RawPayloadReusableTable => ({ rawBytes, reusableBytes: 0, effectiveBytes: rawBytes,
    metric: "raw_fallback", fallbackReason: reason, heaps: [], ...(extendedToast ? {measurementPolicy:"shopify_toast_recovery_prefix" as const} : {}) });
  if (toSafeByteCount(rawBytes) === null) return fallback("raw_measurement_invalid");
  if (!row) return fallback(error);
  if (extendedToast && !extendedIdentityValid(row,expectedOwner)) return fallback("extended_map_identity_invalid");
  const measuredRaw = toSafeByteCount(row.raw_bytes);
  const database = toSafeByteCount(row.database_bytes);
  if (measuredRaw === null || database === null || database < measuredRaw || !Array.isArray(row.heaps) || row.heaps.length < 1 || row.heaps.length > 2)
    return fallback("map_proof_invalid");
  const heaps: RawPayloadReusableTable["heaps"] = [], seen = new Set<number>();
  for (const value of row.heaps) {
    if (!value || typeof value !== "object") return fallback("map_proof_invalid");
    const p = value as Record<string, unknown>, oid = toSafeByteCount(p.oid), length = toSafeByteCount(p.heap_bytes),
      free = toSafeByteCount(p.visible_free_bytes);
    if (oid === null || oid === 0 || seen.has(oid) || !["main", "toast"].includes(String(p.kind)) ||
      length === null || free === null || length % 8192 !== 0 || free > Math.min(length, (extendedToast && p.kind === "toast" ? RAW_PAYLOAD_EXTENDED_TOAST_PAGE_LIMIT : RAW_PAYLOAD_MAP_PAGE_LIMIT) * 8192) || length > 64 * 1024 ** 3 ||
      heaps.some(x => x.kind === p.kind)) return fallback("map_proof_invalid");
    seen.add(oid); heaps.push({ kind: p.kind as "main" | "toast", oid, heapBytes: length, visibleFreeBytes: free });
  }
  const raw = Math.max(rawBytes, measuredRaw), allocated = heaps.reduce((n,h) => n+h.heapBytes,0);
  if (!heaps.some(h => h.kind === "main") || allocated > raw) return fallback("map_proof_invalid");
  // A full extra MiB per measured heap remains uncredited for map/concurrent
  // measurement boundaries. The existing global physical512MiB reserve and
  // whole-headroom reservation remain independently enforced.
  const reusable = heaps.reduce((n,h) => n+Math.max(0,h.visibleFreeBytes-1024**2),0);
  return { rawBytes: raw, measuredDatabaseBytes: database, reusableBytes: reusable, effectiveBytes: raw-reusable,
    metric: "visible_map_free", fallbackReason: null, heaps, ...(extendedToast ? {measurementPolicy:"shopify_toast_recovery_prefix" as const} : {}) };
}

export async function measureRawPayloadReusableSpace(sql: { query(text: string, args: unknown[]): Promise<Record<string, unknown>[]> },
  tableBytes: Record<string, number>, recovery = false): Promise<RawPayloadReusableSpace> {
  const result = {} as RawPayloadReusableSpace;
  const oids = new Set<number>();
  for (const table of RAW_PAYLOAD_STORAGE_TABLES) {
    const extendedToast = recovery && table === RECOVERY_RAW_PAYLOAD_OWNER;
    try {
      const rows = await sql.query(extendedToast ? RAW_PAYLOAD_EXTENDED_TOAST_SQL : RAW_PAYLOAD_REUSABLE_SPACE_SQL, [`public.${table}`]);
      const proof = deriveRawPayloadReusableTable(tableBytes[table]!, rows.length === 1 ? rows[0]! : null, "measurement_unavailable", extendedToast, table);
      // The two owners must not receive credit for any shared physical heap.
      if (proof.heaps.some(h => oids.has(h.oid))) {
        for (const previous of RAW_PAYLOAD_STORAGE_TABLES) if (result[previous])
          result[previous] = deriveRawPayloadReusableTable(tableBytes[previous]!, null, "overlapping_heap_proof", recovery && previous === RECOVERY_RAW_PAYLOAD_OWNER, previous);
        result[table] = deriveRawPayloadReusableTable(tableBytes[table]!, null, "overlapping_heap_proof", extendedToast, table);
      } else { result[table] = proof; for (const h of proof.heaps) oids.add(h.oid); }
    } catch { result[table] = deriveRawPayloadReusableTable(tableBytes[table]!, null, "measurement_unavailable", extendedToast, table); }
  }
  return result;
}

export function mergeRawPayloadReusableAccounting(native: NativeReusableHeapAccounting, raw: RawPayloadReusableSpace): NativeReusableHeapAccounting {
  const components = RAW_PAYLOAD_STORAGE_TABLES.flatMap(table => {
    const p = raw[table]; return p.metric === "visible_map_free" ? p.heaps.map(h => ({
      relation: `${table}:${h.kind}`, provenFreeBytes: Math.max(0,h.visibleFreeBytes-1024**2),
    })) : [];
  }).filter(x => x.provenFreeBytes > 0);
  if (!components.length) return native;
  const nativeBytes = native.metric === "raw_minus_proven_native_heap_free" && native.fallbackReason === null
    ? native.provenReusableHeapBytes ?? native.reusableHeapBytes : 0;
  if (nativeBytes > 0) components.unshift({ relation: "engine_v3_ad_decision_evaluations", provenFreeBytes: nativeBytes });
  const proven = components.reduce((n,c) => n+c.provenFreeBytes,0);
  if (!Number.isSafeInteger(proven) || proven > native.rawDatabaseBytes) return native;
  return { metric: "raw_minus_proven_disjoint_heap_free", relation: "disjoint_native_and_raw_heaps",
    rawDatabaseBytes: native.rawDatabaseBytes, accountedDatabaseBytes: native.rawDatabaseBytes-proven,
    reusableHeapBytes: proven, fallbackReason: null, components };
}
