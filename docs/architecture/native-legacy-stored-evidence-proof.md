# Legacy native stored evidence: old codec shape and missing mapping proof

Status: isolated source-only experiment. No current archive eligibility,
runtime reader, provider authority, retirement, capacity-credit, deployment
or historical allowlist change. No production or customer data was used.

## Exact historical sources

Original project revisions were fetched by exact SHA and executed in separate
detached worktrees with the current locked tsx loader and no DB, provider or
environment credentials. Each synthetic input comes from that revision's own
evaluation-store.test.ts baseEvaluation() and adEvaluation() identity pattern.
We changed the synthetic engine string to the actual epoch and optionally
supplied the three Shopify evidence slots as null/zero/unavailable. Each
revision's original buildCanonicalEvaluationProvenance and
buildAdCanonicalEvaluationProvenance produced its own full strings and hashes.
These are in-memory synthetic codec outputs, not old production rows or a
complete old-schema database replay.

| Fixture | Exact revision | Native evaluation contract |
|---|---|---|
| v7 baseline | 31950b1a99d38271921e46ae9daa346ab68a9002 | engine-v3-canonical-ad-evaluation.v7 |
| v7 with Shopify | 10491542578a1921b8c989884fea0190df698117 | same v7 |
| v11 | 20165ac32869d0b39232af2721885507bac4ab40 | engine-v3-canonical-ad-evaluation.v11 |

The v7 engine is v3-ad-2026-07-18-decision-presentation-hardening-shadow;
v11 is v3-ad-2026-09-07-held-verdict-authority-shadow. Exact original
canonical-evaluation.ts blob SHAs:
f58fc24d6ae6a185a2f5be4e3c5673cfa160f0a5,
a5082a0c0fe1eaa3bd0c5e26c41667fc47c50756,
c3ea5705e9fc2deedba0ca4c0b9613181da04b4c.
The two v7 evaluation-store.ts blobs are identical
93d5d385355387152d9e122a1f395e88219e05d9; v11 is
408fc1b4162a1648277b6de98f33913b2401af91.

D064 records the July epoch; D091 Round 4 explicitly records v7 labelling two
different hashed field lists (14,340 without Shopify keys, 23 with) and advances
the envelope to v8. The historical v7 normalizer spreads SpendUnitEvidence;
the later optional observedShopifyAov, observedShopifyAovOrderCount and
observedShopifyAovStatus keys participate when present. Absence is not null.
v11 enumerates the projection and excludes those keys and their warnings,
in addition to governed CPA/AOV identity projection. Actual synthetic v7
context hashes differ under the same envelope/engine; v11 does not contain
these three keys even when input included them.

## Material blocker: input mapping is intentionally absent

Both historical exact evaluation-store versions predate the table
engine_v3_ad_decision_input_evidence and do not persist input_evidence_json.
D099 (2026-09-22, DECISION_LOG lines 9635–9650) introduced the mapping for
v12 configEvidence and metricContract, with explicit LEFT JOIN to keep
pre-mapping evaluations visible yet refuse lineage/hash proof. Current
ad-evaluation-schema.ts creates the table; current evaluation-store.ts
inserts the current contract's evidence in the batch and verifies stored
equality. Repository search found no migration backfill of v7/v11 missing
mappings; synthetic fixture inserts are not backfills. The current serving
and evidence API must not change that meaning. Old sources and old hashes
are not permission to manufacture mapping or unknown config/metric provenance.

Current native-evidence-archive.ts requires each evaluation's
(contract_version,input_hash) to match a stored input-evidence row and
explicitly refuses missing legacy evidence. Tests exercise the actual
builder with old-codec shape synthetic components: all three pre-mapping
cases refuse; a v12-labelled missing-mapping structural control also refuses.
A synthetic v12 positive structural control with its own explicit mapping
remains historical-only. That positive is not historical source reconstruction
or proof of v12 codec.

## Future format, separate from existing archive

Consider only a separately versioned historical **stored-row** contract,
not an extension/remapping of existing exact-evidence archive:

- Bind immutable exact source generation, original engine/envelope, captured
  shape or unknown variant, PostgreSQL row text and digest of each source row,
  original catalog/schema, full row-set membership, lineage,
  snapshot/parent/pin closure, original coverage and independent two-copy
  decrypt/restore. Shape alone grants nothing; unknown/unproved version or
  shape vetoes. Do not convert SQL JSONB bytes through JS numbers.
- Persist explicit original mapping availability independently observed in
  a source snapshot. For pre-mapping rows with no matching key, carry
  a negative receipt (key and absence observation), not an empty object or
  synthesized hash payload. Original absence remains absent after restore.
  Unknown or ambiguous availability refuses. No newer-source substitution.
- A new historical-only reader may display original stored output/metadata
  and explicit exact_original_input_evidence_unavailable, while current
  hash/authority proof remains unavailable. Never claim current decision,
  authorize action, pass a current exact-evidence endpoint, or present
  missing data as zero/empty. Keep the existing contract unchanged.
- Version-specific full original capture, current backwards-compatible DDL
  restore, exact parent and foreign references, private duplicate/replica,
  tenant erasure and real historical readback remain unproved. Same-engine
  later distinct-day success remains mandatory absent separate supersession
  proof. Current v20 supported path takes priority. No old allowlist change.

## Executed experimental proof

Fixtures under scripts/experiments/fixtures/native-legacy-*.json preserve
complete old-codec synthetic output and source revisions. The local shape
inspector verifies expected raw digest, recognizes only two exact v7 spend-unit
key lists or v11 projected list and refuses partial/unknown shape. It returns
the original raw string and no archive/current/provider/retirement authority.
Classification does not certify full historical schema, mappings or profiles.

An actual disposable PostgreSQL 16.16 seam stores three historical
codec-derived contexts and evaluation components in narrow synthetic tables,
restores exact original to_jsonb(row)::text through jsonb_populate_record
and compares independently frozen row-set members and SHA/byte strings,
including a synthetic separate arbitrary-precision numeric marker.
All six rows match byte-for-byte; mutated/missing rows refuse, input-mapping
table stays empty. This is narrow PostgreSQL component-roundtrip proof, not
full production schema, whole generation/parent restore, encryption,
legacy archive or retirement proof. No storage savings or production eligibility.
