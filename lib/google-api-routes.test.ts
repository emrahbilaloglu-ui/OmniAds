import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { executeGaqlQuery, getConnectedAssignedGoogleAccounts, requireBusinessAccess } = vi.hoisted(() => ({
  executeGaqlQuery: vi.fn(),
  getConnectedAssignedGoogleAccounts: vi.fn(),
  requireBusinessAccess: vi.fn(),
}));

vi.mock("@/lib/access", () => ({ requireBusinessAccess }));
vi.mock("@/lib/request-language", () => ({ resolveRequestLanguage: vi.fn().mockResolvedValue("en") }));
vi.mock("@/lib/google-ads-gaql", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/google-ads-gaql")>(),
  executeGaqlQuery,
  getConnectedAssignedGoogleAccounts,
}));

import { getGoogleAssetsRoute, getGoogleRecommendationsRoute } from "./google-api-routes";

const request = (path: string) => new NextRequest(`https://example.test/api/google/${path}?businessId=business-1&accountId=123`);

describe("legacy Google asset routes on supported Google Ads API versions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireBusinessAccess.mockResolvedValue({ businessId: "business-1" });
    getConnectedAssignedGoogleAccounts.mockResolvedValue(["123"]);
  });

  it("selects attributed resource fields and returns real metrics with an unknown provider label", async () => {
    executeGaqlQuery.mockResolvedValue({ results: [
      { assetGroup: { name: "Primary" }, asset: { name: "Photo", type: "IMAGE" }, metrics: { costMicros: "10000000", conversionsValue: 30 } },
      { asset_group: { name: "Secondary" }, asset: { name: "Headline", type: "TEXT" }, metrics: { cost_micros: "4000000", conversions_value: "0" }, asset_group_asset: { performance_label: "LOW" } },
    ] });
    const response = await getGoogleAssetsRoute(request("assets"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ count: 2, data: [
      { id: "ast-0", asset_group: "Primary", asset_type: "image", asset_name: "Photo", performance_label: "Unknown", cost: 10, conv_value: 30, roas: 3 },
      { id: "ast-1", asset_group: "Secondary", asset_type: "text", asset_name: "Headline", performance_label: "Unknown", cost: 4, conv_value: 0, roas: 0 },
    ] });
    expect(executeGaqlQuery).toHaveBeenCalledTimes(1);
    const query = executeGaqlQuery.mock.calls[0][0].query;
    expect(query.match(/SELECT([\s\S]*?)FROM/)[1].split(",").map((field: string) => field.trim())).toEqual([
      "asset_group.name", "asset.type", "asset.name", "metrics.cost_micros", "metrics.conversions_value",
    ]);
    expect(query).not.toContain("performance_label");
  });

  it("keeps other recommendations without issuing an asset-label query or fabricating an asset gap", async () => {
    executeGaqlQuery.mockImplementation(async ({ query }) => {
      if (query.includes("FROM search_term_view")) return { results: [] };
      if (query.includes("FROM campaign")) return { results: [{ campaign: { name: "Campaign" }, metrics: { cost_micros: "20000000", conversions: "0" } }] };
      throw new Error("Unexpected query");
    });
    const response = await getGoogleRecommendationsRoute(request("recommendations"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.count).toBe(body.data.length);
    expect(body.data.map(({ id }: { id: string }) => id)).toContain("rec-zero-conv");
    expect(body.data.map(({ id }: { id: string }) => id)).not.toContain("rec-asset-gaps");
    expect(executeGaqlQuery).toHaveBeenCalledTimes(2);
    expect(executeGaqlQuery.mock.calls.every(([{ query }]) => !query.includes("asset_group_asset") && !query.includes("performance_label"))).toBe(true);
  });
});
