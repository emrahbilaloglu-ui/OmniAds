"use client";

import { useEffect, useState } from "react";
import { usePreferencesStore } from "@/store/preferences-store";

type RemovedBusiness = { id: string; name: string; restoreUntil: string };

export function RecentlyRemovedBusinesses({
  refreshKey = 0,
  onRestored,
}: {
  refreshKey?: number;
  onRestored: (businessId: string) => void;
}) {
  const tr = usePreferencesStore((state) => state.language) === "tr";
  const [businesses, setBusinesses] = useState<RemovedBusiness[]>([]);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/businesses/recently-removed", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("restore_list_unavailable");
        const data = await response.json() as { businesses?: RemovedBusiness[] };
        if (!Array.isArray(data.businesses)) throw new Error("restore_list_unavailable");
        if (!controller.signal.aborted) {
          setBusinesses(data.businesses.filter((business) => Number.isFinite(Date.parse(business.restoreUntil))));
          setError(null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError(tr ? "Kaldırılan işletmeler yüklenemedi." : "Could not load recently removed businesses.");
        }
      });
    return () => controller.abort();
  }, [refreshKey, revision, tr]);

  async function restore(businessId: string) {
    setError(null);
    setRestoring(businessId);
    try {
      const response = await fetch(`/api/businesses/${encodeURIComponent(businessId)}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "restore" }),
      });
      const data = await response.json().catch(() => null) as { status?: string; error?: string; message?: string } | null;
      if (!response.ok || data?.status !== "restored") {
        if (data?.error === "not_found" || data?.error === "not_restorable") {
          setBusinesses((rows) => rows.filter((row) => row.id !== businessId));
        }
        throw new Error(data?.message || (tr ? "İşletme geri alınamadı." : "Could not restore the business."));
      }
      setBusinesses((rows) => rows.filter((row) => row.id !== businessId));
      setRevision((count) => count + 1);
      onRestored(businessId);
    } catch (failure) {
      setError(failure instanceof Error && !(failure instanceof TypeError) ? failure.message
        : tr ? "İşletme geri alınamadı." : "Could not restore the business.");
    } finally {
      setRestoring(null);
    }
  }

  if (businesses.length === 0 && !error) return null;
  const formatDeadline = new Intl.DateTimeFormat(tr ? "tr-TR" : "en", {
    dateStyle: "medium", timeStyle: "short",
  });

  return (
    <section className="ad-auth-alert mb-3" aria-label={tr ? "Kaldırılan işletmeler" : "Recently removed businesses"}>
      <h2 className="font-semibold">{tr ? "Kaldırılan işletmeler" : "Recently removed businesses"}</h2>
      {error ? <p role="alert" className="mt-2">{error}</p> : null}
      {businesses.map((business) => (
        <div key={business.id} className="mt-2 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate">{business.name}</p>
            <p className="ad-auth-mono">
              {tr ? "Geri alma son tarihi" : "Restore by"}{" "}
              <time dateTime={business.restoreUntil}>{formatDeadline.format(new Date(business.restoreUntil))}</time>
            </p>
          </div>
          <button
            type="button"
            className="ad-auth-secondary shrink-0 px-3"
            aria-label={tr ? `${business.name} işletmesini geri al` : `Restore ${business.name}`}
            disabled={restoring !== null}
            onClick={() => void restore(business.id)}
          >
            {restoring === business.id
              ? tr ? "Geri alınıyor…" : "Restoring…"
              : tr ? "Geri al" : "Restore"}
          </button>
        </div>
      ))}
    </section>
  );
}
