# Growth destinations, wave 1

Nine event destinations for commerce and growth teams. A script also checks the seven cohort destinations. Every adapter is in `packages/destinations/src/<dir>/`. Its contract fixtures are in `packages/destinations/fixtures/<type>/`.

The adapters are exported from `packages/destinations/src/growth-wave1.ts` as `GROWTH_WAVE1_ADAPTERS` (a `type -> adapter` record). They are **not yet in `ADAPTERS`**. The integration wave adds them to `packages/destinations/src/index.ts`:

```ts
import { GROWTH_WAVE1_ADAPTERS } from "./growth-wave1.ts";
export * from "./growth-wave1.ts";
export const ADAPTERS = { /* existing */, ...GROWTH_WAVE1_ADAPTERS };
```

## The adapters

| `type` | Vendor API | Consent | Credentials | Test mode |
| --- | --- | --- | --- | --- |
| `tiktok` | TikTok Events API v1.3 `POST /open_api/v1.3/event/track/` | marketing | `access_token` (`Access-Token` header) | sends `test_event_code` when one is configured; otherwise a dry run |
| `pinterest_ads` | Pinterest Conversions API v5 `POST /v5/ad_accounts/{id}/events` | marketing | `access_token` (Bearer) | `?test=true` |
| `snapchat_ads` | Snapchat Conversions API v3 `POST tr.snapchat.com/v3/{pixel}/events` | marketing | `access_token` (Bearer) | posts to `/events/validate` |
| `linkedin_ads` | LinkedIn Conversions API `POST /rest/conversionEvents` (BATCH_CREATE) | marketing | `access_token` (Bearer) | dry run |
| `microsoft_ads` | Microsoft Advertising UET Conversions API `POST capi.uet.microsoft.com/v1/{tag}/events` | marketing | `access_token` (Bearer) | dry run |
| `braze` | Braze `POST {rest_endpoint}/users/track` | marketing, person ordering | `api_key` (Bearer) | dry run |
| `amplitude` | Amplitude HTTP V2 `POST /2/httpapi` (US or EU) | analytics | `api_key` (sent in the body) | dry run |
| `mixpanel` | Mixpanel `POST /import?strict=1` and `POST /engage` (US or EU) | analytics | `service_account_username`, `service_account_secret`, `project_token` | dry run |
| `customer_io` | Customer.io Track API v2 `POST /api/v2/batch` (US or EU) | marketing, person ordering | `site_id`, `api_key` (Basic) | dry run |

A dry run sends no request and returns `dryRun: true`. Each source file's header lists the vendor doc URLs it follows and the date they were cited (2026-12-23).

### What every adapter does

- **Consent.** Each ad adapter skips any event whose effective scope is below `marketing`. Braze, Customer.io, Amplitude and Mixpanel set the category on every action, so the action kit skips it in the same way. A denied `ad_user_data` purpose or GPC lowers the effective scope below marketing, so those events never reach an ad platform.
- **Config.** Every config is a strict Zod schema. Ids that go into a URL path are digits or a fixed id pattern. Endpoints are fixed vendor origins chosen by region; the only operator-supplied host is Braze's. Braze accepts only `https://rest.<instance>.braze.com` or `.braze.eu`, with no path, port or user info. `configProblem()` checks it again when a destination is saved, and `send()` checks it before every request.
- **No secrets in the log.** URLs never carry a token. Each `HttpRecord` keeps a summary of the request (counts, event names, event ids), never the body. Response excerpts and error messages pass through `makeScrubber()`, which covers the credential plus every identifier sent (raw and hashed). Braze and Customer.io can echo profile data that the request did not carry, so they also redact any text shaped like an email address.
- **Money.** Every adapter that sends a value accepts `money: { purchase: legacy | revenue | order_total, refund: legacy | refund }` and applies it through `selectDestinationMoney`. If the mapping needs an amount that the event lacks, the event skips with a reason. It is never sent with the wrong amount.
- **Errors.** 401 and 403 reauth. 408, 429 and 5xx retry, and keep `Retry-After` as `retryAfterMs`. Other 4xx drop. Vendor-specific rules:
  - TikTok answers HTTP 200 with a failure `code` in the body. 40100 retries, auth codes reauth, 5xxxx retries.
  - Pinterest, LinkedIn, Braze, Mixpanel (strict mode) and Customer.io (207) report per-item failures. Only the named items fail.
  - An Amplitude 400 rejects the whole batch. The events it names drop. The others retry, and `insert_id` makes the resend safe.
