import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  restore: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  setSessionBusiness: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getSessionFromRequest: mocks.session,
  setSessionActiveBusiness: mocks.setSessionBusiness,
}));
vi.mock("@/lib/account-store", () => ({ createBusinessWithAdminMembership: mocks.create }));
vi.mock("@/lib/business-context", () => ({ resolveBusinessContext: vi.fn() }));
vi.mock("@/lib/business-deletion-jobs", () => ({
  restoreBusinessDeletion: mocks.restore,
  listRestorableBusinessDeletions: mocks.list,
}));
vi.mock("@/lib/request-language", () => ({ resolveRequestLanguage: async () => "en" }));

const { POST } = await import("./route");
const { GET } = await import("../../recently-removed/route");
const { POST: createBusiness } = await import("../../route");
const { SHOPIFY_REVIEWER_EMAIL } = await import("@/lib/reviewer-access");
const businessId = "75f65b18-97e5-426c-a791-a8f693d34c84";
const context = { params: Promise.resolve({ businessId }) };

function restoreRequest(contentType = "application/json") {
  return new NextRequest(`https://adsecute.com/api/businesses/${businessId}/restore`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: JSON.stringify({ action: "restore" }),
  });
}
const listRequest = new NextRequest("https://adsecute.com/api/businesses/recently-removed");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ sessionId: "session", user: { id: "actor", email: "actor@example.com" } });
});

describe("recently removed businesses", () => {
  it("requires a session and keeps the reviewer inside the demo", async () => {
    mocks.session.mockResolvedValueOnce(null);
    expect((await GET(listRequest)).status).toBe(401);
    mocks.session.mockResolvedValue({ user: { id: "reviewer", email: SHOPIFY_REVIEWER_EMAIL } });
    expect(await (await GET(listRequest)).json()).toEqual({ businesses: [] });
    expect((await POST(restoreRequest(), context)).status).toBe(404);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.restore).not.toHaveBeenCalled();
  });

  it("uses the signed-in user to list restorable businesses with a private response", async () => {
    const businesses = [{ id: businessId, name: "Existing business", restoreUntil: "2026-12-18T16:00:00.000Z" }];
    mocks.list.mockResolvedValue(businesses);
    const response = await GET(listRequest);
    expect(await response.json()).toEqual({ businesses });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.list).toHaveBeenCalledExactlyOnceWith("actor");
  });

  it("accepts only an authenticated JSON request and restores the exact ID", async () => {
    mocks.session.mockResolvedValueOnce(null);
    expect((await POST(restoreRequest(), context)).status).toBe(401);
    expect((await POST(restoreRequest("text/plain"), context)).status).toBe(400);
    expect(mocks.restore).not.toHaveBeenCalled();
    mocks.restore.mockResolvedValue("restored");
    const response = await POST(restoreRequest(), context);
    expect(await response.json()).toEqual({ status: "restored" });
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith({ businessId, actorUserId: "actor" });
  });

  it.each([["not_found", 404], ["not_restorable", 409], ["busy", 409]])(
    "does not present %s as a successful restore",
    async (outcome, status) => {
      mocks.restore.mockResolvedValue(outcome);
      const response = await POST(restoreRequest(), context);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: outcome });
    },
  );
});

describe("creating a business during a restore period", () => {
  function createRequest() {
    return new NextRequest("https://adsecute.com/api/businesses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: " Existing business ", currency: "USD" }),
    });
  }

  it("directs the owner to the original business without creating a duplicate", async () => {
    mocks.list.mockResolvedValue([{ id: businessId, name: "Existing business" }]);
    const response = await createBusiness(createRequest());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "business_restorable" });
    expect(mocks.list).toHaveBeenCalledExactlyOnceWith("actor", { ownedName: "Existing business" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("preserves ordinary creation when the owner has no matching restorable business", async () => {
    mocks.list.mockResolvedValue([]);
    mocks.create.mockResolvedValue({ id: businessId, name: "Existing business" });
    const response = await createBusiness(createRequest());
    expect(response.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      ownerId: "actor", name: "Existing business", currency: "USD",
    });
    expect(mocks.setSessionBusiness).toHaveBeenCalledExactlyOnceWith("session", businessId);
  });
});
