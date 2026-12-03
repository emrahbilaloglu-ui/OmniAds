import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { listRestorableBusinessDeletions } from "@/lib/business-deletion-jobs";
import { isReviewerEmail } from "@/lib/reviewer-access";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export async function GET(request: NextRequest) {
  const session = await getSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "auth_error" }, { status: 401, headers });
  if (isReviewerEmail(session.user.email)) return NextResponse.json({ businesses: [] }, { headers });

  try {
    const businesses = await listRestorableBusinessDeletions(session.user.id);
    return NextResponse.json({ businesses }, { headers });
  } catch {
    return NextResponse.json({ error: "restore_list_unavailable" }, { status: 503, headers });
  }
}
