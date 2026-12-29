# Meta Marketing API write-path qualification (2026-12-29)

**Scope: evidence and acceptance criteria only.** No mutation routes, provider credentials, account capabilities or production settings changed. The separate OAuth change in PR #408 is Graph API, not this Marketing API change.

## Version and source evidence

Meta's [version schedule](https://developers.facebook.com/docs/graph-api/changelog/versions/) lists Marketing v22.0 as expired February 19, 2026, v23.0 June 9 and v24.0 October 6, with v25.0 supported; it also notes Marketing version auto-upgrade from July 29, 2026. Do not infer effective versions or successful writes from a hardcoded URL: the [versioning guide](https://developers.facebook.com/docs/marketing-api/versions) says old calls may fail or be upgraded. Verify provider behavior on an authorized test context, not on merchant ads.

Compared Meta's generated Python SDK contracts by parsing public tag source **22.0.5 and 25.0.3** (not running the SDK):
- Account: [22.0.5](https://github.com/meta/facebook-python-business-sdk/blob/22.0.5/facebook_business/adobjects/adaccount.py) / [25.0.3](https://github.com/meta/facebook-python-business-sdk/blob/25.0.3/facebook_business/adobjects/adaccount.py), methods `create_campaign`, `create_ad_set`, `create_ad`, `create_ad_creative`, `create_ad_image`.
- Campaign: [22.0.5](https://github.com/meta/facebook-python-business-sdk/blob/22.0.5/facebook_business/adobjects/campaign.py) / [25.0.3](https://github.com/meta/facebook-python-business-sdk/blob/25.0.3/facebook_business/adobjects/campaign.py), `api_update`, `get_ad_sets`.
- Ad set: [22.0.5](https://github.com/meta/facebook-python-business-sdk/blob/22.0.5/facebook_business/adobjects/adset.py) / [25.0.3](https://github.com/meta/facebook-python-business-sdk/blob/25.0.3/facebook_business/adobjects/adset.py), `api_update`, `get_ads`.
- Ad: [22.0.5](https://github.com/meta/facebook-python-business-sdk/blob/22.0.5/facebook_business/adobjects/ad.py) / [25.0.3](https://github.com/meta/facebook-python-business-sdk/blob/25.0.3/facebook_business/adobjects/ad.py), `api_get`, `api_update`, `create_copy`.
- Creative: [25.0.3](https://github.com/meta/facebook-python-business-sdk/blob/25.0.3/facebook_business/adobjects/adcreative.py), `api_get`.

For these methods, the generated parameter dictionaries showed **no removed keys or changed parameter types** across these two tags. Campaign objective/status/bid strategy/smart promotion/special-ad-category, ad-set billing/status/bid and ad status enums had no removals. Ad-set optimization added three enum values; existing values remain. This is a static contract check, not proof of account-specific enablement, required-field combinations or response behavior. Do not enable new optional defaults automatically.

## Existing contract gaps (not introduced by v25)

| Repository path | Observed source | Qualification target |
|---|---|---|
| `lib/meta/launch-write.ts#createAdSet` | POST to campaign ID's `/adsets` edge; body already contains campaign_id. | Meta's [campaign adsets v25 reference](https://developers.facebook.com/documentation/ads-commerce/marketing-api/reference/ad-campaign-group/adsets) says that edge does not support create. Generated account `create_ad_set` uses POST `act_{account}/adsets` with campaign_id. |
| `lib/meta/launch-write.ts#createAd` | POST to ad-set ID's `/ads` edge; body lacks adset_id. | Both SDK tags expose ad-set edge as GET only. [Meta ad-account ads v25 reference](https://developers.facebook.com/documentation/ads-commerce/marketing-api/reference/ad-account/ads) documents account POST and adset_id. |
| `lib/meta/launch-write.ts#campaignBody` | Optional campaign-level bid_amount. | SDK create_campaign and campaign update do not list bid_amount; do not silently discard a non-null user-approved bid. Validate budget-owner/bid strategy against provider, reject unsupported cases before creation. |
| `lib/meta/ads-write.ts#uploadAdImageFromUrl` | POST account adimages with url. | SDK create_ad_image in both tags lists bytes and copy_from, not url. Confirm an approved provider-supported path; don't introduce automatic arbitrary URL downloads or weaken token/account guards. |
| `lib/meta/ads-write.ts#duplicateAd` | Manual ad rebuild, cross-account creative reconstruction with object_story_spec / asset_feed_spec / object_story_id / url_tags; target ad created through account edge. | Account creative/ad POST params exist in v25 SDK; preserve PAUSED, exact source/target hierarchy, marker idempotency, policy and receipt checks. No automatic switch to native copies merely because SDK exposes it. |

The read-only `lib/launchpad/meta-validation.ts` uses the same v22.0 URL base and preflights account billing status, pixel, source creative/ad, target hierarchy and policy before authorization. Qualify its selected fields and missing/unavailable responses on the same supported version as any revised write adapter.

## No-live-write fixture acceptance

1. Add endpoint/body fixtures to `lib/meta/launchpad-write-safety.behaviour.test.ts` for account-scoped campaign, ad set and ad creation. Assert trusted account ID and exact parent ID in body, creative ID, PAUSED where requested, preserved budget ownership and allowed enum/amount. Reject unknown/unsupported bid fields without a POST. Require independent exact readback ID/account/parent/status/goal/pixel.
2. Add targeted tests to `lib/meta/ads-write.test.ts` for each status/bid/daily/lifetime budget mutation, manual duplication, cross-account creative reconstruction, pagination and image transfer. Use a fake provider with documented accepted fields. Unknown source material or unsupported image transfer must fail closed before ad creation. Never remove same-account, policy, ownership, marker or ledger checks for a fixture to pass.
3. Run existing `lib/launchpad/meta-validation.test.ts`, `lib/meta/ads-write.test.ts`, `lib/meta/launchpad-write-safety.behaviour.test.ts`, `lib/meta/write-authority-fail-closed.test.ts`, `lib/meta/write-authority-toctou.test.ts`, relevant budget-bid and API launch tests. Kill switch/dry-run must remain zero provider POST; timeout or ambiguous/redirect/rate-limit response must not retry an unsafe POST, and a success response alone must not count. Missing fields, different account/hierarchy, and policy/review conflicts remain hard blockers.
4. Independently review actual endpoint/field contracts and all generated payloads. No production or customer-account mutation. If provider semantics cannot be qualified using an approved non-customer test account/contract, keep that action capability disabled or held under the existing release process; do not claim full compatibility from fixture success. Do not roll back to already-expired versions as a recovery plan.

No active failure or enabled production action was verified from this source review.
