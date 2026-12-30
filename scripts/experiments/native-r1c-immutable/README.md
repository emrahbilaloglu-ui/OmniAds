# R1c immutable component storage: owned PostgreSQL research only

Not a migration, runtime reader, registration, permission grant, release, or retirement plan. This is a deliberately isolated synthetic schema. It does not use existing customer data, application environment, connection URLs, source tables or production infrastructure. It does not change R1b, its authority checks, or existing inline records.

## Run and scope

Install the repository's locked dependencies. Set `EPHEMERAL_PG_BIN_DIR` to a PostgreSQL 16 binary directory under your control and run:

```sh
EPHEMERAL_PG_BIN_DIR=/path/to/pg16/bin node scripts/experiments/native-r1c-immutable/run.cjs
```

The runner checks the version, creates a fresh temporary cluster with loopback-only ephemeral port/auth and no Unix socket, verifies database/role/IP/port for each fixture, and stops/removes its own cluster. It does not use a supplied database URL. Four thousand rows per case are generated independently for sharing 1, 2, 12, 16, 20, 50, including high-precision numeric lineage, explicit null blockers and varied nontrivially compressible synthetic payloads. The lineage is a **synthetic** typed JSONB projection, not the actual native 27-field persisted schema, and no runtime claim follows from it.

## Trust and identity

- The object primary key is `(tenant, digest)`. A controlled registration hashes the canonical exact JSONB text once for each unique submitted component, verifies shape and digest, and on conflict compares exact canonical text rather than silently substituting. Canonical encoding, schema version and engine identity remain required in a real design. PostgreSQL JSONB text is not the original archived wire text.
- A separately captured frozen source receipt identifies tenant, evaluation, synthetic lineage, component digest, binding version. The append function recomputes that binding and inserts the immutable receipt plus evaluation in one statement/transaction. The evaluation FK identifies the complete receipt tuple (tenant, eval, binding, object digest); the receipt has a tenant-bound FK to the object. Reads do keyed joins, not per-ad rehashing of the full original pair. Missing relationship returns REFERENCE_UNAVAILABLE and SQL NULL, not an empty/default decision. The batch compares original canonical text in SQL; Node JSON parsing is not used to prove arbitrary-precision equality.
- Non-login writer function owner has only needed SELECT/INSERT, fixed search path, no application table DML for the caller. Non-login erasure owner has only SELECT/DELETE and a separately callable fixture erasure function; immutable triggers refuse update/delete/truncate except that exact deletion role. Readers use role-scoped views and cannot SELECT underlying objects directly. The fixture writer is a trusted cross-tenant *service* role, not tenant-facing authorization. The lookup of a real tenant principal and exact append rights still requires the application's existing access checks.
- A trusted new producer must bind the actual original source projection before normalization; a trusted restore must use the **independently authenticated archived original** (with exact full source row, historical schema and absence markers) to compute/compare the expected identity. Passing an expectation from the same untrusted incoming reference is not independent evidence. A coherent rewrite by a privileged DB owner, disabled trigger/replication, lying approved producer, or compromised frozen receipts is outside the trust bound; this design is not superuser tamper immunity. No runtime activation without independent privilege/trigger/constraint audit, restrictive role membership, authenticated writer and restore gates, schema-versioned full persisted lineage and R1b's strict dual-inline/reference-only behavior.
- The FK and immutable receipt guards stop missing, partial and swapped pointer operations under normal privileges; the fixture deliberately creates invalid records only by privileged trigger bypass in rollback-only synthetic tests to confirm the read refuses broken relationships. It cannot detect a coherent privileged mutation of object bytes behind an unchanged digest without independent integrity verification. A bounded receipt/sample/integrity audit can be an **additional** detector, not authority or permission to retire originals. Hash unique objects from a batch's distinct tenant/digest keys during verified restore/periodic diagnosis; bind each row from the canonical original at write/restore. Do not recompute all JSON per ad read, but do not relax original content authentication where required.
- Cross-tenant equal component bytes remain separate rows, never deduplicated across businesses. The erasure test deletes exactly one synthetic tenant's normalized rows, receipts then objects in dependency order under an isolated role, verifies the other tenant's equal digest remains, and rolls back. This is NOT the complete real erasure ledger or archive-copy erasure workflow. Real retirement, erasure and restore require all FK/inventory/readiness/owner/replica/archival and legal gates. An erased tenant must never be restored merely because a copy exists.

## Growth and activation decision

The new reference-only allocation includes the full normalized table, its indexes/TOAST, binding table and unique composite index, and component table. Coexistence is entire unchanged inline allocation plus entire reference allocation, not reclaimed space. A mixed writer may choose reference-only for sufficiently large, provably shared components *only after* all R1/R2 release gates. Keep inline if sharing is one, unknown, payload is small/highly compressible, or verified amortized allocation is uncertain. Use same-tenant distinct canonical pair digest counts in a bounded already-materialized write batch plus measured compressed object/receipt/index costs; do not assume future duplicates or use an average across tenants. A conservative future gate requires measured positive margin after metadata and WAL/lock overhead, not merely two references. No opportunistic conversion or deletion of historical inline records.

