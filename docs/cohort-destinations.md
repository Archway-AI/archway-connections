# Cohort destination contracts

Enable the optional CDP with `CONNECTIONS_CDP_ENABLED=1`. Use admin authentication under `/admin/v1/workspaces/:ws/cdp`.

1. Create a saved audience. Every predicate and referenced audience must allow external sync. Default computed and score traits are internal.
2. Send `POST /audience-syncs` with `name`, `audience_id`, `destination_type`, `config` and `credentials`. Optional fields are `enabled` (default true) and `schedule_minutes` (default 60). Store the returned `sync_id`. Config and credentials are sealed together with the workspace and sync ID as authenticated data.
3. Call `POST /materialize` to compute membership deltas. This works with router event emission switched off. Call `POST /audience-syncs/:syncId/run` to send due batches or schedule authenticated `GET` or `POST /internal/cron/cohorts` with the cron bearer secret. Invoke the scheduler frequently for withdrawals. It skips the normal schedule interval for urgent removals and retries.
4. Inspect `GET /audience-syncs` and `GET /cohort-outbox` for safe metadata, counts and the last 100 status rows. A manual run attempts up to 20 batches of 100 members each. A failed request retries after 30, 60, 120 and 240 seconds. The fifth failure goes to `dead_letter` for operator reconciliation.
5. Use `PATCH /audience-syncs/:syncId` to change the name, rotate credentials for the same destination, set the schedule or disable the sync. Disabling queues removals and cancels unsent adds. Drain them before `DELETE /audience-syncs/:syncId`. Pending or dead-letter work blocks deletion. Retire syncs before deleting their audience.

The materializer compares the desired set against a sealed membership snapshot in the same transaction. Delivery checks live grants and the Data Graph again. A withdrawal, suppression, split or erasure cancels pending adds and queues urgent removal using the last sealed identifiers. A request already running holds the sync lock until it finishes. A later withdrawal queues its removal behind that request. Successful delivery clears the queued ciphertext. A crash can replay an uncertain request. Batch keys derive from ordered, hashed member keys and action. Providers may ignore these keys.

The adapters consume normalized SHA-256 email and phone hashes from eligible endpoints. Email and SMS grants cover their respective channels. For HubSpot, Salesforce and Klaviyo, add `external_id_field` to the configuration below. It must name a parent field permitted for external sync and contain the destination's actual contact or profile record ID. This ID is sealed in the membership snapshot for later removals. A contact hash cannot identify a CRM record by itself.

| Destination | Configuration | Credentials | Offline request contract |
| --- | --- | --- | --- |
| `meta_custom_audience` | `audience_id` | `token` | Graph v22.0 `POST`/`DELETE` audience users with `EMAIL`, `PHONE` hashes |
| `google_customer_match` | `customer_id`, `user_list_id` | `token`, `developer_token` | Google Ads v19 creates an offline user data job, adds create/remove operations, then runs it |
| `tiktok_custom_audience` | `advertiser_id`, `audience_id` | `token` | Business API v1.3 custom audience update with ADD/REMOVE; email and phone schemas are separate requests |
| `hubspot_list` | `list_id` | `token` | CRM v3 list memberships add/remove, `PUT` array of contact record IDs |
| `salesforce_campaign` | `instance_url`, `campaign_id` | `token` | Salesforce v62.0 query existing CampaignMembers by campaign and contact; create missing or delete matched members, up to 100 contacts |
| `klaviyo_list` | `list_id` | `token` | Klaviyo revision 2025-01-15 list profile relationships `POST`/`DELETE` |
| `signed_webhook` | `url` | `secret` | `POST` JSON `{action,members}`; `X-Archway-Signature: sha256=<hex HMAC-SHA256 of exact body>` and `Idempotency-Key` |

Local fixtures exercise request and response contracts. Provider API versions, required permissions, payload shapes and partial-failure responses require verification against current provider documentation and an authorized test account before activation. Google job success records submission. Asynchronous failures and settlement require separate reconciliation. A retry after an uncertain response can submit another job. TikTok updates are separate requests per identifier type, so a partial batch can need retries. Salesforce lookup then create is not atomic across concurrent workers. Provider-specific deduplication and uncertain-outcome handling need reconciliation. Do not interpret a successful HTTP submission as verified downstream membership.

Production webhook URLs require HTTPS and public DNS, pinned per request. Redirects are not followed. The explicit `loopbackOrigin` is a test-only dependency and must never be supplied from an API request or saved configuration.
