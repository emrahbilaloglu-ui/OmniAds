import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeGaqlForAccounts, getConnectedAssignedGoogleAccounts } from "@/lib/google-ads-gaql";
import { classifySearchAction, getGoogleAdsProductsReport } from "@/lib/google-ads/reporting";
import { buildQueryOwnershipContextFromTerms } from "@/lib/google-ads/query-ownership";

vi.mock("@/lib/google-ads-gaql", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/google-ads-gaql")>(),
  executeGaqlForAccounts: vi.fn(),
  getConnectedAssignedGoogleAccounts: vi.fn(),
}));

describe("getGoogleAdsProductsReport", () => {
  const params = {
    businessId: "business-1",
    dateRange: "custom",
    customStart: "2026-12-02",
    customEnd: "2026-12-02",
  } as const;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("GOOGLE_ADS_DEVELOPER_TOKEN", "test-token");
    vi.mocked(getConnectedAssignedGoogleAccounts).mockResolvedValue(["1111111111"]);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(["default", "warehouse_sync"] as const)("reports a successful empty %s query as complete", async (executionMode) => {
    vi.mocked(executeGaqlForAccounts).mockResolvedValue({ results: [{ results: [] }], failures: [] });

    const report = await getGoogleAdsProductsReport({ ...params, executionMode });

    expect(report.rows).toEqual([]);
    expect(report.meta).toMatchObject({
      partial: false,
      query_names: ["product_performance"],
      row_counts: { product_performance: 0 },
      failed_queries: [],
    });
    expect(executeGaqlForAccounts).toHaveBeenCalledTimes(1);
    expect(executeGaqlForAccounts).toHaveBeenCalledWith(expect.objectContaining({
      queryName: "product_performance",
      query: expect.stringContaining("FROM shopping_performance_view"),
    }));
  });

  it("keeps a primary failure visible beside a different account's valid rows", async () => {
    vi.mocked(getConnectedAssignedGoogleAccounts).mockResolvedValue(["1111111111", "2222222222"]);
    vi.mocked(executeGaqlForAccounts).mockResolvedValue({
      results: [{ results: [{ segments: { productItemId: "sku-1" }, metrics: { clicks: "2" } }] }],
      failures: [{
        customerId: "2222222222",
        status: 400,
        apiStatus: "INVALID_ARGUMENT",
        apiErrorCode: "BAD_RESOURCE_TYPE_IN_FROM_CLAUSE",
        message: "Request contains an invalid argument.",
      }],
    });

    const report = await getGoogleAdsProductsReport({ ...params, executionMode: "warehouse_sync" });

    expect(report.rows).toMatchObject([{ productId: "sku-1", clicks: 2 }]);
    expect(report.meta.partial).toBe(true);
    expect(report.meta.failed_queries).toMatchObject([{
      query: "product_performance",
      customerId: "2222222222",
      apiErrorCode: "BAD_RESOURCE_TYPE_IN_FROM_CLAUSE",
      category: "unsupported_query_shape",
    }]);
    expect(executeGaqlForAccounts).toHaveBeenCalledTimes(1);
  });
});

describe("classifySearchAction", () => {
  it("does not recommend adding a branded term as a negative keyword when brand ownership is known", () => {
    expect(
      classifySearchAction(
        {
          searchTerm: "grandmix chairs",
          campaign: "Generic Search",
          isKeyword: false,
          conversions: 0,
          spend: 60,
          clicks: 24,
          roas: 0,
          conversionRate: 0,
        },
        ["grandmix"]
      )
    ).not.toBe("Add as negative keyword");
  });

  it("still recommends negatives for genuine non-brand waste", () => {
    expect(
      classifySearchAction(
        {
          searchTerm: "refund policy",
          campaign: "Generic Search",
          isKeyword: false,
          conversions: 0,
          spend: 60,
          clicks: 24,
          roas: 0,
          conversionRate: 0,
        },
        ["grandmix"]
      )
    ).toBe("Add as negative keyword");
  });

  it("suppresses sku-specific negative recommendations", () => {
    expect(
      classifySearchAction(
        {
          searchTerm: "chair5000",
          campaign: "Generic Search",
          isKeyword: false,
          conversions: 0,
          spend: 60,
          clicks: 24,
          roas: 0,
          conversionRate: 0,
        },
        ["grandmix"]
      )
    ).not.toBe("Add as negative keyword");
  });

  it("suppresses product-specific negative recommendations when product context is known", () => {
    expect(
      classifySearchAction(
        {
          searchTerm: "urbantrail carry on backpack",
          campaign: "Generic Search",
          isKeyword: false,
          conversions: 0,
          spend: 60,
          clicks: 24,
          roas: 0,
          conversionRate: 0,
        },
        ["grandmix"],
        ["UrbanTrail Carry-On Backpack"]
      )
    ).not.toBe("Add as negative keyword");
  });

  it("suppresses ambiguous commercial terms from V1 negative recommendations", () => {
    expect(
      classifySearchAction(
        {
          searchTerm: "cheap camping backpack",
          campaign: "Generic Search",
          isKeyword: false,
          conversions: 0,
          spend: 60,
          clicks: 24,
          roas: 0,
          conversionRate: 0,
        },
        ["grandmix"]
      )
    ).not.toBe("Add as negative keyword");
  });

  it("accepts a prebuilt ownership context without changing the decision", () => {
    const input = {
      searchTerm: "urbantrail carry on backpack",
      campaign: "Generic Search",
      isKeyword: false,
      conversions: 0,
      spend: 60,
      clicks: 24,
      roas: 0,
      conversionRate: 0,
    } as const;
    const brandTerms = ["grandmix"];
    const productTerms = ["UrbanTrail Carry-On Backpack"];
    const ownershipContext = buildQueryOwnershipContextFromTerms({
      brandTerms,
      productTerms,
    });

    expect(
      classifySearchAction(
        input,
        brandTerms,
        productTerms,
        ownershipContext,
      ),
    ).toBe(classifySearchAction(input, brandTerms, productTerms));
  });
});
