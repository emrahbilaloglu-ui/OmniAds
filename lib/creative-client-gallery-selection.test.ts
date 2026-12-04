import { beforeEach, describe, expect, it, vi } from "vitest";

const { readWarehouse } = vi.hoisted(() => ({ readWarehouse: vi.fn() }));
vi.mock("@/lib/meta/creatives-warehouse", () => ({ getMetaCreativesWarehousePayload: readWarehouse }));

import { buildCreativeClientShare } from "./creative-client-gallery-selection";

const row = {
  id: "creative_exact",
  name: "Retained creative",
  account_id: "act_1",
  source_ad_ids_complete: true,
  source_creative_ids: ["321"],
  currency: "TRY",
  preview: {
    render_mode: "video",
    poster_url: "https://scontent.example.fbcdn.net/poster.jpg",
    video_url: "https://video.example.fbcdn.net/clip.mp4",
  },
  format: "video",
};

const input = {
  businessId: "biz",
  providerAccountId: "act_1",
  startDate: "2026-11-01",
  endDate: "2026-11-30",
  expiresAt: "2026-12-10T10:00:00Z",
  selection: [{ rowId: "creative_exact", providerCreativeId: "321" }],
  now: new Date("2026-12-03T10:00:00Z"),
};

describe("gallery share selection", () => {
  beforeEach(() => readWarehouse.mockReset());

  it("freezes exact selection identity and server media without exposing operator features", async () => {
    readWarehouse.mockResolvedValue({ status: "ok", rows: [row] });
    const share = await buildCreativeClientShare(input);
    expect(readWarehouse).toHaveBeenCalledWith(expect.objectContaining({
      businessId: "biz", providerAccountId: "act_1", start: input.startDate, end: input.endDate,
    }));
    expect(share).toMatchObject({
      snapshotOnly: false,
      audience: "buyer",
      allowCsv: false,
      includeNotes: false,
      gallery: { version: 1, creativeScopes: [{ shareCreativeId: row.id, providerCreativeIds: ["321"] }] },
      creatives: [{ name: row.name, preview: { video_url: row.preview.video_url } }],
    });
  });

  it("mints an explicit account scope without a preview, media, or selected creative payload", async () => {
    const share = await buildCreativeClientShare({ ...input, accountRanking: true, selection: [] });
    expect(share).toMatchObject({
      title: "Account creative rankings",
      metrics: ["impressions", "spend", "purchases", "cpa"],
      businessId: "biz",
      providerAccountId: "act_1",
      audience: "buyer",
      allowCsv: false,
      includeDecisionLanguage: false,
      gallery: { version: 1, creativeScopes: [], accountRanking: true },
      creatives: [],
    });
    expect(share?.gallery).not.toHaveProperty("cpaReference");
    expect(readWarehouse).not.toHaveBeenCalled();
  });

  it("never treats a missing or mixed selection as an implicit ranking grant", async () => {
    expect(await buildCreativeClientShare({ ...input, selection: [] })).toBeNull();
    expect(await buildCreativeClientShare({ ...input, accountRanking: true })).toBeNull();
    expect(await buildCreativeClientShare({
      ...input, accountRanking: true, selection: [], cpaReference: { value: 300, currency: "TRY" },
    })).toBeNull();
    expect(readWarehouse).not.toHaveBeenCalled();
  });

  it.each([
    { account_id: "act_other" },
    { source_ad_ids_complete: false },
    { source_creative_ids: ["321", "999"] },
    { source_creative_ids: ["999"] },
  ])("refuses an unverified or cross-account selection (%o)", async (alteration) => {
    readWarehouse.mockResolvedValue({ status: "ok", rows: [{ ...row, ...alteration }] });
    expect(await buildCreativeClientShare(input)).toBeNull();
  });

  it("rejects oversize date and expiry ranges before reading the warehouse", async () => {
    expect(await buildCreativeClientShare({ ...input, startDate: "2025-11-01" })).toBeNull();
    expect(await buildCreativeClientShare({ ...input, expiresAt: "2026-12-19T10:00:00Z" })).toBeNull();
    expect(readWarehouse).not.toHaveBeenCalled();
  });

  it("drops sensitive or non-provider preview URLs", async () => {
    readWarehouse.mockResolvedValue({
      status: "ok",
      rows: [{ ...row, preview: {
        render_mode: "video",
        poster_url: "https://third-party.example/poster.jpg",
        video_url: "https://video.example.fbcdn.net/clip.mp4?access_token=anything",
      } }],
    });
    expect((await buildCreativeClientShare(input))?.creatives[0]).toMatchObject({
      previewState: "unavailable", preview: { image_url: null, video_url: null },
    });
  });

  it("binds a sender CPA reference to the verified account currency and Studio dates", async () => {
    readWarehouse.mockResolvedValue({ status: "ok", rows: [row] });
    const selected = await buildCreativeClientShare({ ...input, cpaReference: { value: 300, currency: "TRY" } });
    expect(selected?.gallery?.cpaReference).toEqual({
      value: 300, currency: "TRY", startDate: input.startDate, endDate: input.endDate,
    });
    expect(await buildCreativeClientShare({
      ...input, cpaReference: { value: 300, currency: "USD" },
    })).toBeNull();
    expect(await buildCreativeClientShare({
      ...input, cpaReference: { value: 0, currency: "TRY" },
    })).toBeNull();
  });
});
