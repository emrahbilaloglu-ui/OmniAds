import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/google-ads/trends/route";

vi.mock("@/lib/business-mode.server", () => ({ isDemoBusiness: vi.fn() }));
vi.mock("@/lib/access", () => ({ requireBusinessAccess: vi.fn() }));
vi.mock("@/lib/google-ads/serving", () => ({ getGoogleAdsCampaignsReport: vi.fn() }));
vi.mock("@/lib/google-ads/account-authority", () => ({
  resolveGoogleAdsReadAccountAuthority: vi.fn(),
  googleAdsReadAccountAuthorityFailure: vi.fn(),
}));

const businessMode = await import("@/lib/business-mode.server");
const access = await import("@/lib/access");
const serving = await import("@/lib/google-ads/serving");
const authority = await import("@/lib/google-ads/account-authority");

function request(start: string, end: string) {
  return new NextRequest(`http://localhost/api/google-ads/trends?businessId=demo&accountId=acc&dateRange=custom&customStart=${start}&customEnd=${end}`);
}

describe("demo Google trend date spine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(access.requireBusinessAccess).mockResolvedValue({ session: {} as never, membership: {} as never });
    vi.mocked(businessMode.isDemoBusiness).mockResolvedValue(true);
  });

  it("anchors the synthetic sample to each independently requested inclusive calendar window without live reads", async () => {
    const first = await GET(request("2026-12-28", "2027-01-02"));
    const comparison = await GET(request("2026-12-22", "2026-12-27"));
    expect(first.status).toBe(200);
    expect(comparison.status).toBe(200);
    const a = await first.json();
    const b = await comparison.json();
    expect(a.meta).toMatchObject({ demo: true, complete: true, incompleteDates: [], customStart: "2026-12-28", customEnd: "2027-01-02" });
    expect(a.rows.map((row: { date: string }) => row.date)).toEqual(["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(b.rows.map((row: { date: string }) => row.date)).toEqual(["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"]);
    expect(a.rows.every((row: { complete: boolean; rows: unknown[] }) => row.complete && row.rows.length > 0)).toBe(true);
    expect(serving.getGoogleAdsCampaignsReport).not.toHaveBeenCalled();
    expect(authority.resolveGoogleAdsReadAccountAuthority).not.toHaveBeenCalled();
    expect(access.requireBusinessAccess).toHaveBeenCalledTimes(2);
  });

  it("keeps earlier days incomplete when the requested window exceeds the 30 sample days", async () => {
    const response = await GET(request("2026-11-20", "2026-12-29"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.rows).toHaveLength(40);
    expect(payload.meta).toMatchObject({ demo: true, complete: false });
    expect(payload.meta.incompleteDates).toHaveLength(10);
    expect(payload.rows.slice(0, 10).every((row: { complete: boolean; rows: unknown[] }) => !row.complete && row.rows.length === 0)).toBe(true);
    expect(payload.rows.slice(10).every((row: { complete: boolean; rows: unknown[] }) => row.complete && row.rows.length > 0)).toBe(true);
    expect(payload.rows[0].date).toBe("2026-11-20");
    expect(payload.rows.at(-1).date).toBe("2026-12-29");
    expect(serving.getGoogleAdsCampaignsReport).not.toHaveBeenCalled();
  });

  it.each([["2026-02-30", "2026-03-02"], ["2026-12-29", "2026-12-28"], ["2000-01-01", "2026-12-29"]])("rejects invalid or unbounded demo date window %s to %s", async (start, end) => {
    expect((await GET(request(start, end))).status).toBe(400);
    expect(serving.getGoogleAdsCampaignsReport).not.toHaveBeenCalled();
  });

  it("keeps the real-account date/report authority and complete-day filter unchanged", async () => {
    vi.mocked(businessMode.isDemoBusiness).mockResolvedValue(false);
    vi.mocked(authority.resolveGoogleAdsReadAccountAuthority).mockResolvedValue({ state: "authorized", errorMessage: null });
    vi.mocked(authority.googleAdsReadAccountAuthorityFailure).mockReturnValue(null);
    const row = { id: "confirmed", name: "Campaign", status: "active", channel: "Search", spend: 0, revenue: 0, conversions: 0, impressions: 0, clicks: 0 };
    vi.mocked(serving.getGoogleAdsCampaignsReport).mockImplementation(async (input) => ({
      rows: [row],
      meta: input.customStart === "2026-12-28"
        ? { dataState: "ready", partial: false, isPartial: false, completion: { evidenceAvailable: true, state: "settled" } }
        : { dataState: "partial", partial: true, isPartial: true },
    } as never));
    const response = await GET(request("2026-12-28", "2026-12-29"));
    const payload = await response.json();
    expect(payload.meta).toEqual({ dateRange: "custom", customStart: "2026-12-28", customEnd: "2026-12-29", complete: false, incompleteDates: ["2026-12-29"] });
    expect(payload.rows[0]).toMatchObject({ date: "2026-12-28", complete: true, rows: [row] });
    expect(payload.rows[1]).toEqual({ date: "2026-12-29", complete: false, rows: [] });
    expect(authority.resolveGoogleAdsReadAccountAuthority).toHaveBeenCalledWith("demo", "acc");
    expect(serving.getGoogleAdsCampaignsReport).toHaveBeenCalledTimes(2);
    expect(serving.getGoogleAdsCampaignsReport).toHaveBeenCalledWith(expect.objectContaining({ accountId: "acc", customStart: "2026-12-28", customEnd: "2026-12-28", source: "google_ads_daily_trends_route" }));
  });

});
