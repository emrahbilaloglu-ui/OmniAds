import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MetaMorningCard } from "@/components/overview/v2/meta-morning-card";
import type { MetaDailyBrief } from "@/lib/meta/daily-brief";

function brief(overrides: Partial<MetaDailyBrief> = {}): MetaDailyBrief {
  return {
    contract: "meta.daily-brief.v1",
    businessId: "biz",
    providerAccountId: "act_1",
    asOf: "2026-09-05",
    modes: { state: "read", pause: "semi_auto", budget: "auto", bid: "manual", creative: "manual" },
    alerts: { state: "read", high: 2, total: 5, top: [] },
    decisions: { state: "read", actionable: 7, top: [], snapshotDate: "2026-09-05" },
    queue: { state: "read", pending: 3 },
    appliedYesterday: { state: "read", applied: 4, failed: 1 },
    freshness: { state: "read", lastSnapshotDate: "2026-09-05", staleDays: 0 },
    ...overrides,
  };
}

describe("the morning card answers the questions the operator opens with", () => {
  it("shows what ran, what waits, what is wrong and what to do", () => {
    const html = renderToStaticMarkup(<MetaMorningCard brief={brief()} />);
    expect(html).toContain("Overnight changes");
    expect(html).toContain("Waiting for you");
    expect(html).toContain(">4 applied · 1 failed</dd>");
    expect(html).not.toContain("41 failed");
    expect(html).toContain("2 need attention");
    expect(html).toContain("Budget Automatic · Pause Semi-automatic");
    expect(html).toContain("Snapshot recommendations");
    expect(html).toContain("Separate from Decisions Action Now");
  });

  it("names the snapshot the numbers came from", () => {
    const html = renderToStaticMarkup(<MetaMorningCard brief={brief()} />);
    expect(html).toContain("Based on decisions from 2026-09-05");
  });

  it("says how old a stale picture is instead of implying it is today's", () => {
    const html = renderToStaticMarkup(<MetaMorningCard brief={brief({
      freshness: { state: "read", lastSnapshotDate: "2026-09-02", staleDays: 3 },
      decisions: { state: "read", actionable: 7, top: [], snapshotDate: "2026-09-02" },
    })} />);
    expect(html).toContain("3 days old");
  });
});

describe("a read that failed never reads as a quiet morning", () => {
  it("says 'Unavailable' rather than zero", () => {
    /*
      The distinction the whole card is built around: an empty queue and an
      unreadable queue are both "0" on a dashboard and mean opposite things.
      One is nothing to do; the other is a broken read reported as nothing to
      do, which is how an operator misses a day.
    */
    const html = renderToStaticMarkup(<MetaMorningCard brief={brief({
      queue: { state: "unavailable", pending: 0 },
      alerts: { state: "unavailable", high: 0, total: 0, top: [] },
    })} />);
    expect(html.match(/>Unavailable<\/dd>/g)).toHaveLength(2);
    expect(html).not.toContain(">0</dd>");
    // And the sections that DID read still show their real numbers.
    expect(html).toContain("Overnight changes");
    expect(html).toContain(">4 applied · 1 failed</dd>");
  });

  it("says the modes could not be read rather than showing manual", () => {
    const html = renderToStaticMarkup(<MetaMorningCard brief={brief({
      modes: { state: "unavailable", pause: null, budget: null, bid: null, creative: null },
    })} />);
    expect(html).toContain("Management modes unavailable");
    expect(html).not.toContain("Budget Manual");
  });

  it("shows the reason when the whole brief failed", () => {
    const html = renderToStaticMarkup(
      <MetaMorningCard brief={null} error="meta_brief_unavailable" />,
    );
    expect(html).toContain("meta_brief_unavailable");
  });
});


