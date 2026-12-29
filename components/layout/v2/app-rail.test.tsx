// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  pathname: "/overview",
  search: "",
  plan: "scale",
  selectedBusinessId: "biz_1",
  /**
   * What the shell has actually confirmed, which is what the rail is allowed to
   * mint links from. `null` models the window between localStorage rehydration
   * and AuthBootstrap, when the persisted selection has not been confirmed by
   * the server for this session.
   */
  confirmedBusinessId: "biz_1" as string | null,
  push: vi.fn(),
  domainsByBusinessId: {} as Record<
    string,
    Record<string, { connection: { status: string; lastSyncAt?: string } }>
  >,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
  useSearchParams: () => new URLSearchParams(state.search),
  useRouter: () => ({ push: state.push }),
}));

vi.mock("next/image", () => ({
  default: ({
    unoptimized: _unoptimized,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean }) =>
    React.createElement("img", props),
}));

vi.mock("@/store/preferences-store", () => ({
  usePreferencesStore: (selector: (value: { language: "en" }) => unknown) =>
    selector({ language: "en" }),
}));

vi.mock("@/store/app-store", () => ({
  useAppStore: (
    selector: (value: {
      selectedBusinessId: string;
      businesses: Array<{
        id: string;
        name: string;
        currency: string;
        isDemoBusiness?: boolean;
      }>;
    }) => unknown,
  ) =>
    selector({
      selectedBusinessId: state.selectedBusinessId,
      businesses: [
        { id: "biz_1", name: "Grandmix", currency: "USD" },
      ],
    }),
}));

vi.mock("@/lib/pricing/usePlan", () => ({ usePlan: () => state.plan }));
vi.mock("@/hooks/use-business-integrations-bootstrap", () => ({
  useBusinessIntegrationsBootstrap: vi.fn(),
}));
vi.mock("@/store/integrations-store", () => ({
  useIntegrationsStore: (
    selector: (value: {
      domainsByBusinessId: typeof state.domainsByBusinessId;
    }) => unknown,
  ) => selector({ domainsByBusinessId: state.domainsByBusinessId }),
}));
vi.mock("@/components/layout/v2/use-shell-signals", () => ({
  useMetaActionNowCount: () => null,
  useGoogleAdvisorCount: () => null,
  useConfirmedShellBusinessId: () => state.confirmedBusinessId,
}));

import {
  AppRail,
  buildRailScopedHref,
} from "@/components/layout/v2/app-rail";

