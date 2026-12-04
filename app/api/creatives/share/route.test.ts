import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUYER_ACKNOWLEDGEMENT_VALUE } from "@/lib/zero-base/creative/share-acknowledgement";
import { NextRequest, NextResponse } from "next/server";

vi.mock("@/lib/access", () => ({
  requireBusinessAccess: vi.fn(),
}));

vi.mock("@/lib/creative-share-store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/creative-share-store")>(
    "@/lib/creative-share-store",
  );
  return {
    ...actual,
    createCreativeShareSnapshot: vi.fn(),
    listCreativeShareSnapshots: vi.fn(),
    getCreativeShareLedgerCapability: vi.fn(),
  };
});

vi.mock("@/lib/creatives/client-action-feed", () => ({
  buildBuyerClientActions: vi.fn(),
}));

vi.mock("@/lib/meta/reviewer-write-guard", () => ({
  rejectIfReviewerReadOnly: vi.fn(() => null),
}));

vi.mock("@/lib/meta/creatives-fetchers", () => ({
  fetchAssignedAccountIds: vi.fn(),
}));

vi.mock("@/lib/creative-client-gallery-selection", () => ({
  buildCreativeClientShare: vi.fn(),
}));

vi.mock("@/lib/meta/account-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/meta/account-context")>(),
  resolveMetaAccountAuthority: vi.fn(),
}));

/*
 * The fail-closed demo authority's DB read, stubbed.
 *
 * The GUARD is the code under test — its statuses, its codes and its position
 * in the precedence — so only the read it delegates to is replaced. `getDb()`
 * throws with no DATABASE_URL under vitest, which is why the read has to be
 * mocked rather than the guard.
 */
vi.mock("@/app/api/launchpad/meta/demo-write-authority", () => ({
  readLaunchpadWriteAuthority: vi.fn(async () => "live"),
}));

const access = await import("@/lib/access");
const shareStore = await import("@/lib/creative-share-store");
const clientActionFeed = await import("@/lib/creatives/client-action-feed");
const reviewerGuard = await import("@/lib/meta/reviewer-write-guard");
const creativeFetchers = await import("@/lib/meta/creatives-fetchers");
const gallerySelection = await import("@/lib/creative-client-gallery-selection");
const accountContext = await import("@/lib/meta/account-context");
const demoAuthority = await import("@/app/api/launchpad/meta/demo-write-authority");
const { GET, POST } = await import("@/app/api/creatives/share/route");
const TOKEN = "a".repeat(32);
const PILOT_BUSINESS = "1ea515d0-f37c-4dd0-a1aa-95fe9d6331b0";
const OTHER_BUSINESS = "bd055a2d-74f1-4d8e-8b30-e3d89b8c7a3a";

const baseBody = {
  title: "Creative share",
  dateRange: "Last 7d",
  expiresAt: "2099-01-01T00:00:00.000Z",
  businessId: "request_business",
  providerAccountId: "act_1",
  metrics: ["ctrAll"],
  includeNotes: false,
  audience: "external",
  creatives: [
    {
      id: "creative_1",
      name: "Hero",
      format: "image",
      launchDate: "2026-08-01",
      preview: {
        render_mode: "unavailable",
        image_url: null,
        video_url: null,
        poster_url: null,
        source: null,
        is_catalog: false,
      },
    },
  ],
};

