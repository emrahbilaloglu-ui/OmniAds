import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertSyncGrowthBoundary, type DbGrowthFenceDecision } from "@/lib/sync/db-growth-fence";
import { admitScheduledDecisionWrite } from "../../jobs/scheduled-write-admission";

vi.mock("@/lib/sync/db-growth-fence", () => ({ assertSyncGrowthBoundary: vi.fn() }));

const gib = 1024 ** 3;

function capacityProof(): DbGrowthFenceDecision {
  return {
    allowed: true,
    reason: "ready",
    warning: true,
    databaseBytes: 165 * gib,
    databaseBudgetBytes: 163 * gib,
    tableBytes: {},
    offender: null,
    evaluatedAt: "2026-12-03T08:00:00.000Z",
    errorMessage: null,
    overridden: false,
    databaseAccounting: {
      metric: "raw_minus_proven_native_heap_free",
      rawDatabaseBytes: 165 * gib,
      accountedDatabaseBytes: 162 * gib,
      reusableHeapBytes: 3 * gib,
      relation: "engine_v3_ad_decision_evaluations",
      fallbackReason: null,
    },
    physical: {
      admitted: true,
      reason: "ok",
      snapshotId: null,
      sampledAt: "2026-12-03T08:00:00.000Z",
      ageSeconds: 0,
      maxAgeSeconds: 2100,
      dataPath: "/var/lib/postgresql",
      totalBytes: 206 * gib,
      usedBytes: 164.5 * gib,
      availableBytes: 41.5 * gib,
      minimumFreeBytes: 40 * gib,
      projectedFreeBytes: 40.5 * gib,
      detail: "",
    },
  };
}

describe("scheduled decision write admission", () => {
  const assertGrowth = vi.mocked(assertSyncGrowthBoundary);
  const operation = "scheduled_native_decisions";

  beforeEach(() => assertGrowth.mockReset());

  it("uses a fresh proof and permits a proven 1 GiB reserve after reusable heap accounting", async () => {
    assertGrowth.mockResolvedValue(capacityProof());

    await expect(admitScheduledDecisionWrite(operation)).resolves.toBe(true);
    expect(assertGrowth).toHaveBeenCalledExactlyOnceWith(operation, { fresh: true });
  });

  it("rechecks capacity and yields to providers when either real margin tightens", async () => {
    const proof = capacityProof();
    const logical = {
      ...proof,
      databaseAccounting: { ...proof.databaseAccounting!, accountedDatabaseBytes: 162.5 * gib },
    };
    const physical = {
      ...proof,
      physical: { ...proof.physical!, availableBytes: 40.75 * gib },
    };
    assertGrowth.mockResolvedValueOnce(proof).mockResolvedValueOnce(logical).mockResolvedValueOnce(physical);

    await expect(admitScheduledDecisionWrite(operation)).resolves.toBe(true);
    await expect(admitScheduledDecisionWrite(operation)).resolves.toBe(false);
    await expect(admitScheduledDecisionWrite(operation)).resolves.toBe(false);
    expect(assertGrowth).toHaveBeenCalledTimes(3);
  });

  it("defers when the hard gate refuses, an override was used, or physical proof is absent", async () => {
    const proof = capacityProof();
    assertGrowth
      .mockRejectedValueOnce(new Error("proof refused"))
      .mockResolvedValueOnce({ ...proof, overridden: true })
      .mockResolvedValueOnce({ ...proof, physical: null });

    for (const expected of [false, false, false]) {
      await expect(admitScheduledDecisionWrite(operation)).resolves.toBe(expected);
    }
  });
});
