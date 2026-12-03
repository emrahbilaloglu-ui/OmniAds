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
  it("labels a partial period before the totals and leaves daily diagnostics out of the gallery", () => {
    render(
      <CreativeClientGallery
        data={data}
        range={range}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="tr"
      />,
    );

    expect(screen.getByText("Bazı kreatiflerin toplamları seçilen dönemin yalnızca bir bölümünü kapsıyor.")).toHaveAttribute("data-gallery-coverage");
    expect(screen.getByText("Kısmi veri")).toHaveAttribute("data-gallery-status");
    expect(screen.queryByText(/2\/365|42\/365|Dönemde doğrulanan ilk yayın/)).toBeNull();
    expect(screen.getByText("Gösterim").nextElementSibling).toHaveTextContent("0");
    expect(screen.getByText("Harcama").nextElementSibling).toHaveTextContent("—");
    const year = screen.getByRole("link", { name: "365 gün" });
    expect(year).toHaveAttribute("href", "?period=365");
    expect(year).toHaveAttribute("aria-current", "true");
  });

  it("shows a complete period without a coverage warning or day counts", () => {
    const props = { range, referenceRange: null, lastClosedDate: range.end, locale: "en" } as const;
    const complete = { ...data, creatives: [{ ...data.creatives[0]!, status: "no_target" as const }] };
    render(<CreativeClientGallery data={complete} {...props} />);
    expect(screen.queryByText(/only part of the selected period|verified delivery days|Meta account days/)).toBeNull();
    expect(screen.getByText("Impressions")).toBeInTheDocument();
  });

  it("distinguishes a temporary reporting failure from a partial subtotal", () => {
    const props = { range, referenceRange: null, lastClosedDate: range.end, locale: "en" } as const;
    const unavailable = {
      ...data,
      creatives: [{ ...data.creatives[0]!, impressions: null, status: "period_unavailable" as const }],
    };
    render(<CreativeClientGallery data={unavailable} {...props} />);
    expect(screen.getByText("Creative totals for this period are temporarily unavailable.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Selected creative" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "7 days" })).toBeInTheDocument();
    expect(screen.getByText("Impressions").nextElementSibling).toHaveTextContent("—");
    expect(screen.queryByText(/only part of the selected period/)).toBeNull();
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
