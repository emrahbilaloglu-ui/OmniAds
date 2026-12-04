import { NextRequest, NextResponse } from "next/server";
import {
  BUYER_FINANCIAL_WARNING,
  requireShareAcknowledgement,
} from "@/lib/zero-base/creative/share-acknowledgement";
import {
  SHARE_METRIC_KEYS,
  type SharePayload,
} from "@/components/creatives/shareCreativeTypes";
import {
  createCreativeShareSnapshot,
  getCreativeShareLedgerCapability,
  listCreativeShareSnapshots,
  resolveCreativeShareAudience,
} from "@/lib/creative-share-store";
import { buildBuyerClientActions } from "@/lib/creatives/client-action-feed";
import { requireBusinessAccess } from "@/lib/access";
import { rejectIfReviewerReadOnly } from "@/lib/meta/reviewer-write-guard";
import { rejectIfMetaOperatorDemoWrite } from "@/app/api/meta/demo-write-authority";
import { fetchAssignedAccountIds } from "@/lib/meta/creatives-fetchers";
import { resolveMetaCreativesAccountScope } from "@/lib/meta/creatives-warehouse";
import { creativeSharePath } from "@/lib/creative-share-link";
import { GATE_FAILURE_CODE, rejectIfMetaGateClosed } from "@/lib/meta/release-gate-guard";
import { readMetaClientGalleryMintRefusal } from "@/lib/meta/client-gallery-mint";
import { buildCreativeClientShare } from "@/lib/creative-client-gallery-selection";
import { resolveMetaAccountAuthority } from "@/lib/meta/account-context";

type CreateShareRequest = Omit<SharePayload, "token" | "createdAt">;
type GalleryCreateControls = {
  gallery?: unknown;
  galleryRanking?: unknown;
  gallerySelection?: unknown;
  startDate?: unknown;
  endDate?: unknown;
  idempotencyKey?: unknown;
  galleryCpaReference?: unknown;
};
const SHARE_METRIC_KEY_SET = new Set<string>(SHARE_METRIC_KEYS);
const SHARE_FORMAT_SET = new Set(["image", "video", "catalog"]);
const SHARE_RENDER_MODE_SET = new Set(["image", "video", "unavailable"]);

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isValidCreative(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.preview)) return false;
  if (typeof value.id !== "string" || !value.id.trim()) return false;
  if (typeof value.name !== "string" || !value.name.trim()) return false;
  if (typeof value.format !== "string" || !SHARE_FORMAT_SET.has(value.format)) {
    return false;
  }
  if (
    typeof value.preview.render_mode !== "string" ||
    !SHARE_RENDER_MODE_SET.has(value.preview.render_mode)
  ) {
    return false;
  }
  if (typeof value.launchDate !== "string") return false;
  for (const metric of SHARE_METRIC_KEYS) {
    const metricValue = value[metric];
    if (
      typeof metricValue !== "undefined" &&
      (typeof metricValue !== "number" || !Number.isFinite(metricValue))
    ) {
      return false;
    }
  }
  return true;
}

function isValidPayload(payload: unknown): payload is CreateShareRequest {
  if (!payload || typeof payload !== "object") return false;
  const obj = payload as Partial<Omit<CreateShareRequest, "gallery">> & GalleryCreateControls;
  const expiresAt = typeof obj.expiresAt === "string" ? Date.parse(obj.expiresAt) : Number.NaN;
  const accountRanking = obj.galleryRanking === true;
  return (
    typeof obj.title === "string" && obj.title.trim().length > 0 &&
    typeof obj.dateRange === "string" && obj.dateRange.trim().length > 0 &&
    Number.isFinite(expiresAt) && expiresAt > Date.now() &&
    Array.isArray(obj.metrics) &&
    obj.metrics.every((metric) => typeof metric === "string" && SHARE_METRIC_KEY_SET.has(metric)) &&
    (obj.galleryRanking === undefined || typeof obj.galleryRanking === "boolean") &&
    (obj.providerAccountId == null || typeof obj.providerAccountId === "string") &&
    Array.isArray(obj.creatives) &&
    (accountRanking
      ? obj.gallery === true && typeof obj.providerAccountId === "string" &&
        obj.providerAccountId.trim().length > 0 && obj.creatives.length === 0
      : obj.creatives.length > 0) &&
    obj.creatives.every(isValidCreative) &&
    resolveCreativeShareAudience(obj.audience) !== null
  );
}

