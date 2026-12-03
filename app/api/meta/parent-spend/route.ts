import { NextRequest, NextResponse } from "next/server";
import { requireBusinessAccess } from "@/lib/access";
import { getDbWithTimeout } from "@/lib/db";
import { getIntegration } from "@/lib/integrations";
import { normalizeMetaCurrencyCode } from "@/lib/meta/account-context";
import { readMetaBusinessDataPosture } from "@/lib/meta/business-data-posture";
import { readMetaParentSpendReport, type MetaParentSpendReport } from "@/lib/meta/parent-spend-report";
import { getProviderAccountAssignments } from "@/lib/provider-account-assignments";
import { readProviderAccountSnapshot } from "@/lib/provider-account-snapshots";
import { computeProviderConnectionFingerprint } from "@/lib/provider-connection-fingerprint";
import { addDaysToIsoDateUtc, getTodayIsoForTimeZoneServer } from "@/lib/provider-platform-date";

const MAX_CLOSED_DAY_AGE = 7;
const SQL_TIMEOUT_MS = 1_500;

function answer(report: MetaParentSpendReport | null = null) {
  return NextResponse.json({ report }, { headers: { "Cache-Control": "private, no-store" } });
}

function exactDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function reportingAccount(businessId: string) {
  const scope = process.env.META_PARENT_SPEND_REPORT_SCOPE?.split(":");
  if (scope?.length !== 2 || scope[0] !== businessId || !/^act_\d+$/.test(scope[1])) {
    return null;
  }
  return scope[1];
}

/** Keep canonical precedence before the Graph request and again before returning it. */
async function readEvidence(businessId: string, accountId: string, date: string) {
  const sql = getDbWithTimeout(SQL_TIMEOUT_MS);
  const [result] = await sql`
    SELECT EXISTS (
      SELECT 1
      FROM meta_authoritative_publication_pointers pointer
      JOIN meta_authoritative_slice_versions slice ON slice.id = pointer.active_slice_version_id
      WHERE pointer.business_id = ${businessId}
        AND pointer.provider_account_id = ${accountId}
        AND pointer.day = ${date}::date
        AND pointer.surface IN ('account_daily', 'campaign_daily')
        AND slice.state = 'finalized_verified'
        AND slice.status = 'published'
    ) AS published, (
      SELECT CASE
        WHEN event.event_kind = 'totals_mismatch' AND event.result = 'repair_required'
          AND event.manifest_id IS NOT NULL AND event.details_json->'canonicalPublished' = 'false'::jsonb
        THEN jsonb_build_object('sourceSpend', event.source_spend, 'adSpend', event.details_json->'rebuiltAdSpend')
      END
      FROM meta_authoritative_reconciliation_events event
      WHERE event.business_id = ${businessId}
        AND event.provider_account_id = ${accountId}
        AND event.day = ${date}::date
        AND event.surface = 'account_daily'
        AND event.created_at >= now() - interval '36 hours'
        AND event.event_kind IN ('totals_mismatch', 'validation_passed')
      ORDER BY event.created_at DESC, event.id DESC
      LIMIT 1
    ) AS receipt
  ` as Array<{
    published: boolean;
    receipt: { sourceSpend?: unknown; adSpend?: unknown } | null;
  }>;

  const { receipt, published } = result;
  const sourceSpend = receipt?.sourceSpend;
  const adSpend = receipt?.adSpend;
  const mismatch = typeof sourceSpend === "number" && Number.isFinite(sourceSpend) && sourceSpend > 0 &&
    typeof adSpend === "number" && Number.isFinite(adSpend) && adSpend >= 0
    ? { sourceSpend, adSpend }
    : null;
  return { published, mismatch };
}

async function readReportingGrant(businessId: string, accountId: string) {
  const [assignment, integration] = await Promise.all([
    getProviderAccountAssignments(businessId, "meta"),
    getIntegration(businessId, "meta"),
  ]);
  if (
    assignment?.account_ids.length !== 1 ||
    assignment.account_ids[0] !== accountId ||
    integration?.status !== "connected" ||
    !integration.access_token
  ) {
    return null;
  }
  return {
    token: integration.access_token,
    fingerprint: computeProviderConnectionFingerprint(integration),
  };
}

export async function GET(request: NextRequest) {
  const businessId = request.nextUrl.searchParams.get("businessId")?.trim() ?? "";
  const access = await requireBusinessAccess({ request, businessId, minRole: "guest" });
  if ("error" in access) return access.error;

  const date = request.nextUrl.searchParams.get("date") ?? "";
  const accountId = reportingAccount(businessId);
  if (!accountId || !exactDate(date)) return answer();

  try {
    if (await readMetaBusinessDataPosture(businessId) !== "live") return answer();
    const [grant, snapshot, evidence] = await Promise.all([
      readReportingGrant(businessId, accountId),
      readProviderAccountSnapshot({ businessId, provider: "meta" }),
      readEvidence(businessId, accountId, date),
    ]);
    if (!grant || evidence.published || snapshot?.meta.connectionFingerprint !== grant.fingerprint) return answer();

    const profile = snapshot.accounts.find((account) => account.id === accountId);
    const timeZone = profile?.timezone;
    const currency = normalizeMetaCurrencyCode(profile?.currency);
    if (!timeZone || !currency) return answer();

    const today = getTodayIsoForTimeZoneServer(timeZone);
    if (date >= today || date < addDaysToIsoDateUtc(today, -MAX_CLOSED_DAY_AGE)) return answer();

    const report = await readMetaParentSpendReport({
      accountId,
      token: grant.token,
      date,
      timeZone,
      currency,
      mismatch: evidence.mismatch,
    });
    if (!report) return answer();

    const [latest, currentGrant] = await Promise.all([
      readEvidence(businessId, accountId, date),
      readReportingGrant(businessId, accountId),
    ]);
    const receiptChanged = evidence.mismatch && (
      latest.mismatch?.sourceSpend !== evidence.mismatch.sourceSpend ||
      latest.mismatch?.adSpend !== evidence.mismatch.adSpend
    );
    return answer(latest.published || currentGrant?.fingerprint !== grant.fingerprint || receiptChanged ? null : report);
  } catch {
    return answer();
  }
}
