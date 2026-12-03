import { readMetaReleaseGates, type MetaGateEnv } from "@/lib/meta/release-gates";
import { CLIENT_GALLERY_MINT_REFUSAL } from "@/lib/meta/release-gate-copy";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function readMetaClientGalleryMintBusinessIds(env: MetaGateEnv = process.env): readonly string[] {
  const ids = (env.META_CLIENT_GALLERY_MINT_BUSINESS_IDS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase());
  return ids.every((id) => UUID.test(id)) ? ids : [];
}

export function readMetaClientGalleryMintRefusal(
  businessId: string | null | undefined,
  env: MetaGateEnv = process.env,
): string | null {
  if (readMetaReleaseGates(env).publicShareMint) return null;
  if (businessId && readMetaClientGalleryMintBusinessIds(env).includes(businessId.toLowerCase())) return null;
  return CLIENT_GALLERY_MINT_REFUSAL;
}