function postRequest(body: unknown) {
  return new NextRequest("http://localhost/api/creatives/share", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const galleryBody = {
  ...baseBody,
  audience: "buyer",
  acknowledgement: BUYER_ACKNOWLEDGEMENT_VALUE,
  gallery: true,
  gallerySelection: [{ rowId: "creative_1", providerCreativeId: "4242" }],
  startDate: "2026-08-01",
  endDate: "2026-08-07",
};

const rankingBody = {
  ...galleryBody,
  galleryRanking: true,
  gallerySelection: [],
  creatives: [],
};

describe("POST /api/creatives/share", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    /*
     * These cases describe what minting DOES, so the mint gate is opened. It
     * ships off; the shut-gate refusal, its position among the other refusals
     * and the operations it deliberately does not hold are asserted below.
     */
    vi.stubEnv("META_PUBLIC_SHARE_MINT", "true");
    vi.mocked(access.requireBusinessAccess).mockResolvedValue({
      session: { user: { id: "trusted_user", email: "operator@example.com" } } as never,
      membership: { businessId: "trusted_business", role: "collaborator" } as never,
    });
    vi.mocked(shareStore.createCreativeShareSnapshot).mockResolvedValue({
      token: TOKEN,
      payload: {} as never,
    });
    vi.mocked(shareStore.listCreativeShareSnapshots).mockResolvedValue([]);
    vi.mocked(shareStore.getCreativeShareLedgerCapability).mockResolvedValue({
      status: "ready",
      canReadLedger: true,
      canWrite: true,
      missingColumns: [],
    });
    vi.mocked(clientActionFeed.buildBuyerClientActions).mockResolvedValue([]);
    vi.mocked(reviewerGuard.rejectIfReviewerReadOnly).mockReturnValue(null);
    vi.mocked(creativeFetchers.fetchAssignedAccountIds).mockResolvedValue(["act_1"]);
    vi.mocked(accountContext.resolveMetaAccountAuthority).mockResolvedValue({ state: "authorized", errorMessage: null });
  });

  it("requires collaborator access and mints with server-trusted attribution", async () => {
    const response = await POST(postRequest(baseBody));
    const responseBody = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(access.requireBusinessAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "request_business",
        minRole: "collaborator",
      }),
    );
    expect(shareStore.createCreativeShareSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "trusted_business",
        providerAccountId: "act_1",
        audience: "external",
        clientActions: undefined,
      }),
      {
        businessId: "trusted_business",
        providerAccountId: "act_1",
        createdBy: "trusted_user",
      },
    );
    expect(responseBody).toEqual({
      token: TOKEN,
      path: `/share/creative/${TOKEN}`,
      url: `/share/creative/${TOKEN}`,
    });
  });

  it("lists grants using the trusted business and assigned account scope", async () => {
    vi.mocked(shareStore.listCreativeShareSnapshots).mockResolvedValue([
      { token: "share_1" } as never,
    ]);
    const response = await GET(
      new NextRequest(
        "http://localhost/api/creatives/share?businessId=request_business&providerAccountId=act_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.grants).toHaveLength(1);
    expect(access.requireBusinessAccess).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "request_business", minRole: "guest" }),
    );
    expect(shareStore.listCreativeShareSnapshots).toHaveBeenCalledWith({
      businessId: "trusted_business",
      providerAccountId: "act_1",
    });
  });

  it("reports migration-required capability without running an unscoped legacy ledger query", async () => {
    vi.mocked(shareStore.getCreativeShareLedgerCapability).mockResolvedValue({
      status: "migration_required",
      canReadLedger: false,
      canWrite: false,
      missingColumns: ["business_id", "provider_account_id"],
    });
    const response = await GET(
      new NextRequest(
        "http://localhost/api/creatives/share?businessId=request_business&providerAccountId=act_1",
      ),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.capability.status).toBe("migration_required");
    expect(payload.grants).toEqual([]);
    expect(shareStore.listCreativeShareSnapshots).not.toHaveBeenCalled();
  });

  it("preserves missing-audience compatibility as buyer and sources actions server-side", async () => {
    vi.mocked(clientActionFeed.buildBuyerClientActions).mockResolvedValue([
      {
        id: "action_1",
        what: "Paused ad",
        why: "Below target",
        date: "2026-07-10",
        outcome: null,
        outcomeTone: "neutral",
      },
    ]);
    // A caller that omits `audience` still resolves to buyer — the
    // compatibility this test protects. Buyer now also requires the financial
    // acknowledgement, which is precisely the hole this closes: a legacy
    // caller could otherwise ship money outside the workspace with no warning.
    const response = await POST(
      postRequest({
        ...baseBody,
        audience: undefined,
        acknowledgement: BUYER_ACKNOWLEDGEMENT_VALUE,
      }),
    );

    expect(response.status).toBe(200);
    expect(clientActionFeed.buildBuyerClientActions).toHaveBeenCalledWith({
      businessId: "trusted_business",
      providerAccountId: "act_1",
    });
    expect(shareStore.createCreativeShareSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        audience: "buyer",
        clientActions: [expect.objectContaining({ id: "action_1" })],
      }),
      expect.any(Object),
    );
  });

  it("requires an explicit account when more than one Meta account is assigned", async () => {
    vi.mocked(creativeFetchers.fetchAssignedAccountIds).mockResolvedValue([
      "act_1",
      "act_2",
    ]);

    const response = await POST(
      postRequest({ ...baseBody, providerAccountId: undefined }),
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe("provider_account_required");
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("rejects a provider account that is not assigned to the business", async () => {
    const response = await POST(
      postRequest({ ...baseBody, providerAccountId: "act_other" }),
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.error).toBe("account_not_assigned");
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("rejects malformed audiences before access or persistence", async () => {
    const response = await POST(postRequest({ ...baseBody, audience: "client" }));

    expect(response.status).toBe(400);
    expect(access.requireBusinessAccess).not.toHaveBeenCalled();
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("rejects malformed creative rows before storage can throw", async () => {
    const response = await POST(
      postRequest({ ...baseBody, creatives: [{ id: "creative_1" }] }),
    );

    expect(response.status).toBe(400);
    expect(access.requireBusinessAccess).not.toHaveBeenCalled();
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("does not mint when collaborator access is denied", async () => {
    vi.mocked(access.requireBusinessAccess).mockResolvedValue({
      error: NextResponse.json({ error: "auth_error" }, { status: 403 }),
    });

    const response = await POST(postRequest(baseBody));

    expect(response.status).toBe(403);
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("refuses a mint while the share gate is shut, and writes nothing", async () => {
    vi.stubEnv("META_PUBLIC_SHARE_MINT", "");

    const response = await POST(postRequest(baseBody));

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error).toBe("public_share_mint_disabled");
    // An operator cannot set a deployment variable and must not be sent looking
    // for one.
    expect(JSON.stringify(body)).not.toMatch(/META_[A-Z_]+/);
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("requires the pilot to match the trusted membership and denies gallery by default", async () => {
    vi.stubEnv("META_PUBLIC_SHARE_MINT", "");
    vi.stubEnv("META_CLIENT_GALLERY_MINT_BUSINESS_IDS", "");
    vi.mocked(access.requireBusinessAccess).mockResolvedValue({
      session: { user: { id: "trusted_user" } } as never,
      membership: { businessId: OTHER_BUSINESS, role: "collaborator" } as never,
    });

    const withoutAllowlist = await POST(postRequest(galleryBody));
    expect(withoutAllowlist.status).toBe(503);
    vi.stubEnv("META_CLIENT_GALLERY_MINT_BUSINESS_IDS", PILOT_BUSINESS);
    const spoofedBody = await POST(postRequest({ ...galleryBody, businessId: PILOT_BUSINESS }));
    expect(spoofedBody.status).toBe(503);
    expect(await spoofedBody.json()).toMatchObject({ error: "public_share_mint_disabled" });
    expect(gallerySelection.buildCreativeClientShare).not.toHaveBeenCalled();
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("admits the pilot's acknowledged gallery while frozen mint stays shut", async () => {
    vi.stubEnv("META_PUBLIC_SHARE_MINT", "");
    vi.stubEnv("META_CLIENT_GALLERY_MINT_BUSINESS_IDS", PILOT_BUSINESS);
    vi.mocked(access.requireBusinessAccess).mockResolvedValue({
      session: { user: { id: "trusted_user" } } as never,
      membership: { businessId: PILOT_BUSINESS, role: "collaborator" } as never,
    });
    vi.mocked(gallerySelection.buildCreativeClientShare).mockResolvedValue({
      title: "Verified gallery", snapshotOnly: false,
    } as never);

    const frozen = await POST(postRequest({ ...galleryBody, gallery: "true" }));
    expect(frozen.status).toBe(503);
    const unacknowledged = await POST(postRequest({ ...galleryBody, acknowledgement: undefined }));
    expect(unacknowledged.status).toBe(400);
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();

    const gallery = await POST(postRequest(galleryBody));
    expect(gallery.status).toBe(200);
    expect(gallerySelection.buildCreativeClientShare).toHaveBeenCalledWith(expect.objectContaining({
      businessId: PILOT_BUSINESS, providerAccountId: "act_1", createdBy: "trusted_user",
    }));
    expect(shareStore.createCreativeShareSnapshot).toHaveBeenCalledOnce();
    const ledger = await GET(new NextRequest(
      `http://localhost/api/creatives/share?businessId=${PILOT_BUSINESS}&providerAccountId=act_1`,
    ));
    expect(ledger.status).toBe(200);
  });

  it("mints explicitly acknowledged account rankings for one trusted, currently authorized account", async () => {
    const stored = {
      title: "Account creative rankings",
      gallery: { version: 1, creativeScopes: [], accountRanking: true },
      creatives: [],
    };
    vi.mocked(gallerySelection.buildCreativeClientShare).mockResolvedValue(stored as never);

    const response = await POST(postRequest({ ...rankingBody, idempotencyKey: "ranking_request" }));

    expect(response.status).toBe(200);
    expect(accountContext.resolveMetaAccountAuthority).toHaveBeenCalledWith("trusted_business", "act_1");
    expect(gallerySelection.buildCreativeClientShare).toHaveBeenCalledWith(expect.objectContaining({
      businessId: "trusted_business", providerAccountId: "act_1", accountRanking: true, selection: [],
    }));
    expect(shareStore.createCreativeShareSnapshot).toHaveBeenCalledWith(stored, {
      businessId: "trusted_business", providerAccountId: "act_1", createdBy: "trusted_user",
    }, { idempotencyKey: "ranking_request" });
    expect(clientActionFeed.buildBuyerClientActions).not.toHaveBeenCalled();
  });

  it.each([
    { galleryRanking: "true" },
    { galleryRanking: undefined },
    { gallery: undefined },
    { audience: "external" },
    { audience: undefined },
    { acknowledgement: undefined },
    { providerAccountId: undefined },
    { creatives: baseBody.creatives },
  ])("refuses an implicit, mixed or unacknowledged rankings request (%o)", async (change) => {
    const response = await POST(postRequest({ ...rankingBody, ...change }));
    expect(response.status).toBe(400);
    expect(gallerySelection.buildCreativeClientShare).not.toHaveBeenCalled();
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("rejects foreign and newly deselected account rankings before minting", async () => {
    const foreign = await POST(postRequest({ ...rankingBody, providerAccountId: "act_foreign" }));
    expect(foreign.status).toBe(403);
    expect(accountContext.resolveMetaAccountAuthority).not.toHaveBeenCalled();

    vi.mocked(accountContext.resolveMetaAccountAuthority).mockResolvedValue({ state: "confirmed_revoked", errorMessage: null });
    const deselected = await POST(postRequest(rankingBody));
    expect(deselected.status).toBe(403);
    expect(gallerySelection.buildCreativeClientShare).not.toHaveBeenCalled();
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });

  it("keeps the caller's own refusals ahead of the shut gate", async () => {
    /*
     * Both refuse. The one about the caller must win, so that the answer a
     * reviewer or an unassigned account gets does not change shape when an
     * unrelated deployment variable moves.
     */
    vi.stubEnv("META_PUBLIC_SHARE_MINT", "");
    vi.mocked(creativeFetchers.fetchAssignedAccountIds).mockResolvedValue([
      "act_other",
    ]);

    const response = await POST(postRequest(baseBody));

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("account_not_assigned");
  });

  it("honors the reviewer read-only write guard", async () => {
    vi.mocked(reviewerGuard.rejectIfReviewerReadOnly).mockReturnValue(
      NextResponse.json({ error: "reviewer_read_only" }, { status: 403 }),
    );

    const response = await POST(postRequest(baseBody));

    expect(response.status).toBe(403);
    expect(reviewerGuard.rejectIfReviewerReadOnly).toHaveBeenCalledWith(
      expect.any(Object),
      "creative_share_create",
    );
    expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
  });
  /*
   * LAW: WP11's Public Share acceptance names reviewer AND demo refusal, and
   * this route had only the reviewer half. A share token is the most durable
   * artifact the product mints — it leaves the workspace, it outlives the
   * conversation, and a buyer-audience share carries provider-reported money.
   */
  for (const [authority, status, code] of [
    ["demo", 403, "demo_business_read_only"],
    ["unverified", 503, "demo_status_unverified"],
    ["not_established", 503, "demo_status_unverified"],
  ] as const) {
    it(`refuses ${authority} with no token minted`, async () => {
      vi.mocked(demoAuthority.readLaunchpadWriteAuthority).mockResolvedValue(authority);

      const response = await POST(postRequest(baseBody));

      expect(response.status).toBe(status);
      expect((await response.json()).error.code).toBe(code);
      expect(shareStore.createCreativeShareSnapshot).not.toHaveBeenCalled();
    });
  }

});
