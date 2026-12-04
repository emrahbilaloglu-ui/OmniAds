import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SharePayload } from "@/components/creatives/shareCreativeTypes";
import { getCreativeClientAccountContext, readCreativeClientPerformance } from "./creative-client-performance";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ getDbWithTimeout: () => ({ query }) }));

const share: SharePayload = {
  token: "a".repeat(32),
  title: "Creative performance",
  businessId: "11111111-1111-4111-8111-111111111111",
  providerAccountId: "act_42",
  dateRange: "2026-10-15 - 2026-10-16",
  createdAt: "2026-10-17T01:00:00.000Z",
  expiresAt: "2026-10-24T01:00:00.000Z",
  audience: "buyer",
  metrics: ["impressions", "spend", "purchases", "cpa", "roas"],
  includeNotes: false,
  gallery: { version: 1, creativeScopes: [{ shareCreativeId: "grouped_id", providerCreativeIds: ["12345"] }] },
  creatives: [{
    id: "grouped_id",
    name: "Selected video",
    format: "video",
    previewState: "preview",
    isCatalog: false,
    previewUrl: null,
    imageUrl: null,
    thumbnailUrl: null,
    preview: {
      render_mode: "video",
      video_url: "https://assets.example.com/selected.mp4",
      image_url: null,
      poster_url: "https://assets.example.com/selected.jpg",
      source: null,
      is_catalog: false,
    },
    launchDate: "",
    tags: [],
    ctrAll: 0,
  }],
};

const dates = { startDate: "2026-10-15", endDate: "2026-10-16" };
const observed = {
  account_name: "Selected account",
  covered_days: "1",
  account_days: "2",
  reconciled_days: "0",
  currency: "GBP",
  card_index: 0,
  verified_facts: "1",
  unverified_facts: "0",
  independently_verified_days: "1",
  delivery_days: "1",
  first_delivery_date: "2026-10-16",
  impressions: "400",
  spend: 20,
  purchases: 2,
  revenue: 60,
};

const referenceDates = { startDate: "2026-10-15", endDate: "2026-10-17" };
const referenceGallery = {
  ...share.gallery!,
  cpaReference: { ...referenceDates, value: 10, currency: "GBP" },
};
const complete = {
  ...observed, covered_days: "3", account_days: "3", verified_facts: "3",
  independently_verified_days: "3", delivery_days: "3",
  spend: 100, purchases: 10,
};

const rankedShare: SharePayload = {
  ...share, creatives: [], gallery: { version: 1, creativeScopes: [], accountRanking: true },
};

const rankedRow = {
  ...observed, creative_id: "12345", ranking_group: "low_cpa", compared_creatives: "12",
  card_name: "Autumn video", card_headline: "Fall launch title", format: "video",
  thumbnail_url: "https://scontent.fbcdn.net/card.jpg",
  video_url: "https://scontent.fbcdn.net/card.mp4?access_token=forbidden",
  spend: "65", purchases: "5", impressions: "3000",
};

beforeEach(() => query.mockReset());