- **Dedup.** TikTok, Pinterest, Snapchat and Microsoft use `event_id`; LinkedIn uses `eventId`; Amplitude uses `insert_id`. Mixpanel uses `$insert_id`: the event_id when it fits Mixpanel's 36-character rule, otherwise a stable UUID derived from it. Customer.io uses a ULID derived from the event time and event_id. Braze has no dedup key for events or purchases, so those two actions declare `idempotent: false`, and the worker never resends one whose answer was lost.
- **`route()`.** Every ad adapter routes and maps from one shared plan function, so `route()` and `map()` cannot disagree. Each adapter test checks this across its configs and events.

### Choices worth knowing

- **Snapchat.** `client_ip_address` is sent raw. The v3 API takes it unhashed; v2 hashed it. The event spec has no field for the `_scid` cookie yet, so `sc_cookie1` is read from `properties.sc_cookie1`.
- **LinkedIn.** The spec has no click-id field for `li_fat_id`, so it is read from the page URL's `li_fat_id` parameter. The adapter only reads it under marketing scope. Each event needs a configured conversion rule id (`conversions`). `apiVersion` defaults to `202611`.
- **Pinterest.** `refund` has no Pinterest event, so it is not mapped by default. Map it to `custom` to send it.
- **Braze.** A purchase is one object per order. Its `product_id` is `purchaseProductId` (default `order`). Its price comes from the money mapping.

## Cohort verification: `scripts/verify-cohorts.ts`

It checks the seven cohort destinations in `packages/server/src/cdp/cohort-adapters.ts` and prints one JSON line per destination. It never prints a config value or a secret.

```sh
node scripts/verify-cohorts.ts                         # dry run: validate config and a synthetic member; no network
node scripts/verify-cohorts.ts --loopback http://127.0.0.1:8787/   # send the batch to a local server (contract checks)
node scripts/verify-cohorts.ts --live                  # ONE remove of a synthetic member per configured vendor
```

A destination with any env var missing prints `skipped: no credentials`, as `scripts/verify-meta.ts` does. `--live` only removes. The synthetic member is a hash of an address on the reserved `.invalid` domain, or an id no CRM issues. The run cannot add anyone to an audience. Removing a member that was never there changes nothing. The run exits 1 when any destination fails or has an invalid configuration.

| Destination | Env vars |
| --- | --- |
| `meta_custom_audience` | `CONNECTIONS_COHORT_META_AUDIENCE_ID`, `CONNECTIONS_COHORT_META_TOKEN` |
| `google_customer_match` | `CONNECTIONS_COHORT_GOOGLE_CUSTOMER_ID`, `CONNECTIONS_COHORT_GOOGLE_USER_LIST_ID`, `CONNECTIONS_COHORT_GOOGLE_TOKEN`, `CONNECTIONS_COHORT_GOOGLE_DEVELOPER_TOKEN` |
| `tiktok_custom_audience` | `CONNECTIONS_COHORT_TIKTOK_AUDIENCE_ID`, `CONNECTIONS_COHORT_TIKTOK_ADVERTISER_ID`, `CONNECTIONS_COHORT_TIKTOK_TOKEN` |
| `hubspot_list` | `CONNECTIONS_COHORT_HUBSPOT_LIST_ID`, `CONNECTIONS_COHORT_HUBSPOT_TOKEN` |
| `salesforce_campaign` | `CONNECTIONS_COHORT_SALESFORCE_CAMPAIGN_ID`, `CONNECTIONS_COHORT_SALESFORCE_INSTANCE_URL`, `CONNECTIONS_COHORT_SALESFORCE_TOKEN` |
| `klaviyo_list` | `CONNECTIONS_COHORT_KLAVIYO_LIST_ID`, `CONNECTIONS_COHORT_KLAVIYO_TOKEN` |
| `signed_webhook` | `CONNECTIONS_COHORT_WEBHOOK_URL`, `CONNECTIONS_COHORT_WEBHOOK_SECRET` |

`scripts/verify-cohorts.test.ts` has three parts:

- **No network.** It replaces global `fetch` with a recorder that refuses every call. It then shows that the skip and dry-run modes make zero calls.
- **The script itself.** It runs the script with an empty env and checks for seven `skipped` lines and exit code 0.
- **Contracts.** For each of the seven destinations, it checks the exact method, path, headers and body against a loopback HTTP server.

## Not verified

The fixtures follow each vendor's documented request and response contract. The response bodies are synthetic, and each fixture says so. No adapter has sent to a live vendor account. Before turning a destination on, run it once in test mode against a real account. Do the same for any new adapter. These facts need it most:

- **Microsoft UET Conversions API.** Confirm the endpoint host, the body field names and the batch limit.
- **LinkedIn.** Confirm the `LinkedIn-Version` value is still supported, and the batch limit.
- **Snapchat.** Confirm the v3 answer shape from `/events/validate`, and Bearer auth on v3.
- **TikTok.** Confirm the full list of body `code` values.
