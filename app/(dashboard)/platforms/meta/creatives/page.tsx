/**
 * Compatibility shim for `/platforms/meta/creatives` (WP-27A).
 *
 * The legacy body is preserved verbatim at `./legacy-page` and mounted
 * unchanged whenever the canonical UI is not being presented — which is what
 * makes `ZERO_BASE_UI_MODE=off` a rollback rather than a redeploy. Every other
 * decision, and the ordering that keeps it safe, lives in one module.
 *
 * @see lib/zero-base/compatibility-page.tsx
 */
import { compatibilityPage } from "@/lib/zero-base/compatibility-page";
import { getSessionFromCookies } from "@/lib/auth";
import { readMetaGateRefusal } from "@/lib/meta/release-gate-guard";
import {
  readMetaClientGalleryMintBusinessIds,
  readMetaClientGalleryMintRefusal,
} from "@/lib/meta/client-gallery-mint";
import LegacyBody from "./legacy-page";

// The shim reads the session before deciding, so this segment is never static.
export const dynamic = "force-dynamic";

async function CreativeLegacyBodyWithMintScope() {
  const shareMintRefusalReason = readMetaGateRefusal("publicShareMint")?.message ?? null;
  // A deployment without scoped gallery minting does not need a session lookup
  // just to render the compatibility body.
  const activeBusinessId = shareMintRefusalReason && readMetaClientGalleryMintBusinessIds().length
    ? (await getSessionFromCookies().catch(() => null))?.activeBusinessId ?? null
    : null;
  const galleryMintRefusalReason = readMetaClientGalleryMintRefusal(activeBusinessId);

  return (
    <LegacyBody
      galleryMintBusinessId={galleryMintRefusalReason === null ? activeBusinessId : null}
      galleryMintRefusalReason={galleryMintRefusalReason}
      shareMintRefusalReason={shareMintRefusalReason}
    />
  );
}

export default compatibilityPage("/platforms/meta/creatives", CreativeLegacyBodyWithMintScope);
