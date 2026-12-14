# @archwayai/connections-destinations

First-party destination adapters for [Archway Connections](https://github.com/Archway-AI/archway-connections):

- `meta` — Meta Conversions API
- `ga4` — Google Analytics 4 Measurement Protocol
- `google_ads_data_manager` — Google Ads Data Manager API (offline conversions)
- `google_ads` — Google Ads `uploadClickConversions` (allowlisted projects)
- `klaviyo` — Klaviyo Events + Profiles API
- `clickhouse` — ClickHouse OSS analytics copy (`events` + `delivery_log` DDL bundled)
- `webhook` — Signed generic HTTP Webhook (HMAC-SHA256 `t=<unix>,v1=<hex>`, SSRF guard, batch or single mode, `verifyWebhookSignature` helper)
- `slack` — Slack Block Kit notifications (`defineActionDestination` + live `dynamicFields.channel` lookup)
- `posthog` — PostHog product analytics (`identify`, `group_identify`, `alias`, `capture`, SSRF-guarded self-hosted/US/EU hosts)
- `hubspot` — HubSpot CRM v3 (`upsert_contact`, `upsert_company`, `track_event`, `207 Multi-Status` handling, live `dynamicFields.ownerId` lookup)

## Install

```bash
pnpm add @archwayai/connections-destinations @archwayai/connections-sdk @archwayai/connections-spec
```

## Usage

```ts
import { ADAPTERS, applySchema, hubspotAdapter, posthogAdapter, slackAdapter, verifyWebhookSignature } from "@archwayai/connections-destinations";

console.log(Object.keys(ADAPTERS), slackAdapter.type, posthogAdapter.type, hubspotAdapter.type);
await applySchema({ url: "http://127.0.0.1:8123", database: "connections" });
const check = verifyWebhookSignature(rawBody, req.headers["x-archway-signature"], process.env.WEBHOOK_SECRET!);
```

## Exports

- `@archwayai/connections-destinations` — `ADAPTERS`, `metaAdapter`, `ga4Adapter`, `googleAdsDataManagerAdapter`, `googleAdsAdapter`, `klaviyoAdapter`, `clickhouseAdapter`, `webhookAdapter`, `slackAdapter`, `posthogAdapter`, `hubspotAdapter`, `signWebhookBody`, `verifyWebhookSignature`, `webhookUrlProblem`, `posthogUrlProblem`, `escapeSlackMrkdwn`, `applySchema`, `chQuery`, `chRows`, `SCHEMA_DIR`, and ClickHouse helpers.
- `@archwayai/connections-destinations/clickhouse/testing` — `createTestClickHouse`, `TEST_CLICKHOUSE_URL`, `SKIP_MESSAGE`.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
