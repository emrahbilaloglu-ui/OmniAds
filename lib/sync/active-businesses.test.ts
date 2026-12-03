import { beforeEach, describe, expect, it, vi } from "vitest";
import { getActiveBusinesses, isBusinessAvailableForAutomaticWork } from "@/lib/sync/active-businesses";

const mocks = vi.hoisted(() => {
  const sqlTag = vi.fn();
  const getDb = vi.fn(() => sqlTag);
  const getDbSchemaReadiness = vi.fn();
  return {
    sqlTag,
    getDb,
    getDbSchemaReadiness,
  };
});

vi.mock("@/lib/db", () => ({
  getDb: mocks.getDb,
}));

vi.mock("@/lib/db-schema-readiness", () => ({
  getDbSchemaReadiness: mocks.getDbSchemaReadiness,
}));

describe("getActiveBusinesses", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDbSchemaReadiness.mockResolvedValue({ ready: true });
    mocks.sqlTag.mockResolvedValue([]);
  });

  it("expands the effective limit so prioritized businesses cannot be trimmed out", async () => {
    await getActiveBusinesses(2, {
      prioritizedIds: ["biz-3", "biz-2", "biz-1"],
    });

    expect(mocks.sqlTag).toHaveBeenCalledTimes(1);
    const [strings, prioritizedIds, , effectiveLimit] = mocks.sqlTag.mock.calls[0] ?? [];
    expect(String.raw({ raw: strings }, prioritizedIds, prioritizedIds, effectiveLimit)).toContain(
      "priority_group",
    );
    expect(prioritizedIds).toEqual(["biz-3", "biz-2", "biz-1"]);
    expect(effectiveLimit).toBe(3);
  });

  it("requires the removal marker and excludes hidden businesses before prioritization", async () => {
    await getActiveBusinesses(2, { prioritizedIds: ["hidden"] });
    expect(mocks.getDbSchemaReadiness).toHaveBeenCalledWith({
      tables: ["businesses", "business_deletion_jobs"],
    });
    const [strings] = mocks.sqlTag.mock.calls[0];
    const statement = strings.join(" ");
    expect(statement).toContain("j.business_ref_id = b.id AND j.hidden_at IS NOT NULL");
    expect(statement.indexOf("hidden_at")).toBeLessThan(statement.indexOf("LIMIT"));
  });

  it("rechecks business existence and the same marker at a work boundary", async () => {
    mocks.sqlTag.mockResolvedValueOnce([{ active: false }]).mockResolvedValueOnce([{ active: true }]);
    await expect(isBusinessAvailableForAutomaticWork("biz-1")).resolves.toBe(false);
    await expect(isBusinessAvailableForAutomaticWork("biz-1")).resolves.toBe(true);
    const [strings, businessId] = mocks.sqlTag.mock.calls[0];
    expect(strings.join(" ")).toContain("j.business_ref_id = b.id AND j.hidden_at IS NOT NULL");
    expect(businessId).toBe("biz-1");
  });

  it("keeps the requested limit when there are no prioritized businesses", async () => {
    await getActiveBusinesses(7, {
      prioritizedIds: [],
    });

    const [, prioritizedIds, , effectiveLimit] = mocks.sqlTag.mock.calls[0] ?? [];
    expect(prioritizedIds).toEqual([]);
    expect(effectiveLimit).toBe(7);
  });
});
