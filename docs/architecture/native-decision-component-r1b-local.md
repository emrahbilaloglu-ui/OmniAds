# Native decision component read compatibility

This experiment extends the R1a codec on top of source revision `0fc79af2`.
It runs on an owned PostgreSQL 16 instance with synthetic fixtures. The normal
reader, writer, permissions, migrations and archive contracts stay unchanged.

## Reproduce

Install the repository's locked Node dependencies. Run
`python3 scripts/experiments/run-native-decision-component-r1b-fixture.py` from
the repository root. Set `EPHEMERAL_PG_BIN_DIR` if needed. The script creates a
new loopback cluster and pins both database environment values to that cluster.

The test runs the existing Creative detail evidence SQL and a candidate
projection of that same SQL. It compares the complete PostgreSQL JSONB text
projection, including the decision and input hashes, snapshot and context
lineage, prior state, arbitrary-precision numbers and UTF-8. Dual inline + reference preserves the exact inline bytes, never substitutes the
object. With available side proof, tenant, codec, pair digest and independent
versioned original persisted-field binding must agree. With absent side proof
(ref, object or binding absent), the candidate may preserve an intact legacy
inline projection only when no contradictory evidence exists; it explicitly
marks legacy_inline_reference_unavailable and grants no reference, archive or
retirement authority. The existing actual legacy detail validator must still
establish original hash/lineage/authority; the experimental projection is not
a replacement. Present mismatches refuse and a reference-only row requires the
complete bound proof, never fallback.

The V1 binding lists all 27 current persisted evaluation fields explicitly,
including source lineage IDs, exact JSONB components, typed date, campaign
reference hex and finite UTC microsecond evaluated/created clocks. A named
selected-field schema and binding version participate in the digest. The
fixture observes original inline bytes independently before reference storage;
a swapped same-tenant object/pointer or altered noncomponent field refuses.
Time zone/DateStyle and an unrelated additive nullable column do not change
this selected typed projection; changed microsecond clock or unknown version
refuses. This is NOT a full physical archive row digest or proof of actual
durable immutable catalog/side-binding trust; historical raw-row bytes continue
to be checked separately.

The actual unchanged detail GET rejects missing/swapped pairs (409).
A candidate workspace projection independently extracts blocker-key presence
and the original SQL blocker value before the existing parser. Explicit JSON
null is a valid no-blocker verdict (actual engine output normalized by the
real canonical codec); [] and valid arrays remain distinct from an absent
key/pair or malformed data, which refuse. The production workspace reader is
not modified or registered by this fixture.

The historical test opens the frozen legacy fixture with the real audit
reader. That fixture has no decision component pair and the local projector
refuses to invent one. A separate synthetic pair is packed as tenant-scoped
PostgreSQL text and rehydrated with identity and digest checks against the independently frozen full
original synthetic row. A valid different pair, altered Ad/remainder, or wrong
digest refuses before the audit reader. Both versions
are fed through the same archive audit reader and compared for exact
evaluation, provenance and historical authority. This proves the local
projection and the old reader. It does not define a new durable archive format
or make unsupported production encodings eligible.

## Local measurements

The following timings are single-reader, warm, in milliseconds. Each detail
row uses 20 measured calls after three warmups. The bounded 960-row projection
kernel uses eight measured calls after three warmups. Network, provider and full HTTP latency
are outside the measurement.

| Path | p50 | p95 |
| --- | ---: | ---: |
| Current detail, inline | 2.641 | 9.909 |
| Current detail, reference projection | 5.748 | 54.561 |
| Frozen legacy audit | 2.918 | 14.298 |
| Historical audit, synthetic inline pair | 2.566 | 4.284 |
| Historical audit, restored synthetic pair | 2.092 | 3.114 |
| Historical local projection before audit | 0.352 | 0.541 |
| 960-row inline blocker projection | 8.116 | 23.617 |
| 960-row verified reference projection kernel | 298.922 | 327.296 |

These are synthetic cloud observations, not production latency. The reference
projection kernel incurs significant per-row hash overhead (about 37x median
in this fixture); actual workspace performance, immutable binding strategy
and admission must be separately proven before any runtime activation.
No optimization or runtime registration is approved here.

The 960-row coexistence fixture uses two synthetic tenants, 40 Ads per tenant,
12 changing revisions per Ad and 80 distinct exact pairs, plus an independent
full-row binding per revision. Bytes are measured by PostgreSQL. The TOAST column includes the TOAST relation and its
indexes. The total includes auxiliary forks and is the authoritative sum.

| Relation | Main heap | Main indexes | TOAST total | Total |
| --- | ---: | ---: | ---: | ---: |
| Inline rows | 172,032 | 57,344 | 5,726,208 | 5,980,160 |
| Reference rows | 98,304 | 57,344 | 8,192 | 188,416 |
| Shared pair table | 16,384 | 16,384 | 516,096 | 573,440 |
| Independent frozen row binding | 131,072 | 57,344 | 8,192 | 221,184 |

The additional representation occupies 983,040 bytes. Coexistence accounts
for 6,963,200 bytes before any inline bytes could be retired. These temporary
tables do not measure durable row WAL, replicas, concurrent lock hold times,
vacuum debt or physical reclaim. A permanent build requires separate headroom
for index creation, WAL and rollback. A nullable column with no default is
still visible in the old archive's PostgreSQL row JSON and schema check.

## Remaining release gates

1. Keep the existing evaluation row and inline writer intact in the first
   expansion. Evaluate an empty tenant-bound sidecar with no default, backfill
   or activation, bounded locks and an exact schema readiness check. The
   current evaluation table lacks a two-column unique key for the proposed
   tenant/evaluation pair. Establish a reviewed composite binding, independent immutable original row digest
   authority (the fixture cannot prove a real immutable trust anchor), and
   actual index cost before any such FK or sidecar writer.
2. Use the full 84-entry retained-reader ledger. Convert the workspace native
   blocker projection and other consumers to the exact pair while preserving
   NULL refusals. Register component table references in the detection guard
   and prove current and historical HTTP/worker parity under both schemas.
3. Freeze old archive format/DDL and reject new referenced rows in its capture
   path. Introduce separately versioned capture and private restore for the
   exact referenced set, with immutable tenant/codec/digest and original raw
   row coverage. Compare PostgreSQL schema/FKs/bytes across both original
   copies and the independent replica. Preserve original clocks and versions.
4. Keep erasure within its existing tenant-owned workflow. The fixture proves
   that a foreign tenant sharing the digest keeps identical bytes and that
   deleting the shared object before its own references and frozen row bindings
   is refused. The real
   sequence still needs tested schema/trigger admission, tenant-leading and
   reverse-FK indexes, both archive copies and replica erasure, and re-add on
   the actual migrated schema. No component GC or cascade follows this test.
5. Keep all writer flags off until the separately reviewed capacity, producer,
   erasure and archive gates pass. Existing source-publication invalidation
   remains authoritative for scheduling. Physical release and rollback have
   separate acceptance gates.

The strict migrated seam runner now expects 14 evidence SQL tests (previously 4).
Only that owned-fixture consumer entry and its derived cold inventory/installer
pin are repinned; no live reader/selection/pin/retirement policy changed. The
experimental runner creates a disposable high-port PostgreSQL 16 cluster with
minimal isolated environment and does not load production DB credentials.
