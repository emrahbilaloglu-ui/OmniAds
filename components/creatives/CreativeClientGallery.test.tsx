// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { GalleryRange } from "@/lib/creative-client-gallery-dates";
import type { CreativeClientPerformance } from "@/lib/creative-client-performance";
import CreativeClientGallery from "./CreativeClientGallery";

const range: GalleryRange = {
  preset: "365",
  start: "2025-12-03",
  end: "2026-12-02",
};

const data: CreativeClientPerformance = {
  name: "Creative performance",
  accountName: "Selected Meta account",
  currency: "TRY",
  coverage: { coveredDays: 2, requestedDays: 365, accountDays: 42, reconciledDays: 1 },
  creatives: [{
    id: "c1",
    name: "Selected creative",
    format: "image",
    thumbnailUrl: null,
    videoUrl: null,
    impressions: 0,
    spend: null,
    purchases: null,
    cpa: null,
    roas: null,
    deliveryDays: 2,
    firstDeliveryDate: "2026-12-01",
    status: "partial_data",
    target: null,
  }],
};

afterEach(cleanup);

describe("Creative Client Gallery coverage", () => {
  it("distinguishes verified creative days from finalized account days in the exact rolling year", () => {
    render(
      <CreativeClientGallery
        data={data}
        range={range}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="tr"
      />,
    );

    expect(screen.getByText("Doğrulanmış kreatif günü · 2/365")).toHaveAttribute("data-gallery-coverage");
    expect(screen.getByText("Kesinleşmiş Meta hesap günü · 42/365")).toHaveAttribute("data-gallery-account-coverage");
    expect(screen.getByText(/Dönemde doğrulanan ilk yayın/)).toBeInTheDocument();
    expect(screen.getByText("Gösterim").nextElementSibling).toHaveTextContent("0");
    expect(screen.getByText("Harcama").nextElementSibling).toHaveTextContent("—");
    const year = screen.getByRole("link", { name: "365 gün" });
    expect(year).toHaveAttribute("href", "?period=365");
    expect(year).toHaveAttribute("aria-current", "true");
    expect(screen.getByLabelText("Başlangıç tarihi")).toHaveAttribute("min", range.start);
    expect(screen.getByLabelText("Bitiş tarihi")).toHaveAttribute("max", range.end);
  });

  it("keeps a zero account-day count distinct from the creative evidence count", () => {
    const props = { range, referenceRange: null, lastClosedDate: range.end, locale: "en" } as const;
    render(<CreativeClientGallery data={{ ...data, coverage: { ...data.coverage, accountDays: 0 } }} {...props} />);
    expect(screen.getByText("Verified creative days · 2/365")).toBeInTheDocument();
    expect(screen.getByText(/First verified delivery in this period/)).toBeInTheDocument();
    expect(screen.getByText("Finalized Meta account days · 0/365")).toBeInTheDocument();
  });
});
