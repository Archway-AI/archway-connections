# @archwayai/connections-destinations

First-party destination adapters for [Archway Connections](https://github.com/Archway-AI/archway-connections):

- `meta` — Meta Conversions API
- `ga4` — Google Analytics 4 Measurement Protocol
- `google_ads_data_manager` — Google Ads Data Manager API (offline conversions)
- `google_ads` — Google Ads `uploadClickConversions` (allowlisted projects)
- `klaviyo` — Klaviyo Events + Profiles API
- `clickhouse` — ClickHouse OSS analytics copy (`events` + `delivery_log` DDL bundled)
- `webhook` — Signed generic HTTP Webhook (HMAC-SHA256 `t=<unix>,v1=<hex>`, SSRF guard, batch or single mode, `verifyWebhookSignature` helper)
- `segment` — optional cloud forwarding during a migration
- `slack` — Slack Block Kit notifications (`defineActionDestination` + live `dynamicFields.channel` lookup)
- `discord` — Discord Incoming Webhook embed notifications (`defineActionDestination`, strict host/path validation, mention escaping, `allowed_mentions: { parse: [] }`)
- `posthog` — PostHog product analytics (`identify`, `group_identify`, `alias`, `capture`, SSRF-guarded self-hosted/US/EU hosts)
- `hubspot` — HubSpot CRM v3 (`upsert_contact`, `upsert_company`, `track_event`, `207 Multi-Status` handling, live `dynamicFields.ownerId` lookup)
- `reddit_ads` — Reddit Conversions API v3 (`click_id` / `rdt_cid`, Reddit-normalized SHA-256 match keys, `conversion_id` dedup, `test_id` testing)
- `x_ads` — X Ads Conversions API v12 (`twclid`, SHA-256 email/phone, `conversion_id` dedup, `X-Pixel-Token` auth)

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

- `@archwayai/connections-destinations` — `ADAPTERS`, `metaAdapter`, `ga4Adapter`, `googleAdsDataManagerAdapter`, `googleAdsAdapter`, `klaviyoAdapter`, `clickhouseAdapter`, `webhookAdapter`, `slackAdapter`, `discordAdapter`, `posthogAdapter`, `hubspotAdapter`, `segmentAdapter`, `segmentConfig`, `SEGMENT_TARGETS`, `signWebhookBody`, `verifyWebhookSignature`, `webhookUrlProblem`, `discordWebhookUrlProblem`, `posthogUrlProblem`, `escapeSlackMrkdwn`, `escapeDiscordMentions`, `applySchema`, `chQuery`, `chRows`, `SCHEMA_DIR`, and ClickHouse helpers.
- `@archwayai/connections-destinations/clickhouse/testing` — `createTestClickHouse`, `TEST_CLICKHOUSE_URL`, `SKIP_MESSAGE`.

## Temporary Segment forwarding

Keep the collector pointed at Archway. Use one `segment` destination for the remaining Segment cloud integrations on a source. For example, set its non-secret config to

```json
{ "region": "us", "targets": ["Klaviyo", "Actions Amplitude"] }
```

Select `us` (default) or `eu` to match your [Segment source region](https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/server/http-api). Supply the separate Segment source credential through `write_key`. Test mode sends no requests. With no Segment destination, the adapter makes no calls and requires no Segment configuration.

Choose exact names from `Object.keys(SEGMENT_TARGETS)`. Only one variant per vendor is allowed. Each outgoing message sets [`integrations.All` to false](https://www.twilio.com/docs/segment/connections/spec/common#integrations) and enables only configured targets that the producer allowed. A producer that sets `All: false` must explicitly allow both `Segment.io` and the intended targets. Use a dedicated Segment source and check its warehouse connections, device plugins and enabled destinations separately. Verify that each destination accepts the message types you rely on.

Forwarding requires marketing consent and skips messages with any unresolved or denied purpose. The adapter translates the permitted scope to the `Analytics` and `Advertising` [consent category IDs](https://www.twilio.com/docs/segment/privacy/consent-management/consent-in-segment-connections). Check that these IDs match your Segment workspace. Only canonical values survive normalization. Supported calls are track, identify, page, screen, group and alias. Track retains the original Segment name when available. Device push tokens and source credentials stay out of the forwarded context.

The adapter preserves the event ID as [`messageId`](https://www.twilio.com/docs/segment/guides/duplicate-data). Use globally unique IDs and send all remaining targets together, since Segment deduplication spans sources and workspaces. The adapter skips IDs over 100 characters, events without identity, and messages at or above 32,000 UTF-8 bytes. Each request carries at most 15 messages to stay below 500 KB. A successful HTTP status records transport success only. Verify actual receipts before changing the active route.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
