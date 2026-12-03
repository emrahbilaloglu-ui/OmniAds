import { describe, expect, it } from "vitest";
import { readMetaClientGalleryMintBusinessIds, readMetaClientGalleryMintRefusal } from "./client-gallery-mint";

const PILOT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECOND = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("Meta client gallery mint pilot", () => {
  it("denies by default and refuses an invalid allowlist", () => {
    expect(readMetaClientGalleryMintRefusal(PILOT, {})).toBeTruthy();
    for (const value of [`${PILOT},*`, `${PILOT},`, PILOT.slice(0, -1), `${PILOT};${SECOND}`]) {
      const env = { META_CLIENT_GALLERY_MINT_BUSINESS_IDS: value };
      expect(readMetaClientGalleryMintBusinessIds(env)).toEqual([]);
      expect(readMetaClientGalleryMintRefusal(PILOT, env)).toBeTruthy();
    }
  });

  it("admits only exact UUIDs, with whitespace and case normalization of the setting", () => {
    const env = { META_CLIENT_GALLERY_MINT_BUSINESS_IDS: `  ${PILOT.toUpperCase()} , ${SECOND} ` };
    expect(readMetaClientGalleryMintRefusal(PILOT, env)).toBeNull();
    expect(readMetaClientGalleryMintRefusal(SECOND, env)).toBeNull();
    expect(readMetaClientGalleryMintRefusal(`${PILOT}extra`, env)).toBeTruthy();
    expect(readMetaClientGalleryMintRefusal(null, env)).toBeTruthy();
  });

  it("keeps the existing global mint override", () => {
    expect(readMetaClientGalleryMintRefusal(PILOT, { META_PUBLIC_SHARE_MINT: "true" })).toBeNull();
  });
});
