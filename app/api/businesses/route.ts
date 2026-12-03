import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest, setSessionActiveBusiness } from "@/lib/auth";
import { createBusinessWithAdminMembership } from "@/lib/account-store";
import { resolveBusinessContext } from "@/lib/business-context";
import { isReviewerEmail } from "@/lib/reviewer-access";
import { resolveRequestLanguage } from "@/lib/request-language";
import { listRestorableBusinessDeletions } from "@/lib/business-deletion-jobs";

interface CreateBusinessBody {
  name?: string;
  timezone?: string;
  currency?: string;
}

export async function GET(request: NextRequest) {
  const language = await resolveRequestLanguage(request);
  const session = await getSessionFromRequest(request);
  if (!session) {
    return NextResponse.json({ error: "auth_error", message: language === "tr" ? "Kimlik doğrulamasi gerekli." : "Authentication required." }, { status: 401 });
  }
  const { businesses, activeBusinessId } = await resolveBusinessContext(session);
  return NextResponse.json({
    businesses,
    activeBusinessId,
  });
}

export async function POST(request: NextRequest) {
  const language = await resolveRequestLanguage(request);
  const session = await getSessionFromRequest(request);
  if (!session) {
    return NextResponse.json({ error: "auth_error", message: language === "tr" ? "Kimlik doğrulamasi gerekli." : "Authentication required." }, { status: 401 });
  }
  if (isReviewerEmail(session.user.email)) {
    return NextResponse.json(
      { error: "forbidden", message: language === "tr" ? "Reviewer hesaplari business oluşturamaz." : "Reviewer accounts cannot create businesses." },
      { status: 403 }
    );
  }
  const body = (await request.json().catch(() => null)) as CreateBusinessBody | null;
  const name = body?.name?.trim() ?? "";
  if (typeof body?.timezone === "string" && body.timezone.trim().length > 0) {
    console.warn("[businesses] deprecated_timezone_input_ignored", {
      route: "create_business",
      userId: session.user.id,
    });
  }
  if (!name) {
    return NextResponse.json({ error: "invalid_payload", message: language === "tr" ? "Business adi zorunludur." : "Business name is required." }, { status: 400 });
  }
  try {
    const removed = await listRestorableBusinessDeletions(session.user.id, { ownedName: name });
    if (removed.length > 0) {
      return NextResponse.json({
        error: "business_restorable",
        message: language === "tr"
          ? "Bu adla kaldırılmış bir işletmeniz var. Kayıtlarını ve bağlantılarını korumak için Kaldırılan işletmeler listesinden geri alın."
          : "You have a recently removed business with this name. Restore it from Recently removed businesses to keep its records and connections.",
      }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
    }
  } catch {
    return NextResponse.json({
      error: "business_create_unavailable",
      message: language === "tr" ? "İşletme şu anda oluşturulamıyor. Tekrar deneyin." : "Business creation is temporarily unavailable. Try again.",
    }, { status: 503 });
  }
  const business = await createBusinessWithAdminMembership({
    name,
    ownerId: session.user.id,
    currency: body?.currency?.trim().toUpperCase() || "USD",
  });
  await setSessionActiveBusiness(session.sessionId, business.id);
  return NextResponse.json({ business }, { status: 201 });
}
