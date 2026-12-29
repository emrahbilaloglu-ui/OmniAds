# Native decision component storage: evidence and staged design

Status: exploration only. No production DDL, writer, switch, archive retirement,
capacity-credit grant, or storage-budget change accompanies this document.

## Why address component content, not generation identity

Native evaluations are deliberately immutable run evidence. A new run with
new calibration/source-publication context can create a new evaluation even
when the verdict is unchanged. Earlier versions repeated complete hashes;
newer versions frequently retain different input lineage. D129 same-slot
reuse remains conditional on exact input/context/evidence/snapshot parity.
D132 records real context changes and shows why weakening those comparisons
would hide evidence. The 03:00/15:00 scheduled slots are not a license to ignore
a new authoritative source publication. Preserve all timestamps, materialized
inputs, per-evaluation identity, hashes, current pointer, and run receipts.

Measured production investigation found 10.96 million evaluations and large
TOAST/index allocations. Indexed bounded samples show dozens of revisions for
one ad/day with the same complete output and prior hysteresis across changing
input evidence even under the newer engine. This is repeated component
storage, independently of whether revision identities must remain distinct.

## Reproducible owned PostgreSQL experiment

Run `scripts/experiments/native-decision-component-storage-prototype.ts` on an
empty disposable PostgreSQL 16 database named `native_component_fixture`,
with username `fixture` and a high loopback-only port. Supply the explicit
`NATIVE_COMPONENT_FIXTURE_DATABASE_URL`. It creates only transaction-scoped
temporary synthetic tables; it refuses other endpoints or database names.
The experiment has two tenants, 400 synthetic ads each, twenty revisions per
ad, new clocks/input hashes/provenance and identical output/prior per ad.
There are 16,000 immutable evaluations, 800 content objects, 800 inline rows
and 15,200 reference rows. Hash, lineage, timestamps, identity and PostgreSQL
JSONB textual bytes (including arbitrary precision numeric) must match exactly.
It checks tenant-scoped FK, inline/reference XOR, content digest, immutable
objects, duplicate insertion exact bytes and logical restored-table equality.
A legacy exporter cannot treat a null inline component as an empty component.

Two actual PG16.16 runs (including the expanded logical restore check) allocated:

| Relation | Heap | Indexes | Total including TOAST |
|---|---:|---:|---:|
| Inline evaluations | 16,384,000 | 4,423,680 | 74,031,104 |
| Mixed/ref evaluations | 32,768,000 | 4,423,680 | 39,919,616 |
| Tenant component object | 73,728 | 90,112 | 2,457,600 |

Expanded temporary-table restore reproduced every evaluation and object row
and the same tenant FK closure; legacy inline-only rows remained 800.
Combined 42,377,216 vs 74,031,104 bytes (42.8% reduction in this synthetic
workload; no input or lineage loss). Heap allocation increases while duplicated
TOAST decreases. **This is not a production estimate.** Actual JSON
compressibility, duplicate frequency, index/FK design, retention and heap
fill factors can materially change the result. Existing table allocations do
not shrink when new writes are normalized.

## Candidate R1: expand and read only

Use a tenant-scoped immutable object key, never cross-business deduplication.
An object contains the complete PostgreSQL JSONB pair
`{decision_output,prior_hysteresis}`; digest the exact PostgreSQL UTF-8 JSONB
text (version the codec), not JavaScript numbers or lossy canonicalization.
A new nullable no-default reference plus composite tenant/digest FK permits
legacy inline rows and new reference rows, never hybrid/missing components.
A same-digest conflict must re-read and compare the full object bytes before
attaching any evaluation. Disagreement fails closed; no last-writer-wins and
no mutation of a content object.

