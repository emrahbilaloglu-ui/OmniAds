import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireBusinessAccess } from "@/lib/access";
import { GET } from "./route";

vi.mock("@/lib/access", () => ({ requireBusinessAccess: vi.fn() }));

function request(returnTo?: string) {
  const url = new URL("http://0.0.0.0:3000/api/oauth/search_console/start");
  url.searchParams.set("businessId", "workspace-id");
  if (returnTo) url.searchParams.set("returnTo", returnTo);
  return new NextRequest(url);
}

describe("Search Console OAuth alias", () => {
  beforeEach(() => {
    vi.mocked(requireBusinessAccess).mockReset();
    vi.mocked(requireBusinessAccess).mockResolvedValue({ session: {}, membership: {} } as never);
  });

  it("redirects on the browser's origin and preserves the provider and safe return path", async () => {
    const returnTo = "/c/workspace-id/manage/integrations?source=search-console";
    const response = await GET(request(returnTo));

    expect(response.status).toBe(307);
    const location = response.headers.get("location")!;
    expect(location).toMatch(/^\/api\/oauth\/google\/start\?/);
    const target = new URL(location, "https://adsecute.com");
    expect(target.origin).toBe("https://adsecute.com");
    expect(target.searchParams.get("businessId")).toBe("workspace-id");
    expect(target.searchParams.get("provider")).toBe("search_console");
    expect(target.searchParams.get("returnTo")).toBe(returnTo);
    expect(requireBusinessAccess).toHaveBeenCalledWith(expect.objectContaining({
      businessId: "workspace-id",
      minRole: "collaborator",
    }));
  });

  it("does not forward an external return path", async () => {
    const response = await GET(request("//example.test/external"));
    const target = new URL(response.headers.get("location")!, "https://adsecute.com");
    expect(target.searchParams.has("returnTo")).toBe(false);
  });

  it("does not redirect a caller without collaborator access", async () => {
    vi.mocked(requireBusinessAccess).mockResolvedValue({
      error: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    });
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(response.headers.has("location")).toBe(false);
  });
});
