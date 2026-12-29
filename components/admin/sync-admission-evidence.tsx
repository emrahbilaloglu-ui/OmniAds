import type { ReactNode } from "react";

interface WorkerAdmissionEvidence {
  providerScope: string;
  workerFreshnessState?: string;
  lastHeartbeatAt: string | null;
  metaJson?: Record<string, unknown> | null;
}

const providers = [
  { scope: "google_ads", label: "Google Ads" },
  { scope: "meta", label: "Meta" },
  { scope: "shopify", label: "Shopify" },
] as const;

const capacityReasons = new Set([
  "database_budget_exceeded", "table_budget_exceeded", "measurement_missing",
  "measurement_invalid", "fence_read_failed", "physical_telemetry_unavailable",
  "physical_snapshot_missing", "physical_snapshot_malformed", "physical_snapshot_future_dated",
  "physical_snapshot_stale", "physical_data_path_missing", "physical_database_identity_mismatch",
  "physical_free_space_low", "physical_projected_free_space_low",
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function finiteBytes(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function refusalEvidence(worker: WorkerAdmissionEvidence) {
  const meta = record(worker.metaJson);
  const refusal = record(meta.safetyRefusal);
  if (meta.consumeReason === "capacity_refused" || refusal.kind === "capacity_refused") {
    const decision = record(record(refusal.detail).decision);
    const reason = typeof decision.reason === "string" && capacityReasons.has(decision.reason)
      ? decision.reason
      : "capacity_refused";
    const offender = record(decision.offender);
    const accounting = record(decision.databaseAccounting);
    // Budget comparison is against accounted, not necessarily allocated, bytes.
    const accounted = offender.table === "database" ? finiteBytes(offender.bytes) : finiteBytes(accounting.accountedDatabaseBytes);
    const budget = offender.table === "database" ? finiteBytes(offender.budget) : finiteBytes(decision.databaseBudgetBytes);
    return { reason, accounted, budget };
  }
  if (meta.consumeReason === "lane_disabled" || refusal.kind === "lane_disabled") {
    return { reason: "lane_disabled", accounted: null, budget: null };
  }
  if (meta.consumeReason === "authority_unknown" || refusal.kind === "authority_unknown") {
    return { reason: "authority_unknown", accounted: null, budget: null };
  }
  return null;
}

function scopeMatches(worker: WorkerAdmissionEvidence, scope: string) {
  if (worker.providerScope === scope) return true;
  // The all row normally proves process liveness only. Only the explicit global
  // refusal heartbeat emitted at boot applies to its registered adapters.
  const meta = record(worker.metaJson);
  return worker.providerScope === "all" && meta.capacityRefusedIdle === true &&
    Array.isArray(meta.adapters) && meta.adapters.includes(scope) &&
    refusalEvidence(worker)?.reason === "database_budget_exceeded";
}

function newestFirst(a: WorkerAdmissionEvidence, b: WorkerAdmissionEvidence) {
  const time = (value: string | null) => value ? Date.parse(value) || 0 : 0;
  return time(b.lastHeartbeatAt) - time(a.lastHeartbeatAt);
}

function observedAt(worker: WorkerAdmissionEvidence) {
  return worker.lastHeartbeatAt && Number.isFinite(Date.parse(worker.lastHeartbeatAt))
    ? new Date(worker.lastHeartbeatAt).toISOString()
    : "unknown time";
}

function bytes(value: number) {
  return `${value.toLocaleString("en-US")} bytes (${(value / 1024 ** 3).toFixed(2)} GiB)`;
}

/** Operator visibility only. Never computes or changes sync admission. */
export function SyncAdmissionEvidence({ workers = [] }: { workers?: WorkerAdmissionEvidence[] }) {
  return (
    <section aria-label="Sync admission evidence" className="rounded-xl border border-gray-200 bg-white p-5">
      <h2 className="text-sm font-semibold text-gray-900">Sync admission evidence</h2>
      <p className="mt-1 text-sm text-gray-500">Worker liveness is separate from permission to sync. Evidence is from the latest loaded health snapshot. A fresh or idle heartbeat alone does not establish admission or data freshness.</p>
      <div className="mt-4 grid gap-3 md:grid-cols-3">
        {providers.map(({ scope, label }) => {
          const matching = workers.filter((worker) => scopeMatches(worker, scope)).sort(newestFirst);
          const online = matching.filter((worker) => worker.workerFreshnessState === "online" && Boolean(worker.lastHeartbeatAt) && Number.isFinite(Date.parse(worker.lastHeartbeatAt ?? "")));
          const refusal = online.find((worker) => refusalEvidence(worker) !== null);
          const admitted = online.find((worker) => record(worker.metaJson).businessAdmitted === true);
          const oldRefusal = matching.find((worker) => refusalEvidence(worker) !== null);
          let status: string;
          let detail: ReactNode;
          let tone = "border-gray-200 bg-gray-50 text-gray-700";
          if (refusal) {
            const evidence = refusalEvidence(refusal)!;
            status = "Admission refusal observed";
            tone = "border-red-200 bg-red-50 text-red-800";
            detail = <>
              <p>Reason: {evidence.reason}</p>
              {evidence.accounted !== null && evidence.budget !== null ? <p>Accounted database size: {bytes(evidence.accounted)} / budget: {bytes(evidence.budget)}</p> : null}
              <p>Online heartbeat; refusal observed at {observedAt(refusal)}</p>
            </>;
          } else if (admitted) {
            status = "Admission observed";
            detail = <p>Explicit admission evidence at {observedAt(admitted)}. Not a data freshness verdict.</p>;
          } else if (online.length) {
            status = "Admission unknown";
            detail = <p>Worker heartbeat online at {observedAt(online[0])}; no explicit admission evidence.</p>;
          } else if (matching.length) {
            status = "No fresh admission evidence";
            tone = "border-amber-200 bg-amber-50 text-amber-800";
            detail = <>
              <p>Last heartbeat: {observedAt(matching[0])} ({matching[0].workerFreshnessState ?? "unknown"}).</p>
              {oldRefusal ? <p>Previous refusal (not current proof): {refusalEvidence(oldRefusal)?.reason} at {observedAt(oldRefusal)}</p> : null}
            </>;
          } else {
            status = "Admission unknown";
            detail = <p>No provider heartbeat evidence available.</p>;
          }
          return <article key={scope} aria-label={label} className={`rounded-lg border p-3 ${tone}`}>
            <h3 className="text-sm font-semibold">{label}</h3>
            <p className="mt-1 text-sm font-medium">{status}</p>
            <div className="mt-1 space-y-1 text-xs">{detail}</div>
          </article>;
        })}
      </div>
    </section>
  );
}
