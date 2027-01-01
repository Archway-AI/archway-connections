# Cohort destination contracts

Enable the optional CDP with `CONNECTIONS_CDP_ENABLED=1`. Use admin authentication under `/admin/v1/workspaces/:ws/cdp`.

1. Create a saved audience. Every predicate and referenced audience must allow external sync. Default computed and score traits are internal.
2. Send `POST /audience-syncs` with `name`, `audience_id`, `destination_type`, `config` and `credentials`. Optional fields are `enabled` (default true) and `schedule_minutes` (default 60). Store the returned `sync_id`. Config and credentials are sealed together with the workspace and sync ID as authenticated data.
3. Call `POST /materialize` to compute membership deltas. This works with router event emission switched off. Call `POST /audience-syncs/:syncId/run` to send due batches or schedule authenticated `GET` or `POST /internal/cron/cohorts` with the cron bearer secret. Invoke the scheduler frequently for withdrawals. It skips the normal schedule interval for urgent removals and retries.
4. Inspect `GET /audience-syncs` and `GET /cohort-outbox` for safe metadata, counts and the last 100 status rows. A manual run attempts up to 20 batches of 100 members each. A failed request retries after 30, 60, 120 and 240 seconds. The fifth failure goes to `dead_letter` for operator reconciliation.
5. Use `PATCH /audience-syncs/:syncId` to change the name, rotate credentials for the same destination, set the schedule or disable the sync. Disabling queues removals and cancels unsent adds. Drain them before `DELETE /audience-syncs/:syncId`. Pending or dead-letter work blocks deletion. Retire syncs before deleting their audience.

The materializer compares the desired set against a sealed membership snapshot in the same transaction. Delivery checks live grants and the Data Graph again. A withdrawal that changes the exported identifiers cancels pending adds and queues urgent removal using the last sealed identifiers. Suppression, split and erasure revoke the whole membership. A batch holds the sync lock during delivery. DNS resolution and all requests share one 30-second deadline. A later withdrawal queues its removal behind that request. Successful delivery clears the queued ciphertext. A crash can replay an uncertain request. Batch keys derive from ordered, hashed member keys and action. Providers may ignore these keys.

### Saving a group during delivery

When a saved Data Graph needs rebuilding, manual and scheduled syncs hold pending additions and retries. Existing members keep their last verified placement until materialization reconciles the updated rules. The worker still checks current consent, suppression, destination policy and identifier changes. Withdrawals and explicit removals continue. Disabling a sync queues removals. Avoid using that switch to wait out a rebuild.

If a rebuild fails, check the materializer and retry it. Confirm that the next run reconciles the expected members, then inspect the outbox. Repeated manual runs while the graph is unavailable cannot release a held addition. A delivery already claimed before a save can finish. A graph replacement still revokes memberships associated with the old policy.

For a coordinated upgrade, finish pending rebuilds and suspend group edits. Apply the optional CDP migrations through `0052_cdp_sync_endpoints.sql` before starting the updated API or workers. Replace every old worker before resuming edits. The previous seven-argument candidate query still hides unpublished results. An old worker can interpret this as a reason to remove people. To return to an older worker, suspend edits again and complete materialization first. Leave the compatible database functions in place.

When upgrading an existing installation, run materialization after applying the migrations. Existing consent-based memberships may receive a one-time removal and re-add as the comparison begins accounting for consent conditions. The withdrawal migration can recover earlier overlapping decisions only where source events remain.

The adapters consume normalized SHA-256 email and phone hashes from eligible endpoints. Email and SMS decisions apply to their own channels and matching endpoints. An ads decision covers both identifier types unless scoped to one endpoint. The membership comparison also tracks the consent conditions used by the audience and its references. A revoked condition can therefore trigger a removal even if a CRM contact ID stays the same. A router withdrawal covers the whole profile from its effective time. A later scheduled withdrawal cannot postpone an active one. When a mixed membership loses one identifier, the next materialization queues the remaining permitted identifiers after the removal. For HubSpot, Salesforce and Klaviyo, add `external_id_field` to the configuration below. It must name a parent field permitted for external sync and contain the destination's actual contact or profile record ID. This ID is sealed in the membership snapshot for later removals. A contact hash cannot identify a CRM record by itself.

| Destination | Configuration | Credentials | Offline request contract |
| --- | --- | --- | --- |
| `meta_custom_audience` | `audience_id` | `token` | Graph v22.0 `POST`/`DELETE` audience users with `EMAIL`, `PHONE` hashes |
| `google_customer_match` | `customer_id`, `user_list_id` | `token`, `developer_token` | Google Ads v25 creates an offline user data job, adds create/remove operations, then runs it |
| `tiktok_custom_audience` | `advertiser_id`, `audience_id` | `token` | Business API v1.3 uploads one multipart file per hash type, then updates the audience with `file_paths` and `APPEND` or `REMOVE` |
| `hubspot_list` | `list_id` | `token` | CRM v3 list memberships use a `PUT` array of contact IDs. Nonempty `recordIdsMissing` retries the add batch and counts as absence on removal. |
| `salesforce_campaign` | `instance_url`, `campaign_id` | `token` | Salesforce v62.0 query existing CampaignMembers by campaign and contact; create missing or delete matched members, up to 100 contacts |
| `klaviyo_list` | `list_id` | `token` | Klaviyo destination adapter revision, list profile relationships `POST`/`DELETE` by profile ID |
| `signed_webhook` | `url` | `secret` | `POST` JSON `{action,members}`; `X-Archway-Signature: sha256=<hex HMAC-SHA256 of exact body>` and `Idempotency-Key` |

Local fixtures exercise request and response contracts. Provider API versions, required permissions, payload shapes and partial-failure responses require verification against current provider documentation and an authorized test account before activation. Google job success records submission. Asynchronous failures and settlement require separate reconciliation. A retry after an uncertain response can submit another job. TikTok updates are separate requests per identifier type, so a partial batch can need retries. Salesforce lookup then create is not atomic across concurrent workers. Provider-specific deduplication and uncertain-outcome handling need reconciliation. Do not interpret a successful HTTP submission as verified downstream membership.

Production webhook URLs require HTTPS and public DNS, pinned per request. Redirects are not followed. The explicit `loopbackOrigin` is a test-only dependency and must never be supplied from an API request or saved configuration.
