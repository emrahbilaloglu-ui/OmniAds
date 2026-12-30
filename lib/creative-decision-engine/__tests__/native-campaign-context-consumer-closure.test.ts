import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/** Column-level literal consumer ledger, including the two operator readers
 * omitted from the older table-level ledger. This is not transitive/live census. */
const ledger = [
  ["app/api/creatives/decision-engine-v3/evidence/route.ts", "reader", 5],
  ["lib/creative-decision-engine/ad-evaluation-schema.ts", "ddl", 2],
  ["lib/creative-decision-engine/evaluation-store.ts", "inline-reference-writer-schema", 14],
  ["lib/creative-decision-engine/jobs/ad-decision-outcomes-job.ts", "reader", 4],
  ["lib/creative-decision-engine/native-campaign-context-storage.ts", "central-accessor-ddl", 4],
  ["lib/migrations.ts", "ddl", 2],
  ["scripts/audits/d078-lattice-seed.ts", "fixture", 1],
  ["scripts/creative-decision-center/native-ad-account-aov-authority-replay.ts", "reader", 5],
  ["scripts/creative-decision-center/native-ad-natural-wave-operational-verifier.ts", "reader", 2],
  ["scripts/ephemeral-postgres-migrations-check.ts", "fixture", 3],
  ["scripts/ephemeral-postgres-native-ad-decision-seam.ts", "fixture", 2],
  ["scripts/ephemeral-postgres-native-ad-fact-ownership-seam-child.ts", "fixture", 1],
  ["scripts/ephemeral-postgres-state-history-compaction-seam-child.ts", "fixture", 1],
  // Owned temporary-table round-trip only; never a native reader or authority.
  ["scripts/experiments/native-legacy-stored-row-pg-seam.ts", "owned-synthetic-stored-row-fixture", 1],
  ["scripts/experiments/native-decision-components-codec.ts", "owned-experimental-binding-projection", 1],
  ["scripts/experiments/native-legacy-cold-pg-seam.ts", "owned-legacy-cold-fixture-seed", 1],
  ["scripts/manual-cut-refusal-seam.ts", "fixture", 1],
  ["scripts/native-archive-production-schema-seam.ts", "fixture", 1],
  ["scripts/native-calibration-parent-archive-seam.ts", "fixture", 1],
  ["scripts/native-campaign-context-storage-seam.ts", "fixture", 5],
  ["scripts/native-publication-authority-seam.ts", "fixture", 1],
  ["lib/creative-decision-engine/native-campaign-context-writer.ts", "immutable-object-writer-ddl", 16],
  ["scripts/native-campaign-context-writer-seam.ts", "fixture", 3],
  ["lib/creative-decision-engine/native-campaign-context-archive.ts", "historical-original-storage-validator", 2],
  ["scripts/generate-native-reference-worker-fixture.ts", "fixture", 2],
  ["scripts/native-reference-archive-seam.ts", "fixture", 2],
] as const;
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (["node_modules", ".next", "archive", "__tests__"].includes(entry.name)) return [];
    const full = join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : /\.(?:tsx?|mts|cts)$/.test(entry.name) && !entry.name.includes(".test.") ? [full] : [];
  });
}
function validate(actual: Map<string, string>): string[] {
  const expected = new Map(ledger.map(([path, role, count]) => [path, { role, count }]));
  const issues: string[] = [];
  for (const [path, content] of actual) {
    const count = (content.match(/\bcampaign_context_json\b/g) ?? []).length;
    if (!count) continue;
    const declared = expected.get(path as typeof ledger[number][0]);
    if (!declared || count !== declared.count) issues.push(`${path}: unclassified/changed column references`);
    if (declared?.role === "reader" && (!content.includes('nativeCampaignContextSql("evaluation")') ||
      /\b(?:evaluation|ev|e)\.campaign_context_json\b/.test(content))) issues.push(`${path}: raw native SQL read`);
    if (declared?.role === "owned-synthetic-stored-row-fixture" &&
        (!content.includes('assert.equal(url.hostname,"127.0.0.1")') ||
         !content.includes('assert.equal(url.pathname,"/native_legacy_fixture")') ||
         !content.includes("CREATE TEMP TABLE legacy_evaluation") ||
         !content.includes("CREATE TEMP TABLE restored_evaluation") ||
         /\b(?:engine_v3_ad_decision_evaluations|DATABASE_URL|getDb)\b/.test(content)))
      issues.push(`${path}: owned fixture must not read native runtime tables or configuration`);
    if (declared?.role === "owned-experimental-binding-projection" &&
        (!content.includes("experimentalOriginalBindingSql") ||
         /\b(?:SELECT|engine_v3_ad_decision_evaluations|DATABASE_URL|getDb)\b/.test(content)))
      issues.push(`${path}: experimental binding expression must not become a live SQL reader`);
    if (declared?.role === "owned-legacy-cold-fixture-seed" &&
        (!content.includes('openOwnedLegacyDb(source,"source",marker)') ||
         !content.includes("NATIVE_LEGACY_COLD_SOURCE_FIXTURE") ||
         /\b(?:DATABASE_URL|getDb)\b/.test(content)))
      issues.push(`${path}: historical cold seed requires exact owned fixture boundary`);
    if (declared?.role === "historical-original-storage-validator" &&
        (!content.includes('originalJsonbMemberText(raw, "campaign_context_json")') ||
         /\bSELECT\b/.test(content))) issues.push(`${path}: archive must validate copied original bytes without live SQL`);
  }
  for (const [path] of ledger) if (!actual.has(path)) issues.push(`${path}: declared source missing`);
  return issues;
}
describe("campaign context column consumers", () => {
  const actual = new Map(["app", "components", "lib", "scripts"].flatMap(root => sources(join(process.cwd(), root)))
    .map(path => [relative(process.cwd(), path), readFileSync(path, "utf8")] as const));
  it("accounts for active column references and all four native readers", () => expect(validate(actual)).toEqual([]));
  it("a new raw reader fails closure", () => {
    const changed = new Map(actual); changed.set("lib/new-undeclared-native-reader.ts", "SELECT campaign_context_json FROM engine_v3_ad_decision_evaluations");
    expect(validate(changed)).toContain("lib/new-undeclared-native-reader.ts: unclassified/changed column references");
  });
  it("a raw read introduced in a declared reader also fails", () => {
    const changed = new Map(actual), path = "app/api/creatives/decision-engine-v3/evidence/route.ts";
    changed.set(path, changed.get(path)! + "\nSELECT evaluation.campaign_context_json;");
    expect(validate(changed)).toContain(`${path}: raw native SQL read`);
  });
  it("outcomes fail closed rather than manufacture an empty context", () => {
    const content = actual.get("lib/creative-decision-engine/jobs/ad-decision-outcomes-job.ts")!;
    expect(content).toContain("campaignContext: requireNativeCampaignContext(row.campaign_context_json)");
    expect(content).not.toContain("record(row.campaign_context_json) ?? {}");
  });
  it("an owned stored-row fixture cannot silently become a live native reader", () => {
    const path = "scripts/experiments/native-legacy-stored-row-pg-seam.ts";
    for (const source of [
      actual.get(path)!.replace("CREATE TEMP TABLE legacy_evaluation", "CREATE TABLE legacy_evaluation"),
      actual.get(path)!.replace("CREATE TEMP TABLE legacy_evaluation", "CREATE TEMP TABLE engine_v3_ad_decision_evaluations"),
      actual.get(path)!.replace('assert.equal(url.hostname,"127.0.0.1")','assert.equal(url.hostname,"example.invalid")'),
    ]) {
      const changed = new Map(actual); changed.set(path, source);
      expect(validate(changed)).toContain(`${path}: owned fixture must not read native runtime tables or configuration`);
    }
  });
  it("the experimental binding expression cannot become a live reader", () => {
    const changed = new Map(actual), path = "scripts/experiments/native-decision-components-codec.ts";
    changed.set(path, changed.get(path)! + "\nSELECT * FROM engine_v3_ad_decision_evaluations;");
    expect(validate(changed)).toContain(`${path}: experimental binding expression must not become a live SQL reader`);
  });
  it("the historical cold seed cannot silently pick a runtime database", () => {
    const path = "scripts/experiments/native-legacy-cold-pg-seam.ts";
    const changed = new Map(actual);
    changed.set(path, changed.get(path)!.replace("NATIVE_LEGACY_COLD_SOURCE_FIXTURE","DATABASE_URL"));
    expect(validate(changed)).toContain(`${path}: historical cold seed requires exact owned fixture boundary`);
  });
  it("the historical original-byte validator cannot introduce a live fallback", () => {
    const changed = new Map(actual), path = "lib/creative-decision-engine/native-campaign-context-archive.ts";
    changed.set(path, changed.get(path)! + "\nSELECT payload_json FROM engine_v3_ad_campaign_context_objects;");
    expect(validate(changed)).toContain(`${path}: archive must validate copied original bytes without live SQL`);
  });
});
