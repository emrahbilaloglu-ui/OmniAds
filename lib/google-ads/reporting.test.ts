import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeGaqlForAccounts, getConnectedAssignedGoogleAccounts } from "@/lib/google-ads-gaql";
import { classifySearchAction, getGoogleAdsKeywordsReport, getGoogleAdsProductsReport } from "@/lib/google-ads/reporting";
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


describe("getGoogleAdsKeywordsReport quality contract", () => {
  const params = {
    businessId: "business-1",
    dateRange: "custom",
    customStart: "2026-12-02",
    customEnd: "2026-12-02",
  } as const;
  const coreRows = [
    { adGroupCriterion: { criterionId: "11", keyword: { text: "one" } }, metrics: { costMicros: "2000000", clicks: "3" } },
    { ad_group_criterion: { criterion_id: "22", keyword: { text: "two" } }, metrics: { cost_micros: "3000000", clicks: "2" } },
    { adGroupCriterion: { criterionId: "33", keyword: { text: "three" } }, metrics: { costMicros: "4000000", clicks: "1" } },
  ];
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("GOOGLE_ADS_DEVELOPER_TOKEN", "test-token");
    vi.mocked(getConnectedAssignedGoogleAccounts).mockResolvedValue(["1111111111"]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("selects documented fields and maps provider buckets to the existing public names", async () => {
    vi.mocked(executeGaqlForAccounts).mockImplementation(async ({ queryName, query }) => {
      if (queryName === "keyword_core") return { results: [{ results: coreRows }], failures: [] };
      expect(queryName).toBe("keyword_quality");
      expect(query.match(/SELECT([\s\S]*?)FROM/)?.[1].split(",").map((field) => field.trim())).toEqual([
        "ad_group_criterion.criterion_id",
        "ad_group_criterion.quality_info.quality_score",
        "ad_group_criterion.quality_info.search_predicted_ctr",
        "ad_group_criterion.quality_info.creative_quality_score",
        "ad_group_criterion.quality_info.post_click_quality_score",
      ]);
      return { results: [{ results: [
        { adGroupCriterion: { criterionId: "11", qualityInfo: { qualityScore: 7, searchPredictedCtr: "ABOVE_AVERAGE", creativeQualityScore: "AVERAGE", postClickQualityScore: "BELOW_AVERAGE" } } },
        { ad_group_criterion: { criterion_id: "22", quality_info: { search_predicted_ctr: "UNKNOWN", creative_quality_score: "UNSPECIFIED", post_click_quality_score: "AVERAGE" } } },
      ] }], failures: [] };
    });
    const report = await getGoogleAdsKeywordsReport(params);
    expect(report.rows).toMatchObject([
      { criterionId: "11", spend: 2, qualityScore: 7, expectedCtr: "ABOVE_AVERAGE", adRelevance: "AVERAGE", landingPageExperience: "BELOW_AVERAGE" },
      { criterionId: "22", spend: 3, qualityScore: null, expectedCtr: null, adRelevance: null, landingPageExperience: "AVERAGE" },
      { criterionId: "33", spend: 4, qualityScore: null, expectedCtr: null, adRelevance: null, landingPageExperience: null },
    ]);
    expect(report.meta.partial).toBe(false);
  });

  it("retains core rows with null quality when the optional report is unavailable", async () => {
    vi.mocked(executeGaqlForAccounts).mockImplementation(async ({ queryName }) => queryName === "keyword_core"
      ? { results: [{ results: coreRows }], failures: [] }
      : { results: [], failures: [{ customerId: "1111111111", status: 400, apiStatus: "INVALID_ARGUMENT", apiErrorCode: "UNRECOGNIZED_FIELD", message: "Unsupported quality field" }] });
    const report = await getGoogleAdsKeywordsReport(params);
    expect(report.rows).toHaveLength(3);
    for (const row of report.rows) expect(row).toMatchObject({ qualityScore: null, expectedCtr: null, adRelevance: null, landingPageExperience: null });
    expect(report.meta.partial).toBe(true);
    expect(report.meta.failed_queries).toMatchObject([{ query: "keyword_quality" }]);
  });
});
