import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareNativePublicationWithCalibration,
  NATIVE_PUBLICATION_OBSERVATION_CONTRACT,
  NATIVE_PUBLICATION_SURFACES,
  nativePublicationReceiptsEnabled,
  type NativePublicationObservation,
} from "../../jobs/native-publication-authority";

const observed: NativePublicationObservation = {
  contractVersion: NATIVE_PUBLICATION_OBSERVATION_CONTRACT,
  status: "observed",
  fingerprint: "a".repeat(64),
  surfaces: NATIVE_PUBLICATION_SURFACES.map((surface) => ({ surface, finalized: 14, absent: 75, provisional: 1, invalid: 0 })),
};
const selected = {
  providerAccountRefId: "physical-account-1", providerAccountId: "act_1", batchId: "selected-batch",
  batchInputManifestHash: "b".repeat(64), sourceManifestHash: "c".repeat(64), batchCellSetHash: "d".repeat(64),
};
const batch = {
  provider_account_ref_id: selected.providerAccountRefId, provider_account_id: selected.providerAccountId,
  batch_id: selected.batchId, input_manifest_hash: selected.batchInputManifestHash,
  generation_content_hash: "e".repeat(64), source_manifest_hash: selected.sourceManifestHash,
  cell_set_hash: selected.batchCellSetHash, source_publication: observed,
};

afterEach(() => vi.unstubAllEnvs());

describe("native decision publication receipt comparison", () => {
  it("keeps producer capture off without the exact opt-in value", () => {
    vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED", undefined);
    expect(nativePublicationReceiptsEnabled()).toBe(false);
    vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED", "1");
    expect(nativePublicationReceiptsEnabled()).toBe(false);
    vi.stubEnv("ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED", "true");
    expect(nativePublicationReceiptsEnabled()).toBe(true);
  });

  it("matches the exact same-account selected batch and detects an in-place publication change", () => {
    expect(compareNativePublicationWithCalibration(observed, selected, [batch])).toBe("matched");
    const changed = { ...observed, fingerprint: "f".repeat(64) };
    expect(compareNativePublicationWithCalibration(changed, selected, [batch])).toBe("publication_changed");
  });

  it.each([
    ["legacy metadata", undefined],
    ["missing receipt", [{ ...batch, source_publication: undefined }]],
    ["duplicate receipt", [batch, batch]],
    ["foreign physical ref", [{ ...batch, provider_account_ref_id: "physical-account-2" }]],
    ["different selected batch", [{ ...batch, batch_id: "old-batch" }]],
    ["different cell set", [{ ...batch, cell_set_hash: "f".repeat(64) }]],
    ["different source manifest", [{ ...batch, source_manifest_hash: "f".repeat(64) }]],
    ["v1 observation with an equal-looking digest", [{ ...batch, source_publication: { ...observed, contractVersion: "native-selected-publication.v1" } }]],
    ["v2 pointer-only observation with an equal-looking digest", [{ ...batch, source_publication: { ...observed, contractVersion: "native-selected-publication.v2" } }]],
    ["unknown contract", [{ ...batch, source_publication: { ...observed, contractVersion: "unknown" } }]],
    ["missing surface proof", [{ ...batch, source_publication: { ...observed, surfaces: observed.surfaces.slice(1) } }]],
  ])("does not certify %s", (_, stored) => {
    expect(compareNativePublicationWithCalibration(observed, selected, stored)).toBe("calibration_unverified");
  });

  it("keeps unavailable publication and missing selected calibration distinct", () => {
    expect(compareNativePublicationWithCalibration({ ...observed, status: "unavailable", fingerprint: null }, selected, [batch]))
      .toBe("source_unavailable");
    expect(compareNativePublicationWithCalibration(observed, null, [batch])).toBe("calibration_unverified");
  });
});
