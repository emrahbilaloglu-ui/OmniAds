# Native decision publication observation

Native calibration and decision runs can record the exact active Meta daily
publication metadata visible to their own repeatable-read transaction. The
producer option `ENGINE_V3_NATIVE_PUBLICATION_RECEIPTS_ENABLED` defaults off.
This change adds no database schema or deployment setting.

## Receipt and limits

The source fingerprint binds the selected business and physical Meta account,
the as-of date, and 90 calendar dates for each of `campaign_daily`,
`adset_daily` and `ad_daily`. It includes active pointer and slice identities,
account-manifest/run lineage, validation status and proof, and row counts. An
absent day and a provisional day are explicit. A verified zero-row slice
counts as finalized. Any invalid chain, an unresolved account binding, or a
surface without finalized coverage yields no fingerprint. An invalid timezone
cannot enter the date conversion. An observed fingerprint can include sparse
coverage or a partially published day. Consumers still need the existing
completeness and coherence proofs before granting authority.

An unchanged republish advances clocks without changing the fingerprint. A
new slice, a manifest rebind, or changed proof can invalidate the fingerprint
without changing counts. The digest applies to publication metadata. Facts and
configuration can change independently and retain their existing gates.

`native-selected-publication.v2` hashes the canonical JSONB array of manifest
proof fields once per distinct selected manifest in the same statement. The
materialized result serves all three surfaces. The outer digest retains day,
surface, pointer, slice and manifest identity, slice proof and the manifest
digest. Manifest ownership, date and cutoff filter before hashing. A pointer
that names an inadmissible manifest still enters the classifier and fails its
proof. The work scales with the bytes of distinct eligible manifests and the
bounded set of 270 surface-days.

`native-selected-publication.v3` also requires the daily warehouse rows that
the calibration and decision jobs read to belong to the active published
slice. The observation counts each selected account's rows at campaign,
ad set and ad grain for each of the 90 days. Every finalized slice needs its
exact staged row count and run ID, both business and account identities, the
manifest timezone, finalized and passed state, and fact clocks no later than
the slice publication. Campaign and ad set scans include rows that a legacy
physical-key calibration join could see despite conflicting text ownership.
An empty slice with a published zero count is valid. Missing or partial rows,
contradictory ownership, and unexpected rows on absent or provisional slices
make the observation unavailable.

Campaign and Ad Set Today views can store parent rows without a source run,
source snapshot or finalization timestamp. On the open day in the verified
account timezone, an absent or provisional parent slice can ignore a row with
that shape, the exact account and business binding, and the Today view's
finalized/passed defaults. A same-date Ad under the same account and business
keeps a parent in the census when the entity key matches either daily join.
This includes Ad rows the jobs would exclude by state or cutoff. The separate
scheduled campaign-context producer reads campaign daily rows through the
last closed day. Ad rows, closed dates and finalized slices retain their full
census. A previously observed V3 fingerprint keeps the same encoding.

The counts and ownership checks run inside the same statement and transaction
snapshot as publication observation. They use one aggregate per bounded
account, date and surface. A fresh dispatch proof repeats the account scope.
The check proves published row ownership and clocks. Mutations that preserve
those fields need their own proof before activation. The audited configuration
repair and `scripts/meta/link-click-repair-backfill.ts` can update daily
facts in place. The link-click repair guards its pre-image and source snapshot
but changes `link_clicks` while retaining the run ID and row clocks, so V3
cannot detect the metric change. Activity lookups before the 90-day evidence
window also need their own proof.

V1 and V2 receipts stay in their original history. Current authority requires
matching V3 calibration and decision receipts. Producer receipt capture must
precede any separate rollout of the enforcement switches. Older receipts
produce the unverified result even if their digest strings match.

Calibration writes `source_publication` on the account's existing immutable
batch receipt after capturing the observation in its source transaction. A
successful decision writes `source_publication_receipts` alongside existing
hydration receipts. The decision compares against the selected physical
account and complete calibration batch, using its exact batch/input/source/
cell-set identities within the same repeatable-read transaction. A later
successful run may attest a reused immutable calibration batch. A different
batch, duplicate, malformed or legacy calibration receipt, or unavailable or
changed publication produces a diagnostic refusal. A canonical reuse attempt
does not create a new publication receipt. Rollback can disable the producer
option and continue reading earlier rows.

An SQL error during the opt-in observation follows the producer's existing
rollback path. Any later activation needs a measured query budget and a
policy for diagnostic timeouts.

## Optional read enforcement

