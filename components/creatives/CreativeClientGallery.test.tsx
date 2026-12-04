// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

describe("Creative Client Gallery rankings", () => {
  const first = {
    ...data.creatives[0]!,
    name: "Test A",
    headline: "Eylül sürümü",
    format: "video",
    videoUrl: "https://assets.example.test/september.mp4",
    spend: 150,
    purchases: 10,
    cpa: 15,
    status: "no_target",
    rankingGroup: "low_cpa",
  } as const;
  const second = {
    ...first,
    id: "c2",
    headline: "Ekim sürümü",
    videoUrl: "https://assets.example.test/october.mp4",
    spend: 400,
    cpa: 40,
    rankingGroup: "high_cpa",
  } as const;
  const noPurchase = {
    ...first,
    id: "c3",
    name: "Test B",
    headline: null,
    spend: 300,
    purchases: 0,
    cpa: null,
    rankingGroup: "spent_no_purchase",
  } as const;

  it("bounds an incomplete ranking to its verified days and separates measured zero purchases", () => {
    render(
      <CreativeClientGallery
        data={{
          ...data,
          ranking: { coveredDays: 18, requestedDays: 365, comparedCreatives: 2 },
          creatives: [first, second, noPurchase, { ...data.creatives[0]!, id: "c4" }],
        }}
        range={range}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="tr"
      />,
    );

    expect(screen.getByText("Doğrulanan günler · 18/365")).toHaveAttribute("data-gallery-coverage");
    expect(screen.getByText("Satın alma başı maliyet (CPA) · Meta’nın atfettiği en az 3 satın alma")).toBeInTheDocument();
    expect(screen.getByText("Kart toplamları ve CPA doğrulanan günleri kapsıyor.")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "En düşük CPA" })).getByText("Eylül sürümü")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "En yüksek CPA" })).getByText("Ekim sürümü")).toBeInTheDocument();
    const spent = within(screen.getByRole("region", { name: "Doğrulanan günlerde satın alma olmadan harcama" }));
    expect(spent.getByText("Meta’nın atfettiği satın alma").nextElementSibling).toHaveTextContent("0");
    expect(spent.getByText("CPA").nextElementSibling).toHaveTextContent("—");
    expect(within(screen.getByRole("region", { name: "Kreatifler" })).getByRole("heading", { name: "Selected creative" })).toBeInTheDocument();
    expect(screen.queryByText(/En iyi|En kötü/)).toBeNull();
  });

  it("shows a sample with a clear unavailable state when there is no credible comparator", () => {
    render(
      <CreativeClientGallery
        data={{
          ...data,
          ranking: { coveredDays: 365, requestedDays: 365, comparedCreatives: 1 },
          creatives: [first],
        }}
        range={range}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="en"
      />,
    );

    expect(screen.getByText("There is insufficient comparable data for a CPA ranking.")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Creatives" })).getByRole("heading", { name: "Test A" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Lowest CPA|Highest CPA/ })).toBeNull();
    expect(screen.queryByText(/Verified days/)).toBeNull();
  });

  it("keeps a temporary report failure distinct from an insufficient comparator", () => {
    render(
      <CreativeClientGallery
        data={{
          ...data,
          ranking: { coveredDays: 0, requestedDays: 365, comparedCreatives: 0, unavailable: true },
          creatives: [],
        }}
        range={range}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="en"
      />,
    );

    expect(screen.getByText("Creative totals for this period are temporarily unavailable.")).toBeInTheDocument();
    expect(screen.queryByText(/insufficient comparable data/)).toBeNull();
    expect(screen.queryByText(/Verified days/)).toBeNull();
    expect(screen.queryByRole("heading", { name: /Lowest CPA|Highest CPA/ })).toBeNull();
  });

  it("does not describe unranked samples as insufficient when the report has comparable creatives", () => {
    render(
      <CreativeClientGallery
        data={{
          ...data,
          ranking: { coveredDays: 365, requestedDays: 365, comparedCreatives: 2 },
          creatives: [
            { ...first, rankingGroup: "sample", status: "insufficient_data" },
            { ...second, rankingGroup: "sample", status: "insufficient_data" },
          ],
        }}
        range={range}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="en"
      />,
    );

    expect(screen.getByText("There are no separate low and high CPA groups for this period.")).toBeInTheDocument();
    expect(screen.queryByText("Insufficient data")).toBeNull();
  });

  it("compares two same-name creatives across rank groups using their distinct headlines", () => {
    render(
      <CreativeClientGallery
        data={{
          ...data,
          ranking: { coveredDays: 365, requestedDays: 365, comparedCreatives: 2 },
          creatives: [first, second],
        }}
        range={range}
        referenceRange={null}
        lastClosedDate={range.end}
        locale="tr"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Karşılaştır · Test A · Eylül sürümü" }));
    const secondButton = screen.getByRole("button", { name: "Karşılaştır · Test A · Ekim sürümü" });
    fireEvent.click(secondButton);
    const comparison = screen.getByRole("region", { name: "Kreatif karşılaştırması" });
    expect(comparison).toHaveFocus();
    expect(within(comparison).getByText("Eylül sürümü")).toBeInTheDocument();
    expect(within(comparison).getByText("Ekim sürümü")).toBeInTheDocument();
    expect(within(comparison).getByLabelText("Test A · Eylül sürümü")).toHaveAttribute(
      "src", "https://assets.example.test/september.mp4",
    );
    expect(screen.queryByText(/Doğrulanan günler/)).toBeNull();
    fireEvent.click(within(comparison).getByRole("button", { name: "Karşılaştırmayı kapat" }));
    expect(secondButton).toHaveFocus();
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