describe("creative client performance", () => {
  it("binds the exact stored token, account and provider IDs and projects only gallery fields", async () => {
    query.mockResolvedValue([observed]);
    const result = await readCreativeClientPerformance({ share, ...dates });

    expect(query.mock.calls[0]?.[1]?.slice(0, 7)).toEqual([
      share.businessId, share.providerAccountId, share.token, JSON.stringify(share.gallery),
      dates.startDate, dates.endDate, ["12345"],
    ]);
    expect(result?.coverage).toEqual({
      coveredDays: 1, requestedDays: 2, accountDays: 2, reconciledDays: 0,
    });
    expect(result?.creatives).toEqual([{
      id: "c1", name: "Selected video", format: "video",
      videoUrl: "https://assets.example.com/selected.mp4",
      thumbnailUrl: "https://assets.example.com/selected.jpg",
      impressions: 400, spend: 20, purchases: 2, cpa: null, roas: null,
      deliveryDays: 1, firstDeliveryDate: "2026-10-16", status: "partial_data", target: null,
    }]);
    expect(JSON.stringify(result)).not.toMatch(/grouped_id|12345|act_42|11111111/);
  });

  it("preserves a measured zero while withholding unsupported and unshared metrics", async () => {
    query.mockResolvedValue([{
      ...observed, covered_days: "2", independently_verified_days: "2",
      impressions: "0", purchases: null, revenue: null,
    }]);
    const result = await readCreativeClientPerformance({
      share: { ...share, metrics: ["impressions", "purchases", "cpa", "roas"] }, ...dates,
    });
    expect(result?.creatives[0]).toMatchObject({
      impressions: 0, spend: null, purchases: null, cpa: null, roas: null,
      status: "no_target", target: null,
    });
  });

  it("computes ratios from the summed spend, purchases and revenue once the whole range is verified", async () => {
    query.mockResolvedValue([{ ...complete, spend: "180.00", purchases: "3", revenue: "540.00" }]);
    const result = await readCreativeClientPerformance({ share, ...referenceDates });

    expect(result?.creatives[0]).toMatchObject({ spend: 180, purchases: 3, cpa: 60, roas: 3 });
  });

  it.each([
    [100.04, "GBP", "meets_target"],
    [100.06, "GBP", "below_target"],
    [104, "JPY", "meets_target"],
    [106, "JPY", "below_target"],
    [100.006, "KWD", "below_target"],
  ])("compares %s spend against the %s CPA reference at displayed precision", async (spend, currency, status) => {
    query.mockResolvedValue([{ ...complete, spend, currency }]);
    const gallery = { ...referenceGallery, cpaReference: { ...referenceGallery.cpaReference, currency } };
    const result = await readCreativeClientPerformance({ share: { ...share, gallery }, ...referenceDates });
    expect(result?.creatives[0]).toMatchObject({ status, target: { metric: "cpa", value: 10 } });
    expect(query.mock.calls[0]?.[1]?.[3]).toBe(JSON.stringify(gallery));
  });

  it.each([
    { purchases: 9 },
    { delivery_days: "2" },
    { purchases: null },
    { spend: 0 },
  ])("shows the reference with an insufficient sample %# without a comparison verdict", async (override) => {
    query.mockResolvedValue([{ ...complete, ...override }]);
    const result = await readCreativeClientPerformance({
      share: { ...share, gallery: referenceGallery }, ...referenceDates,
    });
    expect(result?.creatives[0]).toMatchObject({
      status: "insufficient_data", target: { metric: "cpa", value: 10 },
    });
  });

  it("withholds the reference for different currency, unshared CPA, or dates outside its range", async () => {
    query.mockResolvedValue([complete]);
    const withReference = { ...share, gallery: referenceGallery };
    for (const ineligibleShare of [
      { ...withReference, metrics: ["impressions", "spend"] as const },
      { ...withReference, gallery: {
        ...referenceGallery, cpaReference: { ...referenceGallery.cpaReference, currency: "TRY" },
      } },
      { ...withReference, gallery: {
        ...referenceGallery, cpaReference: { ...referenceGallery.cpaReference, endDate: "2026-10-16" },
      } },
    ]) {
      const result = await readCreativeClientPerformance({
        share: { ...ineligibleShare, metrics: [...ineligibleShare.metrics] }, ...referenceDates,
      });
      expect(result?.creatives[0]).toMatchObject({ status: "no_target", target: null });
    }
  });

  it("lets a missing day override thin data and does not borrow another creative's coverage", async () => {
    const withoutCoverage = {
      ...complete, covered_days: "0", account_days: "0", card_index: null,
      verified_facts: null, independently_verified_days: null, delivery_days: null,
      purchases: null, impressions: null, spend: null, revenue: null,
    };
    query.mockResolvedValueOnce([withoutCoverage]);
    query.mockResolvedValueOnce([{ ...complete, independently_verified_days: "2" }]);
    const withReference = { ...share, gallery: referenceGallery };
    const unknown = await readCreativeClientPerformance({ share: withReference, ...referenceDates });
    const partial = await readCreativeClientPerformance({ share: withReference, ...referenceDates });
    expect(unknown?.creatives[0]).toMatchObject({
      status: "partial_data", target: null, purchases: null, spend: null,
    });
    expect(partial?.creatives[0]).toMatchObject({ status: "partial_data", target: null });
  });

  it("counts reconciled absence days toward complete coverage without a delivery verdict", async () => {
    query.mockResolvedValue([{
      ...complete, reconciled_days: "3", card_index: null,
      verified_facts: null, independently_verified_days: null, delivery_days: null,
    }]);
    const result = await readCreativeClientPerformance({
      share: { ...share, gallery: referenceGallery }, ...referenceDates,
    });
    expect(result?.creatives[0]).toMatchObject({
      spend: 0, impressions: 0, purchases: 0, cpa: null, roas: null, deliveryDays: 0,
      status: "insufficient_data", target: { metric: "cpa", value: 10 },
    });
  });

  it("rejects frozen, non-buyer, unbound and invalid-range requests before the database", async () => {
    await expect(readCreativeClientPerformance({ share: { ...share, gallery: undefined }, ...dates })).resolves.toBeNull();
    await expect(readCreativeClientPerformance({ share: { ...share, audience: "external" }, ...dates })).resolves.toBeNull();
    await expect(readCreativeClientPerformance({
      share: { ...share, gallery: { version: 1, creativeScopes: [{ shareCreativeId: "foreign", providerCreativeIds: ["777"] }] } }, ...dates,
    })).resolves.toBeNull();
    await expect(readCreativeClientPerformance({
      share, startDate: "2026-02-31", endDate: dates.endDate,
    })).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("returns no gallery after scope, expiry, or revocation check denies it", async () => {
    query.mockResolvedValue([]);
    await expect(readCreativeClientPerformance({ share, ...dates })).resolves.toBeNull();
    expect(query.mock.calls[0]?.[0]).toContain("share.revoked_at IS NULL AND share.expires_at > now()");
  });

  it("keeps an active gallery usable after a reporting timeout without serving stale totals", async () => {
    query.mockRejectedValueOnce(Object.assign(new Error("canceling statement"), { code: "57014" }));
    query.mockResolvedValueOnce([{ account_name: "Selected account" }]);

    const result = await readCreativeClientPerformance({ share, ...dates });

    expect(query.mock.calls[1]?.[0]).toContain("share.revoked_at IS NULL AND share.expires_at > now()");
    expect(query.mock.calls[1]?.[0]).toContain("share.payload->'gallery' = $4::jsonb");
    expect(query.mock.calls[1]?.[0]).not.toContain("meta_creative_daily");
    expect(query.mock.calls[1]?.[1]).toEqual(query.mock.calls[0]?.[1]?.slice(0, 4));
    expect(result?.accountName).toBe("Selected account");
    expect(result?.creatives[0]).toMatchObject({
      name: "Selected video", status: "period_unavailable", target: null,
      impressions: null, spend: null, purchases: null, cpa: null, roas: null,
    });
  });

  it("withholds previews if the grant cannot be re-authorized after a timeout", async () => {
    query.mockRejectedValueOnce(new Error("Database query timed out after 4500ms."));
    query.mockResolvedValueOnce([]);

    await expect(readCreativeClientPerformance({ share, ...dates })).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("does not use the earlier snapshot if re-authorization itself times out", async () => {
    const timeout = new Error("Database query timed out after 900ms.");
    query.mockRejectedValueOnce(new Error("Database query timed out after 4500ms."));
    query.mockRejectedValueOnce(timeout);

    await expect(readCreativeClientPerformance({ share, ...dates })).rejects.toBe(timeout);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("does not fall back after a non-timeout reporting error", async () => {
    const error = Object.assign(new Error("column does not exist"), { code: "42703" });
    query.mockRejectedValueOnce(error);

    await expect(readCreativeClientPerformance({ share, ...dates })).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("applies the mint's one-provider-creative and 20-card limits at read time", async () => {
    await expect(readCreativeClientPerformance({
      share: {
        ...share,
        gallery: { version: 1, creativeScopes: [{ shareCreativeId: "grouped_id", providerCreativeIds: ["12345", "54321"] }] },
      },
      ...dates,
    })).resolves.toBeNull();

    const creatives = Array.from({ length: 21 }, (_, index) => ({
      ...share.creatives[0]!,
      id: `row_${index}`,
    }));
    await expect(readCreativeClientPerformance({
      share: {
        ...share,
        creatives,
        gallery: { version: 1, creativeScopes: creatives.map((creative, index) => ({
          shareCreativeId: creative.id,
          providerCreativeIds: [String(12345 + index)],
        })) },
      },
      ...dates,
    })).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("requires one selected account with a supported account-local zone", async () => {
    query.mockResolvedValueOnce([{ account_name: "Selected account", timezone: "+03:00" }]);
    query.mockResolvedValueOnce([{ account_name: "Selected account", timezone: "Europe/Istanbul" }]);
    const input = { businessId: share.businessId!, providerAccountId: share.providerAccountId! };
    await expect(getCreativeClientAccountContext(input)).resolves.toBeNull();
    await expect(getCreativeClientAccountContext(input)).resolves.toEqual({
      accountName: "Selected account", timeZone: "Europe/Istanbul",
    });
  });

  it("ranks compatible verified days only under an explicit account grant and projects safe card identities", async () => {
    query.mockResolvedValue([rankedRow]);
    const result = await readCreativeClientPerformance({ share: rankedShare, ...dates });
    const [sql, args] = query.mock.calls[0] ?? [];
    expect(sql).toContain("share.payload->'gallery' = $4::jsonb");
    expect(sql).toContain("FROM reconciled_days day");
    expect(sql).toContain("purchases >= 3");
    expect(sql).toContain("NOT has_non_purchase_objective");
    expect(args).toEqual([share.businessId, share.providerAccountId, share.token,
      JSON.stringify(rankedShare.gallery), dates.startDate, dates.endDate]);
    expect(result?.ranking).toEqual({ coveredDays: 1, requestedDays: 2, comparedCreatives: 12 });
    expect(result?.creatives).toMatchObject([{
      name: "Autumn video", headline: "Fall launch title", rankingGroup: "low_cpa", spend: 65,
      purchases: 5, cpa: 13, roas: null, thumbnailUrl: "https://scontent.fbcdn.net/card.jpg", videoUrl: null,
    }]);
    expect(JSON.stringify(result)).not.toMatch(/12345|act_42|access_token|forbidden/);
  });

  it("cannot treat the old three-card grant or a missing financial scope as an account ranking", async () => {
    await expect(readCreativeClientPerformance({
      share: { ...share, gallery: rankedShare.gallery }, ...dates,
    })).resolves.toBeNull();
    await expect(readCreativeClientPerformance({
      share: { ...rankedShare, metrics: ["impressions"] }, ...dates,
    })).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("does not expose account rankings or previews after the persisted grant stops matching", async () => {
    query.mockRejectedValueOnce(new Error("Database query timed out after 4500ms."));
    query.mockResolvedValueOnce([]);
    await expect(readCreativeClientPerformance({ share: rankedShare, ...dates })).resolves.toBeNull();
    expect(query.mock.calls[1]?.[1]).toEqual(query.mock.calls[0]?.[1]?.slice(0, 4));
  });
});
