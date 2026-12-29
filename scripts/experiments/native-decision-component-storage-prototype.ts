/** Synthetic PG storage experiment. No application migrations, writers or live reads. */
import assert from "node:assert/strict";
import { Client } from "pg";
import { decisionComponentObjectShapeSql,experimentalDecisionPairSql,experimentalDecisionBlockersSql,NATIVE_DECISION_COMPONENT_ENCODING,NATIVE_DECISION_COMPONENT_MAX_BYTES } from "./native-decision-components-codec";

const url=new URL(process.env.NATIVE_COMPONENT_FIXTURE_DATABASE_URL??"invalid:");
assert.equal(url.protocol,"postgresql:");
assert.equal(url.hostname,"127.0.0.1");
assert.equal(url.pathname,"/native_component_fixture");
assert.ok(Number(url.port)>20000);
assert.equal(url.username,"fixture");
assert.equal(url.search,"");
const db=new Client({connectionString:url.toString(),statement_timeout:60000});
const sizes=async(...relations:string[])=>{
  const result=await db.query<{relation:string;heap:string;indexes:string;total:string}>(
    "SELECT r AS relation,pg_relation_size(r::regclass)::text heap,pg_indexes_size(r::regclass)::text indexes,pg_total_relation_size(r::regclass)::text total FROM unnest($1::text[]) r",[relations]);
  return result.rows.map(row=>({relation:row.relation,heap:Number(row.heap),indexes:Number(row.indexes),total:Number(row.total)}));
};
async function rejected(sql:string,code:string){
  await db.query("SAVEPOINT refusal");
  try{await assert.rejects(db.query(sql),(e:unknown)=>!!e&&typeof e==="object"&&"code"in e&&e.code===code);}
  finally{await db.query("ROLLBACK TO refusal");await db.query("RELEASE refusal");}
}
async function main(){
  await db.connect();
  try{
    await db.query("BEGIN");
    await db.query(`
      CREATE TEMP TABLE inline_eval(
        evaluation_id bigint PRIMARY KEY, tenant integer NOT NULL, ad_id integer NOT NULL,
        job_run integer NOT NULL, evaluated_at timestamptz NOT NULL, input_hash text NOT NULL,
        decision_hash text NOT NULL, creative_input jsonb NOT NULL,
        decision_output jsonb NOT NULL, prior_hysteresis jsonb NOT NULL);
      CREATE INDEX inline_identity ON inline_eval(tenant,ad_id,job_run,input_hash,decision_hash);
      CREATE TEMP TABLE component_object(
        tenant integer NOT NULL, digest bytea NOT NULL, pair jsonb NOT NULL,
        encoding text NOT NULL, byte_length integer NOT NULL,
        PRIMARY KEY(tenant,digest),
        CHECK(octet_length(digest)=32 AND digest=sha256(convert_to(pair::text,'UTF8'))),
        CHECK(${decisionComponentObjectShapeSql('pair')}),
        CHECK(encoding='${NATIVE_DECISION_COMPONENT_ENCODING}'),
        CHECK(byte_length=octet_length(convert_to(pair::text,'UTF8')) AND byte_length BETWEEN 1 AND ${NATIVE_DECISION_COMPONENT_MAX_BYTES}));
      CREATE TEMP TABLE normalized_eval(
        evaluation_id bigint PRIMARY KEY, tenant integer NOT NULL, ad_id integer NOT NULL,
        job_run integer NOT NULL,evaluated_at timestamptz NOT NULL,input_hash text NOT NULL,
        decision_hash text NOT NULL,creative_input jsonb NOT NULL,
        decision_output jsonb,prior_hysteresis jsonb,component_ref bytea,
        CHECK((component_ref IS NULL AND decision_output IS NOT NULL AND prior_hysteresis IS NOT NULL)
          OR(component_ref IS NOT NULL AND decision_output IS NULL AND prior_hysteresis IS NULL)),
        FOREIGN KEY(tenant,component_ref) REFERENCES component_object(tenant,digest));
      CREATE INDEX normalized_identity ON normalized_eval(tenant,ad_id,job_run,input_hash,decision_hash);
      CREATE FUNCTION pg_temp.immutable_component() RETURNS trigger LANGUAGE plpgsql AS
      $$BEGIN RAISE EXCEPTION 'IMMUTABLE_COMPONENT' USING ERRCODE='55000';END$$;
      CREATE TRIGGER immutable_component BEFORE UPDATE OR DELETE ON component_object
        FOR EACH ROW EXECUTE FUNCTION pg_temp.immutable_component();
      CREATE TEMP VIEW resolved_eval AS SELECT e.evaluation_id,e.tenant,e.ad_id,e.job_run,e.evaluated_at,
        e.input_hash,e.decision_hash,e.creative_input,
        resolved.pair->'decision_output' decision_output,resolved.pair->'prior_hysteresis' prior_hysteresis
        FROM normalized_eval e CROSS JOIN LATERAL (SELECT ${experimentalDecisionPairSql('e','component_object')} pair) resolved;
      WITH entities AS(
        SELECT ad_id,
          jsonb_build_object('verdict','observe','precision',12345678901234567890.123456789::numeric,
            'details',(SELECT string_agg(md5(ad_id||'-output-'||k),'') FROM generate_series(1,38) k)) decision_output,
          jsonb_build_object('history',(SELECT string_agg(md5(ad_id||'-prior-'||k),'') FROM generate_series(1,22) k)) prior_hysteresis
        FROM generate_series(1,400) ad_id)
      INSERT INTO inline_eval
      SELECT (tenant*10000000+ad_id*100+revision)::bigint,tenant,ad_id,revision,
        '2026-12-05T03:00:00Z'::timestamptz+revision*interval '20 minutes',
        encode(sha256(convert_to(tenant||'-'||ad_id||'-'||revision,'UTF8')),'hex'),
        encode(sha256(convert_to(decision_output::text,'UTF8')),'hex'),
        jsonb_build_object('clock',revision,'provenance',(SELECT string_agg(md5(tenant||'-'||ad_id||'-'||revision||'-'||k),'') FROM generate_series(1,48) k)),
        decision_output,prior_hysteresis
      FROM entities CROSS JOIN generate_series(1,2) tenant CROSS JOIN generate_series(1,20) revision;
      INSERT INTO component_object
      SELECT DISTINCT tenant,sha256(convert_to(pair::text,'UTF8')),pair,'${NATIVE_DECISION_COMPONENT_ENCODING}',octet_length(convert_to(pair::text,'UTF8'))
      FROM (SELECT tenant,jsonb_build_object('decision_output',decision_output,'prior_hysteresis',prior_hysteresis) pair FROM inline_eval) q;
      INSERT INTO normalized_eval
      SELECT evaluation_id,tenant,ad_id,job_run,evaluated_at,input_hash,decision_hash,creative_input,
        CASE WHEN job_run=1 THEN decision_output ELSE NULL END,
        CASE WHEN job_run=1 THEN prior_hysteresis ELSE NULL END,
        CASE WHEN job_run=1 THEN NULL ELSE sha256(convert_to(jsonb_build_object('decision_output',decision_output,'prior_hysteresis',prior_hysteresis)::text,'UTF8')) END
      FROM inline_eval;
    `);
    const rows=(await db.query(`SELECT (SELECT count(*)::int FROM inline_eval) originals,
      (SELECT count(*)::int FROM normalized_eval) normalized,
      (SELECT count(*)::int FROM component_object) objects,
      (SELECT count(*)::int FROM normalized_eval WHERE component_ref IS NULL) inline,
      (SELECT count(*)::int FROM inline_eval i FULL JOIN resolved_eval r USING(evaluation_id)
        WHERE i.tenant IS DISTINCT FROM r.tenant OR i.ad_id IS DISTINCT FROM r.ad_id
          OR i.job_run IS DISTINCT FROM r.job_run OR i.evaluated_at IS DISTINCT FROM r.evaluated_at
          OR i.input_hash IS DISTINCT FROM r.input_hash OR i.decision_hash IS DISTINCT FROM r.decision_hash
          OR i.creative_input::text IS DISTINCT FROM r.creative_input::text
          OR i.decision_output::text IS DISTINCT FROM r.decision_output::text
          OR i.prior_hysteresis::text IS DISTINCT FROM r.prior_hysteresis::text) mismatches`)).rows[0];
    assert.deepEqual(rows,{originals:16000,normalized:16000,objects:800,inline:800,mismatches:0});
    // A legacy exporter must refuse reference-backed rows, not produce empty
    // output/prior fields. A future versioned package must include the object
    // population and verify exact restored relation bytes and tenant FK closure.
    assert.equal((await db.query("SELECT count(*)::int n FROM normalized_eval WHERE decision_output IS NULL OR prior_hysteresis IS NULL")).rows[0].n,15200);
    await db.query(`
      CREATE TEMP TABLE restored_component (LIKE component_object INCLUDING ALL);
      CREATE TEMP TABLE restored_eval (LIKE normalized_eval INCLUDING ALL);
      ALTER TABLE restored_eval ADD FOREIGN KEY(tenant,component_ref) REFERENCES restored_component(tenant,digest);
      INSERT INTO restored_component SELECT * FROM component_object;
      INSERT INTO restored_eval SELECT * FROM normalized_eval;
    `);
    for(const [original,restored] of [["component_object","restored_component"],["normalized_eval","restored_eval"]]){
      const diff=(await db.query(`SELECT count(*)::int n FROM ((SELECT * FROM ${original} EXCEPT ALL SELECT * FROM ${restored})
        UNION ALL(SELECT * FROM ${restored} EXCEPT ALL SELECT * FROM ${original})) q`)).rows[0].n;
      assert.equal(diff,0);
    }
    // The exact content key cannot silently bind different bytes: PostgreSQL
    // validates the digest, and the application must compare existing bytes
    // after INSERT ON CONFLICT DO NOTHING before attaching an evaluation.
    const object=(await db.query("SELECT tenant,digest,pair::text bytes,encoding,byte_length FROM component_object ORDER BY tenant,digest LIMIT 1")).rows[0];
    const duplicate=await db.query("INSERT INTO component_object VALUES($1,$2,$3::jsonb,$4,$5) ON CONFLICT DO NOTHING",[object.tenant,object.digest,object.bytes,object.encoding,object.byte_length]);
    assert.equal(duplicate.rowCount,0);
    assert.equal((await db.query("SELECT pair::text bytes FROM component_object WHERE tenant=$1 AND digest=$2",[object.tenant,object.digest])).rows[0].bytes,object.bytes);
    const before=await sizes("inline_eval"),after=await sizes("normalized_eval","component_object");
    await rejected("UPDATE component_object SET pair='{}'::jsonb","55000");
    await rejected("DELETE FROM component_object","55000");
    await rejected("UPDATE normalized_eval SET decision_output='{}'::jsonb WHERE component_ref IS NOT NULL","23514");
    await rejected("UPDATE normalized_eval SET component_ref=decode(repeat('ff',32),'hex') WHERE component_ref IS NOT NULL","23503");
    await rejected("UPDATE normalized_eval SET tenant=3 WHERE component_ref IS NOT NULL","23503");
    await rejected(`INSERT INTO component_object VALUES(3,decode(repeat('ff',32),'hex'),'{"decision_output":{},"prior_hysteresis":{}}','${NATIVE_DECISION_COMPONENT_ENCODING}',2)`,"23514");
    // Independently demonstrate that even an unconstrained, corrupted test
    // source cannot silently resolve a wrong tenant, codec, shape or mixed row.
    await db.query(`
      CREATE TEMP TABLE hostile_object(tenant int,digest bytea,pair jsonb,encoding text);
      CREATE TEMP TABLE hostile_eval(tenant int,component_ref bytea,decision_output jsonb,prior_hysteresis jsonb);
      INSERT INTO hostile_object SELECT tenant,digest,pair,encoding FROM component_object ORDER BY tenant,digest LIMIT 1;
      INSERT INTO hostile_eval SELECT tenant,digest,NULL,NULL FROM hostile_object;
    `);
    const resolveHostile=async()=>((await db.query(`SELECT ${experimentalDecisionPairSql('e','hostile_object')} pair FROM hostile_eval e`)).rows[0].pair);
    assert.ok(await resolveHostile());
    await db.query("UPDATE hostile_eval SET tenant=99");assert.equal(await resolveHostile(),null);
    await db.query("UPDATE hostile_eval SET tenant=(SELECT tenant FROM hostile_object),decision_output='{}'::jsonb");assert.equal(await resolveHostile(),null);
    await db.query("UPDATE hostile_eval SET decision_output=NULL");
    await db.query("UPDATE hostile_object SET encoding='unknown'");assert.equal(await resolveHostile(),null);
    await db.query(`UPDATE hostile_object SET encoding='${NATIVE_DECISION_COMPONENT_ENCODING}',pair='{"decision_output":{},"prior_hysteresis":null}'::jsonb`);assert.equal(await resolveHostile(),null);
    await db.query("TRUNCATE hostile_object");assert.equal(await resolveHostile(),null);
    await db.query("UPDATE hostile_eval SET component_ref=NULL");assert.equal(await resolveHostile(),null);
    await db.query("UPDATE hostile_eval SET decision_output='{}',prior_hysteresis='{}'");assert.deepEqual(await resolveHostile(),{decision_output:{},prior_hysteresis:{}});
    const blockers=async()=>((await db.query(`SELECT ${experimentalDecisionBlockersSql('resolved')} blockers FROM hostile_eval e
      CROSS JOIN LATERAL (SELECT ${experimentalDecisionPairSql('e','hostile_object')} pair) resolved`)).rows[0].blockers);
    assert.equal(await blockers(),null);
    await db.query(`UPDATE hostile_eval SET decision_output='{"blockers":[]}'::jsonb`);assert.deepEqual(await blockers(),[]);
    await db.query(`UPDATE hostile_eval SET decision_output='{"blockers":["explicit_source_block"]}'::jsonb`);assert.deepEqual(await blockers(),["explicit_source_block"]);
    await db.query(`UPDATE hostile_eval SET decision_output='{"blockers":null}'::jsonb`);assert.equal(await blockers(),null);
    await db.query(`UPDATE hostile_eval SET decision_output='{"blockers":{}}'::jsonb`);assert.equal(await blockers(),null);
    await db.query("UPDATE hostile_eval SET component_ref=decode(repeat('ff',32),'hex'),decision_output=NULL,prior_hysteresis=NULL");
    assert.equal(await blockers(),null);
    assert.throws(()=>experimentalDecisionPairSql("evil;drop","irrelevant"),/invalid/);
    assert.throws(()=>experimentalDecisionBlockersSql("evil;drop"),/invalid/);
    const originalTotal=before.reduce((n,r)=>n+r.total,0),normalizedTotal=after.reduce((n,r)=>n+r.total,0);
    assert.ok(normalizedTotal<originalTotal);
    console.log(JSON.stringify({fixture:rows,before,after,originalTotal,normalizedTotal,savedBytes:originalTotal-normalizedTotal,
      percentReduction:Math.round(1000*(originalTotal-normalizedTotal)/originalTotal)/10,
      logicalRestoreParity:true,legacyInlineOnlyRows:800,
      note:"Synthetic mixed inline/ref allocation and logical restore only; no production archive/restore or savings estimate or activation authorization."},null,2));
    await db.query("ROLLBACK");
  }finally{await db.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
