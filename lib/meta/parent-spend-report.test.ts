import { afterEach, describe, expect, it, vi } from "vitest";
import { readMetaParentSpendReport } from "./parent-spend-report";

const input = {
  accountId: "act_10",
  token: "test-token",
  currency: "USD",
  timeZone: "America/Los_Angeles",
  date: "2026-12-02",
  mismatch: null,
};

const scope = {
  account_id: "10",
  account_currency: "USD",
  date_start: input.date,
  date_stop: input.date,
};
const account = { ...scope, spend: "100.00" };
const campaign = { ...scope, campaign_id: "20", campaign_name: "Campaign", spend: "100.00" };
const adset = { ...scope, campaign_id: "20", adset_id: "30", spend: "100.00" };
const ad = { ...scope, campaign_id: "20", adset_id: "30", ad_id: "40", spend: "99.40" };

type Grain = "account" | "campaign" | "adset" | "ad";
type Envelope = { data: Array<Record<string, unknown>>; paging?: { next: string } };

function provider(override: Partial<Record<Grain | "page2", Envelope>> = {}) {
  const replies: Record<Grain, Envelope> = {
    account: { data: [account] },
    campaign: { data: [campaign] },
    adset: { data: [adset] },
    ad: { data: [ad] },
    ...override,
  };
  const fetchMock = vi.fn(async (href: string) => {
    const url = new URL(href);
    const grain = url.searchParams.get("level") as Grain;
    return Response.json(url.searchParams.get("after") ? override.page2 : replies[grain]);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("read-only Meta parent spend", () => {
  it("reports independent parent spend when a current exact mismatch receipt applies", async () => {
    const fetchMock = provider();
    const report = await readMetaParentSpendReport({
      ...input,
      mismatch: { sourceSpend: 100, adSpend: 99.4 },
    });
    expect(report).toMatchObject({
      date: input.date,
      timeZone: input.timeZone,
      currency: "USD",
      accountSpend: 100,
      campaigns: [{ id: "20", name: "Campaign", spend: 100 }],
    });
    const urls = fetchMock.mock.calls.map(([href]) => new URL(href));
    expect(urls.map((url) => url.searchParams.get("level"))).toEqual(["account", "campaign", "adset"]);
    for (const url of urls) {
      expect(url.pathname).toBe("/v25.0/act_10/insights");
      expect(JSON.parse(url.searchParams.get("time_range") ?? "{}")).toEqual({
        since: input.date,
        until: input.date,
      });
    }
  });

  it("requires its own corroborating Ad read without a matching receipt", async () => {
    const fetchMock = provider();
    const report = await readMetaParentSpendReport({
      ...input,
      mismatch: { sourceSpend: 98, adSpend: 97.5 },
    });
    expect(report?.accountSpend).toBe(100);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("withholds when complete Ads reconcile within the production tolerance", async () => {
    provider({ ad: { data: [{ ...ad, spend: "99.91" }] } });
    await expect(readMetaParentSpendReport(input)).resolves.toBeNull();
  });

  it("withholds when native parents disagree or when Ads do not match their parents", async () => {
    provider({ adset: { data: [{ ...adset, spend: "99" }] } });
    await expect(readMetaParentSpendReport(input)).resolves.toBeNull();
    provider({ ad: { data: [{ ...ad, adset_id: "31" }] } });
    await expect(readMetaParentSpendReport(input)).resolves.toBeNull();
  });

  it("reads all valid pages and rejects duplicate campaign IDs across pages", async () => {
    const next = "https://graph.facebook.com/v25.0/act_10/insights?level=campaign&after=abc";
    provider({
      campaign: { data: [{ ...campaign, spend: "40" }], paging: { next } },
      page2: { data: [{ ...campaign, campaign_id: "21", spend: "60" }] },
      adset: { data: [{ ...adset, spend: "40" }, { ...adset, adset_id: "31", campaign_id: "21", spend: "60" }] },
      ad: { data: [{ ...ad, spend: "39.4" }, { ...ad, ad_id: "41", adset_id: "31", campaign_id: "21", spend: "60" }] },
    });
    expect((await readMetaParentSpendReport(input))?.campaigns.map(({ id }) => id)).toEqual(["21", "20"]);

    provider({ campaign: { data: [campaign], paging: { next } }, page2: { data: [campaign] } });
    await expect(readMetaParentSpendReport(input)).resolves.toBeNull();
  });

  it.each([
    { account_id: "11" },
    { account_currency: "EUR" },
    { date_stop: "2026-12-03" },
    { spend: "10garbage" },
  ])("rejects wrong-scope or unmeasured Graph rows", async (fields) => {
    provider({ campaign: { data: [{ ...campaign, ...fields }] } });
    await expect(readMetaParentSpendReport(input)).rejects.toThrow(/meta_parent_spend_/);
  });

  it("refuses an off-account pagination cursor before fetching it", async () => {
    const next = "https://graph.facebook.com/v25.0/act_99/insights?level=campaign&after=abc";
    const fetchMock = provider({ campaign: { data: [campaign], paging: { next } } });
    await expect(readMetaParentSpendReport(input)).rejects.toThrow("meta_parent_spend_invalid_pagination");
    expect(fetchMock.mock.calls.every(([href]) => !href.includes("act_99"))).toBe(true);
  });
});