export async function GET(request: NextRequest) {
  const businessId = request.nextUrl.searchParams.get("businessId")?.trim() ?? "";
  const requestedProviderAccountId =
    request.nextUrl.searchParams.get("providerAccountId")?.trim() ?? "";
  const access = await requireBusinessAccess({
    request,
    businessId,
    minRole: "guest",
  });
  if ("error" in access) return access.error;

  let assignedAccountIds: string[];
  try {
    assignedAccountIds = await fetchAssignedAccountIds(access.membership.businessId);
  } catch {
    return NextResponse.json(
      {
        error: "provider_accounts_unavailable",
        message: "Assigned Meta accounts could not be verified.",
      },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
  const accountScope = resolveMetaCreativesAccountScope({
    assignedAccountIds,
    requestedProviderAccountId,
  });
  if (!accountScope.ok) {
    return NextResponse.json(
      { error: accountScope.status, message: "An assigned providerAccountId is required." },
      {
        status: accountScope.status === "account_not_assigned" ? 403 : 400,
        headers: NO_STORE_HEADERS,
      },
    );
  }

  const capability = await getCreativeShareLedgerCapability();
  if (!capability.canReadLedger) {
    return NextResponse.json(
      {
        grants: [],
        capability,
        message: "Creator share ledger requires the pending database migration.",
      },
      { headers: NO_STORE_HEADERS },
    );
  }

  const grants = await listCreativeShareSnapshots({
    businessId: access.membership.businessId,
    providerAccountId: accountScope.providerAccountId,
  });
  return NextResponse.json({ grants, capability }, { headers: NO_STORE_HEADERS });
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as unknown;
  if (!isValidPayload(body)) {
    return NextResponse.json(
      { error: "invalid_payload", message: "Share payload is invalid." },
      { status: 400 }
    );
  }
  const businessId = (body as Partial<CreateShareRequest>).businessId ?? null;
  const access = await requireBusinessAccess({
    request,
    businessId,
    minRole: "collaborator",
  });
  if ("error" in access) return access.error;
  const reviewerBlocked = rejectIfReviewerReadOnly(access, "creative_share_create");
  if (reviewerBlocked) return reviewerBlocked;
  /*
   * Demo authority, before a public token exists.
   *
   * WP11's acceptance names reviewer AND demo refusal for the Public Share
   * lifecycle, and this had only the reviewer half. A share token is the most
   * durable artifact this product mints: it leaves the workspace, it outlives
   * the conversation, and a buyer-audience share carries provider-reported
   * money. A demo workspace has zero authority to issue one. Fail-closed —
   * an unreadable flag refuses too.
   *
   * Placed with the other facts about the CALLER, above the release gate, so
   * someone who may not mint here is not told instead that minting is off
   * everywhere.
   */
  const demoBlocked = await rejectIfMetaOperatorDemoWrite(
    access.membership.businessId,
    "creative_share_create",
  );
  if (demoBlocked) return demoBlocked;
  const capability = await getCreativeShareLedgerCapability();
  if (!capability.canWrite) {
    return NextResponse.json(
      {
        error: "creative_share_migration_required",
        message: "Creator share writes require the pending database migration.",
        capability,
      },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  let assignedAccountIds: string[];
  try {
    assignedAccountIds = await fetchAssignedAccountIds(access.membership.businessId);
  } catch {
    return NextResponse.json(
      {
        error: "provider_accounts_unavailable",
        message: "Assigned Meta accounts could not be verified.",
      },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
  const accountScope = resolveMetaCreativesAccountScope({
    assignedAccountIds,
    requestedProviderAccountId: body.providerAccountId,
  });
  if (!accountScope.ok) {
    return NextResponse.json(
      {
        error: accountScope.status,
        message:
          accountScope.status === "account_not_assigned"
            ? "providerAccountId is not assigned to this business."
            : accountScope.status === "provider_account_required"
              ? "providerAccountId is required when multiple Meta accounts are assigned."
              : "No Meta account is assigned to this business.",
      },
      {
        status: accountScope.status === "account_not_assigned" ? 403 : 400,
        headers: NO_STORE_HEADERS,
      },
    );
  }
  const galleryRequest = body as GalleryCreateControls;
  const wantsGallery = galleryRequest.gallery === true;
  const wantsRanking = galleryRequest.galleryRanking === true;
  // Scope lookup uses the authenticated membership after account authorization.
  // A pilot opens only gallery minting. Withdrawal and rotation have their own routes.
  if (wantsGallery) {
    const message = readMetaClientGalleryMintRefusal(access.membership.businessId);
    if (message) {
      return NextResponse.json(
        { error: GATE_FAILURE_CODE.publicShareMint, message, operation: "creative_share_create" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
  } else {
    const mintGated = rejectIfMetaGateClosed("publicShareMint", "creative_share_create");
    if (mintGated) return mintGated;
  }

  const audience = resolveCreativeShareAudience(body.audience);
  if (!audience) {
    return NextResponse.json(
      { error: "invalid_audience", message: "Share audience is invalid." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  // A buyer share sends provider-reported money outside the workspace on a link
  // that outlives the conversation. The sender must acknowledge the limitation
  // explicitly; without it there is no share, rather than a share whose warning
  // was quietly dropped.
  if (wantsGallery && (audience !== "buyer" || (wantsRanking && body.audience !== "buyer"))) {
    return NextResponse.json(
      { error: "invalid_gallery_audience", message: "A client gallery requires the buyer audience." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }
  const acknowledged = requireShareAcknowledgement({
    audience,
    acknowledgement: (body as { acknowledgement?: unknown }).acknowledgement,
  });
  if (!acknowledged.ok) {
    return NextResponse.json(
      {
        error: acknowledged.error,
        message: acknowledged.message,
        warning: BUYER_FINANCIAL_WARNING,
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }
  const attribution = {
    businessId: access.membership.businessId,
    providerAccountId: accountScope.providerAccountId,
    createdBy: access.session.user.id,
  };
  let payload: CreateShareRequest;
  if (wantsGallery) {
    if (wantsRanking) {
      const authority = await resolveMetaAccountAuthority(attribution.businessId, attribution.providerAccountId);
      if (authority.state !== "authorized") {
        const selectAccount = authority.state === "confirmed_revoked";
        return NextResponse.json(
          {
            error: selectAccount ? "account_not_assigned" : "provider_accounts_unavailable",
            message: selectAccount ? "Select a connected Meta account." : "Meta account access could not be verified.",
          },
          { status: selectAccount ? 403 : 503, headers: NO_STORE_HEADERS },
        );
      }
    }
    let gallery: Awaited<ReturnType<typeof buildCreativeClientShare>>;
    try {
      gallery = await buildCreativeClientShare({
        ...attribution,
        startDate: galleryRequest.startDate,
        endDate: galleryRequest.endDate,
        expiresAt: body.expiresAt,
        selection: galleryRequest.gallerySelection,
        ...(wantsRanking ? { accountRanking: true } : {}),
        cpaReference: galleryRequest.galleryCpaReference,
      });
    } catch {
      return NextResponse.json(
        { error: "gallery_source_unavailable", message: "Creative identities could not be verified." },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
    if (!gallery) {
      return NextResponse.json(
        {
          error: "gallery_selection_unverified",
          message: wantsRanking ? "Check the account rankings scope and date range." : "Choose creatives with an exact Meta identity.",
        },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    payload = gallery;
  } else {
    payload = {
      ...body,
      audience,
      businessId: attribution.businessId,
      providerAccountId: attribution.providerAccountId,
      gallery: undefined,
      clientActions: undefined,
    };
  }
  // Only frozen buyer snapshots show the verified Meta write ledger's action feed.
  if (audience === "buyer" && !wantsGallery) {
    const clientActions = await buildBuyerClientActions({
      businessId: access.membership.businessId,
      providerAccountId: accountScope.providerAccountId,
    });
    payload.clientActions = clientActions.length > 0 ? clientActions : undefined;
  }

  const { token } = await (wantsGallery && typeof galleryRequest.idempotencyKey === "string"
    ? createCreativeShareSnapshot(payload, attribution, { idempotencyKey: galleryRequest.idempotencyKey })
    : createCreativeShareSnapshot(payload, attribution));
  const path = creativeSharePath(token);
  if (!path) {
    return NextResponse.json(
      { error: "invalid_share_token", message: "The share was created with an invalid token." },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
  return NextResponse.json(
    {
      token,
      path,
      // Compatibility alias. It is intentionally a path; the browser composes
      // the trusted current origin rather than accepting a Host-derived URL.
      url: path,
    },
    { headers: NO_STORE_HEADERS },
  );
}
