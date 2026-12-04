"use client";

import { useEffect, useRef, useState } from "react";
import { ImageOff, X } from "lucide-react";
import { DatePicker } from "@/components/date-range/DateRangePicker";
import { resolveGalleryRange, type GalleryRange } from "@/lib/creative-client-gallery-dates";
import type { CreativeClientPerformance } from "@/lib/creative-client-performance";

type Creative = CreativeClientPerformance["creatives"][number];
type RankingGroup = NonNullable<Creative["rankingGroup"]>;
type Locale = "tr" | "en";

const COPY = {
  en: {
    title: "Creative performance",
    period: "Date range",
    days: "{n} days",
    custom: "Custom dates",
    referencePeriod: "Target period",
    start: "Start date",
    end: "End date",
    apply: "Apply",
    invalidDates: "The start date must be on or before the end date.",
    incompleteRange: "Some creative totals cover only part of the selected period.",
    unavailableRange: "Creative totals for this period are temporarily unavailable.",
    verifiedDays: "Verified days · {covered}/{requested}",
    rankingBasis: "Cost per purchase (CPA) · At least 3 Meta-attributed purchases",
    verifiedRankScope: "Card totals and CPA cover the verified days.",
    rankingUnavailable: "There is insufficient comparable data for a CPA ranking.",
    noRankingGroups: "There are no separate low and high CPA groups for this period.",
    noPurchasesVerifiedDays: "Spend without purchases on verified days",
    rankingGroups: {
      low_cpa: "Lowest CPA",
      high_cpa: "Highest CPA",
      spent_no_purchase: "Spend without purchases",
      sample: "Creatives",
    },
    broken: "Preview unavailable",
    empty: "No shared creatives in this period.",
    impressions: "Impressions",
    spend: "Spend",
    purchases: "Meta-attributed purchases",
    target: "Sender’s reference",
    compare: "Compare",
    remove: "Remove from comparison",
    comparison: "Creative comparison",
    close: "Close comparison",
    gallery: "Shared creatives",
    formats: { image: "Image", video: "Video", catalog: "Catalog" },
    statuses: {
      meets_target: "Meets target",
      below_target: "Below target",
      insufficient_data: "Insufficient data",
      partial_data: "Partial data",
      period_unavailable: "Unavailable",
      no_target: "No target for this period",
    },
  },
  tr: {
    title: "Kreatif performansı",
    period: "Tarih aralığı",
    days: "{n} gün",
    custom: "Özel tarihler",
    referencePeriod: "Hedef dönemi",
    start: "Başlangıç tarihi",
    end: "Bitiş tarihi",
    apply: "Uygula",
    invalidDates: "Başlangıç tarihi bitiş tarihinden sonra olamaz.",
    incompleteRange: "Bazı kreatiflerin toplamları seçilen dönemin yalnızca bir bölümünü kapsıyor.",
    unavailableRange: "Bu dönemin kreatif toplamları geçici olarak görüntülenemiyor.",
    verifiedDays: "Doğrulanan günler · {covered}/{requested}",
    rankingBasis: "Satın alma başı maliyet (CPA) · Meta’nın atfettiği en az 3 satın alma",
    verifiedRankScope: "Kart toplamları ve CPA doğrulanan günleri kapsıyor.",
    rankingUnavailable: "CPA sıralaması için karşılaştırılabilir veri yetersiz.",
    noRankingGroups: "Bu dönem için ayrı düşük ve yüksek CPA grupları oluşmadı.",
    noPurchasesVerifiedDays: "Doğrulanan günlerde satın alma olmadan harcama",
    rankingGroups: {
      low_cpa: "En düşük CPA",
      high_cpa: "En yüksek CPA",
      spent_no_purchase: "Satın alma olmadan harcama",
      sample: "Kreatifler",
    },
    broken: "Önizleme yok",
    empty: "Bu dönemde paylaşılmış kreatif yok.",
    impressions: "Gösterim",
    spend: "Harcama",
    purchases: "Meta’nın atfettiği satın alma",
    target: "Gönderenin hedefi",
    compare: "Karşılaştır",
    remove: "Karşılaştırmadan çıkar",
    comparison: "Kreatif karşılaştırması",
    close: "Karşılaştırmayı kapat",
    gallery: "Paylaşılan kreatifler",
    formats: { image: "Görsel", video: "Video", catalog: "Katalog" },
    statuses: {
      meets_target: "Hedefi karşılıyor",
      below_target: "Hedefin gerisinde",
      insufficient_data: "Veri yetersiz",
      partial_data: "Kısmi veri",
      period_unavailable: "Görüntülenemiyor",
      no_target: "Bu dönem için hedef yok",
    },
  },
} as const;

