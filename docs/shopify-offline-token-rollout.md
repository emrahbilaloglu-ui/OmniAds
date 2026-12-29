# Shopify expiring offline tokens — staged release

Shopify's [migration guide](https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens)
requires expiring offline Admin API tokens for the public app deadline. This is independent of IP allowlist / anomalous traffic investigation. A healthy historical sync is not evidence of compliance.

## Gate 1: deploy compatibility before rotating anything

- Apply the additive database migration first, including the three pending context fields,
  provider credential refresh expiry and encrypted-secret verification.
- Keep SHOPIFY_EXPIRING_OFFLINE_TOKENS_ENABLED=false initially. No existing permanent credential is exchanged automatically by normal API reads, worker tasks, or flag changes.
- Check no duplicate connected shop IDs exist; reconcile owner decisions rather than merging or deleting connections. Confirm the exact installation and app identity.
- On an approved development store, test a direct connection and pending onboarding; inspect only the presence of encrypted access/refresh fields and both expiry timestamps.
- Verify ordinary API read, worker read after renewal, concurrent two-process renewal,
  reconnect boundary, expired refresh, and lost/uncertain migration response.
- Verify all remaining Admin API callers, including operational scripts outside the repo, have the new credential path. Do not expose secrets or use arbitrary scripts with copied permanent tokens.
- Only after reviewed staging evidence should the issuance flag become true. This changes new OAuth authorization-code exchanges only; separate authorization is required for each existing installation exchange.
- After any expiring credential has been issued, rolling back to the older legacy-only binary is **not** a safe recovery strategy; retain a compatible build. Never turn off Admin API token expiry enforcement or reset merchant credentials solely as a rollback shortcut.

## Gate 2: one exact existing installation

A read-only preflight using the deployed runtime, never this cloud checkout:
```sh
node --import tsx scripts/shopify-offline-token-migrate.ts --business-id=<id> --shop=<canonical.myshopify.com>
```

Check status, generation, credential presence, both expiry fields, and `connections = 1`.
Do not migrate an installation with ambiguous ownership, an incomplete or unexpected credential, or active onboarding. Confirm the separate owner approval for that exact shop.
The operator can then request apply with the **exact** recorded `--expected-generation=<generation>:connected` and
`--apply --confirm-invalidation=<same canonical shop>` on the same command.
No bulk mode exists.

Shopify permanently invalidates the original offline token on this exchange. If the response/commit is uncertain,
do not overwrite the original stored subject token, create a new connection, refresh a partially saved pair,
or change the expected target. Shopify documents recovery by repeating the same migration request with original
token/client credentials within seven days, until the issued pair is refreshed or otherwise retired.
If recovery is not eligible, arrange an approved merchant reauthorization instead. Review the provider's response
through authorized logs without copying credentials. No production exchanges were executed in developing this patch.

## Gate 3: verification

Check Dev Dashboard Logs, separately GraphQL and REST, filtering Offline, non-expiring. Review representative scheduled
worker traffic, not only the OAuth callback. Verify actual returned API version separately. Shopify says its alert may
remain for up to 14 days after last non-compliant request. Do not claim compliance until the live evidence supports it.
Enable Dashboard enforcement only after approved operational verification.
