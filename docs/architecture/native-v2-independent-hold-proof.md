# Source-intact V2 hold: independent proof and restart status

This is an experimental, non-runtime witness. No live credentials, key,
tenant data, membership change, source writes, archive activation, retirement,
deployment, capacity increase or capacity credit are authorized by it.

V2 applies only to the historical published pre-C3
ACTUAL_OWNER_MEMBERSHIP_REQUIRED refusal. An existing non-admin owner
membership is not a missing row; the legacy migration's ON CONFLICT DO
NOTHING preserves its explicit role/status. Do not alter membership. Actual
current zero active-admin matches, visible business, exact original source
build/inventory, expired original deadline and all #413 checks remain
necessary. A repaired owner must not be coerced into V2 eligibility.

## Independent evidence

The existing private verifier checks ciphertext digests in both copies but
decrypts/reassembles the first directory. The experiment invokes it on distinct exact directories and file-level
device/inode sets (regular files, no hardlinks or symlinks, nlink=1,
stable file identities before and after proof), then on reverse order.
Each actual encrypted synthetic copy is independently decrypted/reassembled.
The helper itself opens a fresh, exact loopback fixture-only database
connection, verifies actual role/database/server address and synthetic
provenance, then runs the existing bounded read-only repeatable-read capture
kernel before and after both copy checks. Caller cannot provide archive config
as source proof. Complete config and whole bundle must match independently
recollected source and each other, not just ciphertext hashes. Wrong key,
duplicate/hardlinked/symlinked files, changed source/ciphertext, config/schema
or whole bytes refuse. Actual host/replica independence and operational
source role/authority are not proved by this fixture. A previous historical replica ACK
does not substitute for new proof. No production decrypt is performed.

## Interrupted disposition remains status only

The experiment classifies exact restart observations (not commands).
Compare predecessor unit bytes, original/candidate controller, actual
prepared and pending-prepared absence, session/retirement absence, exact
historical completed outbox or its proved absence, and unchanged V2 receipt.
All statuses, including original_status, require the exact expired published
pre-C3 owner-membership V2 refusal, matching controller failure, owner absent
and workspace visible, actual historical ACK shape and positive restore proof.
Original, predecessor-only, held-but-active/outbox present, held-but-active/
outbox absent, completed hold (controller cleared last) are distinct status
outcomes. Unknown or drifted state refuses. Never automatically retry an
expired unit, re-date, republish, clear an unrelated active pointer, remove
an unverified outbox or treat a hold as archive success. A later genuine
operator disposition needs actual exclusion, independently verified proof,
fresh owner/hidden-state check and separate approval. This prototype has no
production writer or activation entrypoint.

## Owned proof executed

PostgreSQL 16.16 disposable loopback DB, actual full DDL migration and
actual native producer seed (23 earlier and 3 later evaluations), a genuine
collaborator owner, real compact encryption and two private packages,
repeat source capture and byte-exact config, synthetic historical ACK with
actual package file digests, and actual temporary persisted predecessor/
hold/controller restart observations. Missing and stale capacity samples
refused. Full migration subsequently ran with an explicitly marked,
synthetic test-only health payload; this tests DDL behavior and is not a
measurement of the fixture or production disk. The gate remains unchanged.
Wrong key, duplicate directory, hard-linked or symlinked recovery files,
corrupted recovery bytes, actual synthetic source receipt drift, changed predecessor,
prepared/pending ambiguity and controller/outbox drift refused. Successful
classification still reports zero retirement or capacity credit. Existing
#413 tests also passed. Ordinary CI includes the non-network inode/fixture URL
and never-V2 status refusal tests; the actual migrated PostgreSQL experiment
is a separately executed owned manual seam, not automatically run by CI.
No actual independent replica, separate disks/hosts, current production
ownership, live source or real archive retirement was exercised. Distinct
fixture files and inode checks are not infrastructure independence.

For a manually provisioned, freshly migrated, **owned disposable** PG16
cluster, the seam is invoked from the repository root with its exact
loopback fixture URL:

```sh
NATIVE_V2_FIXTURE_URL=postgresql://fixture@127.0.0.1:24681/native_v2_fixture \
  NODE_ENV=test node --import tsx scripts/experiments/native-v2-hold-pg-seam.ts
```

Replace the example high port with the exclusively owned ephemeral port.
The preceding full migration was a distinct test process with
`NODE_ENV=production` against that same owned fixture database only, using
an explicitly synthetic test-only health sample; it was not a production
migration or a capacity override. Keep the real gate unchanged. On macOS
use an owned short temporary directory (for example a fresh mktemp
directory beneath /tmp) as `TMPDIR` to avoid Unix-domain socket path-length
limitations in disposable archive/restore fixtures. The fixture must be
isolated from real environment/configuration and removed after use.

## Capacity recovery boundary

A 14 MiB bare logical margin is not sufficient operating headroom: provider
admission also reserves approximately 1 GiB; physical floor and 512 MiB
reserve remain separate. Existing native MAIN reusable proof and bounded
raw all-visible >=half-free MAIN/TOAST prefix proof may only credit actual
measured bytes within their existing limits. Plain VACUUM of already-dead
rows could create admitted free bytes only if independently measured after
a separately approved finite operation; no blanket VACUUM, FULL, index
drop, deletion, guard change or inferred free-space credit. The durable
route is existing supported v20 finite archive proofs after owner disposition
and fresh reviewed runtime admission, with exact source/file preservation.
No v7/v11 eligibility expansion: old engine and envelope variants require
separate historical codec and restore proof (D091 documents two different
v7 field lists). Neither this experimental hold nor a copied archive
reclaims a single byte.
