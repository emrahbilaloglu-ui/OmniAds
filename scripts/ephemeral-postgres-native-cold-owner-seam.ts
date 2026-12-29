/** Owned, ephemeral fixture only. No application config, tenant data or remote connection. */
import assert from "node:assert/strict";
import { Client } from "pg";
import { readColdHttpOwnerId } from "./native-cold-lifecycle/owner-membership";

const url = new URL(process.env.NATIVE_COLD_OWNER_FIXTURE_DATABASE_URL ?? "invalid:");
assert.equal(url.protocol,"postgresql:");
assert.equal(url.hostname,"127.0.0.1");
assert.equal(url.pathname,"/native_cold_owner_fixture");
assert.ok(Number(url.port)>20000);
assert.equal(url.username,"fixture");
assert.equal(url.search,"");
const db = new Client({connectionString:url.toString(),statement_timeout:5000});
const business="00000000-0000-4000-8000-000000000001";
const owner="00000000-0000-4000-8000-000000000002";
const other="00000000-0000-4000-8000-000000000003";
async function main(){
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query(`CREATE TEMP TABLE businesses(id uuid PRIMARY KEY,owner_id uuid NOT NULL);
      CREATE TEMP TABLE memberships(business_id uuid,user_id uuid,role text,status text);
      CREATE TEMP TABLE business_deletion_jobs(business_ref_id uuid,hidden_at timestamptz)`);
    await db.query("INSERT INTO businesses VALUES($1,$2)",[business,owner]);
    await db.query("INSERT INTO memberships VALUES($1,$2,'admin','active')",[business,other]);
    assert.equal(await readColdHttpOwnerId(db,business),null);
    await db.query("INSERT INTO memberships VALUES($1,$2,'admin','pending')",[business,owner]);
    assert.equal(await readColdHttpOwnerId(db,business),null);
    await db.query("UPDATE memberships SET status='active',role='member' WHERE user_id=$1",[owner]);
    assert.equal(await readColdHttpOwnerId(db,business),null);
    await db.query("UPDATE memberships SET role='admin' WHERE user_id=$1",[owner]);
    const before=(await db.query("SELECT * FROM memberships ORDER BY user_id")).rows;
    assert.equal(await readColdHttpOwnerId(db,business),owner);
    assert.deepEqual((await db.query("SELECT * FROM memberships ORDER BY user_id")).rows,before);
    await db.query("INSERT INTO memberships VALUES($1,$2,'admin','active')",[business,owner]);
    assert.equal(await readColdHttpOwnerId(db,business),null);
    await db.query("DELETE FROM memberships WHERE user_id=$1",[owner]);
    await db.query("INSERT INTO memberships VALUES($1,$2,'admin','active')",[business,owner]);
    assert.equal(await readColdHttpOwnerId(db,business),owner);
    await db.query("INSERT INTO business_deletion_jobs VALUES($1,NOW())",[business]);
    assert.equal(await readColdHttpOwnerId(db,business),null);
    await db.query("DELETE FROM business_deletion_jobs");
    assert.equal(await readColdHttpOwnerId(db,business),owner);
    await db.query("UPDATE memberships SET status='inactive' WHERE user_id=$1",[owner]);
    assert.equal(await readColdHttpOwnerId(db,business),null);
    await db.query("ROLLBACK");
    console.log("PASS owned PG owner preflight/recheck: foreign, pending, non-admin, ambiguous, hidden and revoked refusal; exact active owner; SELECT unchanged.");
  } finally { await db.end(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
