import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getDb, resetDbClientCache, runDbTransaction } from "@/lib/db";
import { enqueueBusinessDeletion } from "@/lib/business-deletion-jobs";
import { deleteBusinessWithData } from "@/lib/business-deletion";
import { GLOBAL_SYNC_ENABLED_ENV, GLOBAL_SYNC_ENABLED_VALUE, laneEnvVar } from "@/lib/sync/global-kill-switch";
import { runCalibrationJob } from "./jobs/calibration-job";
import { runCampaignContextJob } from "./jobs/campaign-context-job";
import { runDecisionsJob } from "./jobs/decisions-job";
import { runLifecycleJob } from "./jobs/lifecycle-job";

const seam = process.env.ADSECUTE_EPHEMERAL_DB_SEAM === "1";
if (seam) {
  const url = new URL(process.env.DATABASE_URL!);
  if (url.hostname !== "127.0.0.1" || ["5432", "15432", ""].includes(url.port)
    || !["/adsecute_legacy_job_owner", "/legacy_job_owner_seam"].includes(url.pathname)) {
    throw new Error("Unsafe legacy job-owner seam database");
  }
}

// Removal stays off unless both switches are set, and CI sets neither. Only this
// fixture's own hide/erase calls are admitted, for exactly their duration; the
// four jobs under test need no switch. Absence is restored as absence.
const removalSwitches = [GLOBAL_SYNC_ENABLED_ENV, laneEnvVar("assignment_mutation")];
const readRemovalSwitches = () => removalSwitches.map(name => process.env[name]);
const inheritedRemovalSwitches = readRemovalSwitches();
async function withFixtureRemovalAdmitted<T>(removal: () => Promise<T>): Promise<T> {
  const previous = readRemovalSwitches();
  try {
    for (const name of removalSwitches) process.env[name] = GLOBAL_SYNC_ENABLED_VALUE;
    return await removal();
  } finally {
    removalSwitches.forEach((name, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    });
  }
}

const args = (businessId: string) => ({
  businessId, asOf: "2026-05-25", evaluationCutoffAt: "2026-05-26T00:00:00.000Z",
});
const jobs = [runCalibrationJob, runCampaignContextJob, runDecisionsJob, runLifecycleJob] as const;
async function seed(enabled: boolean) {
  const db = getDb();
  const [user] = await db.query<{ id: string }>(
    "INSERT INTO users (name,email,password_hash) VALUES ('Owned seam', $1, 'fixture') RETURNING id",
    [`${randomUUID()}@example.invalid`],
  );
  const [business] = await db.query<{ id: string }>(
    "INSERT INTO businesses(name,owner_id,timezone,currency) VALUES ('Owned seam',$1::uuid,'UTC','USD') RETURNING id",
    [user.id],
  );
  await db.query("INSERT INTO business_engine_v3_flags(business_id,enabled) VALUES($1::uuid,$2)", [business.id, enabled]);
  return business.id;
}
async function countRows(businessId: string) {
  const [row] = await getDb().query<{ runs: number; calibrations: number }>(
    `SELECT (SELECT count(*)::int FROM engine_v3_job_runs WHERE business_ref_id=$1::uuid OR business_id=$1::text) AS runs,
      (SELECT count(*)::int FROM engine_v3_account_calibration_daily WHERE business_ref_id=$1::uuid OR business_id=$1::text) AS calibrations`,
    [businessId],
  );
  return row;
}

