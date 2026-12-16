# Per-message destination controls

Send a boolean `integrations` dictionary on a Segment message. Following [Segment’s common fields](https://www.twilio.com/docs/segment/connections/spec/common#integrations), a destination setting overrides `All`, which defaults to true. Without the dictionary, existing routing stays the same.

```json
{
  "type": "identify",
  "messageId": "profile_001",
  "userId": "user_001",
  "consent": { "scope": "marketing" },
  "integrations": { "All": false, "Klaviyo": true }
}
```

Only connected Klaviyo destinations are eligible for this event. Their source filters, consent checks and mappings still apply. The setting applies to **every instance of the adapter type**. Use the destination’s source filter to narrow it further.

The router stores normalized boolean flags in the consent-gated event for replay. Excluded destinations report `filtered` and get no delivery row. A restriction on a batch or an outer track wrapper combines with the individual event by intersection. Neither can reopen a route the other excluded. An event can still withdraw consent even when all destinations are filtered.

## Supported names

Use the exact adapter type or a listed alias. When aliases disagree, false wins.

| Adapter type | Accepted aliases |
| --- | --- |
| `ga4` | GA4, Google Analytics 4, Google Analytics 4 (Actions) |
| `meta` | Meta, Facebook Conversions API, Facebook Conversions API (Actions) |
| `tiktok` | TikTok, TikTok Conversions, TikTok Conversions (Actions) |
| `google_ads_data_manager` | Google Ads Data Manager |
| `google_ads` | Use the adapter type for this legacy transport |
| `klaviyo` | Klaviyo, Klaviyo (Actions) |
| `clickhouse` | ClickHouse |
| `webhook` | Webhooks, Webhooks (Actions) |
| `slack` | Slack |
| `posthog` | PostHog |
| `hubspot` | HubSpot |

The names Google Ads, Google Ads (Actions) and Google Ads (Gtag) can suppress both Google Ads transports. TikTok Pixel can suppress `tiktok` and Facebook Pixel can suppress `meta`. A positive flag on any of these names cannot enable a related transport over `All: false`. Segment’s default Salesforce exclusion is recognized without requiring a Salesforce adapter.

An unknown negative flag, malformed dictionary or non-boolean value (including destination configuration objects) filters **every destination** for that message. Unknown positive flags have no effect. Names are case-sensitive. Inspect filtered results before migrating traffic.

These flags govern delivery of the specific message, including ClickHouse delivery. They do not prevent local event storage, CDP processing or routing of separate events such as server orders. They are not a substitute for consent. Previously stored events without flags retain their original routing behavior on replay.