Before introducing a reference writer, inventory **all** direct readers and
their exact projection: current/historical evaluation queries, detail
drilldowns, action/authority gates, calibration/hysteresis reads, evidence
download, audit, migration/verification, pin closure, native archival,
restore, and tenant erasure. Extend the existing native retained-reader
ledger; use one same-tenant resolved view/adapter with explicit unknown/missing
object refusal and exact prior/output data. Verify mixed legacy and reference
generations with read-only, full-row parity, stable identities/hashes,
arbitrary precision numerics and authorization. Existing inline rows stay
inline. Native archive old format must explicitly refuse references until a
versioned format inventories the exact referenced objects, full original and
FK closure. Prove both private package copies independently decrypt and
restore objects and evaluations in correct order, full byte-identical
readback, current/historical API parity, and existing old-format archive
compatibility. Cross-tenant erasure must not touch another tenant's objects;
same-tenant shared objects remain pinned until all owned historical/current
references and archives are proven covered by the existing exact erasure
authority. Do not add independent garbage collection or implicit cascade.

This proposed R1 requires schema and all-reader review plus real PG migration
from zero/upgrade, archive/restore, erasure and action-governance seams before
deploy. Even additive DDL must pass existing storage and physical admission;
the current database refusal is not a permit. No reference writer or default
activation in R1. The prototype SQL is not an application migration and the
logical temporary-table restore does not prove native archive compatibility.

## Candidate R2: new reference writes only

Only after the exact compatible R1 image and independent restore/read
acceptance is proven, consider a default-off writer release. Within the
existing immutable evaluation transaction, compute/re-read the tenant object
with bound digest and attach via composite FK; preserve previous exact
evaluation, context, cut snapshot, calibration receipt, run and input
evidence hashes. Prove retries, collisions, concurrency, stale writes,
rollback, old inline reads and missing-reference refusal. Compare observed
natural generation rates and physical relation allocations under the
unchanged guard. No bulk historical rewrite, no forced provider or decision
run, no clock stripping, no reactivation through the scheduling fence.

Converting historical inline generations needs a different reviewed operation;
more importantly, the existing finite native cold archive supports only the
current authoritative engine. Legacy engines need their own original
schema/hash/reader/restore invariants before any eligibility expansion. Never
raise the finite cap, bypass proofs, infer reusable physical credit from
TOAST/index/dead bytes, or erase retained history to solve capacity.

## R1 implementation dependency map (baseline f2c065f6)

The existing `docs/architecture/native-retained-reader-ledger.json` has 84
entries and is the authoritative raw native relation inventory. Do not shrink
it to the direct component-column grep: `SELECT *`, `to_jsonb(row)::text`,
schema inventories and dynamically assembled SQL are intentional physical
readers. The following narrower map describes the release-critical changes:

| Boundary | Existing implementation | Work required before any reference row |
|---|---|---|
| Additive schema + catalog | `ad-evaluation-schema.ts`, `evaluation-store.ts`, `lib/migrations.ts`, `lib/migration-verification.ts` | Follow D142 `native-campaign-context-storage.ts`: short 500ms lock bound, metadata check before locks, no column default/rewrite, NOT VALID tenant FK and representation check when safe; inline NOT NULL stays during R1 for old images. Exact digest, codec, object-shape and bounded byte length; catalog proof of actual trigger/function and permissions. Schema readiness must refuse missing or counterfeit metadata. |
| Exact live evidence | `app/api/creatives/decision-engine-v3/evidence/route.ts` SELECT at ~238/240, input/output hash validation at ~327/330, response ~736/737 | Resolve both components from the single same-tenant pair, preserve existing canonical input/decision verification; invalid/missing pair returns the existing evidence refusal, not a fabricated object. Retain original timestamps and lineage. |
| Decision workspace | `lib/meta/decisions-workspace-read-model.ts` blockers at ~4775 and ~5808 | Resolve the pair in PostgreSQL once per evaluation/lookup; only project blockers, not the whole payload. Explicit storage validity must fail authority if reference missing/invalid. An invalid SQL NULL must never normalize to an empty blocker list. Prove current workspace, creative briefing, capped/pre-cap lanes, historical selection and action posture unchanged for valid rows. |
| Offline verification | `scripts/creative-decision-center/native-ad-account-aov-authority-replay.ts` (~846–970, later validators), `native-ad-natural-wave-operational-verifier.ts` (~593), `scripts/audits/d078-hard-action-recompute.ts`, `meta-decisions-creatives-acceptance-core.ts` | Update closed SQL projection (including all prior source-snapshot/evaluation/input-hash predicates) and preserve exact checks. Fixtures that intentionally insert legacy inline rows remain inline. |
| Immutable producer + reuse | `evaluation-store.ts` typed insert (~1489–1511 / 1577–1599), normalized payload (~2000); `jobs/ad-decisions-job.ts`, `jobs/native-decision-reuse.ts`, `native-job-evaluation-selection.ts`, `native-job-snapshot-selection.ts` | R1 does not change writer or reuse identity. R2 same transaction, exact object insert/conflict verification, FK and publication commit; no changes to hashes/slots/context IDs, no dedup across tenant, no shortcut for different evidence. |
| Archive contract + history | `native-evidence-archive.ts` contract/table enum, manifest verifier and reader dispatch; `native-reference-archive-segments.ts`, `native-historical-archive.ts`, `native-tenant-catalog.ts`, `native-tenant-catalog-store.ts`, worker packaging | Existing inline, reference core and reference segmented v1 contracts stay byte-compatible. A new explicit contract must include pair-object table, key/codec/digest, segment membership mapping, complete closure, per-row bytes and historical response pair resolution. Verify old manifest versions and fail-closed unknown versions. Do not synthesize a newer physical row JSON by adding absent keys to old archived bytes. |
| Capture, restore, retirement and pins | `scripts/native-storage-batch/{capture,restore,retire,rw-unit-inventory,common}.ts`; `native-evaluation-context-unit.ts`, `native-archive-pin-census.ts`, `native-calibration-parent-archive.ts`, `native-cold-lifecycle/*` | Physical rows are compared as exact PostgreSQL `to_jsonb(row)::text`, not only reconstructed hashes. Extend new-contract shared roots alongside D159 campaign objects. Capture full unique tenant object keys from selected refs, both copies; validate private restores with objects before evaluation FK children; compare exact restored raw and logical bytes, retained foreign roots and all prepared/commit/readback gates. Keep old readers and original receipt format. No retirement merely because pair is compact. |
| Erasure and database role authority | `lib/business-deletion.ts` table inventory and exact immutable-trigger whitelist, `business-deletion-native-evaluations.ts`, `business-deletion-reference-indexes.ts`, `business-archive-erasure.ts`, `native-tenant-erasure.ts`, `native-cold-erasure.ts` | New table is tenant-bound and only existing authenticated erasure workflow may remove owned objects after dependent refs and cold archive erasure proofs; add exact new trigger identity and bounded FK reverse lookup evidence (separately admit actual index build). Preserve all foreign/shared objects; no GC, deletion cascade, owner-membership bypass, or relation-level permission expansion. |
| Scope ledgers and tests | `native-retained-reader-ledger.json`, native cold inventory + installer, cumulative release manifest; native campaign-context/storage/reference archive/erasure seams and database migration gates | Add exact new files and role classification, verify current read paths and archive packaging, real PG from zero and upgrade, storage-reader and producer fixtures, hostile tenant/unknown codec/missing object/shape/digest/rollback/concurrency, exact old archived bytes + new archive end-to-end. Independent Claude and CI exact head; never repin an unreviewed authority change. |

### Safe sequencing and existing historical footprint

1. Code-only R1a: exact storage codec and SQL resolver, shape/digest/conflict
   verification and owned PG schema/reader seam patterned after D142; no
   canonical migration or writer callsite until the reader and erasure proof
   boundary is ready.
