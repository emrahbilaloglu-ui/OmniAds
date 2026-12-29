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

## Gates before enforcement or scheduling changes

1. Require identical current publication for every relevant account before
   granting Creative Decisions or Briefing authority. Where legitimate,
   preserve the immutable prior result as a read-only explanation. Carry the
   fresh receipt into the request and cached result identity, and revalidate
   cache hits. Older receipts without proof stay read-only once enforced.
2. Bind the clicked job, snapshot, evaluation and decision hash for Creative
   detail and action preflight. Recheck the exact click in pending action
   claims and in native proposal projection, withdrawal and claim SQL. Compute
   each account/date proof once per operation. Preserve non-native/manual
   and unrelated budget or structure action contracts.
3. Verify the same bound receipt again after the live provider read and
   durable attempt checks, immediately before any decision-origin provider
   POST. Exercise single, bulk and scheduled workflows with mock POSTs. If
   strict serialization is needed, separately review an account-scoped
   publication barrier shared by every relevant writer. A database check
   before remote dispatch cannot guarantee atomicity with that dispatch.
4. Independently qualify receipt-aware canonical reuse, natural source
   refresh and capacity behavior before considering any cadence change.
   Legacy or unverified generations cannot be upgraded from current pointers
   or reconstructed timestamps. The existing ingestion, cadence and capacity
   fences remain independent of this observation.

## Owned verification

`ADSECUTE_EPHEMERAL_ONLY_NATIVE_PUBLICATION_SEAM=1 npm run test:migrations-from-zero`
runs the publication seam after the real deployment migration entry point.
The normal migrated database suite includes it. The test database is a
disposable loopback PostgreSQL 16 cluster. No provider request is needed.