const PRESETS = ["7", "28", "90", "365"] as const;
const control = "rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 disabled:opacity-45";
const statusStyles = {
  meets_target: "bg-emerald-50 text-emerald-900",
  below_target: "bg-amber-50 text-amber-950",
  insufficient_data: "bg-slate-100 text-slate-700",
  partial_data: "bg-amber-50 text-amber-950",
  period_unavailable: "bg-amber-50 text-amber-950",
  no_target: "bg-slate-100 text-slate-700",
} as const;

function localizedDate(value: string, locale: Locale) {
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC", year: "numeric", month: "short", day: "numeric",
  }).format(new Date(`${value}T00:00:00Z`));
}

function formatAmount(value: number | null, locale: Locale, currency?: string | null) {
  if (value === null) return "—";
  return new Intl.NumberFormat(locale, currency ? {
    style: "currency", currency,
  } : { maximumFractionDigits: 2 }).format(value);
}

function Preview({ creative, label, locale }: { creative: Creative; label: string; locale: Locale }) {
  const [videoFailed, setVideoFailed] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  return (
    <div className="relative flex aspect-video items-center justify-center overflow-hidden bg-slate-100 text-sm text-slate-600">
      {creative.videoUrl && !videoFailed ? (
        <video
          aria-label={label}
          className="h-full w-full bg-slate-900 object-contain"
          controls
          playsInline
          preload="none"
          poster={creative.thumbnailUrl ?? undefined}
          src={creative.videoUrl}
          onError={() => setVideoFailed(true)}
        />
      ) : creative.thumbnailUrl && !imageFailed ? (
        // Provider CDN URLs are signed and the original may expire independently of the card.
        <img
          alt={label}
          className="h-full w-full object-contain"
          loading="lazy"
          src={creative.thumbnailUrl}
          onError={() => setImageFailed(true)}
        />
      ) : (
        <span className="flex items-center gap-2"><ImageOff aria-hidden="true" size={17} />{COPY[locale].broken}</span>
      )}
    </div>
  );
}

