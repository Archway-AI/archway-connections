# Multi-Vertical Destinations, Subscription Filters & Reverse ETL

Archway Connections serves **eCommerce**, **SaaS**, **B2B Leadgen**, **Creator**, and **Editorial/Blog** stacks from one consent-first event and Reverse ETL backbone.

## Built-In Destinations (`@archwayai/connections-destinations`)

| Type | Category | Declarative Actions | Dynamic Fields | Typical Verticals |
| --- | --- | --- | --- | --- |
| `meta` | `marketing` | Conversions API | — | eCommerce, Leadgen |
| `ga4` | `analytics` | Measurement Protocol | — | All Web/App |
| `google_ads_data_manager` | `marketing` | Offline Conversions | — | eCommerce, Leadgen |
| `google_ads` | `marketing` | Click Conversions | — | eCommerce, Leadgen |
| `klaviyo` | `analytics` | Profiles & Events | — | eCommerce, Creator |
| `clickhouse` | `analytics` | Warehouse Copy | — | All (Analytics/BI) |
| `webhook` | `analytics` | `deliver_events` (HMAC-SHA256) | — | All (Custom Integrations) |
| `slack` | `analytics` | `post_message` (Block Kit) | `channel` | All (Growth/Ops Alerts) |
| `posthog` | `analytics` | `identify`, `group_identify`, `alias`, `capture` | — | SaaS, Web/Mobile, eCommerce |
| `hubspot` | `analytics` | `upsert_contact`, `upsert_company`, `track_event` | `ownerId` | B2B SaaS, Leadgen, eCommerce |

Inspect every destination's live JSON Schemas, rate limits, credential keys, and dynamic fields via:

```http
GET /admin/v1/destinations/catalog
```

## Credential Environment Variables (`EnvCredentialSource`)

Credentials are never stored in destination JSON configs. Provide them via environment variables (or your custom `CredentialSource`):

- **Slack:** `CONNECTIONS_<REF>_SLACK_BOT_TOKEN` (or `CONNECTIONS_SLACK_BOT_TOKEN`)
- **PostHog:** `CONNECTIONS_<REF>_POSTHOG_PROJECT_API_KEY` (self-hosted hosts also require `CONNECTIONS_POSTHOG_ALLOWED_ORIGINS`, while `https://us.i.posthog.com` and `https://eu.i.posthog.com` are permitted by default)
- **HubSpot:** `CONNECTIONS_<REF>_HUBSPOT_ACCESS_TOKEN`
- **Webhook:** `CONNECTIONS_<REF>_WEBHOOK_SIGNING_SECRET`
- **Reverse ETL Postgres:** `CONNECTIONS_<REF>_RETL_POSTGRES_URL`
- **Reverse ETL ClickHouse:** `CONNECTIONS_<REF>_RETL_CLICKHOUSE_URL`, `_USER`, `_PASSWORD`

## Post-Consent Subscription Filter DSL (`event_filter.when`)

Attach a safe, bounded filter expression (zero `eval`, zero user RegExp, prototype-traversal blocked) to any destination. Filters **always evaluate after `applyConsentGate`**, so unconsented traits or click IDs can never leak into routing decisions.

Supported operators: `==`, `!=`, `>`, `>=`, `<`, `<=`, `in`, `not_in` (`not in`), `contains`, `icontains`, `starts_with`, `istarts_with`, `ends_with`, `iends_with`, `exists(path)`, `&&` / `and`, `||` / `or`, `!` / `not`.

Example — route high-value purchases or Reverse ETL audience exits to Slack:

```json
{
  "event_filter": {
    "when": "(event_name == \"purchase\" && properties.value_minor >= 25000) || event_name == \"audience_exited\""
  }
}
```

## Reverse ETL SQL Diff Syncs

Poll read-only Postgres (`BEGIN TRANSACTION READ ONLY`) or ClickHouse (`readonly=1`) queries, diff SHA-256 row hashes against `retl_sync_state` (storing zero raw PII), and emit canonical server events (`trust = 2`) into the exact same consent gate, filter, and destination pipeline:

1. **Create sync:** `POST /admin/v1/workspaces/:ws/retl/syncs` (`sync_mode`: `upsert`, `insert_only`, or `diff` with `removed_event_name`).
2. **Dry-run preview (zero side effects):** `POST /admin/v1/workspaces/:ws/retl/syncs/:id/run` with `{ "dry_run": true }` — returns exact `{ rows_scanned, added, updated, removed, unchanged, events_emitted, sample_changes }`.
3. **Live execution:** `{ "dry_run": false }` — executes atomic per-chunk Postgres transactions combining lease verification/renewal, event ingestion/routing, and diff-state upserts, while preserving each removed row's last effective consent scope and non-PII identity mapping.
