// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SyncAdmissionEvidence } from "./sync-admission-evidence";

afterEach(cleanup);
const at = "2026-12-29T07:00:00.000Z";
const blocked = {
  capacityRefusedIdle: true, businessAdmitted: false,
  consumeReason: "capacity_refused", consumeStage: "admission_refused", consumeOutcome: "admission_refused",
  safetyRefusal: { kind: "capacity_refused", message: "secret-database-connection", detail: { decision: {
    allowed: false, reason: "database_budget_exceeded", databaseBytes: 150, databaseBudgetBytes: 100,
    offender: { table: "database", bytes: 121, budget: 100 }, databaseAccounting: { accountedDatabaseBytes: 121 },
  } } },
};
const worker = (providerScope: string, metaJson: Record<string, unknown> = {}, workerFreshnessState = "online") => ({ providerScope, metaJson, workerFreshnessState, lastHeartbeatAt: at });
const card = (label: string) => within(screen.getByRole("article", { name: label }));

describe("operator sync admission evidence", () => {
  it("shows capacity refusals on all provider cards despite fresh worker heartbeat and list truncation", () => {
    render(<SyncAdmissionEvidence workers={[
      worker("unrelated"), worker("unrelated2"), worker("other"), worker("all"),
      worker("google_ads", blocked), worker("meta", blocked), worker("shopify", blocked),
    ]} />);
    for (const label of ["Google Ads", "Meta", "Shopify"]) {
      expect(card(label).getByText("Admission refusal observed")).toBeTruthy();
      expect(card(label).getByText("Reason: database_budget_exceeded")).toBeTruthy();
      expect(card(label).getByText(/Accounted database size: 121 bytes.*budget: 100 bytes/)).toBeTruthy();
    }
    expect(screen.queryByText(/secret-database-connection/)).toBeNull();
    expect(screen.queryByText(/150 bytes/)).toBeNull();
  });

  it("never treats ordinary online or process heartbeat as admission and distinguishes stale/missing scope", () => {
    render(<SyncAdmissionEvidence workers={[worker("all", { businessAdmitted: true }), worker("google_ads"), worker("meta", blocked, "stale")]} />);
    expect(card("Google Ads").getByText("Admission unknown")).toBeTruthy();
    expect(card("Meta").getByText("No fresh admission evidence")).toBeTruthy();
    expect(card("Meta").getByText(/Previous refusal \(not current proof\): database_budget_exceeded/)).toBeTruthy();
    expect(card("Shopify").getByText("No provider heartbeat evidence available.")).toBeTruthy();
    expect(screen.queryByText("Admission observed")).toBeNull();
    expect(screen.queryByText("Admission refusal observed")).toBeNull();
  });

  it("keeps mixed scope evidence distinct and shows explicit global boot refusal only for registered providers", () => {
    render(<SyncAdmissionEvidence workers={[worker("all", { ...blocked, adapters: ["meta"] }), worker("google_ads", { businessAdmitted: true }), worker("shopify")]} />);
    expect(card("Google Ads").getByText("Admission observed")).toBeTruthy();
    expect(card("Meta").getByText("Admission refusal observed")).toBeTruthy();
    expect(card("Shopify").getByText("Admission unknown")).toBeTruthy();
  });

  it("keeps a refusal explicit when detailed measurements are unavailable and never displays arbitrary messages", () => {
    render(<SyncAdmissionEvidence workers={[worker("shopify", { consumeReason: "capacity_refused", safetyRefusal: { message: "merchant secret" } })]} />);
    expect(card("Shopify").getByText("Reason: capacity_refused")).toBeTruthy();
    expect(card("Shopify").queryByText(/Accounted database size/)).toBeNull();
    expect(screen.queryByText(/merchant secret/)).toBeNull();
  });

  it("does not promote malformed freshness or mixed idle peers into an admitted provider", () => {
    render(<SyncAdmissionEvidence workers={[
      { ...worker("meta", { businessAdmitted: true }), lastHeartbeatAt: null },
      worker("google_ads"), worker("google_ads", blocked),
      worker("shopify", { businessAdmitted: true }, "staged"),
    ]} />);
    expect(card("Google Ads").getByText("Admission refusal observed")).toBeTruthy();
    expect(card("Meta").getByText("No fresh admission evidence")).toBeTruthy();
    expect(card("Shopify").getByText("No fresh admission evidence")).toBeTruthy();
    expect(screen.queryByText("Admission observed")).toBeNull();
  });

});
