import { fetchWithTimeout } from "@/lib/http-fetch-with-timeout";

const META_GRAPH_ORIGIN = "https://graph.facebook.com";
const MAX_PAGES_PER_LEVEL = 4;
const REQUEST_BUDGET_MS = 6_000;

type Grain = "account" | "campaign" | "adset" | "ad";
const grainFields: Record<Grain, string> = {
  account: "",
  campaign: ",campaign_id,campaign_name",
  adset: ",campaign_id,adset_id",
  ad: ",campaign_id,adset_id,ad_id",
};

interface InsightRow {
  account_id?: unknown;
  account_currency?: unknown;
  date_start?: unknown;
  date_stop?: unknown;
  campaign_id?: unknown;
  campaign_name?: unknown;
  adset_id?: unknown;
  ad_id?: unknown;
  spend?: unknown;
}

interface DatedSpendRequest {
  accountId: string;
  token: string;
  currency: string;
  date: string;
  deadline: number;
}

interface AdMismatchReceipt {
  sourceSpend: number;
  adSpend: number;
}

export interface MetaParentSpendReport {
  date: string;
  currency: string;
  timeZone: string;
  readAt: string;
  accountSpend: number;
  campaigns: Array<{ id: string; name: string; spend: number }>;
}

function spendWithinTolerance(source: number, comparison: number) {
  return Math.abs(source - comparison) <= Math.max(0.01, Math.abs(source) * 0.001);
}

function readProviderSpend(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,12}(?:\.\d{1,6})?$/.test(value)) {
    throw new Error("meta_parent_spend_unmeasured");
  }
  return Number(value);
}

function entityId(value: unknown) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error("meta_parent_spend_invalid_entity");
  }
  return value;
}

async function fetchDatedSpendRows(grain: Grain, input: DatedSpendRequest) {
  const path = `/v25.0/${input.accountId}/insights`;
  const initial = new URL(path, META_GRAPH_ORIGIN);
  initial.searchParams.set("access_token", input.token);
  initial.searchParams.set("level", grain);
  initial.searchParams.set("fields", "account_id,account_currency,date_start,date_stop,spend" + grainFields[grain]);
  initial.searchParams.set("time_range", JSON.stringify({ since: input.date, until: input.date }));
  initial.searchParams.set("time_increment", "1");
  initial.searchParams.set("limit", "200");

  const seen = new Set<string>();
  const rows: Array<{ row: InsightRow; spend: number }> = [];
  let next: URL | null = initial;
  while (next) {
    const remainingMs = input.deadline - Date.now();
    if (remainingMs <= 0 || seen.size >= MAX_PAGES_PER_LEVEL) {
      throw new Error("meta_parent_spend_pagination_bound");
    }
    if (next.origin !== META_GRAPH_ORIGIN || next.pathname !== path || seen.has(next.href)) {
      throw new Error("meta_parent_spend_invalid_pagination");
    }
    seen.add(next.href);

    const response = await fetchWithTimeout(next.href, {
      cache: "no-store",
      redirect: "error",
    }, { timeoutMs: remainingMs, label: "Meta parent spend" });
    if (!response.ok) throw new Error("meta_parent_spend_provider_error");

    const envelope = await response.json() as { data?: unknown; paging?: { next?: unknown }; error?: unknown };
    if (envelope?.error || !Array.isArray(envelope?.data) || envelope.data.length > 200) {
      throw new Error("meta_parent_spend_invalid_response");
    }
    for (const row of envelope.data as InsightRow[]) {
      if (
        row?.account_id !== input.accountId.slice(4) ||
        row.account_currency !== input.currency ||
        row.date_start !== input.date ||
        row.date_stop !== input.date
      ) {
        throw new Error("meta_parent_spend_scope_mismatch");
      }
      rows.push({ row, spend: readProviderSpend(row.spend) });
    }
    const cursor = envelope.paging?.next;
    if (cursor != null && (typeof cursor !== "string" || !cursor)) {
      throw new Error("meta_parent_spend_invalid_pagination");
    }
    next = cursor == null ? null : new URL(cursor);
  }
  return rows;
}

/**
 * Reporting-only observation. It cannot stand in for an authoritative Meta
 * slice, and is only returned when the provider's three parent levels agree.
 */
export async function readMetaParentSpendReport(input: {
  accountId: string;
  token: string;
  currency: string;
  timeZone: string;
  date: string;
  mismatch: AdMismatchReceipt | null;
}): Promise<MetaParentSpendReport | null> {
  const request = { ...input, deadline: Date.now() + REQUEST_BUDGET_MS };
  const [accountRows, campaignRows, adsetRows] = await Promise.all([
    fetchDatedSpendRows("account", request),
    fetchDatedSpendRows("campaign", request),
    fetchDatedSpendRows("adset", request),
  ]);
  if (accountRows.length !== 1 || accountRows[0].spend <= 0 || campaignRows.length === 0 || adsetRows.length === 0) {
    return null;
  }
  const accountSpend = accountRows[0].spend;
  const campaigns = new Map<string, MetaParentSpendReport["campaigns"][number]>();
  for (const { row, spend } of campaignRows) {
    const id = entityId(row.campaign_id);
    if (campaigns.has(id)) return null;
    const name = typeof row.campaign_name === "string" ? row.campaign_name.trim() : "";
    campaigns.set(id, { id, name: name || id, spend });
  }
  const adsetParents = new Map<string, string>();
  const adsetSpendByCampaign = new Map<string, number>();
  for (const { row, spend } of adsetRows) {
    const id = entityId(row.adset_id);
    const campaignId = entityId(row.campaign_id);
    if (adsetParents.has(id) || !campaigns.has(campaignId)) return null;
    adsetParents.set(id, campaignId);
    adsetSpendByCampaign.set(campaignId, (adsetSpendByCampaign.get(campaignId) ?? 0) + spend);
  }
  const orderedCampaigns = [...campaigns.values()].sort((left, right) => right.spend - left.spend);
  if (
    !spendWithinTolerance(accountSpend, orderedCampaigns.reduce((sum, campaign) => sum + campaign.spend, 0)) ||
    !spendWithinTolerance(accountSpend, [...adsetSpendByCampaign.values()].reduce((sum, spend) => sum + spend, 0)) ||
    orderedCampaigns.some(({ id, spend }) => !spendWithinTolerance(spend, adsetSpendByCampaign.get(id) ?? 0))
  ) {
    return null;
  }

  const receipt = input.mismatch;
  const receiptStillApplies = receipt &&
    spendWithinTolerance(accountSpend, receipt.sourceSpend) &&
    !spendWithinTolerance(receipt.sourceSpend, receipt.adSpend) &&
    !spendWithinTolerance(accountSpend, receipt.adSpend);
  if (!receiptStillApplies) {
    const adRows = await fetchDatedSpendRows("ad", request);
    const ids = new Set<string>();
    let adSpend = 0;
    if (adRows.length === 0) return null;

    for (const { row, spend } of adRows) {
      const id = entityId(row.ad_id);
      const campaignId = entityId(row.campaign_id);
      if (ids.has(id) || adsetParents.get(entityId(row.adset_id)) !== campaignId) return null;
      ids.add(id);
      adSpend += spend;
    }
    if (spendWithinTolerance(accountSpend, adSpend)) return null;
  }

  return {
    date: input.date,
    currency: input.currency,
    timeZone: input.timeZone,
    readAt: new Date().toISOString(),
    accountSpend,
    campaigns: orderedCampaigns,
  };
}
