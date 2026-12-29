import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client } from "pg";
import { assertRawPayloadStorageReady, RAW_PAYLOAD_STORAGE_TABLES } from "../lib/sync/raw-payload-storage";
import { internRawPayloadPage } from "../lib/sync/raw-payload-compaction";
import { verifyRawPayloadReusableSpacePg } from "./raw-payload-reusable-space-pg";

/** Exercise actual archive UPSERT and its TOAST owner on a disposable migrated
 * DB only. No change to archive row authority, raw identity or lineage clocks. */
export async function verifyShopifyArchiveToastReusePg(db: Client) {
  const { rows: [identity] } = await db.query("SELECT current_database() db,host(inet_server_addr()) host,inet_server_port() port");
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert(["sync_retention_seam", "raw_payload_owned_qa"].includes(identity.db));
  assert(identity.host === "127.0.0.1" && ![5432,15432].includes(identity.port));
  assert.equal(url.hostname, identity.host);
  assert.equal(Number(url.port), identity.port);
  assert.equal(url.pathname, "/" + identity.db);

  const { rows: [owner] } = await db.query(
    "INSERT INTO users (name,email,password_hash) VALUES ('Archive fixture','archive-toast-fixture@example.invalid','fixture') RETURNING id::text");
  const { rows: [business] } = await db.query(
    "INSERT INTO businesses (name,owner_id) VALUES ('Archive fixture',$1::uuid) RETURNING id::text",[owner.id]);
  const businessId=business.id as string, providerAccountId="archive-toast-fixture.myshopify.com";
  const { insertShopifyRawSnapshot, buildShopifyRawSnapshotHash, upsertShopifyOrders } =
    await import("../lib/shopify/warehouse");

  const rawPayload={ orders: [{ id: "fixture-order" }] };
  const makeSnapshot=async (date:string, fetchedAt:string) => {
    const hashInput={businessId,providerAccountId,endpointName:"orders",startDate:date,endDate:date,payload:rawPayload};
    const id=await insertShopifyRawSnapshot({
      ...hashInput, entityScope:"order", payloadJson:rawPayload,
      payloadHash:buildShopifyRawSnapshotHash(hashInput), status:"fetched", fetchedAt,
    });
    assert(id); return id;
  };
  const first=await makeSnapshot("2026-08-01","2026-08-01T01:00:00Z");
  const repeated=await makeSnapshot("2026-08-01","2026-08-01T02:00:00Z");
  const nextWindow=await makeSnapshot("2026-08-02","2026-08-02T01:00:00Z");
  assert.equal(first,repeated,"same scoped content is deduplicated");
  assert.notEqual(first,nextWindow,"window-specific raw provenance remains a separate snapshot");
  const raw=(await db.query("SELECT id::text,payload_hash,observation_count::int FROM shopify_raw_snapshots WHERE id=ANY($1::uuid[])",[[first,nextWindow]])).rows;
  const repeatRow=raw.find(r=>r.id===first), nextRow=raw.find(r=>r.id===nextWindow);
  assert.equal(repeatRow?.observation_count,2);
  assert.notEqual(repeatRow?.payload_hash,nextRow?.payload_hash);
  assert.equal((await db.query("SELECT count(*)::int n FROM shopify_raw_snapshot_observations WHERE snapshot_id=$1::uuid",[first])).rows[0].n,2);

  const {rows:[ownerRelation]}=await db.query("SELECT reltoastrelid::regclass::text AS rel FROM pg_class WHERE oid='public.shopify_entity_payload_archives'::regclass");
  assert(/^pg_toast\.pg_toast_[0-9]+$/.test(ownerRelation.rel));
  const chunks=async ()=>(await db.query(
    `SELECT chunk_id::text, count(*)::int AS chunks FROM ${ownerRelation.rel} GROUP BY chunk_id ORDER BY chunk_id`)).rows as {chunk_id:string;chunks:number}[];
  const payload={
    id:"fixture-order", numeric:1,
    data:Array.from({length:1000},(_,n)=>createHash("sha256").update("archive-fixture-"+n).digest("hex")),
  };
  const order={ businessId, providerAccountId, shopId:providerAccountId, orderId:"fixture-order",
    orderCreatedAt:"2026-08-01T00:00:00Z", orderUpdatedAt:"2026-08-01T01:00:00Z",
    payloadJson:payload, sourceSnapshotId:first,
  };
  const readArchive=async ()=>(await db.query(
    `SELECT ctid::text, payload_hash,payload_json,payload_json::text AS payload_text,source_snapshot_id::text,source_updated_at::text,updated_at::text
     FROM shopify_entity_payload_archives WHERE business_id=$1 AND provider_account_id=$2 AND shop_id=$2
       AND entity_type='order' AND entity_id='fixture-order'`,[businessId,providerAccountId])).rows[0];
  const baseline=await chunks();
  await upsertShopifyOrders([order]);
  const firstChunks=await chunks();
  const fixtureChunks=firstChunks.filter(x=>!baseline.some(y=>x.chunk_id===y.chunk_id));
  assert.equal(fixtureChunks.length,1);
  assert(fixtureChunks[0].chunks>1,"fixture must actually exercise external TOAST");
  const initial=await readArchive();
  await upsertShopifyOrders([order]);
  assert.deepEqual(await readArchive(),initial,"existing no-op guard still refuses identical observation");
  assert.deepEqual(await chunks(),firstChunks);

  await upsertShopifyOrders([{...order,sourceSnapshotId:nextWindow,orderUpdatedAt:"2026-08-02T01:00:00Z"}]);
  const metadataOnly=await readArchive();
  assert.notEqual(metadataOnly.ctid,initial.ctid,"valid metadata-only update must still occur");
  assert.equal(metadataOnly.source_snapshot_id,nextWindow);
  assert.equal(new Date(metadataOnly.source_updated_at).toISOString(),"2026-08-02T01:00:00.000Z");
  assert.equal(metadataOnly.payload_hash,initial.payload_hash);
  assert.deepEqual(metadataOnly.payload_json,initial.payload_json);
  assert.deepEqual(await chunks(),firstChunks,"metadata-only write must retain the actual TOAST identity");
  const typed=(await db.query("SELECT source_snapshot_id::text FROM shopify_orders WHERE business_id=$1 AND provider_account_id=$2 AND order_id='fixture-order'",[businessId,providerAccountId])).rows[0];
  assert.equal(typed.source_snapshot_id,nextWindow,"typed and archive provenance both advance");

  // Deliberately force the old hash onto numeric 1.0 in this synthetic row.
  // Ordinary JS JSON.stringify normalizes 1.0 to 1; the negative control
  // ensures even equal-hash JSONB-semantic equality cannot reuse wrong bytes.
  await db.query(
    `UPDATE shopify_entity_payload_archives SET payload_json=jsonb_set(payload_json,'{numeric}','1.0'::jsonb)
      WHERE business_id=$1 AND provider_account_id=$2 AND shop_id=$2 AND entity_type='order' AND entity_id='fixture-order'`,
    [businessId,providerAccountId]);
  const forced=await readArchive();
  assert.equal(forced.payload_hash,initial.payload_hash);
  assert(forced.payload_text.includes('"numeric": 1.0'));
  await upsertShopifyOrders([{...order,sourceSnapshotId:first,orderUpdatedAt:"2026-08-02T01:00:00Z"}]);
  const exact=await readArchive();
  assert.equal(exact.payload_hash,forced.payload_hash);
  assert(exact.payload_text.includes('"numeric": 1'));
  assert(!exact.payload_text.includes('"numeric": 1.0'),"must not share merely JSONB-equivalent bytes");
  assert.equal(exact.source_snapshot_id,first);
  assert.equal(exact.source_updated_at,metadataOnly.source_updated_at);
  const exactChunks=(await chunks()).filter(x=>!baseline.some(y=>x.chunk_id===y.chunk_id));
  assert.equal(exactChunks.length,1);

  const changedPayload={...payload,data:[...payload.data.slice(0,-1),"changed"]};
  await upsertShopifyOrders([{...order,sourceSnapshotId:nextWindow,orderUpdatedAt:"2026-08-02T01:00:00Z",payloadJson:changedPayload}]);
  const changed=await readArchive();
  assert.notEqual(changed.payload_hash,metadataOnly.payload_hash);
  assert.deepEqual(changed.payload_json,changedPayload);
  assert.equal(changed.source_snapshot_id,nextWindow);
  assert(! (await chunks()).some(x=>x.chunk_id===exactChunks[0].chunk_id),"changed payload must replace old TOAST bytes");
  console.log("[shopify-archive-toast] PASS actual writer: no-op guard, scoped raw content + two receipts, metadata provenance advances with TOAST identity reused, forced hash-equal numeric text change preserved, changed payload archived");
}

