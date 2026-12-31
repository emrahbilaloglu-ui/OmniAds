import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every database read or OpenAI call below means a derived writer was reached.
const touched = vi.fn();
vi.mock("@/lib/db", async (original) => ({
  ...(await original<typeof import("@/lib/db")>()),
  getDb: () => Object.assign(async () => { touched("db"); return []; }, { query: async () => { touched("db"); return []; } }),
}));
vi.mock("@/lib/db-schema-readiness", async (original) => ({
  ...(await original<typeof import("@/lib/db-schema-readiness")>()),
  getDbSchemaReadiness: async () => { touched("db"); return { ready: true, missingTables: [], checkedAt: null }; },
}));
vi.mock("@/lib/openai", () => ({ getOpenAI: () => { touched("openai"); throw new Error("OpenAI must not be reached"); } }));

describe("derived writers stay paused during ingestion recovery", () => {
  beforeEach(() => { touched.mockClear(); vi.stubEnv("ADSECUTE_INGESTION_RECOVERY", "true"); });
  afterEach(() => vi.unstubAllEnvs());

  it("does not judge recommendation outcomes at 05:00 UTC", async () => {
    const { runMetaOutcomeAccrualIfDue } = await import("@/lib/meta/outcome-accrual");
    await expect(runMetaOutcomeAccrualIfDue(new Date("2027-01-01T05:10:00Z"))).resolves.toMatchObject({ skipped: true, reason: "ingestion_recovery_active" });
    expect(touched).not.toHaveBeenCalled();
  });
  it("does not mark unanswered recommendations at 04:00 UTC", async () => {
    const { runMetaDecisionIgnoredMarkerIfDue } = await import("@/lib/meta/decision-responses");
    await expect(runMetaDecisionIgnoredMarkerIfDue(new Date("2027-01-01T04:10:00Z"))).resolves.toMatchObject({ skipped: true, reason: "ingestion_recovery_active" });
    expect(touched).not.toHaveBeenCalled();
  });
  it("does not generate an AI brief from the manual button's generator", async () => {
    const { runDailyInsightForBusiness } = await import("@/lib/ai/run-daily-insights");
    await expect(runDailyInsightForBusiness({ businessId: "b2a10000-0000-4000-8000-0000000000b1" })).resolves.toMatchObject({ status: "skipped" });
    expect(touched).not.toHaveBeenCalled();
  });
  it("does not generate and store new Google advice", async () => {
    const { generateGoogleAdsAdvisorSnapshot } = await import("@/lib/google-ads/advisor-snapshots");
    await expect(generateGoogleAdsAdvisorSnapshot({ businessId: "b2a10000-0000-4000-8000-0000000000b1", accountId: "5550001112" })).rejects.toThrow("ingestion_recovery_active");
    expect(touched).not.toHaveBeenCalled();
  });
});
