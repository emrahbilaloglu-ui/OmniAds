import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { restoreBusinessDeletion } from "@/lib/business-deletion-jobs";
import { canReviewerAccessBusiness } from "@/lib/reviewer-access";
import { resolveRequestLanguage } from "@/lib/request-language";

const BUSINESS_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export async function POST(request: NextRequest, { params }: { params: Promise<{ businessId: string }> }) {
  const tr = (await resolveRequestLanguage(request)) === "tr";
  const session = await getSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "auth_error" }, { status: 401, headers });

  const { businessId } = await params;
  if (!BUSINESS_ID.test(businessId) || !canReviewerAccessBusiness(session.user.email, businessId)) {
    return NextResponse.json({ error: "not_found" }, { status: 404, headers });
  }

  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const body = contentType === "application/json" ? await request.json().catch(() => null) : null;
  if (body?.action !== "restore") {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400, headers });
  }

  try {
    const result = await restoreBusinessDeletion({ businessId, actorUserId: session.user.id });
    if (result === "restored") return NextResponse.json({ status: result }, { headers });
    if (result === "not_found") {
      return NextResponse.json({ error: result }, { status: 404, headers });
    }
    return NextResponse.json({
      error: result,
      message: result === "not_restorable"
        ? tr ? "Bu işletmenin geri alma süresi doldu." : "The restore period for this business has ended."
        : tr ? "İşletme şu anda geri alınamıyor. Tekrar deneyin." : "The business is temporarily unavailable for restore. Try again.",
    }, { status: 409, headers });
  } catch {
    return NextResponse.json({ error: "restore_unavailable" }, { status: 503, headers });
  }
}
