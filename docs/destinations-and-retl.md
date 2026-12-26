# Multi-Vertical Destinations, Subscription Filters & Reverse ETL

Archway Connections serves **eCommerce**, **SaaS**, **B2B Leadgen**, **Creator**, and **Editorial/Blog** stacks from one consent-first event and Reverse ETL backbone.

## Built-In Destinations (`@archwayai/connections-destinations`)

| Type | Category | Declarative Actions | Dynamic Fields | Typical Verticals |
| --- | --- | --- | --- | --- |
| `meta` | `marketing` | Conversions API | — | eCommerce, Leadgen |
| `tiktok` | `marketing` | Web Events API | — | eCommerce |
| `ga4` | `analytics` | Measurement Protocol | — | All Web/App |
| `google_ads_data_manager` | `marketing` | Offline Conversions | — | eCommerce, Leadgen |
| `google_ads` | `marketing` | Click Conversions | — | eCommerce, Leadgen |
| `klaviyo` | `marketing` | Profiles & Events | — | eCommerce, Creator |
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

Before upgrading, rename each server and worker credential to include its owning workspace UUID in uppercase with hyphens replaced by underscores. Remove old unscoped entries after migration. The service never falls back to those names.

Credentials are never stored in destination JSON configs. Provide them via environment variables (or your custom `CredentialSource`):

- **Slack:** `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_SLACK_BOT_TOKEN`
- **PostHog:** `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_POSTHOG_PROJECT_API_KEY` (self-hosted hosts also require `CONNECTIONS_POSTHOG_ALLOWED_ORIGINS`, while `https://us.i.posthog.com` and `https://eu.i.posthog.com` are permitted by default)
- **HubSpot:** `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_HUBSPOT_ACCESS_TOKEN`
- **Webhook:** `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_WEBHOOK_SIGNING_SECRET`
- **Reverse ETL Postgres:** `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_RETL_POSTGRES_URL`
- **Reverse ETL ClickHouse:** `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_RETL_CLICKHOUSE_URL`, `_USER`, `_PASSWORD`

## Connecting selected sources to a destination

Get source UUIDs from `GET /admin/v1/workspaces/:ws/sources`. To route purchases only from the selected source, include this filter when creating a destination or send it to `PATCH /admin/v1/workspaces/:ws/destinations/:id`.

```json
{
  "event_filter": {
    "source_ids": ["018f1483-cc54-716e-bf15-1cb35925ae15"],
    "include": ["purchase"]
  }
}
```

Supply one or more source UUIDs from the destination's workspace. The router checks the authenticated source ID stored with each event, including batches and replays. The payload's `source` label cannot select a connection. Event predicates and consent still apply. A worker rechecks the current source list before marking each send started and records a skip if the source was disconnected. Requests already started cannot be recalled.

By default, new destinations accept all workspace sources. A PATCH with `event_filter` replaces the event predicates (`include`, `exclude`, `when`) and preserves the current source list unless you supply a new one. To reconnect all workspace sources, explicitly set `source_ids` to `null` in that PATCH. Include any event predicates you want to keep.

For a restricted destination, pass the simulated source as a top-level `source_id` to `POST /admin/v1/workspaces/:ws/destinations/:id/test-send` or `connections_test_send`, or use `test-send <workspace> <destinationId> --source-id <uuid>`. An excluded workspace source returns `filtered` before any vendor request. Use synthetic data because some adapters contact vendor test endpoints.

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

### Schedule a sync after another sync

Set `schedule_minutes` to an elapsed interval. Fifteen minutes after 01:45 in
New York is 03:00 at the spring transition and 01:00 at the fall transition.
Pollers use the instant they observed the interval and recheck it when claiming
the lease. A delayed poll cannot claim a later interval.

Use `depends_on_sync_id` on the admin sync POST or PATCH to require one other
production sync in the same workspace. GET returns its UUID. PATCH with
`null` to remove the prerequisite before deleting it. For portable config,
write `"dependsOn": "People"` on the dependent entry in `retlSyncs` and
include the sync named `People` in the same config. The review includes the
link. Apply resolves names to local IDs regardless of declaration order.
Missing, cross-workspace, self and circular references are invalid.

Scheduled and manual live runs require the whole chain to be enabled and
idle, with a successful run since the last edit and no refresh due. A
successful run means the warehouse sync finished. Destination receipts and
consent decisions remain separate. A dry run can still preview warehouse rows.

`POST /internal/cron/retl` reports `blocked` entries with the affected
`sync_id`, its direct `depends_on_sync_id` and a reason from the chain.
Manual live runs return HTTP 409 with the same detail. A blocked attempt
doesn't acquire a lease, query the warehouse or advance the checkpoint.

| Reason | What to do |
| --- | --- |
| `upstream_failed` | Inspect the upstream diagnosis and rerun after repair. |
| `upstream_disabled` | Review and enable the prerequisite. |
| `upstream_running` | Wait for the current attempt or lease recovery. |
| `upstream_pending` | Complete a run with the current settings. |
| `upstream_due` | Let the next upstream refresh finish. |

Admin and config changes to a running sync return HTTP 409. An emergency
disable revokes its lease, preventing the driver from committing more work.
Already committed batches remain. Klaviyo test syncs keep their reviewed
pause procedure. After editing a prerequisite, run it successfully before
running a dependent sync.

Pollers prioritize runnable work. When the prerequisite recovers, a dependent
that is still due can run on the next claim.