async function waitForJobInsert(client: Client) {
  for (let i = 0; i < 100; i++) {
    await client.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await client.query<{ blocked: boolean }>(`SELECT EXISTS(
      SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid()
        AND wait_event_type='Lock' AND query LIKE '%INSERT INTO engine_v3_job_runs%') AS blocked`);
    if (rows[0]?.blocked) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error("Owned seam job INSERT did not wait on erasure destination");
}

describe.skipIf(!seam)("legacy job owner admission on a migrated disposable database", () => {
  afterEach(() => expect(readRemovalSwitches()).toEqual(inheritedRemovalSwitches));
  afterAll(() => resetDbClientCache());

  it("returns all four absent-owner failures without writing an identifying run", async () => {
    const id = randomUUID();
    for (const run of jobs) {
      expect(await run(args(id))).toMatchObject({status:"failed", jobRunId:"", reason:"business_not_found"});
    }
    expect(await countRows(id)).toEqual({runs:0,calibrations:0});
  });

  it("preserves active and restorable rows but refuses every hidden-owner invocation", async () => {
    const id = await seed(false);
    for (const run of jobs) {
      expect(await run(args(id))).toMatchObject({status:"skipped",reason:"engine_v3_disabled"});
    }
    expect(await countRows(id)).toEqual({runs:4,calibrations:0});
    await withFixtureRemovalAdmitted(() => enqueueBusinessDeletion(id));
    for (const run of jobs) {
      expect(await run(args(id))).toMatchObject({status:"failed",jobRunId:"",reason:"business_not_found"});
    }
    expect(await countRows(id)).toEqual({runs:4,calibrations:0});
    expect(await getDb().query("SELECT 1 FROM businesses WHERE id=$1::uuid",[id])).toHaveLength(1);
  });

  for (const commit of [true,false]) {
    it(`serializes a previously admitted writer with the erasure writer fence and ${commit?"commit":"rollback"}`, async () => {
      const id = await seed(false);
      const eraser = new Client({connectionString:process.env.DATABASE_URL});
      await eraser.connect();
      let job: ReturnType<typeof runCalibrationJob> | undefined;
      try {
        await eraser.query("BEGIN");
        // Same table-before-root order and writer-excluding mode as erasure.
        await eraser.query("LOCK TABLE engine_v3_account_calibration_daily,engine_v3_job_runs IN SHARE ROW EXCLUSIVE MODE");
        job = runCalibrationJob(args(id));
        await waitForJobInsert(eraser);
        await eraser.query("DELETE FROM businesses WHERE id=$1::uuid",[id]);
        await eraser.query(commit?"COMMIT":"ROLLBACK");
        if(commit){
          expect(await job).toMatchObject({status:"failed",jobRunId:"",reason:"business_not_found"});
          expect(await countRows(id)).toEqual({runs:0,calibrations:0});
        }else{
          expect(await job).toMatchObject({status:"skipped",reason:"engine_v3_disabled"});
          expect(await countRows(id)).toEqual({runs:1,calibrations:0});
        }
      } finally {
        await eraser.query("ROLLBACK").catch(()=>{});
        if(job)await job.catch(()=>{});
        await eraser.end();
      }
    });
  }

  it("rechecks a hidden marker committed while a stale job waits to insert", async () => {
    const id = await seed(false);
    const blocker = new Client({connectionString:process.env.DATABASE_URL});
    await blocker.connect();
    let job: ReturnType<typeof runCalibrationJob> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE engine_v3_job_runs IN SHARE ROW EXCLUSIVE MODE");
      job = runCalibrationJob(args(id));
      await waitForJobInsert(blocker);
      await withFixtureRemovalAdmitted(() => enqueueBusinessDeletion(id));
      await blocker.query("COMMIT");
      expect(await job).toMatchObject({status:"failed",jobRunId:"",reason:"business_not_found"});
      expect(await countRows(id)).toEqual({runs:0,calibrations:0});
      expect(await getDb().query("SELECT 1 FROM businesses WHERE id=$1::uuid",[id])).toHaveLength(1);
    } finally {
      await blocker.query("ROLLBACK").catch(()=>{});
      if(job)await job.catch(()=>{});
      await blocker.end();
    }
  });

  it("holds the root key-share until the job transaction rolls back", async () => {
    const id = await seed(false);
    const other = new Client({connectionString:process.env.DATABASE_URL});
    await other.connect();
    try {
      await expect(runDbTransaction(async () => {
        expect(await runCalibrationJob(args(id))).toMatchObject({status:"skipped",reason:"engine_v3_disabled"});
        await expect(other.query("SELECT id FROM businesses WHERE id=$1::uuid FOR UPDATE NOWAIT",[id]))
          .rejects.toMatchObject({code:"55P03"});
        throw Error("owned seam rollback");
      })).rejects.toThrow("owned seam rollback");
      expect(await countRows(id)).toEqual({runs:0,calibrations:0});
      expect((await other.query("SELECT id FROM businesses WHERE id=$1::uuid FOR UPDATE NOWAIT",[id])).rowCount).toBe(1);
    } finally {
      await other.end();
    }
  });

  it("runs actual calibration for a live owner and the existing eraser removes its owned rows", async () => {
    const id = await seed(true);
    const result = await runCalibrationJob(args(id));
    expect(result.status, result.errorMessage).toBe("success");
    const before = await countRows(id);
    expect(before.runs).toBe(1);
    expect(before.calibrations).toBeGreaterThan(0);
    await withFixtureRemovalAdmitted(() => enqueueBusinessDeletion(id));
    await getDb().query(`UPDATE business_deletion_jobs SET
      hidden_at=statement_timestamp()-interval '361 hours',
      restore_until_at=statement_timestamp()-interval '1 hour'
      WHERE business_ref_id=$1::uuid`,[id]);
    await withFixtureRemovalAdmitted(() => deleteBusinessWithData(id));
    expect(await getDb().query("SELECT 1 FROM businesses WHERE id=$1::uuid",[id])).toHaveLength(0);
    expect(await countRows(id)).toEqual({runs:0,calibrations:0});
    expect(await runCalibrationJob(args(id))).toMatchObject({status:"failed",jobRunId:"",reason:"business_not_found"});
    expect(await countRows(id)).toEqual({runs:0,calibrations:0});
  }, 60_000);
});
