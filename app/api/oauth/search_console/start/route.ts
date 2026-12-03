import { NextRequest, NextResponse } from "next/server";
import { requireBusinessAccess } from "@/lib/access";
import { sanitizeNextPath } from "@/lib/auth-routing";

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const businessId = searchParams.get("businessId");

  if (!businessId) {
    return NextResponse.json(
      { error: "businessId query parameter is required." },
      { status: 400 },
    );
  }

  const access = await requireBusinessAccess({
    request,
    businessId,
    minRole: "collaborator",
  });
  if ("error" in access) return access.error;
  const params = new URLSearchParams({ businessId, provider: "search_console" });
  const returnTo = sanitizeNextPath(searchParams.get("returnTo"));
  if (returnTo) params.set("returnTo", returnTo);

  // The browser resolves this relative Location against the public origin.
  return new NextResponse(null, {
    status: 307,
    headers: { Location: `/api/oauth/google/start?${params}` },
  });
}
