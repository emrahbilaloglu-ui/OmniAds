// Experimental owned synthetic fixture only. Never accepts DATABASE_URL or an existing cluster.
const {Client}=require('pg');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),net=require('node:net'),assert=require('node:assert/strict');
if(!process.env.EPHEMERAL_PG_BIN_DIR) throw new Error('EPHEMERAL_PG_BIN_DIR must name owned PostgreSQL 16 binaries');
const bin=path.resolve(process.env.EPHEMERAL_PG_BIN_DIR);
const pg=(cmd,...args)=>cp.execFileSync(path.join(bin,cmd),args,{env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},encoding:'utf8'});
const base=fs.mkdtempSync(path.join(os.tmpdir(),'native-r1c-owned-')); const data=path.join(base,'data');
const pct=(arr,p)=>arr.sort((a,b)=>a-b)[Math.ceil(arr.length*p)-1];
const ms=async f=>{const start=performance.now(); const result=await f(); return {ms:performance.now()-start,result}};
const stat=a=>({p50:+pct(a,.5).toFixed(3),p95:+pct(a,.95).toFixed(3)});
const reject=async(q,sql,code)=>{try {await q(sql);assert.fail('unexpected success: '+sql)}catch(e){assert.match(String(e.message),code)}};
(async()=>{
 const listener=net.createServer(); await new Promise(r=>listener.listen(0,'127.0.0.1',r)); const port=listener.address().port; await new Promise(r=>listener.close(r)); assert(port>20000);
 assert.match(pg('initdb','--version'),/16\./);
 pg('initdb','-D',data,'-U','fixture','--auth=trust','--encoding=UTF8','--no-locale');
 pg('pg_ctl','-D',data,'-l',path.join(base,'server.log'),'-o',"-h 127.0.0.1 -p "+port+" -c unix_socket_directories='' -c shared_buffers=32MB -c dynamic_shared_memory_type=mmap",'-w','start');
 const client=db=>new Client({host:'127.0.0.1',port,user:'fixture',password:'fixture-only',ssl:false,database:db,application_name:'native_r1c_owned_fixture'});
 const admin=client('postgres'); await admin.connect();
 try{
  for(const share of [1,2,12,16,20,50]){
   const db='native_r1c_fixture_'+share; await admin.query('CREATE DATABASE '+db);const c=client(db); await c.connect();const q=(sql,args)=>c.query(sql,args);
   const info=(await q("select current_database() db,current_user usr,inet_server_addr()::text host,inet_server_port() port")).rows[0];assert.deepEqual(info,{db,usr:'fixture',host:'127.0.0.1/32',port});
   let schema=fs.readFileSync(path.join(__dirname,'fixture.sql'),'utf8');if(share!==1)schema=schema.replace(/^CREATE ROLE .*;$/m,''); await q(schema);
   await q(`CREATE TEMP TABLE source AS SELECT i evaluation, jsonb_build_object('ad_id', 'ad-'||i%167,'engine','synthetic-v20','date','2026-12-01','job',i/167,'input',jsonb_build_object('original_numeric',12345678901234567890.12345::numeric,'data', repeat(md5(i::text),20))) lineage, ((i-1)/${share})::integer group_id FROM generate_series(1,4000) i;
   CREATE TEMP TABLE pairs AS SELECT group_id,jsonb_build_object('decision_output',jsonb_build_object('blockers',NULL,'reason', (select string_agg(md5(group_id::text||':'||j::text),'') FROM generate_series(1,40) j)),'prior_hysteresis',jsonb_build_object('state',(select string_agg(md5(group_id::text||':p:'||j::text),'') FROM generate_series(1,20) j))) pair FROM (select distinct group_id FROM source) x;
   ALTER TABLE pairs ADD COLUMN digest bytea; UPDATE pairs SET digest=proof.digest(pair);
   CREATE TEMP TABLE frozen AS SELECT 1::bigint tenant,s.evaluation,s.lineage,p.digest,p.pair,proof.binding(1,s.evaluation,s.lineage,p.digest) binding FROM source s JOIN pairs p USING(group_id);
   INSERT INTO proof.inline SELECT tenant,evaluation,lineage,pair FROM frozen;
   GRANT SELECT ON pairs,frozen TO proof_writer;`);
   const before=(await q("select pg_current_wal_lsn() lsn")).rows[0].lsn;
   const timings=await ms(()=>q(`BEGIN; SET LOCAL ROLE proof_writer; SELECT proof.register_object(1,digest,pair) FROM pairs; SELECT proof.append_row(tenant,evaluation,lineage,digest,binding) FROM frozen; COMMIT;`));
   const wal=(await q("select pg_wal_lsn_diff(pg_current_wal_lsn(),$1)::bigint bytes",[before])).rows[0].bytes;
   const match=(await q("select count(*) n FROM proof.resolved r JOIN proof.inline i USING(tenant,evaluation) WHERE r.pair::text=i.pair::text AND r.lineage::text=i.lineage::text AND r.status='BOUND'")).rows[0].n;assert.equal(match,'4000');
   await q("VACUUM (ANALYZE) proof.inline, proof.normalized, proof.binding_receipt, proof.object");
   const sizes=(await q("select relname,pg_total_relation_size(oid)::bigint bytes from pg_class where relnamespace='proof'::regnamespace and relname in ('inline','normalized','binding_receipt','object')")).rows;const inline=Number(sizes.find(r=>r.relname==='inline').bytes),ref=sizes.filter(r=>r.relname!=='inline').reduce((a,r)=>a+Number(r.bytes),0);
   // Actual client-visible full row result and server EXPLAIN without client serialization.
   const a="SELECT evaluation,lineage,pair,'BOUND'::text status FROM proof.reader_inline WHERE tenant=1 AND evaluation BETWEEN $1 AND $2 ORDER BY evaluation";
   const b="SELECT evaluation,lineage,pair,status FROM proof.reader_resolved WHERE tenant=1 AND evaluation BETWEEN $1 AND $2 ORDER BY evaluation";
   const times={inline:[],ref:[],serverInline:[],serverRef:[]};
   await q('SET ROLE proof_reader');
   for(let i=0;i<36;i++){const start=(i%4)*1000+1;const args=[start,start+999];for(const [key,sql] of (i%2?[['ref',b],['inline',a]]:[['inline',a],['ref',b]])){const result=await ms(()=>q(sql,args));assert.equal(result.result.rowCount,1000);assert(result.result.rows.every(r=>r.status==='BOUND'&&r.pair));const plan=await q('EXPLAIN (ANALYZE, FORMAT JSON) '+sql,args);if(i>=6){times[key].push(result.ms);times[key==='inline'?'serverInline':'serverRef'].push(plan.rows[0]['QUERY PLAN'][0]['Execution Time'])}}}
   await reject(q,"SELECT * FROM proof.object",/permission denied/);await q('RESET ROLE');
   const negatives=[];
   if(share===1){
    const f=(await q("SELECT evaluation,lineage::text lineage,digest,pair::text pair,binding FROM frozen ORDER BY evaluation LIMIT 2")).rows;
    await q('SET ROLE proof_writer');
    await reject(q,"UPDATE proof.normalized SET object_digest=decode(repeat('00',32),'hex')",/permission denied/);negatives.push('writer direct update denied');
    await reject(q,"DELETE FROM proof.object",/permission denied/);negatives.push('writer direct delete denied');
    await reject(q,"TRUNCATE proof.normalized",/permission denied/);negatives.push('writer direct truncate denied');
    await q('RESET ROLE');
    const candidate=(await q("select proof.binding(1,5000,lineage,digest) expected from frozen where evaluation=1")).rows[0].expected;
    const second=(await q("select proof.binding(2,5000,lineage,digest) expected from frozen where evaluation=1")).rows[0].expected;
    await q('SET ROLE proof_writer');
    // Exact source binding with no numeric roundtrip, absent object for tenant 2.
    try{await q('SELECT proof.append_row($1,$2,$3,$4,$5)',[2,5000,f[0].lineage,f[0].digest,second]);assert.fail('cross FK')}catch(e){assert.equal(e.code,'23503');negatives.push('cross tenant object FK')}
    await q('SELECT proof.register_object(2,$1,$2)',[f[0].digest,f[0].pair]);
    await q('SELECT proof.append_row($1,$2,$3,$4,$5)',[2,5000,f[0].lineage,f[0].digest,second]);
    await q('SELECT proof.append_row($1,$2,$3,$4,$5)',[1,5000,f[0].lineage,f[0].digest,candidate]);
    negatives.push('exact frozen receipt append with numeric precision');
    await reject(q,"SELECT proof.erase_fixture_tenant(1)",/permission denied/);negatives.push('writer cannot erase');
    for(const [name,args] of [['same tenant swapped digest',[1,5000,f[0].lineage,f[1].digest,candidate]],['swapped lineage',[1,5000,f[1].lineage,f[0].digest,candidate]],['cross tenant',[2,5000,f[0].lineage,f[0].digest,candidate]]]){
      try{await q('SELECT proof.append_row($1,$2,$3,$4,$5)',args);assert.fail(name)}catch(e){assert.match(e.message,/ORIGINAL_BINDING_MISMATCH/);negatives.push(name)}
    }
    try{await q('SELECT proof.register_object(1,$1,$2)',[f[0].digest,f[1].pair]);assert.fail('bad object')}catch(e){assert.match(e.message,/OBJECT_DIGEST_OR_SHAPE_MISMATCH/);negatives.push('wrong object digest')}
    await q('RESET ROLE');
    await reject(q,"UPDATE proof.object SET pair='{}'",/IMMUTABLE_PROOF_ROW/);negatives.push('owner accidental mutation guard');
    // Deliberately disable only this disposable fixture's triggers to model an invalid restore/privileged bypass.
    // This does not prove superuser tamper resistance; a coordinated rewrite can subvert all constraints.
    await q("BEGIN; SET LOCAL session_replication_role=replica; UPDATE proof.normalized e SET object_digest=(SELECT digest FROM frozen WHERE evaluation=2) WHERE evaluation=1;");
    assert.equal((await q("select status from proof.resolved where tenant=1 and evaluation=1")).rows[0].status,'REFERENCE_UNAVAILABLE');await q('ROLLBACK');negatives.push('broken reference refused');
    await q("BEGIN; SET LOCAL session_replication_role=replica; DELETE FROM proof.binding_receipt WHERE tenant=1 and evaluation=1;");
    assert.equal((await q("select status from proof.resolved where tenant=1 and evaluation=1")).rows[0].status,'REFERENCE_UNAVAILABLE');await q('ROLLBACK');negatives.push('missing receipt refused');
    await q("BEGIN; SET LOCAL session_replication_role=replica; DELETE FROM proof.object WHERE tenant=1 and digest=(SELECT digest FROM frozen WHERE evaluation=1);");
    assert.equal((await q("select status from proof.resolved where tenant=1 and evaluation=1")).rows[0].status,'REFERENCE_UNAVAILABLE');await q('ROLLBACK');negatives.push('missing object refused');
    await q('SET ROLE proof_reader'); assert.equal((await q('SELECT count(*) n FROM proof.reader_resolved WHERE tenant=2')).rows[0].n,'0'); await q('RESET ROLE'); negatives.push('reader tenant scope');
    await q('BEGIN; SET LOCAL ROLE proof_erasure_operator; SELECT proof.erase_fixture_tenant(2); RESET ROLE');
    assert.equal((await q('SELECT count(*) n FROM proof.resolved WHERE tenant=2')).rows[0].n,'0');assert.equal((await q('SELECT count(*) n FROM proof.object WHERE tenant=2')).rows[0].n,'0');assert.equal((await q('SELECT count(*) n FROM proof.resolved WHERE tenant=1')).rows[0].n,'4001');
    await q('ROLLBACK'); negatives.push('tenant scoped erasure rollback leaves shared digest in other tenant');
    assert.equal((await q('SELECT count(*) n FROM proof.resolved WHERE tenant=2')).rows[0].n,'1');
    const concurrent=client(db); await concurrent.connect();
    try {
      await q('BEGIN; SET LOCAL ROLE proof_writer');
      await q('SELECT proof.register_object(3,$1,$2)',[f[0].digest,f[0].pair]);
      await concurrent.query("SET ROLE proof_writer; SET lock_timeout='500ms'");
      const waitStart=performance.now();
      try { await concurrent.query('SELECT proof.register_object(3,$1,$2)',[f[0].digest,f[0].pair]); assert.fail('unique object should wait') }
      catch(e){assert.equal(e.code,'55P03'); negatives.push('bounded duplicate registration lock refusal '+Math.round(performance.now()-waitStart)+'ms')}
      await q('ROLLBACK');
      await concurrent.query('SELECT proof.register_object(3,$1,$2)',[f[0].digest,f[0].pair]);
      assert.equal((await q('SELECT count(*) n FROM proof.object WHERE tenant=3')).rows[0].n,'1');
      negatives.push('retry after concurrent writer rollback yields one object');
    } finally { await q('ROLLBACK'); await concurrent.end() }
   }
   console.log(JSON.stringify({share,rows:4000,unique:Math.ceil(4000/share),sizes,inline,ref,coexistence:inline+ref,writeMs:Math.round(timings.ms),wal,latency:Object.fromEntries(Object.entries(times).map(([k,v])=>[k,stat(v)])),negatives}));
   await c.end();
  }
 }finally{await admin.end();pg('pg_ctl','-D',data,'-m','fast','-w','stop');fs.rmSync(base,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