describe("brief view separates unavailable and historical evidence from triage", () => {
  it("keeps a stale snapshot in context and provides only a navigation affordance", () => {
    const html = renderToStaticMarkup(<MetaMorningCard brief={brief({ freshness: { state: "read", lastSnapshotDate: "2026-09-02", staleDays: 3 }, decisions: { state: "read", actionable: 7, top: [], snapshotDate: "2026-09-02" } })} triageHref="/c/biz/meta/decisions?order=tier0" />);
    expect(html.indexOf("Waiting for you")).toBeLessThan(html.indexOf("Overnight changes"));
    expect(html.indexOf("Overnight changes")).toBeLessThan(html.indexOf("Snapshot recommendations"));
    expect(html).toContain('aria-label="Snapshot context"');
    expect(html).toContain('href="/c/biz/meta/decisions?order=tier0"');
    expect(html).not.toContain("<button");
  });
  it("keeps a read-count with unverified snapshot date explicitly qualified", () => {
    const unavailable = renderToStaticMarkup(<MetaMorningCard brief={brief({
      freshness: { state: "unavailable", lastSnapshotDate: null, staleDays: null },
    })} />);
    const mismatch = renderToStaticMarkup(<MetaMorningCard brief={brief({
      freshness: { state: "read", lastSnapshotDate: "2026-09-02", staleDays: 3 },
    })} />);
    for (const html of [unavailable, mismatch]) {
      expect(html).toContain(">7 · date unverified</span>");
      expect(html).toContain("Snapshot date unavailable");
      expect(html).not.toContain("Based on decisions from");
      expect(html).toContain("Separate from Decisions Action Now");
    }
  });

  it("distinguishes a read zero from unavailable overnight, queue, alert and recommendation counts", () => {
    const zero = renderToStaticMarkup(<MetaMorningCard brief={brief({
      appliedYesterday: { state: "read", applied: 0, failed: 0 },
      queue: { state: "read", pending: 0 },
      alerts: { state: "read", high: 0, total: 0, top: [] },
      decisions: { state: "read", actionable: 0, top: [], snapshotDate: "2026-09-05" },
    })} />);
    expect(zero).toContain(">0 applied · 0 failed</dd>");
    expect(zero.match(/>0<\/dd>/g)).toHaveLength(2);
    expect(zero).toContain(">0</span>");
    const missing = renderToStaticMarkup(<MetaMorningCard brief={brief({
      appliedYesterday: { state: "unavailable", applied: 0, failed: 0 },
      queue: { state: "unavailable", pending: 0 },
      alerts: { state: "unavailable", high: 0, total: 0, top: [] },
      decisions: { state: "unavailable", actionable: 0, top: [], snapshotDate: null },
    })} />);
    expect(missing.match(/>Unavailable<\/dd>/g)).toHaveLength(3);
    expect(missing).toContain(">Unavailable</span>");
    expect(missing).not.toContain(">0");
    expect(missing).toContain("Snapshot date 2026-09-05");
  });

  it("exposes no navigation control unless the page supplies a scoped destination", () => {
    const absent = renderToStaticMarkup(<MetaMorningCard brief={brief()} />);
    expect(absent).not.toContain("Open Meta decisions");
    const available = renderToStaticMarkup(<MetaMorningCard brief={undefined} triageHref="/c/biz/meta/decisions?order=tier0" />);
    expect(available).toContain('href="/c/biz/meta/decisions?order=tier0"');
    expect(available).toContain("Open Meta decisions");
    expect(available).not.toContain("<button");
  });

  it("does not render placeholder counts when the entire brief is unavailable", () => {
    const html = renderToStaticMarkup(<MetaMorningCard brief={undefined} error="Read failed" />);
    expect(html).toContain("Queue and alert counts are unknown");
    expect(html).not.toContain('data-field="queue-pending"');
    expect(html).not.toContain('data-field="actionable-decisions"');
  });
  it("labels retained values after refresh failure without inventing zeros", () => {
    const html = renderToStaticMarkup(<MetaMorningCard brief={brief()} error="Read failed" />);
    expect(html).toContain("Showing the last returned brief");
    expect(html).toContain("As of 2026-09-05");
  });
});