describe("Dashboard v2 rail navigation", () => {
  beforeEach(() => {
    state.pathname = "/overview";
    state.search = "";
    state.plan = "scale";
    state.selectedBusinessId = "biz_1";
    state.confirmedBusinessId = "biz_1";
    state.domainsByBusinessId = {};
    state.push.mockReset();
  });

  afterEach(() => cleanup());

  it("retains the actual providerAccountId=act_77 query in an /app Meta destination", () => {
    expect(
      buildRailScopedHref({
        href: "/platforms/meta/creatives?tab=assets",
        pathname: "/app/meta/decisions",
        businessId: "biz_1",
        providerAccountId: "act_77",
      }),
    ).toBe(
      "/app/creative/performance?tab=assets&businessId=biz_1&providerAccountId=act_77",
    );
  });

  it("retains the actual providerAccountId=google_99 query in a /c Google destination", () => {
    expect(
      buildRailScopedHref({
        href: "/platforms/google/advisor?view=queue",
        pathname: "/c/biz_1/google/overview",
        businessId: "biz_1",
        providerAccountId: "google_99",
      }),
    ).toBe(
      "/c/biz_1/google/advisor?view=queue&providerAccountId=google_99",
    );
  });

  it("drops providerAccountId in both Meta-to-Google and Google-to-Meta rail transitions", () => {
    expect(
      buildRailScopedHref({
        href: "/platforms/google/advisor?providerAccountId=act_stale&view=queue",
        pathname: "/app/creative/performance",
        businessId: "biz_1",
        providerAccountId: "act_77",
      }),
    ).toBe("/app/google/advisor?view=queue");
    expect(
      buildRailScopedHref({
        href: "/platforms/meta/creatives?providerAccountId=google_stale",
        pathname: "/c/biz_1/google/overview",
        businessId: "biz_1",
        providerAccountId: "google_99",
      }),
    ).toBe("/c/biz_1/creative/performance?businessId=biz_1");
  });

  it("keeps Klaviyo out of the rail until the source has actually synced", () => {
    // Design 3284: `navPlatforms` carries Klaviyo only when `klaviyoOn`, and
    // 2864 says roadmap sources "stay out of the sidebar until the integration
    // is live". Standing on the Klaviyo screen is not evidence that it is live.
    state.pathname = "/platforms/klaviyo";
    const { container } = render(<AppRail userName="Emrah Bilaloglu" />);
    expect(container.querySelector('[data-platform="klaviyo"]')).toBeNull();
    expect(container.textContent).not.toContain("Klaviyo");
  });

  it("adds Klaviyo to the rail once its connection reports a landed sync", () => {
    state.domainsByBusinessId = {
      biz_1: {
        klaviyo: {
          connection: {
            status: "connected",
            lastSyncAt: "2026-08-17T11:56:00.000Z",
          },
        },
      },
    };
    const { container } = render(<AppRail userName="Emrah Bilaloglu" />);
    expect(container.querySelector('[data-platform="klaviyo"]')).not.toBeNull();
    expect(container.textContent).toContain("Klaviyo");
  });

  it("keeps Klaviyo out while its connection has never synced", () => {
    state.domainsByBusinessId = {
      biz_1: { klaviyo: { connection: { status: "connected" } } },
    };
    const { container } = render(<AppRail userName="Emrah Bilaloglu" />);
    expect(container.textContent).not.toContain("Klaviyo");
  });

  it("exposes real scoped anchor destinations and only the active leaf as current", () => {
    state.pathname = "/app/google/overview";
    state.search = "providerAccountId=google_99&window=custom&startDate=2026-07-18&endDate=2026-07-24";
    const onNavigate = vi.fn();
    const { container } = render(<AppRail userName="Emrah Bilaloglu" onNavigate={onNavigate} />);
    const rows = Array.from(container.querySelectorAll<HTMLAnchorElement>(".adv-rail-item, .adv-rail-child"));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.tagName).toBe("A");
      expect(row.getAttribute("href")).toBeTruthy();
      expect(row.tabIndex).toBe(0);
    }
    const current = container.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("data-nav", "google-google-overview");
    expect(container.querySelector('[data-platform="google"]')).not.toHaveAttribute("aria-current");
    const advisor = container.querySelector<HTMLAnchorElement>('[data-nav="google-google-advisor"]')!;
    expect(advisor.getAttribute("href")).toContain("/app/google/advisor?providerAccountId=google_99");
    const advisorQuery = new URL(advisor.href).searchParams;
    expect(advisorQuery.get("window")).toBe("custom");
    expect(advisorQuery.get("startDate")).toBe("2026-07-18");
    expect(advisorQuery.get("endDate")).toBe("2026-07-24");
    const meta = container.querySelector<HTMLAnchorElement>('[data-platform="meta"]')!;
    expect(new URL(meta.href).searchParams.has("providerAccountId")).toBe(false);
    expect(new URL(meta.href).searchParams.get("startDate")).toBe("2026-07-18");
    // Normal clicks (including browser-dispatched Enter clicks) navigate inside
    // the app and close the drawer. Modifiers preserve the native anchor action.
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      // Intercept only after React has handled the bubble to keep jsdom from
      // trying real document navigation. The app itself must not intercept.
      const preventTestNavigation = (event: Event) => {
        expect(event.defaultPrevented).toBe(false);
        event.preventDefault();
      };
      document.addEventListener("click", preventTestNavigation, { once: true });
      fireEvent.click(advisor, modifier);
    }
    expect(state.push).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(advisor, { key: " " })).toBe(true);
    expect(state.push).not.toHaveBeenCalled();
    expect(fireEvent.click(advisor)).toBe(false);
    expect(state.push).toHaveBeenCalledWith(advisor.getAttribute("href"));
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("names upgrade-only links and never exposes a locked destination as current", () => {
    state.plan = "starter";
    state.pathname = "/app/reports";
    const { container, getByRole } = render(<AppRail userName="Emrah Bilaloglu" />);
    const report = getByRole("link", { name: "Reports: Upgrade to Pro to unlock" });
    expect(report).toHaveAttribute("href", "/app/manage/plan");
    expect(report).not.toHaveAttribute("aria-current");
    expect(report).toHaveAttribute("data-plan-entitlement-hint", "Upgrade to Pro to unlock");
    expect(report).toHaveTextContent("Pro");
    expect(container.querySelector('[data-nav="team"]')).toHaveAttribute("href", "/app/manage/plan");
    fireEvent.click(report);
    expect(state.push).toHaveBeenCalledWith("/app/manage/plan");
  });


  /**
   * A rail link is never minted from a business the shell has not confirmed.
   *
   * The rail used to stamp `?businessId=` from the persisted store, so for the
   * whole window before AuthBootstrap converged, every Meta link named the
   * previous session's workspace while the switcher above already named the
   * current one. Following such a link lands on `/platforms/meta`'s scope
   * refusal — "This link names a different workspace" — which is our own
   * desynchronisation shown to the operator as their mistake. With nothing
   * confirmed the parameter is simply absent, and the destination stays on the
   * session's own business.
   */
  it("mints no businessId while the shell has not confirmed one", () => {
    state.confirmedBusinessId = null;
    state.pathname = "/overview";
    const { container } = render(<AppRail userName="Emrah Bilaloglu" />);

    fireEvent.click(container.querySelector('[data-platform="meta"]')!);

    expect(state.push.mock.calls).toEqual([["/platforms/meta"]]);
    expect(state.push.mock.calls[0]![0]).not.toContain("businessId");
  });

  it("mints the confirmed business, not the raw persisted selection", () => {
    // The store still holds the previous workspace; the shell has confirmed the
    // session's. Only the confirmed one may reach an href.
    state.selectedBusinessId = "biz_persisted";
    state.confirmedBusinessId = "biz_confirmed";
    state.pathname = "/overview";
    const { container } = render(<AppRail userName="Emrah Bilaloglu" />);

    fireEvent.click(container.querySelector('[data-platform="meta"]')!);

    expect(state.push.mock.calls).toEqual([
      ["/platforms/meta?businessId=biz_confirmed"],
    ]);
  });
});