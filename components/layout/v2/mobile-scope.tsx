"use client";

/**
 * The console's scope, stated on a phone.
 *
 * At desktop the topbar states scope with three controls — business, provider
 * account, date range — and an operator can read all three at once. Below
 * 1023px the topbar wraps and those three controls are still there, so the
 * SELECTORS are reachable; what is not reachable is the rest of what scope
 * means. Currency proof, timezone proof, evidence freshness and the snapshot
 * instant have no representation anywhere on a narrow screen, and those are
 * precisely the facts that decide whether a number on the page can be trusted.
 *
 * The accepted design draws exactly this: a compact scope line that opens a
 * sheet listing all eight facts. Both already existed in
 * `components/zero-base/shell/` — behind a shell no route mounts — so the
 * product had the implementation and not the affordance. This mounts them in
 * `DashboardFrame`, which is the shell every route renders.
 *
 * The pickers are deliberately sparse. `ScopePickers` treats an omitted handler
 * as "this actor genuinely cannot do this", and the row then shows no picker at
 * all rather than a disabled one — so a handler is passed only where the
 * console really can act, and the rest of the rows are readings.
 *
 * The three that CAN act — business, provider account, evidence window — are
 * the topbar's, and they stay the topbar's. Each publishes a handle through
 * `ScopeControlsProvider` and this sheet invokes it: the sheet closes, the real
 * control takes focus and opens, and the same handler writes the same cookie,
 * the same URL and the same store it always did. A picker built here would be a
 * second writer of all three and a second opinion about every refusal, which is
 * the defect this arrangement exists to avoid.
 */
import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { ZeroBasePortalHost } from "@/components/zero-base/portal/portal-host";

import {
  ScopeSheet,
  type ScopeFacts,
  type ScopePickerRefusals,
  type ScopePickers,
} from "@/components/zero-base/primitives/scope-sheet";
import { scopeFactRows } from "@/components/zero-base/primitives/scope-sheet";
import { useIsNarrow } from "@/components/layout/v2/use-narrow";
import {
  useScopeControl,
  type ScopeControlHandle,
} from "@/components/layout/v2/scope-controls";

export function MobileScope({ facts }: { facts: ScopeFacts | null }) {
  const narrow = useIsNarrow();
  const [open, setOpen] = useState(false);
  const returnFocusTo = useRef<HTMLElement | null>(null);
  const business = useScopeControl("business");
  const account = useScopeControl("account");
  const evidenceWindow = useScopeControl("window");

  // Nothing to say without an envelope, and nowhere to say it at desktop —
  // where the topbar already carries scope and a second bar would be a second
  // answer to the same question.
  if (!narrow || !facts) return null;

  /*
   * Close, then hand over. The sheet is a modal layer: leaving it open while a
   * dropdown opens underneath would trap focus in the wrong place, and closing
   * it without moving focus would drop the operator back at the document. The
   * handle focuses the real trigger before it opens it, so focus lands on the
   * control the operator asked for.
   */
  const handOverTo = (handle: ScopeControlHandle | null) => () => {
    if (!handle) return;
    // The sheet returns focus HERE rather than to its own opener, so the
    // control the operator asked for is the one they land on.
    returnFocusTo.current = handle.trigger.current;
    setOpen(false);
    handle.open();
  };
  const pickers: ScopePickers = {
    ...(business ? { onSwitchBusiness: handOverTo(business) } : {}),
    ...(account ? { onPickAccount: handOverTo(account) } : {}),
    ...(evidenceWindow ? { onPickWindow: handOverTo(evidenceWindow) } : {}),
  };
  // The refusals travel with the handles, so the sheet says what the topbar
  // says. Nothing is decided here.
  const pickerRefusals: ScopePickerRefusals = {
    business: business?.refusalReason ?? null,
    account: account?.refusalReason ?? null,
    window: evidenceWindow?.refusalReason ?? null,
  };

  const rows = scopeFactRows(facts);
  const summary = rows.map((row) => `${row.label}: ${row.value}`).join(" · ");
  // The topbar already names the business, account and window. The compact
  // opener gives a concise scope identity and the evidence qualifications that
  // most affect interpretation; all eight complete facts remain in the sheet
  // and the accessible name, never clipped into an ambiguous second line.
  const identity = [facts.scopeContext ?? "Scope unknown", facts.providerLabel, facts.providerAccountLabel]
    .filter(Boolean).join(" · ");
  const freshness = facts.freshness === "fresh" ? "Source fresh"
    : facts.freshness === "stale" ? "Source stale" : "Source freshness unknown";
  const currency = facts.currencyProof === "mixed" ? "Currency sources disagree"
    : facts.currencyProof === "configured-only" ? "Currency not verified"
    : facts.currencyProof === "unknown" ? "Currency proof unknown" : null;
  const timezone = facts.timezoneProof === "disagreement" ? "Timezone mismatch"
    : facts.timezoneProof === "missing" ? "Timezone not set"
    : facts.timezoneProof === "unknown" ? "Timezone proof unknown" : null;
  const qualifications = [freshness, currency, timezone].filter(Boolean).join(" · ");
  const warn = facts.freshness !== "fresh" || currency !== null || timezone !== null;

  return (
    <>
      <div
        data-el="mobile-scope"
        style={{
          position: "sticky",
          top: 0,
          zIndex: 10,
          flexShrink: 0,
          background: "var(--adv-fill, #f7f9fc)",
          borderBottom: "1px solid var(--adv-border, #e4e8f0)",
        }}
      >
        <button
          type="button"
          data-context-bar="compact"
          data-ctl="live:MOBILE-02 scope-sheet"
          aria-label={`Scope — Scope details. View all 8 facts. ${summary}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={(event) => {
            returnFocusTo.current = event.currentTarget;
            setOpen(true);
          }}
          className="focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--adv-accent)]"
          style={{
            width: "100%",
            textAlign: "left",
            display: "grid",
            gap: 3,
            minHeight: 44,
            padding: "8px 16px",
            fontSize: 12,
            lineHeight: "16px",
            color: "var(--adv-ink-2, #45526b)",
            background: "transparent",
            border: 0,
            cursor: "pointer",
          }}
        >
          <span style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, color: "var(--adv-ink, #0e1526)" }}>
            <strong>Scope details</strong>
            <span data-el="win-320" style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--adv-accent, #2a5fe2)" }}>
              View all 8 facts <ChevronDown width={14} height={14} aria-hidden="true" />
            </span>
          </span>
          <span style={{ overflowWrap: "anywhere" }}>
            {identity} · <span data-mobile-scope-qualifications="" style={{ color: warn ? "var(--adv-warn, #b45309)" : "var(--adv-ink-2, #45526b)" }}>{qualifications}</span>
          </span>
        </button>
      </div>
      {/* This legacy-frame caller reuses a Ledger sheet. Its own portal host
          must inherit the Ledger tokens; otherwise the scrim and modal surface
          are transparent over the dashboard when the sheet opens. Scope only
          the host, not the legacy layout or its other controls. */}
      <div data-adc-ui="zero-base" style={{ display: "contents" }}>
        <ZeroBasePortalHost>
          <ScopeSheet
            open={open}
            onOpenChange={setOpen}
            facts={facts}
            pickers={pickers}
            pickerRefusals={pickerRefusals}
            returnFocusTo={returnFocusTo}
          />
        </ZeroBasePortalHost>
      </div>
    </>
  );
}
