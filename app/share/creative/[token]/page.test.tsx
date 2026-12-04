import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SharePayload } from "@/components/creatives/shareCreativeTypes";

vi.mock("@/lib/creative-share-store", () => ({
  getCreativeShareSnapshot: vi.fn(),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "en" }) }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/creative-client-performance", () => ({
  getCreativeClientAccountContext: vi.fn(),
  readCreativeClientPerformance: vi.fn(),
}));

const shareStore = await import("@/lib/creative-share-store");
const galleryReader = await import("@/lib/creative-client-performance");
const { default: ShareCreativePage } = await import(
  "@/app/share/creative/[token]/page"
);

const TOKEN = "2".repeat(32);

function buyerPayload(): SharePayload {
  return {
    token: TOKEN,
    title: "Frozen buyer snapshot",
    dateRange: "2026-08-01 - 2026-08-19",
    createdAt: "2026-08-20T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    metrics: ["spend"],
    includeNotes: false,
    audience: "buyer",
    allowCsv: true,
    creatives: [
      {
        id: "internal_creative",
        name: "Hero",
        currency: "USD",
        format: "image",
        previewState: "preview",
        isCatalog: false,
        previewUrl: null,
        imageUrl: null,
        thumbnailUrl: null,
        preview: {
          render_mode: "image",
          image_url: "/api/media/cache/hero.jpg",
          video_url: null,
          poster_url: null,
          source: "image_url",
          is_catalog: false,
        },
        launchDate: "2026-08-01",
        tags: [],
        spend: 100,
        purchaseValue: 250,
        roas: 2.5,
        cpa: 20,
        ctrAll: 1.5,
        purchases: 5,
      },
    ],
  };
}

describe("/share/creative/[token]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens the frozen snapshot, records the open, and exposes its permitted CSV", async () => {
    vi.mocked(shareStore.getCreativeShareSnapshot).mockResolvedValue(
      buyerPayload(),
    );

    const page = await ShareCreativePage({
      params: Promise.resolve({ token: TOKEN }),
    });
    const html = renderToStaticMarkup(page);

    expect(shareStore.getCreativeShareSnapshot).toHaveBeenCalledWith(TOKEN, {
      recordOpen: true,
    });
    expect(html).toContain('data-public-share="ready"');
    expect(html).toContain(`/share/creative/${TOKEN}/csv`);
    // The messages endpoint lives under a different route tree than the
    // page itself (/api/creatives/share, not /share/creative) — this once
    // silently pointed at the page's own path and 404'd on every post.
    expect(html).toContain(`/api/creatives/share/${TOKEN}/messages`);
    expect(html).toContain("$100.00");
    expect(html).not.toContain("internal_creative");
  });

  it("uses the same non-disclosing unavailable page for any failed read", async () => {
    vi.mocked(shareStore.getCreativeShareSnapshot).mockRejectedValue(
      new Error("database detail that must not leak"),
    );

    const page = await ShareCreativePage({
      params: Promise.resolve({ token: TOKEN }),
    });
    const html = renderToStaticMarkup(page);

    expect(html).toContain('data-public-share="unavailable"');
    expect(html).not.toContain("database detail");
    expect(html).not.toContain(TOKEN);
  });

  it("links only to the sender reference's closed dates and keeps stored identities private", async () => {
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const start = day(8);
    const end = day(1);
    vi.mocked(shareStore.getCreativeShareSnapshot).mockResolvedValue({
      ...buyerPayload(),
      businessId: "private-workspace",
      providerAccountId: "private-account",
      gallery: {
        version: 1,
        creativeScopes: [{ shareCreativeId: "internal_creative", providerCreativeIds: ["123456789"] }],
        cpaReference: { value: 200, currency: "TRY", startDate: start, endDate: day(0) },
      },
    });
    vi.mocked(galleryReader.getCreativeClientAccountContext).mockResolvedValue({
      timeZone: "UTC", accountName: "Shared account",
    });
    vi.mocked(galleryReader.readCreativeClientPerformance).mockResolvedValue({
      name: "Gallery", accountName: "Shared account", currency: "TRY",
      coverage: { coveredDays: 1, requestedDays: 28, accountDays: 28, reconciledDays: 1 }, creatives: [],
    });
    const page = await ShareCreativePage({ params: Promise.resolve({ token: TOKEN }) });
    const html = renderToStaticMarkup(page);
    expect(html).toContain("Target period");
    expect(html).toContain(`?start=${start}&amp;end=${end}`);
    expect(html).not.toMatch(/private-workspace|private-account|123456789|internal_creative/);
    expect(html).not.toContain("/messages");
  });

  it("starts new account rankings at seven days and respects explicit period selection", async () => {
    vi.mocked(shareStore.getCreativeShareSnapshot).mockResolvedValue({
      ...buyerPayload(), businessId: "private-workspace", providerAccountId: "private-account",
      gallery: { version: 1, creativeScopes: [], accountRanking: true }, creatives: [],
    });
    vi.mocked(galleryReader.getCreativeClientAccountContext).mockResolvedValue({
      timeZone: "UTC", accountName: "Shared account",
    });
    vi.mocked(galleryReader.readCreativeClientPerformance).mockResolvedValue({
      name: "Gallery", accountName: "Shared account", currency: "TRY",
      coverage: { coveredDays: 0, requestedDays: 7, accountDays: 0, reconciledDays: 0 },
      ranking: { coveredDays: 0, requestedDays: 7, comparedCreatives: 0 }, creatives: [],
    });
    for (const period of [undefined, "28", "90", "365"] as const) {
      const page = await ShareCreativePage({
        params: Promise.resolve({ token: TOKEN }),
        searchParams: period ? Promise.resolve({ period }) : undefined,
      });
      const request = vi.mocked(galleryReader.readCreativeClientPerformance).mock.lastCall?.[0];
      expect(request).toBeDefined();
      expect((Date.parse(request!.endDate) - Date.parse(request!.startDate)) / 86_400_000 + 1).toBe(Number(period ?? 7));
      expect(renderToStaticMarkup(page)).toContain(`href="?period=${period ?? 7}" aria-current="true"`);
    }
  });
});
