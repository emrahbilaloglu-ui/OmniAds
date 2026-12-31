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
import { decisionOutcomesJobAdvisoryLockKey, runDecisionOutcomesJob } from "./jobs/decision-outcomes-job";
import { runLifecycleJob } from "./jobs/lifecycle-job";
import { ENGINE_VERSION } from "./types";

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
// jobs under test need no switch. Absence is restored as absence.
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

async function withOutcomeBlockedOnWriterFence(
  businessId: string,
  releaseFence: (client: Client) => Promise<void>,
) {
  const blocker = new Client({ connectionString: process.env.DATABASE_URL });
  await blocker.connect();
  let job: ReturnType<typeof runDecisionOutcomesJob> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE engine_v3_decision_outcomes_daily, engine_v3_job_runs IN SHARE ROW EXCLUSIVE MODE");
    job = runDecisionOutcomesJob(args(businessId));
    await waitForJobInsert(blocker);
    await releaseFence(blocker);
    return await job;
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    if (job) await job.catch(() => {});
    await blocker.end();
  }
}

const refusedOutcome = {
  status: "failed", reason: "business_not_found", jobRunId: "", outcomesWritten: 0,
};

async function seedSnapshot(ownerId: string, textAlias: string | null, creativeId: string) {
  const [snapshot] = await getDb().query<{ id: string }>(
    `INSERT INTO engine_v3_decision_snapshots_daily (
       business_ref_id, business_id, creative_id, as_of_date, engine_version, label, confidence,
       truth_source, effective_target_roas, reason, spend, purchases, roas, computed_at
     ) VALUES ($1::uuid, $2, $3, '2026-05-01', $4, 'keep', 50,
       'commercial_truth', 2, 'Owned seam', 300, 3, 1, '2026-05-02T00:00:00Z') RETURNING id`,
    [ownerId, textAlias, creativeId, ENGINE_VERSION],
  );
  return snapshot.id;
}
async function outcomesFor(snapshotIds: string[]) {
  return getDb().query<{ creative_id: string; owner: string; alias: string | null; days: number; run: string | null }>(
    `SELECT creative_id, business_ref_id::text AS owner, business_id AS alias,
       outcome_window_days AS days, job_run_id::text AS run
     FROM engine_v3_decision_outcomes_daily WHERE decision_snapshot_id = ANY($1::uuid[])
     ORDER BY creative_id, days`,
    [snapshotIds],
  );
}
async function waitForOutcomeInsert(client: Client) {
  for (let i = 0; i < 100; i++) {
    const { rows } = await client.query<{ blocked: boolean }>(`SELECT EXISTS(
      SELECT 1 FROM pg_locks WHERE NOT granted
        AND relation = 'engine_v3_decision_outcomes_daily'::regclass) AS blocked`);
    if (rows[0]?.blocked) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error("Owned seam outcome INSERT did not wait on its destination");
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

  it("refuses absent and hidden decision outcome owners without adding receipts", async () => {
    const absent = randomUUID();
    expect(await runDecisionOutcomesJob(args(absent))).toMatchObject(refusedOutcome);
    expect(await countRows(absent)).toEqual({ runs: 0, calibrations: 0 });

    const id = await seed(false);
    const active = await runDecisionOutcomesJob(args(id));
    expect(active).toMatchObject({ status: "success", outcomesWritten: 0 });
    expect(active.jobRunId).not.toBe("");

    await withFixtureRemovalAdmitted(() => enqueueBusinessDeletion(id));
    expect(await runDecisionOutcomesJob(args(id))).toMatchObject(refusedOutcome);
    expect(await countRows(id)).toEqual({ runs: 1, calibrations: 0 });
  });

  it("preserves the valid skipped outcome receipt under advisory contention and refuses it after hide", async () => {
    const id = await seed(false);
    const input = args(id);
    const locker = new Client({ connectionString: process.env.DATABASE_URL });
    await locker.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT pg_advisory_xact_lock($1::bigint)", [decisionOutcomesJobAdvisoryLockKey(input).toString()]);
      const skipped = await runDecisionOutcomesJob(input);
      expect(skipped).toMatchObject({ status: "skipped", outcomesWritten: 0 });
      expect(skipped.jobRunId).not.toBe("");

      await withFixtureRemovalAdmitted(() => enqueueBusinessDeletion(id));
      expect(await runDecisionOutcomesJob(input)).toMatchObject(refusedOutcome);
      expect(await countRows(id)).toEqual({ runs: 1, calibrations: 0 });
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
    }
  });

  for (const commit of [true, false]) {
    it(`rechecks an outcome owner after the erasure writer fence and ${commit ? "commit" : "rollback"}`, async () => {
      const id = await seed(false);
      const result = await withOutcomeBlockedOnWriterFence(id, async (blocker) => {
        await blocker.query("DELETE FROM businesses WHERE id = $1::uuid", [id]);
        await blocker.query(commit ? "COMMIT" : "ROLLBACK");
      });
      if (commit) {
        expect(result).toMatchObject(refusedOutcome);
      } else {
        expect(result).toMatchObject({ status: "success", outcomesWritten: 0 });
        expect(result.jobRunId).not.toBe("");
      }
      expect(await countRows(id)).toEqual({ runs: commit ? 0 : 1, calibrations: 0 });
    });
  }

  it("refuses the outcome receipt when a hide commits while its INSERT waits", async () => {
    const id = await seed(false);
    const result = await withOutcomeBlockedOnWriterFence(id, async (blocker) => {
      await withFixtureRemovalAdmitted(() => enqueueBusinessDeletion(id));
      await blocker.query("COMMIT");
    });
    expect(result).toMatchObject(refusedOutcome);
    expect(await countRows(id)).toEqual({ runs: 0, calibrations: 0 });
  });

  it("holds the outcome owner lock through work and rolls back its receipt with the caller", async () => {
    const id = await seed(false);
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await expect(runDbTransaction(async () => {
        expect(await runDecisionOutcomesJob(args(id))).toMatchObject({ status: "success" });
        await expect(other.query("SELECT id FROM businesses WHERE id = $1::uuid FOR UPDATE NOWAIT", [id]))
          .rejects.toMatchObject({ code: "55P03" });
        throw new Error("owned seam rollback");
      })).rejects.toThrow("owned seam rollback");
      expect(await countRows(id)).toEqual({ runs: 0, calibrations: 0 });
      expect((await other.query("SELECT id FROM businesses WHERE id = $1::uuid FOR UPDATE NOWAIT", [id])).rowCount).toBe(1);
    } finally {
      await other.end();
    }
  });

  it("writes outcomes only for the job owner's snapshots, never through a contradictory text alias", async () => {
    const live = await seed(false);
    const other = await seed(false);
    const hidden = await seed(false);
    const absent = randomUUID();
    await withFixtureRemovalAdmitted(() => enqueueBusinessDeletion(hidden));

    const valid = [await seedSnapshot(live, live, "own"), await seedSnapshot(live, null, "own-without-alias")];
    const contradictory = [
      await seedSnapshot(absent, live, "absent-owner"),
      await seedSnapshot(hidden, live, "hidden-owner"),
      await seedSnapshot(other, live, "other-owner"),
      await seedSnapshot(live, other, "alias-of-other"),
      await seedSnapshot(live, absent, "alias-of-absent"),
    ];
    const othersOwn = await seedSnapshot(other, other, "others-own");
    // An outcome an earlier job version already stored for the absent owner. It
    // is still due for re-evaluation, and must be neither refreshed nor removed.
    await getDb().query(
      `INSERT INTO engine_v3_decision_outcomes_daily (
         decision_snapshot_id, business_ref_id, business_id, creative_id, decision_as_of_date, evaluation_date,
         outcome_window_days, engine_version, label, confidence, effective_target_roas, realized_outcome,
         severity, classifier_version, computed_at
       ) SELECT id, business_ref_id, business_id, creative_id, as_of_date, '2026-05-08', 7, engine_version,
         label, confidence, effective_target_roas, 'unknown', 'low', 'earlier', '2026-05-09T00:00:00Z'
       FROM engine_v3_decision_snapshots_daily WHERE id = $1::uuid`,
      [contradictory[0]],
    );
    const evidence = () => getDb().query(
      `SELECT to_jsonb(s) AS snapshot, (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id)
         FROM engine_v3_decision_outcomes_daily o WHERE o.decision_snapshot_id = s.id
           AND s.id = ANY($2::uuid[])) AS outcomes
       FROM engine_v3_decision_snapshots_daily s WHERE s.id = ANY($1::uuid[]) ORDER BY s.id`,
      [[...valid, ...contradictory, othersOwn], contradictory],
    );
    const before = await evidence();

    const result = await runDecisionOutcomesJob(args(live));
    expect(result, result.errorMessage).toMatchObject({ status: "success", outcomesWritten: 4 });
    expect(await outcomesFor([...valid, othersOwn])).toEqual([
      { creative_id: "own", owner: live, alias: live, days: 7, run: result.jobRunId },
      { creative_id: "own", owner: live, alias: live, days: 14, run: result.jobRunId },
      { creative_id: "own-without-alias", owner: live, alias: null, days: 7, run: result.jobRunId },
      { creative_id: "own-without-alias", owner: live, alias: null, days: 14, run: result.jobRunId },
    ]);

    const otherResult = await runDecisionOutcomesJob(args(other));
    expect(otherResult, otherResult.errorMessage).toMatchObject({ status: "success", outcomesWritten: 2 });
    expect(await outcomesFor([othersOwn])).toEqual([7, 14].map(days => (
      { creative_id: "others-own", owner: other, alias: other, days, run: otherResult.jobRunId })));
    for (const refused of [absent, hidden]) {
      expect(await runDecisionOutcomesJob(args(refused))).toMatchObject(refusedOutcome);
    }

    expect(await evidence()).toEqual(before);
    expect(await getDb().query("SELECT 1 FROM businesses WHERE id = $1::uuid", [absent])).toHaveLength(0);
  });

  for (const removeSource of [false, true]) {
    it(`keeps the owner locked while an outcome write waits, then ${removeSource ? "rolls every outcome back when a source is gone" : "writes them all"}`, async () => {
      const id = await seed(false);
      const kept = await seedSnapshot(id, id, "kept");
      const removed = await seedSnapshot(id, id, "removed");
      const blocker = new Client({ connectionString: process.env.DATABASE_URL });
      await blocker.connect();
      let job: ReturnType<typeof runDecisionOutcomesJob> | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query("LOCK TABLE engine_v3_decision_outcomes_daily IN SHARE ROW EXCLUSIVE MODE");
        job = runDecisionOutcomesJob(args(id));
        await waitForOutcomeInsert(blocker);
        await blocker.query("SAVEPOINT root_probe");
        await expect(blocker.query("SELECT id FROM businesses WHERE id = $1::uuid FOR UPDATE NOWAIT", [id]))
          .rejects.toMatchObject({ code: "55P03" });
        await blocker.query("ROLLBACK TO SAVEPOINT root_probe");
        if (removeSource) {
          await blocker.query("DELETE FROM engine_v3_decision_snapshots_daily WHERE id = $1::uuid", [removed]);
        }
        await blocker.query("COMMIT");

        const result = await job;
        const receipts = await getDb().query("SELECT id::text, status, row_count FROM engine_v3_job_runs WHERE business_ref_id = $1::uuid", [id]);
        if (removeSource) {
          expect(result).toMatchObject({ status: "failed", outcomesWritten: 0, errorMessage: expect.stringContaining("foreign key") });
          expect(receipts).toEqual([{ id: result.jobRunId, status: "failed", row_count: 0 }]);
          expect(await outcomesFor([kept, removed])).toEqual([]);
          expect(await runDecisionOutcomesJob(args(id))).toMatchObject({ status: "success", outcomesWritten: 2 });
          expect(await outcomesFor([kept, removed])).toHaveLength(2);
        } else {
          expect(result, result.errorMessage).toMatchObject({ status: "success", outcomesWritten: 4 });
          expect(receipts).toEqual([{ id: result.jobRunId, status: "success", row_count: 4 }]);
          expect(await outcomesFor([kept, removed])).toHaveLength(4);
        }
      } finally {
        await blocker.query("ROLLBACK").catch(() => {});
        if (job) await job.catch(() => {});
        await blocker.end();
      }
    });
  }
});
