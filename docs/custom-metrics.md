# Tracking custom metrics

Use these routes when more than one producer may report the same observation.
They follow [Klaviyo's event replay rules](https://developers.klaviyo.com/en/reference/events)
with the Connections event vocabulary and workspace identities.

| POST route | Authorization | JSON body |
| --- | --- | --- |
| `/v1/metrics` | HTTP or pixel write key | One observation |
| `/v1/metrics/batch` | HTTP or pixel write key | `{"events":[...]}` with 1–100 observations |
| `/admin/v1/workspaces/:ws/sources/:id/metrics/backfill` | Workspace admin, enabled HTTP source owned by that workspace | Same batch shape with a time for every observation |

Send the write key in the Authorization header as a bearer token. A server submitting
a metric has the same observational authority as a browser. Signed commerce sources
continue to own purchases, refunds and order attribution. An order or checkout
reference in a metric cannot grant consent or supply identity for a signed order.
An explicit refusal still constrains attribution.

```json
{
  "customer_id": "shopper-42",
  "metric": "store_visited",
  "unique_id": "visit-82",
  "time": "2026-09-17T13:00:00Z",
  "consent": {"scope": "analytics"},
  "properties": {"store": "North", "tags": ["weekend"]}
}
```

The stored event is `metric_store_visited`. Use this name in tracking plans, segments,
journey triggers and destination mappings. One observation can carry only one
customer ID. Connections resolves the customer using its normal identity policy.
Use the native identification routes to add or link other identifiers.

- `customer_id` accepts 1–128 letters, digits, periods, underscores or hyphens.
  Reserved placeholders, direct profile UUIDs and values that collide with an
  external identifier are refused.
- `metric` starts with a lowercase letter and accepts lowercase letters, digits
  and underscores up to 121 characters. The collector adds the `metric_` prefix.
- `unique_id` accepts a nonblank string up to 255 characters without leading or
  trailing whitespace. Supply a stable value on every retry.
- `time` accepts ISO timestamps with a timezone from 1970 through the time of receipt.
  Live observations default to the server clock. A past time on a live route can
  still trigger a journey.
- `consent` defaults to the source setting. The effective scope must permit identity
  linking. Use `/v1/consent` for consent changes. An import records event scope
  without publishing a new consent decision.
- `properties` accepts a JSON object up to 32 levels deep. Reserve `backfill` for
  the server. Omit identity or consent changes, credentials and contact details
  from properties.

## Retries and history

The first accepted observation wins within the workspace for a customer, metric
and unique ID. Linked customer IDs on the same CDP profile share replay protection.
Without a unique ID, observations in the same UTC second collapse. With neither
ID nor timestamp, a retry in another second can count again. Protection lasts
while the original event or its CDP projection is retained.

Check the per-event `results` on a 202 response. The `accepted` count excludes
`duplicate`. Inspect `rejected`, `dropped` and `quarantined` before retrying.
A malformed request envelope or observation shape returns 400. The native
`/v1/track` and `/v1/batch` routes keep their existing source-scoped event IDs.

Backfills retain historical timestamps and use those times to extend the first
and last observations of a customer ID. They bypass destination delivery and
event journeys. On CDP installations, the import updates memberships affected
by the imported history in dependency order so the next refresh does not send
a delayed audience-entry message. Other live changes and future window expirations
still use the normal journey rules. A busy materializer or a graph rebuild
returns 503 and rolls back the write. An audience without a usable plan also
blocks imports until its definition is valid. Retry the same batch when ready.
