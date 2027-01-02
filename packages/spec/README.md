# @archwayai/connections-spec

Vendor-neutral event envelope, consent gate, Shopify/Pixel/Segment normalizer, 4-clock skew helper, poison-ID guard, taxonomy/privacy governance types, person keys, and JSON Schema (`archway.event.v1`) for [Archway Connections](https://github.com/Archway-AI/archway-connections).

## Install

```bash
pnpm add @archwayai/connections-spec
```

## Usage

```ts
import { applyConsentGate, parseEvent, personKeysOf } from "@archwayai/connections-spec";
import schema from "@archwayai/connections-spec/schema.json" with { type: "json" };

const parsed = parseEvent({
  event_id: "purchase_1001",
  event_name: "purchase",
  occurred_at: "2026-12-11T12:00:00Z",
  identity: { instance_id: "cid_1", user_id: "cust_42" },
  traits: { email: "buyer@example.com" },
  consent: { scope: "analytics" },
  properties: { order_id: "1001", currency: "USD", value_minor: 2500 },
});

if (parsed.ok) {
  const gated = applyConsentGate(parsed.event);
  const keys = personKeysOf({ email: gated.traits.email, user_id: gated.identity.user_id, instance_id: gated.identity.instance_id });
  console.log(schema.title, gated.event_name, keys);
}
```

## Exports

- `@archwayai/connections-spec` — `PROTOCOL_VERSION` (`"archway.event.v1"`), `EventEnvelope`, `BatchBody`, `EVENT_REGISTRY`, `CANONICAL_EVENT_NAMES`, `parseEvent`, `hasStatedConsent`, `applyConsentGate`, `effectiveScope`, `satisfies`, `personKeys`, `personKeysOf`, `reconcileEffectiveAt`, `sanitizeIdentityId`, `POISON_ID_SENTINELS`, `ColumnPrivacy`, `CanonicalEventDef`, `CanonicalPropertyDef`, `toMajor`, `toMinor`, `SHOPIFY_EVENT_ALIASES`, `PIXEL_EVENT_ALIASES`, `SEGMENT_EVENT_ALIASES`, `toSnakeEventName`, and TypeScript types.
- `@archwayai/connections-spec/schema.json` — JSON Schema (draft 2020-12) generated from `EventEnvelope`.

## Ad ids and touch

`context.campaign` accepts the optional `utm_id`, `ad_id`, `adset_id`, `campaign_id` and `placement`, and `context.touch` accepts `{ id, at, landing_path, referrer_origin }` (one per visit or new campaign URL). `ad_id`, `adset_id` and `campaign_id` accept only `A-Za-z0-9_-`, 1 to 64 characters. A bad value, such as an unexpanded `{{ad.id}}`, or a malformed touch becomes `undefined`; it never rejects the event. These fields and the ad-id query parameters of `page_url` and `referrer` need `analytics` consent. `applyConsentGate` removes them at `unknown` and `denied`. The Pixel's `context.archway.ad` and `context.archway.touch` are accepted as aliases of the same fields, and are not read when the Pixel's `context.archway.consent` is decided below analytics. `consentStatement` reads what a message states for order attribution only; it does not change the consent of the event.

## Look up event fields

Use `lookupEventFields({ field: "anonymousId" })` to get the v1 path `identity.instance_id`. Use `lookupEventFields({ field: "total", event_name: "refund" })` to disambiguate a refund from a purchase. Omit both arguments for the full `EVENT_FIELD_CATALOG`.

The packaged JSON Schema contains the same catalog under `x-archway-fields` and the decimal scale rules under `x-archway-money`. These extensions describe the event. Call `parseEvent` for normalization and event-specific validation. Custom properties, integration names and extra traits are open dictionaries. A match describes a known field and does not grant permission to read or send it. Apply the consent gate and workspace taxonomy before use.

- The visitor alias `anonymous_id` refers to the browser or installation. The v1 wire ID wins over conflicting aliases. Only the surviving identifier participates in matching. The source user ID, session ID, device ID, group ID and resolved profile ID serve different purposes. The authenticated tenant determines workspace scope.
- `aliases` lists alternate spellings for canonical events, narrowed by `aliasEvents` when present. Signed webhook events have their own source mappings. `majorAliases` identifies decimal inputs. `sourceMappings` applies only inside the named adapter. `webhookEvents` identifies extra events emitted by signed source adapters. An agent writing a filter should select the exact canonical path, event and currency.
- Keep stored amounts in integer minor units and use `moneyView(event)` for exact decimal strings. A missing amount is unknown. `formatMinor(12345, "KWD")` returns `"12.345"`. For this protocol, three-letter codes outside the listed zero- and three-decimal sets default to two places. Supply the currency explicitly.
- Count trusted `purchase` events once. A `purchase_observed` can carry the same amounts as the server event. Only `revenue_minor` means reported merchandise revenue after discounts and before shipping and tax. Keep `order_total_minor`, `subtotal_minor`, `shipping_minor`, `tax_minor` and `discount_minor` separate. A discount is already reflected in revenue. A positive `refund_minor` can include tax or shipping. Subtract it once from the corresponding order total for net order value. Item `price_minor` is a unit price.
- `value_minor` retains its legacy source-specific meaning for existing mappings. Do not add it to named amounts or infer revenue from it. The CDP uses explicit order totals and refund amounts first for order-based scoring and falls back to legacy values for older records. For new cumulative-only engine reports it uses the larger of the highest snapshot and the sum of individual refunds. This conservative rule can undercount when feeds overlap only partially. Historical records are unchanged. Older unmarked snapshots cannot be distinguished from individual refunds.

For example, this PostgreSQL query counts known merchandise revenue from the consented CDP projection in each currency. It takes the latest explicit amount per order and excludes historical purchases without recorded trust. Bind the authenticated workspace as the first parameter.

```sql
WITH orders AS (
  SELECT DISTINCT ON (properties->>'order_id')
         properties->>'currency' AS currency,
         (properties->>'revenue_minor')::numeric AS revenue_minor
  FROM cdp_events
  WHERE workspace_id = $1 AND event_name = 'purchase' AND source_trust >= 2
    AND jsonb_typeof(properties->'revenue_minor') = 'number'
    AND properties->>'order_id' IS NOT NULL AND properties->>'currency' IS NOT NULL
  ORDER BY properties->>'order_id', effective_at DESC, event_id DESC
)
SELECT currency, sum(revenue_minor) AS revenue_minor FROM orders GROUP BY currency;
```

In ClickHouse, use `instance_id AS anonymous_id` and read named amounts from `properties_json` with `JSONExtract(properties_json, 'revenue_minor', 'Nullable(Int64)')`. Keep missing fields nullable. Use the trusted CDP projection for authoritative revenue unless your warehouse also records verified source authority.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

## Replay a versioned event session

Use `qualifyEventSession(pack, events)` with canonical event envelopes. `SESSION_PACKS_V1` lists the expected sequence and common object ID for commerce, SaaS, mobile, video, messaging and AI. Each input covers one complete sequence in a single tenant, environment and session. The function checks chronology, distinct event IDs, object relationships, canonical properties and effective analytics consent. It returns aggregate counts and duration. A mismatch raises a fixed diagnostic without the input.

For AI, use the same `request_id` and `model` on `ai_generation_started` and `ai_generation_completed`. The completion records integer `input_tokens`, `output_tokens`, `cost_micros` and a three-letter `currency`. The receipt contains metering only. Cost comes from the producer. No price lookup or billing happens here. Keep prompts and generated text out of the source event. This opt-in offline check does not redact or modify what independent callers submit to the generic collector. See [the fixtures](https://github.com/Archway-AI/archway-connections/blob/main/packages/spec/src/session-packs.test.ts).