This case compares warm 1,000-row full payload reads (including local PG wire transfer and Node JSON parse), plus SQL EXPLAIN ANALYZE executor kernel (not full wire serialization), 30 alternating repetitions after six warmups. Allocation is after VACUUM ANALYZE in this disposable cluster. WAL delta covers the normalized batch transaction only, not end-to-end migrations, archive/replica traffic or production workload. Results vary with hardware and cache. The contention case deliberately holds an uncommitted same-object insertion and checks a bounded lock timeout + retry after rollback. Lock timing is not a capacity/production forecast.

R1c is not a substitute for current-source/action authority or R1b all-reader proof. Required future work: real full native schema and exact stable canonical lineage/clock encoding, all runtime reader adapters and explicit authority refusal, application principal and least-privilege role enrollment, actual independent restore against both archival copies and intact source, tenant erasure registration incl copies, bounded contention and load tests, additive DDL rollback/physical capacity admission, coexistence monitoring and independently measured eligible reclamation. No new write/runtime activation or physical capacity claim is made here.

## Measured snapshot

See the recorded JSON below (owned PG16.16; no production data). It is reproducibility evidence, not a performance threshold, capacity credit, or savings projection.

| Share | Inline bytes | Ref-only bytes | Coexistence bytes | Client p50/p95 inline ms | Client p50/p95 ref ms | Executor p50/p95 inline ms | Executor p50/p95 ref ms | Ref write ms | Ref WAL bytes |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 14983168 | 17358848 | 32342016 | 32.216/61.108 | 40.647/99.921 | 1.084/2.136 | 5.341/19.633 | 1725 | 16532008 |
| 2 | 14983168 | 11436032 | 26419200 | 31.943/81.332 | 34.131/47.87 | 1.145/2.452 | 4.226/9.203 | 1749 | 11187192 |
| 12 | 14983168 | 6529024 | 21512192 | 67.067/132.178 | 74.246/129.342 | 1.676/9.866 | 6.633/16.567 | 747 | 6747792 |
| 16 | 14983168 | 6275072 | 21258240 | 51.242/164.816 | 47.576/160.989 | 1.216/5.522 | 5.694/30.738 | 1282 | 6519336 |
| 20 | 14983168 | 6119424 | 21102592 | 32.264/125.013 | 41.3/81.166 | 1.137/3.019 | 4.286/12.849 | 941 | 6387264 |
| 50 | 14983168 | 5750784 | 20733952 | 32.646/58.436 | 37.107/59.011 | 1.006/2.843 | 3.859/6.387 | 867 | 6067328 |

All six cases matched all 4,000 frozen canonical source rows (24,000 total). Additional fixture assertions: writer direct update denied; writer direct delete denied; writer direct truncate denied; cross tenant object FK; exact frozen receipt append with numeric precision; writer cannot erase; same tenant swapped digest; swapped lineage; cross tenant; wrong object digest; owner accidental mutation guard; broken reference refused; missing receipt refused; missing object refused; reader tenant scope; tenant scoped erasure rollback leaves shared digest in other tenant; bounded duplicate registration lock refusal 510ms; retry after concurrent writer rollback yields one object.

Full measured JSON (including relation breakdown):

