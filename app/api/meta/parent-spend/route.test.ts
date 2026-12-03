import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { GET } from "./route";

const mocks = vi.hoisted(() => ({
  grant: vi.fn(),
  posture: vi.fn(),
  evidence: vi.fn(),
  integration: vi.fn(),
  assignments: vi.fn(),
  snapshot: vi.fn(),
  fingerprint: vi.fn(),
  report: vi.fn(),
}));
vi.mock("@/lib/access", () => ({ requireBusinessAccess: mocks.grant }));
vi.mock("@/lib/meta/business-data-posture", () => ({ readMetaBusinessDataPosture: mocks.posture }));
vi.mock("@/lib/db", () => ({ getDbWithTimeout: () => mocks.evidence }));
vi.mock("@/lib/integrations", () => ({ getIntegration: mocks.integration }));
vi.mock("@/lib/provider-account-assignments", () => ({ getProviderAccountAssignments: mocks.assignments }));
vi.mock("@/lib/provider-account-snapshots", () => ({ readProviderAccountSnapshot: mocks.snapshot }));
vi.mock("@/lib/provider-connection-fingerprint", () => ({ computeProviderConnectionFingerprint: mocks.fingerprint }));
vi.mock("@/lib/meta/parent-spend-report", () => ({ readMetaParentSpendReport: mocks.report }));

const date = "2026-12-02";
const report = {
  date,
  timeZone: "America/Los_Angeles",
  currency: "USD",
  readAt: "2026-12-03T08:45:00.000Z",
  accountSpend: 100,
  campaigns: [{ id: "20", name: "Campaign", spend: 100 }],
};

function request(businessId = "biz", day = date) {
  const query = new URLSearchParams({ businessId, date: day });
  return new NextRequest(`http://localhost/api/meta/parent-spend?${query}`);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(report.readAt));
  vi.stubEnv("META_PARENT_SPEND_REPORT_SCOPE", "biz:act_10");
  mocks.grant.mockResolvedValue({});
  mocks.posture.mockResolvedValue("live");
  mocks.evidence.mockResolvedValue([{ published: false, receipt: { sourceSpend: 100, adSpend: 99.4 } }]);
  mocks.integration.mockResolvedValue({ status: "connected", access_token: "token", generation: "one" });
  mocks.assignments.mockResolvedValue({ account_ids: ["act_10"] });
  mocks.snapshot.mockResolvedValue({
    accounts: [{ id: "act_10", timezone: "America/Los_Angeles", currency: "USD" }],
    meta: { connectionFingerprint: "one" },
  });
  mocks.fingerprint.mockImplementation((integration) => integration.generation);
  mocks.report.mockResolvedValue(report);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Meta parent spend route", () => {
  it("returns the narrow report under the same current account grant and date profile", async () => {
    const response = await GET(request());
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ report });
    expect(mocks.grant).toHaveBeenCalledWith(expect.objectContaining({ businessId: "biz", minRole: "guest" }));
    expect(mocks.report).toHaveBeenCalledWith({
      accountId: "act_10",
      token: "token",
      currency: "USD",
      timeZone: "America/Los_Angeles",
      date,
      mismatch: { sourceSpend: 100, adSpend: 99.4 },
    });
    expect(mocks.integration).toHaveBeenCalledTimes(2);
  });

  it("does not reveal live data or touch evidence to a denied or unrelated workspace", async () => {
    mocks.grant.mockResolvedValueOnce({ error: new NextResponse(null, { status: 403 }) });
    expect((await GET(request())).status).toBe(403);
    expect(await (await GET(request("other"))).json()).toEqual({ report: null });
    expect(mocks.evidence).not.toHaveBeenCalled();
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it("requires confirmed live posture, one exact account and matching profile generation", async () => {
    mocks.posture.mockResolvedValueOnce("unverified");
    expect(await (await GET(request())).json()).toEqual({ report: null });
    mocks.assignments.mockResolvedValueOnce({ account_ids: ["act_10", "act_11"] });
    expect(await (await GET(request())).json()).toEqual({ report: null });
    mocks.fingerprint.mockReturnValueOnce("different");
    expect(await (await GET(request())).json()).toEqual({ report: null });
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it("requires a closed account-local day and rejects a normalized invalid day", async () => {
    vi.setSystemTime(new Date("2026-12-03T07:59:59.000Z"));
    expect(await (await GET(request())).json()).toEqual({ report: null });
    expect(await (await GET(request("biz", "2026-11-31"))).json()).toEqual({ report: null });
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it("defers to canonical publication before or during the provider read", async () => {
    mocks.evidence.mockResolvedValueOnce([{ published: true, receipt: null }]);
    expect(await (await GET(request())).json()).toEqual({ report: null });
    expect(mocks.report).not.toHaveBeenCalled();
    mocks.evidence
      .mockResolvedValueOnce([{ published: false, receipt: null }])
      .mockResolvedValueOnce([{ published: true, receipt: null }]);
    expect(await (await GET(request())).json()).toEqual({ report: null });
    expect(mocks.report).toHaveBeenCalledWith(expect.objectContaining({ mismatch: null }));
  });

  it("withholds when the provider grant changes during the read", async () => {
    mocks.fingerprint.mockReturnValueOnce("one").mockReturnValueOnce("two");
    expect(await (await GET(request())).json()).toEqual({ report: null });
  });
});
