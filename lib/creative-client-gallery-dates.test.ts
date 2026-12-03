import { describe, expect, it } from "vitest";
import { getLastClosedGalleryDate, resolveGalleryRange } from "./creative-client-gallery-dates";

describe("creative client gallery dates", () => {
  it("anchors presets to the selected account calendar, including local midnight", () => {
    const now = new Date("2026-12-03T01:00:00Z");
    expect(getLastClosedGalleryDate("America/New_York", now)).toBe("2026-12-01");
    expect(getLastClosedGalleryDate("Europe/Istanbul", now)).toBe("2026-12-02");
    expect(resolveGalleryRange({}, "2026-12-02")).toEqual({
      invalid: false, range: { start: "2026-11-05", end: "2026-12-02", preset: "28" },
    });
    expect(resolveGalleryRange({ period: "365" }, "2026-12-02")).toEqual({
      invalid: false, range: { start: "2025-12-03", end: "2026-12-02", preset: "365" },
    });
  });

  it("accepts one day and exact endpoints within the rolling year", () => {
    expect(resolveGalleryRange({ start: "2025-12-03", end: "2026-12-02" }, "2026-12-02").invalid).toBe(false);
    expect(resolveGalleryRange({ start: "2026-12-02", end: "2026-12-02" }, "2026-12-02").invalid).toBe(false);
    expect(resolveGalleryRange({ start: "2025-12-02", end: "2026-12-02" }, "2026-12-02").invalid).toBe(true);
  });

  it("falls back explicitly for open, invalid, reversed, or ambiguous dates", () => {
    for (const query of [
      { start: "2026-12-02", end: "2026-12-03" },
      { start: "2026-02-30", end: "2026-03-03" },
      { start: "2026-12-02", end: "2026-12-01" },
      { start: "2026-12-02" },
      { period: ["7", "365"] },
      { period: "28", start: "2026-12-02", end: "2026-12-02" },
    ]) {
      expect(resolveGalleryRange(query, "2026-12-02")).toEqual({
        invalid: true, range: { start: "2026-11-05", end: "2026-12-02", preset: "28" },
      });
    }
  });
});