function CreativeCard({
  creative, locale, currency, ranking = false, selected, canSelect, onSelect,
}: {
  creative: Creative;
  locale: Locale;
  currency: string | null;
  ranking?: boolean;
  selected?: boolean;
  canSelect?: boolean;
  onSelect?: (button: HTMLButtonElement) => void;
}) {
  const t = COPY[locale];
  const targetMetric = creative.target?.metric;
  const useRoas = !ranking && targetMetric === "roas";
  const asRatio = (value: number | null) => value === null ? "—" : `${formatAmount(value, locale)}×`;
  const format = creative.format;
  const formatLabel = format === "image" || format === "video" || format === "catalog" ? t.formats[format] : null;
  const headline = creative.headline?.trim();
  const distinctHeadline = headline && headline !== creative.name.trim() ? headline : null;
  const cardLabel = distinctHeadline ? `${creative.name} · ${distinctHeadline}` : creative.name;
  const warnBeforeTotals = creative.status === "partial_data" || creative.status === "period_unavailable";
  const showSupportingStatus = !warnBeforeTotals &&
    (!ranking || creative.status === "meets_target" || creative.status === "below_target");
  const metrics = [
    { label: t.impressions, value: formatAmount(creative.impressions, locale) },
    { label: t.spend, value: formatAmount(creative.spend, locale, currency) },
    { label: t.purchases, value: formatAmount(creative.purchases, locale) },
    { label: useRoas ? "ROAS" : "CPA", value: useRoas
      ? asRatio(creative.roas) : formatAmount(creative.cpa, locale, currency) },
  ];

  return (
    <article data-gallery-card className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      <Preview creative={creative} label={cardLabel} locale={locale} />
      <div className="space-y-4 p-4">
        <div>
          <h3 className="break-words text-base font-semibold leading-snug text-slate-950">{creative.name}</h3>
          {distinctHeadline && <p className="mt-1 break-words text-sm text-slate-700">{distinctHeadline}</p>}
          {formatLabel && <p className="mt-1 text-xs text-slate-600">{formatLabel}</p>}
          {warnBeforeTotals && (
            <span data-gallery-status className={`mt-2 inline-block rounded-full px-2.5 py-1 text-xs font-medium ${statusStyles[creative.status]}`}>
              {t.statuses[creative.status]}
            </span>
          )}
        </div>
        <dl className="grid grid-cols-2 gap-x-3 gap-y-3 border-y border-slate-100 py-3">
          {metrics.map(({ label, value }) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-slate-600">{label}</dt>
              <dd className="break-words text-lg font-semibold leading-tight tabular-nums text-slate-950">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {showSupportingStatus && (
            <span data-gallery-status className={`rounded-full px-2.5 py-1 text-xs font-medium ${statusStyles[creative.status]}`}>
              {t.statuses[creative.status]}
            </span>
          )}
          {creative.target && (
            <span className="text-xs text-slate-600">
              {t.target} {targetMetric === "roas" ? "ROAS" : "CPA"} {targetMetric === "roas"
                ? asRatio(creative.target.value) : formatAmount(creative.target.value, locale, currency)}
            </span>
          )}
          {onSelect && (
            <button
              type="button"
              className={control}
              aria-pressed={selected}
              aria-label={`${selected ? t.remove : t.compare} · ${cardLabel}`}
              disabled={!canSelect}
              onClick={(event) => onSelect(event.currentTarget)}
            >
              {selected ? t.remove : t.compare}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

export default function CreativeClientGallery({
  data, range, referenceRange, lastClosedDate, locale,
}: {
  data: CreativeClientPerformance;
  range: GalleryRange;
  referenceRange: GalleryRange | null;
  lastClosedDate: string;
  locale: Locale;
}) {
  const [selection, setSelection] = useState<string[]>([]);
  const [customStart, setCustomStart] = useState<string | null>(range.start);
  const [customEnd, setCustomEnd] = useState<string | null>(range.end);
  const comparison = useRef<HTMLElement>(null);
  const compareTrigger = useRef<HTMLButtonElement>(null);
  const t = COPY[locale];
  const { ranking } = data;
  const hasPartialRanking = ranking !== undefined && !ranking.unavailable && ranking.coveredDays < ranking.requestedDays;
  const hasIncompleteRange = data.creatives.some((creative) => creative.status === "partial_data");
  const hasUnavailableRange = ranking?.unavailable === true ||
    data.creatives.some((creative) => creative.status === "period_unavailable");
  const rangeNotice = hasUnavailableRange ? t.unavailableRange : !ranking && hasIncompleteRange ? t.incompleteRange : null;
  const selectedCards = selection.flatMap((id) => data.creatives.filter((card) => card.id === id));
  const rankingGroups: Record<RankingGroup, Creative[]> = {
    low_cpa: [], high_cpa: [], spent_no_purchase: [], sample: [],
  };
  if (ranking && !ranking.unavailable) {
    for (const creative of data.creatives) {
      const group = creative.rankingGroup ?? "sample";
      const isCpaRank = group === "low_cpa" || group === "high_cpa";
      rankingGroups[isCpaRank && ranking.comparedCreatives < 2 ? "sample" : group].push(creative);
    }
  }
  const hasCpaRanking = rankingGroups.low_cpa.length > 0 || rankingGroups.high_cpa.length > 0;

  useEffect(() => {
    if (selection.length === 2) comparison.current?.focus();
  }, [selection.length]);

  const minStart = resolveGalleryRange({ period: "365" }, lastClosedDate).range.start;
  const customDatesValid = customStart !== null && customEnd !== null &&
    !resolveGalleryRange({ start: customStart, end: customEnd }, lastClosedDate).invalid;
  const toggleComparison = (id: string) => {
    setSelection((current) => current.includes(id)
      ? current.filter((selectedId) => selectedId !== id)
      : current.length < 2 ? [...current, id] : current);
  };
  const renderCard = (creative: Creative) => (
    <CreativeCard
      key={creative.id}
      creative={creative}
      locale={locale}
      currency={data.currency}
      ranking={ranking !== undefined}
      selected={selection.includes(creative.id)}
      canSelect={selection.includes(creative.id) || selection.length < 2}
      onSelect={data.creatives.length > 1 ? (trigger) => {
        compareTrigger.current = trigger;
        toggleComparison(creative.id);
      } : undefined}
    />
  );
  const renderRankingGroup = (group: RankingGroup, gridClass: string) => {
    const cards = rankingGroups[group];
    if (cards.length === 0) return null;
    const heading = group === "spent_no_purchase" && hasPartialRanking
      ? t.noPurchasesVerifiedDays : t.rankingGroups[group];
    return (
      <section aria-label={heading} className="min-w-0 space-y-3">
        <h2 className="text-lg font-semibold text-slate-950">{heading}</h2>
        <div className={`grid items-start gap-4 ${gridClass}`}>{cards.map(renderCard)}</div>
      </section>
    );
  };

  return (
    <main data-client-gallery lang={locale} className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto max-w-7xl px-4 py-5 sm:px-8">
          <span className="text-sm font-semibold text-slate-700">Adsecute</span>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-950 sm:text-3xl">{t.title}</h1>
          <p className="mt-1 break-words text-sm text-slate-600">{data.accountName ?? "Meta"}</p>
        </div>
      </header>
      <div className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-8">
        <section aria-label={t.period} className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <nav aria-label={t.period} className="flex flex-wrap gap-2">
              {PRESETS.map((preset) => (
                <a
                  key={preset}
                  href={`?period=${preset}`}
                  aria-current={range.preset === preset ? "true" : undefined}
                  className={`${control} ${range.preset === preset ? "border-sky-700 bg-sky-50 text-sky-950" : ""}`}
                >
                  {t.days.replace("{n}", preset)}
                </a>
              ))}
              {referenceRange && (
                <a
                  href={`?start=${referenceRange.start}&end=${referenceRange.end}`}
                  className={control}
                >
                  {t.referencePeriod}
                </a>
              )}
            </nav>
            <p className="text-sm font-medium tabular-nums">
              <time dateTime={range.start}>{localizedDate(range.start, locale)}</time>
              {" – "}
              <time dateTime={range.end}>{localizedDate(range.end, locale)}</time>
            </p>
          </div>
          {hasPartialRanking && (
            <p data-gallery-coverage className="text-sm font-medium tabular-nums text-amber-950">
              {t.verifiedDays
                .replace("{covered}", String(ranking.coveredDays))
                .replace("{requested}", String(ranking.requestedDays))}
            </p>
          )}
          {rangeNotice && (
            <p data-gallery-coverage={hasPartialRanking ? undefined : true} className="text-sm text-amber-950">
              {rangeNotice}
            </p>
          )}
          <details open={range.preset === "custom" || undefined}>
            <summary className="w-fit cursor-pointer rounded text-sm font-medium text-sky-800 focus-visible:outline-2 focus-visible:outline-offset-2">
              {t.custom}
            </summary>
            <form
              method="get"
              className="mt-3 flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                if (!customDatesValid) event.preventDefault();
              }}
            >
              <DatePicker
                className="w-full sm:w-auto"
                label={t.start}
                value={customStart}
                onChange={setCustomStart}
                locale={locale}
                referenceDate={lastClosedDate}
                minDate={minStart}
                maxDate={lastClosedDate}
                allowClear={false}
              />
              <DatePicker
                className="w-full sm:w-auto"
                label={t.end}
                value={customEnd}
                onChange={setCustomEnd}
                locale={locale}
                referenceDate={lastClosedDate}
                minDate={minStart}
                maxDate={lastClosedDate}
                allowClear={false}
              />
              <input type="hidden" name="start" value={customStart ?? ""} />
              <input type="hidden" name="end" value={customEnd ?? ""} />
              <button className={control} type="submit" disabled={!customDatesValid}>{t.apply}</button>
              {!customDatesValid && <span className="w-full text-sm text-amber-950" role="status">{t.invalidDates}</span>}
            </form>
          </details>
        </section>

        {selectedCards.length > 0 && (
          <section
            ref={comparison}
            tabIndex={-1}
            aria-label={t.comparison}
            className="space-y-3 rounded-xl border border-sky-200 bg-sky-50 p-3 sm:p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">{t.comparison} · {selectedCards.length} / 2</h2>
              <button
                type="button"
                onClick={() => {
                  setSelection([]);
                  compareTrigger.current?.focus();
                }}
                className={control}
                aria-label={t.close}
              >
                <X aria-hidden="true" size={16} />
              </button>
            </div>
            {selectedCards.length === 2 && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {selectedCards.map((creative) => (
                  <CreativeCard key={creative.id} creative={creative} locale={locale} currency={data.currency} ranking={ranking !== undefined} />
                ))}
              </div>
            )}
          </section>
        )}
        {ranking ? (
          <section aria-label={t.gallery} className="space-y-6">
            {!hasUnavailableRange && data.creatives.length > 0 && (
              <div className="space-y-1 text-sm">
                <p className="text-slate-600">{t.rankingBasis}</p>
                {hasPartialRanking && <p className="text-amber-950">{t.verifiedRankScope}</p>}
              </div>
            )}
            {hasCpaRanking ? (
              <div className="grid items-start gap-6 md:grid-cols-2">
                {renderRankingGroup("low_cpa", "sm:grid-cols-2 md:grid-cols-1 xl:grid-cols-2")}
                {renderRankingGroup("high_cpa", "sm:grid-cols-2 md:grid-cols-1 xl:grid-cols-2")}
              </div>
            ) : !hasUnavailableRange && (
              <p className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-600">
                {ranking.comparedCreatives < 2 ? t.rankingUnavailable : t.noRankingGroups}
              </p>
            )}
            {renderRankingGroup("spent_no_purchase", "sm:grid-cols-2 lg:grid-cols-3")}
            {renderRankingGroup("sample", "sm:grid-cols-2 lg:grid-cols-3")}
          </section>
        ) : (
          <section aria-label={t.gallery}>
            {data.creatives.length === 0 ? (
              <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">{t.empty}</p>
            ) : (
              <div className="grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">{data.creatives.map(renderCard)}</div>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