/** Real source functions and caller, restricted to the two owned seam DBs.
 * No production connection or customer fixture is accepted. */
export async function verifyRawPayloadStoragePg(db: Client) {
  const { rows: [identity] } = await db.query("SELECT current_user username,current_database() db,host(inet_server_addr()) host,inet_server_port() port");
  assert(["sync_retention_seam", "raw_payload_owned_qa"].includes(identity.db));
  assert(["127.0.0.1", "::1"].includes(identity.host) && ![5432,15432].includes(identity.port));
  await assertRawPayloadStorageReady(db);
  const payload = Array.from({ length: 400 }, (_, i) => ({ id: String(i), value: `stable-${i * 7927}-same-provider-data` }));
  for (const table of RAW_PAYLOAD_STORAGE_TABLES) {
    const fn = table === "meta_raw_snapshots" ? "adsecute_meta_raw_payload" : "adsecute_shopify_raw_payload";
    const business = "8ab00000-0000-4000-8000-000000000001", foreign = "8ab00000-0000-4000-8000-000000000002";
    const ids = [1,2,3,4,5,6,7,8].map(n => `8ac00000-0000-4000-8000-${String(n).padStart(12,"0")}`);
    // Real oldest-tail skew plus the competing production retention index:
    // a literal cutoff can prefer a tiny date range without scope bounds.
    await db.query(`CREATE INDEX IF NOT EXISTS idx_${table}_retention ON public.${table}(fetched_at,id${table==="meta_raw_snapshots"?",partition_id":""})`);
    await db.query(`INSERT INTO public.${table}(id,business_id,provider_account_id,endpoint_name,entity_scope,start_date,end_date,
      payload_json,payload_hash,fetched_at,created_at,updated_at,payload_storage_state)
      SELECT gen_random_uuid(),'raw-owner-plan-future-fixture','future-account','orders','fixture','2099-01-01','2099-01-01',
        'null'::jsonb,md5(g::text),'2099-01-01'::timestamptz+g*interval '1 second',
        '2099-01-01'::timestamptz,'2099-01-01'::timestamptz,1 FROM generate_series(1,3000)g`);
    await db.query(`ANALYZE public.${table}`);
    await db.query("BEGIN;SET LOCAL enable_seqscan=off");
    try {
      for (let i = 0; i < ids.length; i++) await db.query(`INSERT INTO public.${table}
        (id,business_id,provider_account_id,endpoint_name,entity_scope,start_date,end_date,payload_json,payload_hash,fetched_at,created_at,updated_at)
        VALUES($1::uuid,$2,$3,'orders','scope','2020-01-01','2020-01-01',$4::jsonb,$5,$6::timestamptz,$6::timestamptz,$6::timestamptz)`,
      [ids[i], i === 3 ? foreign : business, i === 4 ? "other-account" : "qa-account",
        i>=6?JSON.stringify({numeric:1,items:payload}).replace('"numeric":1,',i===7?'"numeric":1.0,':'"numeric":1,'):
          JSON.stringify(i === 1 || i === 5 ? { changed: payload } : payload),
        i>=6?"hash-numeric":i === 1 ? "hash-b" : "hash-a", `2020-01-0${i === 2 ? 9 : i+1}T01:00:00Z`]);
      const before = (await db.query(`SELECT id::text,payload_json::text payload,
        (to_jsonb(s)-ARRAY['payload_json','payload_ref_id','payload_ref_sha256','payload_storage_state'])::text metadata
        FROM public.${table} s WHERE id=ANY($1::uuid[]) ORDER BY id`, [ids])).rows;
      let converted = 0;
      // Other old owned fixtures may precede ours; keep the owned pass finite.
      for (let i = 0; i < 128; i++) {
        const result = await internRawPayloadPage(db, table); converted += result.interned;
        if (!(await db.query(`SELECT 1 FROM public.${table} WHERE id=ANY($1::uuid[]) AND payload_storage_state=0 LIMIT 1`, [ids])).rowCount) break;
      }
      assert(converted >= 1);
      const after = (await db.query(`SELECT id::text,public.${fn}(s)::text payload,
        (to_jsonb(s)-ARRAY['payload_json','payload_ref_id','payload_ref_sha256','payload_storage_state'])::text metadata
        FROM public.${table} s WHERE id=ANY($1::uuid[]) ORDER BY id`, [ids])).rows;
      assert.deepEqual(after, before, `${table}: payload or original observation bytes changed`);
      const physical = (await db.query(`SELECT id::text,payload_ref_id::text,payload_storage_state FROM public.${table} WHERE id=ANY($1::uuid[]) ORDER BY id`, [ids])).rows;
      assert.equal(physical.find(r => r.id === ids[2]).payload_ref_id, ids[0]);
      for (const i of [0,1,3,4,5,6,7]) assert.equal(physical.find(r => r.id === ids[i]).payload_ref_id, null);
      // Even an exhausted queue keeps a real date Index Cond. A volatile
      // clock_timestamp() would leave only a Filter and scan future rows.
      if(identity.db==="raw_payload_owned_qa")assert.equal((await internRawPayloadPage(db,table)).selected,0);
      // All three A→B→A clocks/IDs remain distinct. Equal hashes across scope or
      // unequal payloads never cause sharing; the actual JSONB equality rules.
      for (const [label, sql, args] of [
        ["hash drift", `UPDATE public.${table} SET payload_ref_sha256=repeat('0',64) WHERE id=$1::uuid`, [ids[2]]],
        ["foreign scope", `UPDATE public.${table} SET payload_ref_id=$2::uuid WHERE id=$1::uuid`, [ids[2],ids[3]]],
        ["nested reference", `UPDATE public.${table} SET payload_storage_state=2,payload_json='null'::jsonb,payload_ref_id=$2::uuid,payload_ref_sha256=repeat('0',64) WHERE id=$1::uuid`, [ids[0],ids[1]]],
      ] as const) {
        await db.query("SAVEPOINT drift"); await db.query(sql, [...args]);
        const refusal = await db.query(`SELECT public.${fn}(s) FROM public.${table} s WHERE id=$1::uuid`, [ids[2]])
          .then(() => null, e => e.code);
        assert.equal(refusal, "22000", label); await db.query("ROLLBACK TO SAVEPOINT drift");
      }
      await db.query("COMMIT");
      if (identity.db === "sync_retention_seam" && table === "meta_raw_snapshots") {
        const { getLatestMetaRawSnapshot } = await import("../lib/meta/warehouse");
        const { readMetaRawSnapshotAsOf } = await import("../lib/meta/raw-snapshot-observations");
        const latest = await getLatestMetaRawSnapshot({ businessId: business, providerAccountId: "qa-account", endpointName: "orders" });
        assert.equal(latest?.id,ids[2]); assert.deepEqual(latest?.payload_json,payload);
        assert.equal((await readMetaRawSnapshotAsOf({ businessId:business,providerAccountId:"qa-account",endpointName:"orders",asOf:"2020-01-03T00:00:00Z" }))?.snapshotId,ids[1]);
        assert.equal((await readMetaRawSnapshotAsOf({ businessId:business,providerAccountId:"qa-account",endpointName:"orders",asOf:"2020-01-10T00:00:00Z" }))?.snapshotId,ids[2]);
      }
      if(identity.db==="sync_retention_seam"&&table==="shopify_raw_snapshots") {
        const {readShopifyRawSnapshotOriginal}=await import("../lib/shopify/warehouse");
        const original=await readShopifyRawSnapshotOriginal({businessId:business,providerAccountId:"qa-account",snapshotId:ids[2]!});
        assert.equal(original?.id,ids[2]);assert.deepEqual(original?.payload_json,payload);
        assert.equal(await readShopifyRawSnapshotOriginal({businessId:foreign,providerAccountId:"qa-account",snapshotId:ids[2]!}),null);
      }
      const competitor=new Client({host:identity.host,port:identity.port,database:identity.db,user:identity.username});
      await competitor.connect();
      try {
        await db.query("BEGIN");
        await db.query(`SELECT id FROM public.${table} WHERE id=$1::uuid FOR KEY SHARE`,[ids[0]]);
        await competitor.query("BEGIN;SET LOCAL lock_timeout='100ms'");
        assert.equal(await competitor.query(`DELETE FROM public.${table} WHERE id=$1::uuid`,[ids[0]])
          .then(()=>null,e=>e.code),"55P03","concurrent retention bypassed the actual owner key-share lock");
        await competitor.query("ROLLBACK");await db.query("ROLLBACK");
      } finally {await competitor.end();}
      const deletionRefusal = await db.query(`DELETE FROM public.${table} WHERE id=$1::uuid`, [ids[0]])
        .then(() => null, e => e.code);
      assert.equal(deletionRefusal, "23503", `${table}: owner collected while still referenced`);
      // Business offboarding may delete roots before their aliases, provided
      // the existing transaction removes the whole business before COMMIT.
      await db.query("BEGIN");
      await db.query(`DELETE FROM public.${table} WHERE id=$1::uuid`, [ids[0]]);
      await db.query(`DELETE FROM public.${table} WHERE business_id=$1`, [business]);
      await db.query("COMMIT");
      assert.equal((await db.query(`SELECT 1 FROM public.${table} WHERE business_id=$1`, [business])).rowCount, 0);
      assert.equal((await db.query(`SELECT public.${fn}(s) FROM public.${table} s WHERE id=$1::uuid`, [ids[3]])).rowCount, 1);
      await db.query(`DELETE FROM public.${table} WHERE id=$1::uuid`, [ids[3]]);
      await db.query(`DELETE FROM public.${table} WHERE business_id='raw-owner-plan-future-fixture'`);
    } catch (e) { await db.query("ROLLBACK"); throw e; }
  }
  console.log("[raw-payload-storage] PASS real caller: A-B-A original bytes/IDs/clocks, scope/hash/nesting refusal, pinned owner and deferred whole-business erasure");
  await verifyRawPayloadReusableSpacePg(db);
  if (identity.db === "sync_retention_seam") await verifyShopifyArchiveToastReusePg(db);
}
