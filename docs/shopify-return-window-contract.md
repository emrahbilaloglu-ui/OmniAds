# Shopify return-window contract refusal

The 2026-04 Admin GraphQL [QueryRoot](https://shopify.dev/docs/api/admin-graphql/2026-04/objects/QueryRoot)
has a singular `return(id: ID!)`, not a root `returns(first:, after:, sortKey:, query:)`
connection. [Return](https://shopify.dev/docs/api/admin-graphql/2026-04/objects/Return)
has `createdAt` and `closedAt`, not `updatedAt`. Both are schema mismatches
in the previous `ShopifyCommerceReturns` operation. A missing operation is
not a measured zero; no network request is needed to determine this.
Provider log errors can be explained by the invalid request, not by a
merchant's actual number of returns. This patch is not a compliance or
reinstatement claim.

The independent return-updated window now refuses locally. Numeric sync
counters remain rows written, with `returnsSyncReason` and
`returnsWindowMeasured` distinguishing incomplete data. We do not advance
return coverage/cursors when refused; independently successful order
history can continue. Existing return records are not erased. Previously
retained success or unavailable receipts cannot certify coverage, even before a
new sync records a refusal. Order financial readiness is reported separately;
existing validated order/ledger routes still serve financial facts under their
original trust gates. Unmeasured return counts and their trends are unavailable.
The financial refund facts are independently obtained from the order
payload and remain unchanged; nonfinancial return-event coverage must
not be read as complete.

Follow-up design: [Order.returns](https://shopify.dev/docs/api/admin-graphql/2026-04/objects/Order#field-Order.fields.returns)
is supported and paginated. Before it can replace the return-updated
window, prove that all relevant return transitions are captured by an
order-update scan (including late changes to old orders), fully page
nested returns, and establish explicit replay/coverage semantics. Another
candidate is return webhooks plus a separately proven historical
reconciliation. Do not substitute createdAt, closedAt or parent Order.updatedAt
for Return.updatedAt without a contract and exact coverage proof. Audit
formerly claimed coverage before issuing new readiness receipts. Deploy
only with normal CI/review; no provider calls or production state changes
were used in this repair. Run the real PostgreSQL migration/coverage seam
(`npm run test:migrations-from-zero`) before release: its return-refusal fixture
checks that the refusal marker is written while the retained bounds/cursors
remain unchanged and cannot alter order coverage.

Return-topic webhook delivery acknowledgement and order refresh are not proof
of a measured return transition. The legacy repair-intent status vocabulary
(pending/processed/failed) does not distinguish partial or unsupported
entity reconciliation; do not use its processed receipt as return coverage.
A dedicated terminal capability status should be designed with the webhook
repair lifecycle before changing that vocabulary or retry behavior.
