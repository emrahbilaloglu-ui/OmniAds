# December 2026 provider version qualification

This change updates endpoint versions, not credentials, provider scopes, ad mutation
authorization, or synchronization schedules. It does not demonstrate production
compatibility. The Shopify expiring-offline-token migration is separate.

## Evidence checked 2026-12-29

- Shopify [release schedule](https://shopify.dev/docs/api/usage/versioning#release-schedule):
  2024-10 and 2025-10 are unsupported; 2026-04 remains supported and is the
  existing shared Admin API target. Review the actual response
  `X-Shopify-API-Version` in an approved development-store read after release.
  The billing query now uses the documented
  [AppPlanV2.pricingDetails](https://shopify.dev/docs/api/admin-graphql/2026-04/objects/AppPlanV2)
  union with its [AppRecurringPricing](https://shopify.dev/docs/api/admin-graphql/2026-04/objects/AppRecurringPricing)
  member. Before enabling new billing flows, validate active subscriptions,
  free plan and test billing on a development store. No live purchase.
- Meta [Graph version table](https://developers.facebook.com/docs/graph-api/changelog/versions/):
  Graph v21.0 expires January 21, 2027; OAuth now uses supported v25.0 consistently
  for authorization, code/token exchange and profile. Validate connect/reconnect
  with an approved non-customer account in staging. No existing grants rotated.
  This is separate from Marketing API retirement; do not infer existing ad
  mutations are qualified. The existing v22.0 constants in
  `lib/meta/ads-write.ts`, `lib/meta/launch-write.ts` and
  `lib/launchpad/meta-validation.ts` require a separate write/validation contract
  review and non-live fixture qualification before any version change.
- Google [schedule](https://developers.google.com/google-ads/api/docs/sunset-dates):
  v23 retires tentatively February 2027, v26 is the current major with tentative
  November 2027 sunset. Reviewed published v24, v25 and v26
  [breaking changes](https://developers.google.com/google-ads/api/docs/release-notes).
  A source search found no executable references under lib/app to the named
  removed enhanced-conversions flag, campaign video suitability, legacy lifecycle
  services, keyword forecast fields, or hotel bid modifier fields. This is not
  proof of every GAQL field/resource combination. Discovery now uses the same
  configured base as reports and advisor; obsolete silent fallbacks are removed.
  Before promotion, qualify same closed time window account discovery (direct
  and manager child), spend/purchases/value/currency/timezone and reporting
  parity against an approved staging account. Validate action schemas with
  fixtures; no live mutation.

## Rollback and release

Existing explicit `GOOGLE_ADS_API_VERSION`, `SHOPIFY_ANALYTICS_API_VERSION`,
and `SHOPIFY_BILLING_API_VERSION` overrides remain supported. Check effective
values in deployed web/worker without dumping environment secrets. A code
rollback restores previous settings but does not renew support for retired APIs;
after sunset use a supported target instead of reverting to expired endpoints.
Run the existing release authority gates and independent review. No provider
requests or production deployment are part of the fixture qualification.
