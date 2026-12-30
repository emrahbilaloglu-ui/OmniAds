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

## Owned verification

`ADSECUTE_EPHEMERAL_ONLY_NATIVE_PUBLICATION_SEAM=1 npm run test:migrations-from-zero`
runs the publication seam after the real deployment migration entry point.
The normal migrated database suite includes it. The test database is a
disposable loopback PostgreSQL 16 cluster. No provider request is needed.
