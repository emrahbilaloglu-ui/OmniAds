import type { Metadata } from "next";
import { cookies, headers } from "next/headers";

import CreativeClientGallery from "@/components/creatives/CreativeClientGallery";
import {
  PublicSharePage,
  PublicShareUnavailable,
} from "@/components/zero-base/creative/public-share-page";
import { getCreativeShareSnapshot } from "@/lib/creative-share-store";
import { creativeSharePath, normalizeCreativeShareToken } from "@/lib/creative-share-link";
import { toPublicShare } from "@/lib/zero-base/creative/public-share";
import { getLastClosedGalleryDate, resolveGalleryRange } from "@/lib/creative-client-gallery-dates";
import { getCreativeClientAccountContext, readCreativeClientPerformance } from "@/lib/creative-client-performance";
import { LANGUAGE_COOKIE_NAME } from "@/lib/i18n";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/**
 * Page metadata is deliberately constant.
 *
 * Deriving a title from the share would publish the workspace's own words to
 * anyone who fetches the page — including link unfurlers and crawlers — and
 * would also differ between a live token and a dead one, which is a way of
 * telling a stranger that a dead link was once real.
 */
export const metadata: Metadata = {
  title: "Shared creatives",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * The bearer link opens either a frozen snapshot or an account-scoped gallery.
 * Each path gives its client component a closed projection with no internal
 * workspace, account or creative identifiers.
 *
 * Every failure — expired, revoked, rotated away, malformed, never existed —
 * returns the same composition. `getCreativeShareSnapshot` already collapses
 * them into a single null, and the page keeps them collapsed: telling a
 * stranger which one occurred confirms the link was once real.
 */
export default async function ShareCreativePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ token }, query] = await Promise.all([params, searchParams ?? Promise.resolve({})]);

  const hasDateQuery = "period" in query || "start" in query || "end" in query;
  const payload = await getCreativeShareSnapshot(token, { recordOpen: !hasDateQuery }).catch(() => null);
  if (!payload) return <PublicShareUnavailable />;

  if (payload.gallery) {
    if (!payload.businessId || !payload.providerAccountId) return <PublicShareUnavailable />;
    try {
      const [account, cookieStore, requestHeaders] = await Promise.all([
        getCreativeClientAccountContext({
          businessId: payload.businessId, providerAccountId: payload.providerAccountId,
        }),
        cookies(),
        headers(),
      ]);
      if (!account) return <PublicShareUnavailable />;
      const lastClosedDate = getLastClosedGalleryDate(account.timeZone);
      const rangeQuery = payload.gallery.accountRanking === true && !hasDateQuery ? { period: "7" } : query;
      const { range, invalid } = resolveGalleryRange(rangeQuery, lastClosedDate);
      const reference = payload.gallery.cpaReference;
      const referencePeriod = reference && resolveGalleryRange({
        start: reference.startDate,
        end: reference.endDate < lastClosedDate ? reference.endDate : lastClosedDate,
      }, lastClosedDate);
      const gallery = await readCreativeClientPerformance({
        share: payload, startDate: range.start, endDate: range.end,
      });
      if (!gallery) return <PublicShareUnavailable />;
      const language = cookieStore.get(LANGUAGE_COOKIE_NAME)?.value ??
        requestHeaders.get("accept-language")?.split(",")[0]?.split(";")[0]?.trim();
      const locale = /^tr(?:-|$)/i.test(language ?? "") ? "tr" : "en";
      return (
        <>
          {invalid && (
            <p role="status" className="mx-auto max-w-6xl px-4 pt-4 text-sm font-medium">
              {locale === "tr"
                ? "Geçersiz tarih aralığı. Son 28 tamamlanmış gün gösteriliyor."
                : "Invalid date range. Showing the last 28 completed days."}
            </p>
          )}
          <CreativeClientGallery
            data={gallery}
            range={range}
            referenceRange={referencePeriod && !referencePeriod.invalid ? referencePeriod.range : null}
            lastClosedDate={lastClosedDate}
            locale={locale}
          />
        </>
      );
    } catch {
      return <PublicShareUnavailable />;
    }
  }

  const share = toPublicShare(payload);
  const path = creativeSharePath(token);
  // The messages endpoint lives under /api/creatives/share, a different
  // route tree from the page itself — it is not a sibling of csvHref's path.
  const normalizedToken = normalizeCreativeShareToken(token);
  return (
    <PublicSharePage
      share={share}
      csvHref={share.allowCsv && path ? `${path}/csv` : null}
      messagesHref={normalizedToken ? `/api/creatives/share/${normalizedToken}/messages` : null}
    />
  );
}
