import type { SharePayload, SharePayloadCreative } from "@/components/creatives/shareCreativeTypes";
import { getMetaCreativesWarehousePayload } from "@/lib/meta/creatives-warehouse";
import type { MetaCreativeApiRow } from "@/lib/meta/creatives-types";
import { resolveMinorUnitExponent } from "@/lib/currency/iso-4217-minor-units";
import { galleryDayNumber, GALLERY_MAX_DAYS } from "./creative-client-gallery-dates";

const MAX_SHARED_CREATIVES = 20;
const MAX_LINK_AGE_MS = 14 * 86_400_000;
const PROVIDER_CREATIVE_ID = /^\d{1,32}$/;

type GallerySelection = Array<{ rowId: string; providerCreativeId: string }>;
type GalleryShare = Omit<SharePayload, "createdAt" | "token">;

function readCpaReference(value: unknown): { value: number; currency: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as { value?: unknown; currency?: unknown };
  const monetaryUnit = resolveMinorUnitExponent(input.currency);
  if (
    typeof input.value !== "number" || !Number.isFinite(input.value) ||
    input.value <= 0 || input.value > 1_000_000_000 ||
    monetaryUnit.status !== "resolved"
  ) return null;
  return { value: input.value, currency: monetaryUnit.currency };
}

function readSelection(value: unknown): GallerySelection | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SHARED_CREATIVES) return null;
  const rowIds = new Set<string>();
  const creativeIds = new Set<string>();
  const selection: GallerySelection = [];
  for (const entry of value) {
    if (
      !entry || typeof entry.rowId !== "string" || !/^[\w-]{1,100}$/.test(entry.rowId) ||
      typeof entry.providerCreativeId !== "string" ||
      !PROVIDER_CREATIVE_ID.test(entry.providerCreativeId) ||
      rowIds.has(entry.rowId) || creativeIds.has(entry.providerCreativeId)
    ) return null;
    const { rowId, providerCreativeId } = entry;
    rowIds.add(rowId);
    creativeIds.add(providerCreativeId);
    selection.push({ rowId, providerCreativeId });
  }
  return selection;
}

function mediaUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    // A public preview may carry a CDN signature; it must never carry an
    // integration access token or load an arbitrary user-supplied URL.
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if ([...url.searchParams.keys()].some((key) => key.toLowerCase() === "access_token")) return null;
    const host = url.hostname;
    const cdn = ["fbcdn.net", "fbsbx.com", "cdninstagram.com"].some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
    return cdn ? url.href : null;
  } catch {
    return null;
  }
}

function projectCreative(row: MetaCreativeApiRow): SharePayloadCreative {
  const thumbnail = [
    row.preview?.poster_url, row.preview?.image_url, row.thumbnail_url, row.image_url,
  ].map(mediaUrl).find(Boolean) ?? null;
  const video = row.preview?.render_mode === "video" ? mediaUrl(row.preview.video_url) : null;
  return {
    id: row.id,
    name: row.name.trim().slice(0, 240) || "Creative",
    format: row.format,
    previewState: video || thumbnail ? "preview" : "unavailable",
    isCatalog: Boolean(row.is_catalog),
    previewUrl: null,
    imageUrl: thumbnail,
    thumbnailUrl: thumbnail,
    preview: {
      render_mode: video ? "video" : thumbnail ? "image" : "unavailable",
      image_url: video ? null : thumbnail,
      poster_url: video ? thumbnail : null,
      video_url: video,
      source: null,
      is_catalog: Boolean(row.is_catalog),
    },
    launchDate: "",
    tags: [],
    ctrAll: 0,
  };
}

export async function buildCreativeClientShare(input: {
  businessId: string;
  providerAccountId: string;
  startDate: unknown;
  endDate: unknown;
  expiresAt: string;
  selection: unknown;
  accountRanking?: boolean;
  cpaReference?: unknown;
  now?: Date;
}): Promise<GalleryShare | null> {
  const { businessId, providerAccountId, startDate, endDate, expiresAt, selection } = input;
  const now = input.now ?? new Date();
  const start = galleryDayNumber(startDate);
  const end = galleryDayNumber(endDate);
  const nowDay = Math.floor(now.getTime() / 86_400_000);
  const expiry = Date.parse(expiresAt);
  const accountRanking = input.accountRanking === true;
  const requested = accountRanking ? [] : readSelection(selection);
  const cpaReference = readCpaReference(input.cpaReference);
  if (
    start === null || end === null || typeof startDate !== "string" || typeof endDate !== "string" ||
    end < start || end > nowDay + 1 || end - start >= GALLERY_MAX_DAYS ||
    !Number.isFinite(expiry) || expiry <= now.getTime() || expiry - now.getTime() > MAX_LINK_AGE_MS ||
    !requested || (input.cpaReference !== undefined && !cpaReference) ||
    (accountRanking && (input.cpaReference !== undefined ||
      (selection !== undefined && (!Array.isArray(selection) || selection.length > 0))))
  ) return null;

  const creatives: SharePayloadCreative[] = [];
  const creativeScopes: NonNullable<SharePayload["gallery"]>["creativeScopes"] = [];
  if (!accountRanking) {
    const result = await getMetaCreativesWarehousePayload({
      businessId, providerAccountId, start: startDate, end: endDate,
      groupBy: "creative", format: "all", sort: "spend", mediaMode: "full",
      knowledgeCutoffAt: now.toISOString(),
    });
    if (result.status !== "ok") return null;
    const rows = new Map(result.rows.map((row) => [row.id, row]));
    for (const item of requested) {
      const row = rows.get(item.rowId);
      if (
        !row || row.account_id !== providerAccountId ||
        (cpaReference && row.currency !== cpaReference.currency) ||
        row.source_ad_ids_complete !== true ||
        row.source_creative_ids?.length !== 1 ||
        row.source_creative_ids[0] !== item.providerCreativeId
      ) return null;
      creatives.push(projectCreative(row));
      creativeScopes.push({ shareCreativeId: row.id, providerCreativeIds: [item.providerCreativeId] });
    }
  }

  return {
    title: accountRanking ? "Account creative rankings" : "Creative performance",
    dateRange: `${startDate} - ${endDate}`,
    expiresAt,
    businessId,
    providerAccountId,
    audience: "buyer",
    metrics: accountRanking
      ? ["impressions", "spend", "purchases", "cpa"]
      : ["impressions", "spend", "purchases", "cpa", "roas"],
    includeNotes: false,
    includeCampaignNames: false,
    includeDecisionLanguage: false,
    allowCsv: false,
    snapshotOnly: false,
    gallery: {
      version: 1,
      creativeScopes,
      ...(accountRanking ? { accountRanking: true } : {}),
      ...(cpaReference ? { cpaReference: { ...cpaReference, startDate, endDate } } : {}),
    },
    creatives,
  };
}
