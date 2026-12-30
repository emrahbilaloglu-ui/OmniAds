"use client";

import type { MetaDailyBrief } from "@/lib/meta/daily-brief";

/** A morning operational read, not a source of decision or execution authority. */
function stateOf(section: { state: "read" | "unavailable" }) {
  return section.state === "read";
}

function count(section: { state: "read" | "unavailable" }, value: number) {
  return stateOf(section) ? String(value) : null;
}

const MODE_WORDS: Record<string, string> = {
  manual: "Manual",
  semi_auto: "Semi-automatic",
  auto: "Automatic",
};

export function MetaMorningCard({ brief, loading, error, triageHref }: {
  brief: MetaDailyBrief | null | undefined;
  loading?: boolean;
  error?: string | null;
  triageHref?: string;
}) {
  const freshnessDate = brief && stateOf(brief.freshness) ? brief.freshness.lastSnapshotDate : null;
  const recommendationCount = brief ? count(brief.decisions, brief.decisions.actionable) : null;
  // An independently readable count is not evidence of its freshness.
  // The two date fields normally refer to the same served snapshot; a missing
  // or contradictory date must not certify the recommendation count.
  const snapshotDate = freshnessDate && (recommendationCount === null || brief?.decisions.snapshotDate === freshnessDate) ? freshnessDate : null;
  const staleDays = snapshotDate && brief ? brief.freshness.staleDays : null;
  const snapshotStale = typeof staleDays === "number" && staleDays > 1;
  const refreshFailed = Boolean(brief && error);
  return (
    <article className="adv-card overflow-hidden" aria-busy={Boolean(loading)} aria-label="Meta this morning" data-testid="meta-morning-card">
      <div className="adv-card-head flex-wrap">
        <div>
          <h2 className="adv-card-title">Meta this morning</h2>
          <p className="mt-1 text-xs" style={{ color: "var(--adv-ink-3)" }}>Operational brief · separate from your selected reporting range</p>
        </div>
        <span className="text-xs tabular-nums" style={{ color: "var(--adv-ink-3)" }} data-field="brief-as-of">
          {brief ? `${loading ? "Refreshing · " : ""}As of ${brief.asOf}` : loading ? "Loading" : "Unavailable"}
        </span>
      </div>
      {error ? (
        <p role="status" className="mx-4 mt-3 rounded-lg border px-3 py-2 text-[13px] break-words" style={{ color: "var(--adc-caution-fg)", borderColor: "var(--adc-caution-bd)", background: "var(--adc-caution-bg)" }} data-field="brief-error">
          {refreshFailed ? "Refresh failed. Showing the last returned brief. " : ""}{error}
        </p>
      ) : null}
      {!brief ? (
        <p role="status" className="px-4 py-5 text-[13px]" style={{ color: "var(--adv-ink-3)" }}>
          {loading ? "Reading the morning brief…" : "No morning brief available. Queue and alert counts are unknown."}
        </p>
      ) : (
        <div className="px-4 pb-4 pt-3">
          <h3 className="mb-2 text-xs font-semibold" style={{ color: "var(--adv-ink-2)" }}>Review queue & alerts</h3>
          <dl className="grid grid-cols-2 gap-2">
            <Cell label="Waiting for you" value={count(brief.queue, brief.queue.pending)} field="queue-pending" />
            <Cell label="Alerts" value={count(brief.alerts, brief.alerts.total)} field="alerts" note={stateOf(brief.alerts) && brief.alerts.high > 0 ? `${brief.alerts.high} need attention` : null} />
          </dl>
          <div className="mt-3 border-t pt-3" style={{ borderColor: "var(--adv-hairline)" }}>
            <dl className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1" data-field="applied-overnight">
              <dt className="text-xs" style={{ color: "var(--adv-ink-2)" }}>Overnight changes</dt>
              <dd className="text-sm font-semibold tabular-nums" style={stateOf(brief.appliedYesterday) && brief.appliedYesterday.failed > 0 ? { color: "var(--adc-caution-fg)" } : undefined}>
                {stateOf(brief.appliedYesterday) ? `${brief.appliedYesterday.applied} applied · ${brief.appliedYesterday.failed} failed` : "Unavailable"}
              </dd>
            </dl>
            <p data-field="brief-modes" className="mt-2 text-xs" style={{ color: "var(--adv-ink-3)" }}>
              {stateOf(brief.modes) ? `Budget ${MODE_WORDS[brief.modes.budget ?? ""] ?? "—"} · Pause ${MODE_WORDS[brief.modes.pause ?? ""] ?? "—"}` : "Management modes unavailable"}
            </p>
          </div>
          <section className="mt-3 rounded-lg border p-3" style={{ background: snapshotStale || !snapshotDate ? "var(--adc-caution-bg)" : "var(--adv-fill)", borderColor: snapshotStale || !snapshotDate ? "var(--adc-caution-bd)" : "var(--adv-border)" }} aria-label="Snapshot context">
            <div className="flex flex-wrap items-baseline justify-between gap-1" data-field="actionable-decisions">
              <h3 className="text-xs font-semibold" style={{ color: "var(--adv-ink-2)" }}>Snapshot recommendations</h3>
              <span className="text-sm font-semibold tabular-nums">{recommendationCount === null ? "Unavailable" : snapshotDate ? recommendationCount : `${recommendationCount} · date unverified`}</span>
            </div>
            <p data-field="brief-freshness" className="mt-1 text-xs" style={{ color: snapshotStale || !snapshotDate ? "var(--adc-caution-fg)" : "var(--adv-ink-3)" }}>
              {snapshotDate ? `${recommendationCount !== null ? "Based on decisions from" : "Snapshot date"} ${snapshotDate}${snapshotStale ? ` — ${staleDays} days old` : ""}` : "Snapshot date unavailable"}
            </p>
            <p className="mt-1 text-xs" style={{ color: "var(--adv-ink-3)" }}>Separate from Decisions Action Now</p>
          </section>
        </div>
      )}
      {triageHref ? <div className="border-t px-4 py-3" style={{ borderColor: "var(--adv-hairline)" }}><a href={triageHref} className="adv-btn min-h-11 w-full justify-center focus-visible:outline-2 focus-visible:outline-offset-2">Open Meta decisions</a></div> : null}
    </article>
  );
}

function Cell({ label, value, note, field }: {label: string; value: string | null; note?: string | null; field: string}) {
  return (
    <div className="min-w-0 rounded-lg border px-3 py-2.5" style={{ borderColor: "var(--adv-border)", background: "var(--adv-surface)" }} data-field={field}>
      <dt className="text-xs" style={{ color: "var(--adv-ink-3)" }}>{label}</dt>
      <dd className={value === null ? "mt-1 break-words text-sm font-semibold" : "mt-1 text-[22px] font-semibold leading-none tabular-nums"} style={value === null ? { color: "var(--adc-caution-fg)" } : undefined}>{value ?? "Unavailable"}</dd>
      {note ? <p className="mt-1 text-xs" style={{ color: "var(--adc-caution-fg)" }}>{note}</p> : null}
    </div>
  );
}
