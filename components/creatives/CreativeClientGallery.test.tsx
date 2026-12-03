// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
  });

  it("keeps a zero account-day count distinct from the creative evidence count", () => {
    const props = { range, referenceRange: null, lastClosedDate: range.end, locale: "en" } as const;
    render(<CreativeClientGallery data={{ ...data, coverage: { ...data.coverage, accountDays: 0 } }} {...props} />);
    expect(screen.getByText("Verified creative days · 2/365")).toBeInTheDocument();
    expect(screen.getByText(/First verified delivery in this period/)).toBeInTheDocument();
    expect(screen.getByText("Finalized Meta account days · 0/365")).toBeInTheDocument();
  });
});

describe("Creative Client Gallery custom dates", () => {
  it("uses Turkish shared calendars that respect the exact closed-day bounds and submit only start and end", () => {
    render(
      <CreativeClientGallery
        data={data}
        range={range}
        referenceRange={{ preset: "custom", start: "2026-11-29", end: "2026-12-02" }}
        lastClosedDate={range.end}
        locale="tr"
      />,
    );

    expect(screen.getByRole("link", { name: "Hedef dönemi" })).toHaveAttribute(
      "href", "?start=2026-11-29&end=2026-12-02",
    );
    fireEvent.click(screen.getByText("Özel tarihler"));
    fireEvent.click(screen.getByRole("button", { name: "Başlangıç tarihi" }));
    expect(screen.getByRole("region", { name: "Aralık 2025 takvimi" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2 Aralık 2025" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Tarihi temizle" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "4 Aralık 2025" }));

    fireEvent.click(screen.getByRole("button", { name: "Bitiş tarihi" }));
    expect(screen.getByRole("button", { name: "3 Aralık 2026" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "1 Aralık 2026" }));

    const apply = screen.getByRole("button", { name: "Uygula" });
    const form = apply.closest("form")!;
    expect(apply).toBeEnabled();
    expect(form).toHaveAttribute("method", "get");
    expect([...new window.FormData(form).entries()]).toEqual([
      ["start", "2025-12-04"], ["end", "2026-12-01"],
    ]);
  });

  it("prevents a reversed custom range from submitting", () => {
    render(
      <CreativeClientGallery
        data={data}
        range={{ preset: "custom", start: "2026-12-01", end: "2026-12-02" }}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="en"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Start date" }));
    fireEvent.click(screen.getByRole("button", { name: "December 2, 2026" }));
    fireEvent.click(screen.getByRole("button", { name: "End date" }));
    fireEvent.click(screen.getByRole("button", { name: "December 1, 2026" }));

    const apply = screen.getByRole("button", { name: "Apply" });
    expect(apply).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("The start date must be on or before the end date.");
    expect(fireEvent.submit(apply.closest("form")!)).toBe(false);
  });
});