2. R1b: compatible migration plus all-read-path conversion, native archive
   contract and cold/private restore, erasure catalog/FK guard, strict ledgers
   and actual PG seams. Runtime stays inline. This is independently
   reviewable, but not deployable through the current capacity refusal or an
   old cold source-review pin.
3. R2: exact new writer transaction and flag, audit every direct legacy
   caller and require all web/worker/reader images compatible before allowing
   a new reference; verify native generation closure and observed allocations.
   A no-op or declined admission never creates objects.
4. Existing history: first complete engine-version-specific lossless archive
   proof for the high-volume v7/v11/v18 retained originals (current cold
   selector accepts only v20), with exact format-specific hash semantics,
   lineage, selected pinned descendants, independent multi-copy restore +
   readback, owner membership, non-authority historical presentation and
   source-intact hold handling. Only later ask for a separate bounded capacity
   admission and reviewed retirement of *live physical copies* after durable
   archive equivalence; user history remains available. Do not run retirement
   against existing customer rows on the strength of this prototype.
5. Direct in-place historical normalization is not the immediate recovery
   path: PostgreSQL creates new heap/TOAST versions and WAL, with current
   logical and physical fence already refused. Even if logical hashes remain
   equal, physical archive receipts and row bytes change. A future batch
   normalization must preserve existing raw original receipts through
   separately reviewed canonical physical/logical representation and prove
   bounded shadow-copy/WAL peak, rollback and archive restoration before any
   update. No broad UPDATE, vacuum full, index drop, retention deletion or
   capacity increase. New writes saving space does not by itself reclaim
   allocated historical heap/TOAST.

### Why not coalesce source publications right now?

`native-ad-scheduled.ts` explicitly reopens a successful slot for newly
committed evidence. `decisions-workspace-read-model.ts` chooses latest
terminal generation and rechecks age; `decision-pipeline-health.ts` checks
generation age, manifest and operational health; `execution-safety.ts` checks
computed age, lineage/config and current preflight. These are valuable gates,
but they do not by themselves prove that the decision's selected authoritative
source-publication identity equals the latest selected source. A deferred
rerun could still present a previous job as latest-success and fresh.
A bounded coalescing experiment would first need an explicit source-selection
identity/epoch check at both serving and submit, including stale cache
revalidation, genuine late correction tests, hard deadline, and immediate
invalidation for incomplete/missing or target/account authority change.
Without that proof, do not change the existing slot invalidation contract.

### Executable R1a codec proof (experiments only)

`scripts/experiments/native-decision-components-codec.ts` defines the
experimental versioned PostgreSQL text codec and closed SQL pair/shape/blocker
read expressions. It is not imported by application runtime. All references
bind tenant, content digest and explicit encoding; object payloads are exactly
two object-valued keys, with a checked exact UTF-8 byte length and 2MiB
experimental bound. Missing, mixed, unknown codec, foreign tenant and
malformed sources yield SQL NULL, not an invented empty object. The blocker
projection explicitly distinguishes SQL NULL/unavailable, an actual empty
array and a nonempty exact array. NULL must be an authority refusal, not a
default to [] in a future adapter.

The revised owned PG16.16 seam exercises these expressions both on valid
mixed inline/ref tables and deliberately hostile unconstrained fixture rows.
Exact lineage and component JSONB bytes retain zero mismatches; logical
restore closure, immutable objects, invalid digest/tenant/representation
refusal and duplicate existing-byte comparison remain verified. With the
added codec and byte-length columns the synthetic object relation is
2,498,560 bytes (heap 114,688, indexes 90,112), total normalized including
objects 42,418,176 vs 74,031,104 original, a 42.7% synthetic reduction.
No production storage claim. R1b still needs actual native schema migration,
all live read and action-authority integration, new archive contract, exact
native restore and existing tenant erasure boundaries. Keep production
inline writer untouched; this source experiment is not an activation.