`ENGINE_V3_NATIVE_PUBLICATION_READ_GATE_ENABLED` defaults off. With the gate
armed, the Creative Decisions, Workspace and Briefing readers compare the
current publication in a single statement with the exact current generation,
its matched calibration receipt and the selected account's persisted snapshot
ownership. The immutable calibration batch, its recorded hashes and the cells
actually linked to the snapshots must agree. Every closed provider-local day
in the 90-day range needs all three finalized surfaces from a single manifest.
A provisional open day is valid evidence of provisional state. The existing
manifest, age, tenant and execution gates all still apply.

The typed refusal distinguishes unavailable source proof, unverified stored
lineage and a changed fingerprint. Existing snapshots can still explain the
decision in review-only mode. A successful publication check never upgrades a
decision that another gate has held. A legacy receipt cannot earn authority
from the current pointers. Current detail requests bind the clicked job,
snapshot, evaluation, physical account and both hashes, and recheck the source
after reading the persisted evidence. Explicit historical lookups retain their
archive contract.

While the read gate is armed, Workspace and Inbox bypass their authority
caches regardless of the job marker. Workspace and Briefing check again after
their request fan-out and before building the decision response. A publish
committing after the final read will be visible to the next request. Already
rendered browser data remains a historical observation until refetched.

## Optional action enforcement

`ENGINE_V3_NATIVE_PUBLICATION_ACTION_GATE_ENABLED` defaults off. Preflight
binds the clicked native snapshot and evaluation to their stored physical
account, job and input and decision hashes. The pending audit claim evaluates
the same proof inside its INSERT statement. The automation proposal projection,
queue and claim check source publication for native Ad decisions. Proposal
claims retain the stored lineage and its existing idempotency key. Stale open
proposals can be withdrawn without reassigning their history to a newer decision.
An entity-only legacy decision key withholds its Ad status dispatch descriptor
while the action gate is armed. The operator must open the exact current
decision to obtain its bound request.

Claim and dispatch checks require a fresh Read Committed observation. Single,
bulk and scheduled status dispatches check the exact proof again after the live
provider read and durable attempt intent, immediately before the Meta POST.
A refusal stops the POST and is recorded as a database-only failure. The
decision-origin path preserves the existing operator, role, currency, mutation
and idempotency checks. Unrelated operator, rule, budget and launch intents keep
their existing authority boundaries.

The database statement observes the data committed when it starts. A
publication can still commit between the final check and remote dispatch. A
true cross-system ordering guarantee would require a separately reviewed
account-level barrier shared with every publisher. Activation also requires
proof of real account coverage and query budgets. Canonical reuse, natural
sync progress and capacity must be qualified before changing cadence.

## Optional scheduled calibration revalidation

`ENGINE_V3_NATIVE_CALIBRATION_PUBLICATION_GATE_ENABLED` defaults off and
requires producer receipt capture. It can veto an otherwise reusable
calibration. The scheduler binds the same successful calibration run it
selected for the current slot, checks the complete batch and its hashes, then
compares each selected physical account's three-surface publication in one SQL
statement. An unavailable observation, an older contract, duplicate receipts
or a mismatch yields a reuse refusal. The existing source repair, target,
slot, selection, failure and empty-to-populated checks continue to apply.

Storage savings depend on a separate, proven generation reuse policy. The
existing producer can finish canonical reuse before capturing publication
evidence, and a calibration batch replay keeps the existing decision retry
cooldown. Same-account reconnect and configuration changes require their own
evidence. A persistent proof failure can keep calibration eligible for further
attempts. Validate those paths, account-local close boundaries and query cost
before activating this gate or reconsidering cadence.

## Owned verification

`ADSECUTE_EPHEMERAL_ONLY_NATIVE_PUBLICATION_SEAM=1 npm run test:migrations-from-zero`
runs the publication seams after the real deployment migration entry point.
The normal migrated database suite includes both. The producer fixture runs
the calibration and decision jobs through the actual Today warehouse writes
and the current evidence GET. It also checks unpublished replacement and a
new Ad that makes the open parent rows reachable after the provider
preflight GET. The intercepted dispatch refuses before POST. The test
database is a disposable loopback PostgreSQL 16 cluster.

Add `ADSECUTE_EPHEMERAL_BENCHMARK_NATIVE_PUBLICATION=1` to compare pinned V2
and current V3. The benchmark alternates 15 warm observations per version
and reports p50, p95, actual PostgreSQL plan rows and buffers. It seeds real
synthetic warehouse rows and varies manifest metadata sizes. Production
latency, a full account rollout budget and bulk dispatch latency remain
separate measurements.
