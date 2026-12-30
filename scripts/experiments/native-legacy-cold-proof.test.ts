import { describe,expect,it } from "vitest";
import { ownedLegacyUrl,eraseOwnedLegacyCopies,openLegacyOwnedCopy } from "./native-legacy-cold-proof";
const fixture={businessId:"00000000-0000-4000-8000-000000000901",jobRunId:"00000000-0000-4000-8000-000000000903",asOfDate:"2026-07-12",engineVersion:"v3-ad-2026-07-18-decision-presentation-hardening-shadow"};
describe("owned historical cold experiment refuses real or unproven operations",()=>{
 it("admits only exact high-port loopback fixture names and role",()=>{
  expect(ownedLegacyUrl("postgresql://fixture@127.0.0.1:24681/native_legacy_cold_source_fixture","source").hostname).toBe("127.0.0.1");
  for(const url of ["postgresql://fixture@db.example.invalid:24681/native_legacy_cold_source_fixture","postgresql://fixture@127.0.0.1:5432/native_legacy_cold_source_fixture","postgresql://postgres@127.0.0.1:24681/native_legacy_cold_source_fixture","postgresql://fixture:secret@127.0.0.1:24681/native_legacy_cold_source_fixture","postgresql://fixture@127.0.0.1:24681/native_legacy_cold_restore_a_fixture","postgresql://fixture@127.0.0.1:24681/native_legacy_cold_source_fixture?host=other"])expect(()=>ownedLegacyUrl(url,"source")).toThrow("OWNED_LEGACY_FIXTURE_ONLY");
 });
 it("cannot erase an unowned directory capability, even with a valid tenant/job tuple",async()=>{
  await expect(eraseOwnedLegacyCopies({path:"/owned-test-invalid",marker:"a".repeat(64)},fixture.businessId,fixture.businessId,fixture,["/owned-test-invalid/a","/owned-test-invalid/b"],"b".repeat(64))).rejects.toThrow("LEGACY_ERASURE_OWNED_CAPABILITY");
 });
 it("cannot accept mismatched encrypted bytes as a historical original",()=>{
  expect(()=>openLegacyOwnedCopy(Buffer.alloc(64),Buffer.alloc(32),fixture,"a".repeat(64),"b".repeat(64))).toThrow("LEGACY_COPY_DIGEST_REFUSED");
 });
});
