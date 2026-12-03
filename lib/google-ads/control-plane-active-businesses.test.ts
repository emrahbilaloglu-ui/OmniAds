import { expect, it, vi } from "vitest";

const sql = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/db")>(),
  getDb: () => sql,
}));

import { readConnectedGoogleAdsControlPlaneBusinesses } from "./control-plane-runtime";

it("keeps hidden connected businesses out of Google scheduling and canaries", async () => {
  sql.mockResolvedValue([{
    business_id: "active-business",
    business_name: "Active",
    assigned_account_count: 1,
    incomplete_scope_count: 0,
    latest_successful_sync_at: "2026-12-02T22:00:00.000Z",
  }]);

  await expect(readConnectedGoogleAdsControlPlaneBusinesses()).resolves.toMatchObject([
    { businessId: "active-business", assignedAccountCount: 1, backfillIncomplete: false },
  ]);
  const statement = sql.mock.calls[0][0].join(" ");
  expect(statement).toContain("AND bpa.is_selected");
  expect(statement).toContain("j.business_ref_id = business.id AND j.hidden_at IS NOT NULL");
  expect(statement.indexOf("hidden_at")).toBeLessThan(statement.indexOf("GROUP BY", statement.indexOf("hidden_at")));
});
