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

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