```json
[
  {
    "share": 1,
    "rows": 4000,
    "unique": 4000,
    "sizes": [
      {
        "relname": "binding_receipt",
        "bytes": "1138688"
      },
      {
        "relname": "inline",
        "bytes": "14983168"
      },
      {
        "relname": "normalized",
        "bytes": "4284416"
      },
      {
        "relname": "object",
        "bytes": "11935744"
      }
    ],
    "inline": 14983168,
    "ref": 17358848,
    "coexistence": 32342016,
    "writeMs": 1725,
    "wal": "16532008",
    "latency": {
      "inline": {
        "p50": 32.216,
        "p95": 61.108
      },
      "ref": {
        "p50": 40.647,
        "p95": 99.921
      },
      "serverInline": {
        "p50": 1.084,
        "p95": 2.136
      },
      "serverRef": {
        "p50": 5.341,
        "p95": 19.633
      }
    },
    "negatives": [
      "writer direct update denied",
      "writer direct delete denied",
      "writer direct truncate denied",
      "cross tenant object FK",
      "exact frozen receipt append with numeric precision",
      "writer cannot erase",
      "same tenant swapped digest",
      "swapped lineage",
      "cross tenant",
      "wrong object digest",
      "owner accidental mutation guard",
      "broken reference refused",
      "missing receipt refused",
      "missing object refused",
      "reader tenant scope",
      "tenant scoped erasure rollback leaves shared digest in other tenant",
      "bounded duplicate registration lock refusal 510ms",
      "retry after concurrent writer rollback yields one object"
    ]
  },
  {
    "share": 2,
    "rows": 4000,
    "unique": 2000,
    "sizes": [
      {
        "relname": "binding_receipt",
        "bytes": "1138688"
      },
      {
        "relname": "inline",
        "bytes": "14983168"
      },
      {
        "relname": "normalized",
        "bytes": "4284416"
      },
      {
        "relname": "object",
        "bytes": "6012928"
      }
    ],
    "inline": 14983168,
    "ref": 11436032,
    "coexistence": 26419200,
    "writeMs": 1749,
    "wal": "11187192",
    "latency": {
      "inline": {
        "p50": 31.943,
        "p95": 81.332
      },
      "ref": {
        "p50": 34.131,
        "p95": 47.87
      },
      "serverInline": {
        "p50": 1.145,
        "p95": 2.452
      },
      "serverRef": {
        "p50": 4.226,
        "p95": 9.203
      }
    },
    "negatives": []
  },
  {
    "share": 12,
    "rows": 4000,
    "unique": 334,
    "sizes": [
      {
        "relname": "binding_receipt",
        "bytes": "1138688"
      },
      {
        "relname": "inline",
        "bytes": "14983168"
      },
      {
        "relname": "normalized",
        "bytes": "4284416"
      },
      {
        "relname": "object",
        "bytes": "1105920"
      }
    ],
    "inline": 14983168,
    "ref": 6529024,
    "coexistence": 21512192,
    "writeMs": 747,
    "wal": "6747792",
    "latency": {
      "inline": {
        "p50": 67.067,
        "p95": 132.178
      },
      "ref": {
        "p50": 74.246,
        "p95": 129.342
      },
      "serverInline": {
        "p50": 1.676,
        "p95": 9.866
      },
      "serverRef": {
        "p50": 6.633,
        "p95": 16.567
      }
    },
    "negatives": []
  },
  {
    "share": 16,
    "rows": 4000,
    "unique": 250,
    "sizes": [
      {
        "relname": "binding_receipt",
        "bytes": "1138688"
      },
      {
        "relname": "inline",
        "bytes": "14983168"
      },
      {
        "relname": "normalized",
        "bytes": "4284416"
      },
      {
        "relname": "object",
        "bytes": "851968"
      }
    ],
    "inline": 14983168,
    "ref": 6275072,
    "coexistence": 21258240,
    "writeMs": 1282,
    "wal": "6519336",
    "latency": {
      "inline": {
        "p50": 51.242,
        "p95": 164.816
      },
      "ref": {
        "p50": 47.576,
        "p95": 160.989
      },
      "serverInline": {
        "p50": 1.216,
        "p95": 5.522
      },
      "serverRef": {
        "p50": 5.694,
        "p95": 30.738
      }
    },
    "negatives": []
  },
  {
    "share": 20,
    "rows": 4000,
    "unique": 200,
    "sizes": [
      {
        "relname": "binding_receipt",
        "bytes": "1138688"
      },
      {
        "relname": "inline",
        "bytes": "14983168"
      },
      {
        "relname": "normalized",
        "bytes": "4284416"
      },
      {
        "relname": "object",
        "bytes": "696320"
      }
    ],
    "inline": 14983168,
    "ref": 6119424,
    "coexistence": 21102592,
    "writeMs": 941,
    "wal": "6387264",
    "latency": {
      "inline": {
        "p50": 32.264,
        "p95": 125.013
      },
      "ref": {
        "p50": 41.3,
        "p95": 81.166
      },
      "serverInline": {
        "p50": 1.137,
        "p95": 3.019
      },
      "serverRef": {
        "p50": 4.286,
        "p95": 12.849
      }
    },
    "negatives": []
  },
  {
    "share": 50,
    "rows": 4000,
    "unique": 80,
    "sizes": [
      {
        "relname": "binding_receipt",
        "bytes": "1138688"
      },
      {
        "relname": "inline",
        "bytes": "14983168"
      },
      {
        "relname": "normalized",
        "bytes": "4284416"
      },
      {
        "relname": "object",
        "bytes": "327680"
      }
    ],
    "inline": 14983168,
    "ref": 5750784,
    "coexistence": 20733952,
    "writeMs": 867,
    "wal": "6067328",
    "latency": {
      "inline": {
        "p50": 32.646,
        "p95": 58.436
      },
      "ref": {
        "p50": 37.107,
        "p95": 59.011
      },
      "serverInline": {
        "p50": 1.006,
        "p95": 2.843
      },
      "serverRef": {
        "p50": 3.859,
        "p95": 6.387
      }
    },
    "negatives": []
  }
]
```
