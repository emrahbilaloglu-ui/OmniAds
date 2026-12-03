const DAY_MS = 86_400_000;
export const GALLERY_MAX_DAYS = 365;
const PRESETS = ["7", "28", "90", "365"] as const;
type GalleryPreset = (typeof PRESETS)[number];

export type GalleryRange = {
  start: string;
  end: string;
  preset: GalleryPreset | "custom";
};

type SearchParams = Record<string, string | string[] | undefined>;

export function galleryDayNumber(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const day = Date.parse(value);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value
    ? day / DAY_MS
    : null;
}

function fromDayNumber(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function getLastClosedGalleryDate(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: "year" | "month" | "day") =>
    parts.find((entry) => entry.type === type)?.value;
  const today = galleryDayNumber(`${part("year")}-${part("month")}-${part("day")}`);
  if (today === null) throw new Error("invalid_gallery_account_date");
  return fromDayNumber(today - 1);
}

export function resolveGalleryRange(
  params: SearchParams,
  lastClosedDate: string,
): { range: GalleryRange; invalid: boolean } {
  const closedDay = galleryDayNumber(lastClosedDate);
  if (closedDay === null) throw new Error("invalid_gallery_account_date");

  const presetRange = (preset: GalleryPreset): GalleryRange => ({
    start: fromDayNumber(closedDay - Number(preset) + 1),
    end: lastClosedDate,
    preset,
  });
  const { period, start, end } = params;
  if (start !== undefined || end !== undefined) {
    const first = galleryDayNumber(start);
    const last = galleryDayNumber(end);
    if (
      period === undefined &&
      typeof start === "string" && typeof end === "string" &&
      first !== null && last !== null &&
      first <= last && last <= closedDay && first >= closedDay - GALLERY_MAX_DAYS + 1
    ) {
      return { range: { start, end, preset: "custom" }, invalid: false };
    }
    return { range: presetRange("28"), invalid: true };
  }
  const preset = PRESETS.find((value) => value === period);
  return { range: presetRange(preset ?? "28"), invalid: !preset && period !== undefined };
}
