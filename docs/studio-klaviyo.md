# Rehearse a Klaviyo migration in Studio

Stage 1 covers a **test Website handoff** and an **incremental Warehouse profile sync** in an isolated workspace. Use synthetic data. The two workflows share Connections’ consent rules, destination adapters and delivery worker. Production routing stays in place.

## Confirm the workspace

Check the workspace name and shop domain in **Settings** before importing a mapping or reviewing a draft. If Console grants access to several workspaces, use **Switch authorized workspace** to choose one. Studio remembers that choice in this tab until you sign out or start a new session. Reloading checks access again before Studio shows syncs, drafts or search results.

If access changes, **Retry** checks the same workspace. **Use default workspace** asks Console for the default workspace available to you. Confirm the shop domain again before continuing. A store-specific sign-in stays with its assigned workspace.

## Website

1. Use a dedicated test workspace and keep production sources out of it. Keep every destination in test mode, even on unrelated sources, because consent applies across the workspace. In **Sources**, add a Web Pixel, choose **Test** and leave default consent at **Unknown**. Use the public write key once to configure the [first-party Pixel collector](../packages/web/README.md#use-an-existing-archway-pixel).
2. Open **Website migration** and choose the test Pixel. Load the version 1 example, paste a mapping manifest or import a Segment subscriptions response. Choose **Review mappings** and check all five rows. For a Segment response, review the differences below and confirm **Use Archway field mappings**.
3. Choose **Set up test routes**. This installs one source-bound Segment relay targeting [Klaviyo (Actions)](https://www.twilio.com/docs/segment/connections/destinations/catalog/actions-klaviyo) and one paused Klaviyo destination. The relay sends the exact Track names used in the imported rules. An earlier rehearsal keeps its original Segment target on rollback. Both routes require a user ID and marketing consent. The stock adapters dry-run these routes without provider credentials. A successful test delivery records the adapter decision. A live provider receipt requires separate evidence.
4. Send test events through the Pixel. **Preview switch** compares eligibility under current consent across up to 100 recent events. Historical totals include earlier decisions. Investigate discrepancies and allow outstanding deliveries to settle. A changed configuration requires a new review.
5. Choose **Switch to Klaviyo**. Identify maps to profile import and each enabled product event maps to its named metric. No subscription or list change is requested. **Preview rollback** followed by **Return to Segment** assigns future traffic to the relay. Neither operation automatically replays history.

Keep the consent manager’s decision across page loads. The [Pixel bridge](../packages/web/README.md#use-an-existing-archway-pixel) can use an approved first-party store to retry a withdrawal after navigation. The rehearsal opts in to same-tab session storage. Without a store, the bridge remembers the subject only on the current page. The server checks withdrawals again on replay. A withdrawal cannot recall an already accepted vendor write.

### Compare workspace exports

Open **Review workspace export** on the migration page. Remove credentials before choosing files. The comparison uses the current browser tab. Choose **Use as baseline**, then load the same resource lists from the same workspace. This checks switches, bindings and inventory changes. Raw settings, credentials and transformation code stay out of the comparison.

For Hightouch, keep the same sort order and filters for every request within a list. To compare models and syncs together, name the first responses `models-offset-0.json` and `syncs-offset-0.json`. If the first sync page has 100 rows and `hasMore` is true, include `syncs-offset-100.json` and continue through the last page. These filenames are a Studio convention. For a single list, the existing `offset-0.json` convention still works.

For RudderStack, use a workspace JSON export with stable IDs for sources, nested destinations and transformations. A change to a source or destination definition can change a binding even when the resource ID stays the same. Review the linked account and mappings before setting up any route.

### Import subscriptions from Segment

Use the [synthetic Klaviyo Actions sample](examples/segment-klaviyo-subscriptions.json) or the complete JSON response from [List Subscriptions from Destination](https://docs.segmentapis.com/tag/Destinations/#operation/listSubscriptionsFromDestination) for one Klaviyo Actions destination. Paste a single complete response or select all pages together with **Import Segment JSON**. Studio orders the files by their [pagination cursors](https://github.com/segmentio/public-api-sdk-typescript/blob/master/model/paginationOutput.ts) and checks the total count when supplied. Select up to 100 files totaling 256 KiB or less. Leave credentials and customer records out. Studio does not contact Segment or change the original destination.

The browser converts the [subscription records](https://github.com/segmentio/public-api-sdk-typescript/blob/master/model/destinationSubscription.ts) to five trigger switches. Subscription names, IDs and field settings stay in the browser. In the sample, Segment explicitly disables Checkout Started. Studio marks Order Completed as **Missing from export** and disables it by default. Review and setup use the same version 1 manifest, and setup requires the server’s review revision. Editing the import requires another review.

| Segment input | What the rehearsal does |
| --- | --- |
| [Upsert Profile](https://github.com/segmentio/action-destinations/blob/main/packages/destination-actions/src/destinations/klaviyo/upsertProfile/index.ts) for Identify | Updates a profile. The user ID maps to the external ID. Supported optional paths cover email and first and last names. |
| [Track Event](https://github.com/segmentio/action-destinations/blob/main/packages/destination-actions/src/destinations/klaviyo/trackEvent/index.ts) for Product Added or Product Viewed | Uses the event name as the metric and the Connections event ID for retries. Archway converts product properties to its Klaviyo fields. Compare the actual item ID, name, amount and timestamp before planning a migration. |
| Checkout Started | Off by default. When enabled, sends the named metric with checkout items and their value and currency. |
| Order Completed | Off by default. When enabled, maps a browser `purchase_observed` to the named metric with the observed order ID, items and value. This does not verify payment. If a commerce engine is active, both routes hold the browser order for the trusted source. |

Changing an enabled trigger requires a new review. Reopen an older setup preview before saving it. The original three-trigger Segment relay keeps its existing target on rollback.

Selecting an export does not authenticate its origin. Confirm that it comes from the intended destination. Only switch states carry over. Both routes require a known user and marketing consent, even if the old mapping also used anonymous IDs. The importer blocks partial pages, mixed destinations, duplicate rules, custom expressions, unsupported fields, list or subscription actions and warehouse schedules. If a rule needs a different transformation, leave that workload on Segment until it can be mapped and tested separately.

## Warehouse

1. Use a separate test warehouse and an isolated workspace with every destination in test mode and no production sources or unscoped routes. This implementation reads the workspace-scoped `test_warehouse` connection. PostgreSQL requires an explicit loopback URL. BigQuery requires a loopback driver fixture with sealed test credentials. The browser test supplies both.
2. In **Warehouse syncs**, choose **New Klaviyo sync**. Select a driver and a read-only query. Use **Primary key** for the stable row key. If Klaviyo matches customers on a separate column, enter it in **Klaviyo external ID column**. For example, use `row_id` for the primary key and `user_id` for the external ID. Each key must stay unique and keep the same customer match. Leaving the external ID blank uses the primary key. Map email and a separate consent column. Optionally map first name, last name, city, region, postal code and country. Leave unused fields blank. Return postal codes as text to preserve leading zeros. Choose manual or scheduled execution.
3. **Preview profiles** scans 1–10,000 rows. **Start with silent baseline** reads again, rejects changes to the reviewed definition or projected rows and records the initial checkpoint with zero outbound events. Use a new preview if the data changed.
4. **Run changes** emits profile updates for new and changed rows. Unchanged rows have no effect. Consent holds are reported separately from profiles queued for testing. A query failure shows the previous completed run separately. Repair the input and choose **Retry changes**. For a destination retry, inspect Deliveries and let the worker handle backoff.
5. Choose **Pause sync** and **Confirm pause** once open deliveries settle. If a worker stops responding, refresh after its lease expires and pause without rerunning the query. Pause disables the destination and schedule, retaining the checkpoint and completed effects. The warehouse rehearsal leaves the incumbent integration alone throughout.

### Review and resume

Choose **Preview changes** on an active sync to compare the model with the saved checkpoint. Studio counts new, updated and unchanged rows. The marketing and consent counts cover only new and updated rows and reflect the model’s consent column. Delivery still checks current consent. Preview leaves the checkpoint and delivery queue untouched. An active schedule can still run while you review.

For a paused sync, choose a **Resume schedule** and select **Review resume**. Choose **Manual** if you want to control the first run. A scheduled sync can be due as soon as the scheduler checks it. Check the counts and choose **Confirm resume**. Studio reads the warehouse again. If the review is stale, refresh and review again. Changing the schedule also requires a new review.

Confirmation applies the reviewed consent holds for new and updated customers across the test workspace immediately. This protects earlier queued deliveries and replays even if a withdrawn row leaves the model before the next run. Confirmation grants no permissions, sends no profiles and preserves the checkpoint. It reopens the same test destination and sync.

Studio applies large sets of holds in batches of 1,000. It rechecks the sync, destination and checkpoint before each batch. Only the final batch can reopen the route. If confirmation stops partway through, earlier holds remain in force. Refresh and review the saved status and model before trying again.

The next run reads the model again, so later changes can also enter that run. Rows missing from this upsert model do not delete profiles. To stop future runs, wait for pending deliveries to settle and pause the sync again. Replay leaves paused warehouse routes alone.

### Review profile mappings

Open **Profile mappings** to check the saved column names after a reload. Location fields go to Klaviyo’s profile location, with postal code mapped to `zip`. A null cell omits the field from the update. It does not clear an existing value in Klaviyo.

Use **Add property** for extra columns. For example, select `tier` from your model and enter **Loyalty tier** as the Klaviyo property. Studio accepts up to 32 mappings. Use a different name for each property, ignoring case. Start with an English letter and use up to 64 letters, digits, spaces, underscores or hyphens. Keep contact, identity, subscription and consent fields separate. Editing a mapping requires a new preview.

Return text up to 1,024 characters per property, booleans, numbers in the safe range or timestamps. With custom properties enabled, keep each profile’s identity and traits within 63 KiB of encoded JSON to leave room for the request envelope in the test receiver. The sync preserves `false` and `0`, converts date objects to ISO strings and omits nulls. A missing mapped column stops the run. Changes to custom properties alone can queue a profile update. The saved configuration records names under `column_mapping.traits` as property name to source column. The [Klaviyo profile import](https://developers.klaviyo.com/en/reference/create_or_update_profile) receives those values in `attributes.properties`. This step never subscribes a customer.

An invalid optional contact field does not override a withdrawal. If a previously matched row changes customer ID, the sync rejects the new match. When a key moves or two keys swap, a withdrawal holds the queued profiles associated with both the original key and the known customer ID. The hold also applies if a mapped profile column disappears from the results. Repair the model before retrying.

### Check the saved configuration

Reload Studio and review the owner, enabled triggers, key columns and schedule. The browser suite independently compares the owner API export with the built CLI command `archway-connections config export studio --json` and MCP tool `connections_config_export`. It verifies the version 1 content hash and compares the post-rollback settings with the original. These exports describe settings. They omit runtime checkpoints and delivery history. Use Studio’s reviewed setup to create another rehearsal. Generic configuration imports cannot recreate the test bindings as production resources.

### Compare completed runs

After two successful runs, open **Compare last two runs** to see the counts, times and changes. A silent baseline does not count as a run for comparison. A failed attempt shows the last completed totals separately. After recovery the comparison uses the preceding successful run. A dash means that a count was unavailable. Check **Deliveries** to confirm the outcome of accepted events.

### Queue one warehouse run

On an enabled, isolated Klaviyo test profile sync, open **Custom run**. Check the sync name and mode, then choose **Queue run** to review. **Go back** leaves the queue unchanged. **Confirm queue** submits once. A viewer can check status. An operator can submit one waiting request while another run is active.

| Run mode | Effect on the next successful read |
| --- | --- |
| Changes only | Send new and changed eligible profiles since the last checkpoint. |
| Full resync | Send every eligible profile again, including unchanged rows. Recheck consent at execution. |
| Reset baseline | Save changes without sending profiles. Later incremental runs skip those changes. Consent withdrawals still apply. |

The warehouse worker must poll through `RETL_POLL_INTERVAL_MS` or the existing `/internal/cron/retl` job. Without a poll the request stays queued, including on manual schedules. A custom run uses the ordinary lease and updates the last run time. It leaves the configured interval unchanged. The next scheduled run may move.

If confirmation is interrupted, choose **Check status** in the same tab. Studio can reuse an unconfirmed request ID after review. Check run history before making a new request. A stale request requires fresh review. A completed run records the warehouse result. Check destination deliveries for actual sends.

The [CLI and MCP](../packages/mcp/README.md#queue-one-warehouse-run) use the workspace Admin API at `/retl/triggers`. This covers part of [Hightouch’s custom run operation](https://api.hightouch.io/api/swagger.json) using Connections IDs, revisions, confirmation and polling. It does not clear destination audiences, execute arbitrary SQL or change production routing.

Before enabling submissions, migrate the database and upgrade every worker and manual runner. Older runners cannot see queued resets. Before rolling back to an older runner, stop submissions, drain or invalidate waiting requests and check for active runs. Keep production on Segment.

### Find and cancel a run

Open **Run history** on a sync to see its most recent attempts. Each page holds ten runs. Use **Older runs** and **Newer runs** to page through them. **Refresh history** returns to the newest page. **View details** shows the run ID, timing and, on success, row and event counts. A failed or expired attempt may already have committed changes. Its missing summary does not mean zero rows. Check the previous completion and delivery outcomes before retrying.

History starts when the run history migration is installed. It excludes previews and silent baselines. It survives pause and resume. Deleting the sync also removes its attempt history.

During **Reading**, writers can choose **Cancel run** on a test warehouse sync and then **Confirm cancellation**. **Cancelled** means Connections blocked the worker from applying rows. The checkpoint and schedule stay in place. The worker also tries to stop the warehouse query.

Use **Refresh history** or reopen **View details** on that run to check the warehouse outcome. Each cancelled row shows the latest evidence. The Admin API returns it as `warehouse_stop`.

| Outcome | What the warehouse confirmed |
| --- | --- |
| `unconfirmed` or absent on older servers | The query may still be running. Confirmation may never arrive. |
| `stopped` | The warehouse confirmed the query stopped. |
| `finished` | The warehouse finished the query. Connections discarded the results. |

Use **Retry changes** to read the current model again, or **Pause sync** to stop future runs.

Once **Applying** begins, cancellation is unavailable. If the state changes during confirmation, refresh the history and check the outcome. Studio and scheduled polls distinguish cancellations from failures. Cancelling a run does not trigger a sync failure alert. Downstream dependencies still wait for a successful sync.

For automation, use [the CLI or MCP](../packages/mcp/README.md#review-and-cancel-a-warehouse-run). The workspace Admin API lists attempts at `GET /admin/v1/workspaces/{workspace}/retl/syncs/{syncId}/runs`. Set `limit` from 1 to 100. Pass the returned `next_cursor` as `cursor` for the next page. Append `/{runId}` for a single attempt. To cancel an eligible test run, send `POST` with an empty JSON object to `/{runId}/cancel` under that same collection. A repeat for the same cancelled run returns its receipt. HTTP 409 means the run cannot be cancelled.

### Who can review a sync draft?

By default, a Console owner or admin with operator access can approve or reject another operator's draft. To restrict both decisions to Console owners, set `CONNECTIONS_RETL_DRAFT_REVIEWERS=owners` on every Connections API instance. The default is `operators`. The policy covers all test sync drafts served by that instance, including pending requests and imported changes. Admins with operator access can still submit and withdraw their own drafts. Nobody can approve or reject their own draft.

Upgrade Studio, CLI and MCP readers before the API so they recognize **Withdrawn** in history. Apply migration `0043_retl_draft_withdrawal.sql` before enabling withdrawals. Use the same review policy across all API instances. To restore the default review policy, set `operators` consistently across instances and restart them. Keep the migration and draft history in place.

An imported change returns the original v1 submission receipt. Read the draft again for current permissions and review policy. If a client loses confirmation, check the pending history before submitting another change.

### Withdraw your draft

Open **Draft history** or **Sync drafts** and choose **Review draft** on your pending change. Select **Withdraw draft**, then **Confirm withdrawal**. **Go back** leaves the draft open. If the sync changed, choose **Refresh drafts** and reopen it. You can withdraw an out-of-date draft after checking its current values.

Withdrawal closes the request without changing the sync, checkpoint or schedule. Set **Draft status** to **Withdrawn** to see the decision time. To submit a replacement, switch back to **All statuses** in **Draft history**. If a reviewer already decided, refresh to check the outcome. An approved change requires a new draft to undo.

### Change a test schedule with a second reviewer

Use **Draft history** on an enabled test sync to propose a different interval. **Manual** stops automatic runs and keeps the sync enabled. A custom interval can be 1 to 10,080 minutes. Choose **Submit for review**. The existing schedule keeps running while the draft is pending. Each sync can have one pending draft.

An eligible reviewer opens **Sync drafts** in **Warehouse syncs**, then **Review draft**. Compare the schedule at submission with the proposal and the current schedule. **Go back** dismisses confirmation. **Approve change** followed by **Confirm approval** applies the interval. A shorter interval may make the sync due at the next poll. **Reject change** followed by **Confirm rejection** closes the draft without changing the schedule.

If the sync changed during review, choose **Refresh drafts** and reopen the draft. A stale proposal can be rejected. Submit a new draft against current settings to try again. To undo an approved schedule change, submit the previous interval and have a different operator review it. Pausing stays available without waiting for review.

A schedule draft changes only the interval. Approval never reads the warehouse, sends profiles or advances the checkpoint. Other configuration paths have separate permissions.

### Review a profile mapping

Use **Draft history** on an enabled Klaviyo test sync. Choose **Profile mapping** under **Draft type** and select a first name, last name, city, region, postal code or country field. Enter a column returned by the saved model or choose **Remove mapping**. Neither option can change the SQL, the customer key, email, consent or custom properties.

**Submit for review** checks a new column against the saved query in the test warehouse. If the preview fails, correct the column and resubmit. Removing a field needs no warehouse read. The previous mapping stays active during review. A pending mapping and a pending schedule cannot coexist on the same sync.

An eligible reviewer opens **Sync drafts** and compares the original, proposed and current column in **Review draft**. Confirm approval or rejection. If the sync or destination changed, refresh and reject the stale draft or ask the author to withdraw it. Approval keeps the existing checkpoint and schedule. The next run can send changed profiles.

Removing a mapping omits the field from future writes. A previously sent value can remain in Klaviyo. To roll back, submit the original column as a new draft using the latest sync revision. If the field had no previous column, choose **Remove mapping**. After independent approval, verify the mapping and check the next run. If a field shares its column with another mapping, you cannot replace or remove it here because a draft could not restore it.

Apply migration `0042_retl_profile_mapping_drafts.sql` and upgrade every API instance before allowing mapping submissions in Studio, the CLI or MCP. Older servers can reject a mapping as a stale schedule. Keep a compatible API running during a client rollback. Each mapping decision includes the field and proposed column as well as both review versions. A schedule-only client cannot approve a mapping.

If Action Ledger requires a warrant, the owner API returns HTTP 428 until it receives the required warrant. Studio, the CLI and MCP do not forward warrants for this operation. The same operator and version checks apply through the owner API.

[CLI and MCP instructions](../packages/mcp/README.md#review-a-warehouse-schedule-or-profile-mapping-with-a-second-operator) cover both list scopes, draft inspection and confirmed decisions. The owner API exposes workspace drafts at `GET /admin/v1/workspaces/{workspace}/retl/drafts` and per-sync drafts at `GET /admin/v1/workspaces/{workspace}/retl/syncs/{syncId}/drafts`. Listings are newest first. To inspect one draft, append its ID. Review the latest detail before posting a decision with both returned versions.

### Review model SQL

On an enabled Klaviyo test sync, choose **Draft history**, then **Model SQL** under **Draft type**. Edit **Proposed SQL**. For example, if the model selects `first_name`, you can select `preferred_name AS first_name` to use a different source column for the same profile field.

Only the inputs to optional profile fields and properties can change. Keep the table, output names, primary key, customer match, email and consent unchanged.

- Select from one table with a one-, two- or three-part name. Use unquoted ASCII identifiers of up to 63 characters each.
- Name every column explicitly. A column can have an `AS` alias. To change case or trim spaces, use `UPPER(column) AS output`, `LOWER(column) AS output` or `TRIM(column) AS output`.
- An existing `WHERE sourceKey IN (...)` filter can stay unchanged. The list can contain nonnegative integers or single-quoted IDs made of letters, digits, dots, underscores and hyphens. You can keep `ORDER BY` on the key with optional `ASC` or `DESC`. Leave out joins, wildcards, comments and other filters.

Leave secrets and personal data out of SQL. The owner API retains both versions in draft history, including closed requests. SQL changes cannot be exported for another sync.

Choose **Submit draft**. The API reads both queries in the test warehouse. They must return the same 1 to 10,000 keys and preserve customer matches and permissions. **Changed** counts rows whose mapped profile differs between the two queries. **Held by consent** includes every row without marketing permission. Those counts can overlap. A proposal leaves the current query active and queues no deliveries.

Another eligible operator opens **Sync drafts**, **Review draft** and **Review SQL**. Compare **Previous SQL** and **Proposed SQL** before selecting **Approve change** and **Confirm approval**. Studio checks both texts against the draft. Approval compares the results again. If they changed, reject or withdraw the request and submit a new draft. Refresh and check draft history after an interrupted reply.

Approval keeps the schedule and checkpoint. The next run can send eligible changes. To roll back, open **Draft history** on the sync, filter by **Approved** and choose **View draft**, **Review SQL**, then **Propose previous SQL**. Check the prefilled text and submit a new draft for independent review. Restoring a query does not undo earlier deliveries.

Upgrade readers to recognize SQL drafts and apply migration `0044_retl_query_drafts.sql` before enabling this workflow. Every API instance must support SQL decisions. Keep compatible readers and the schema during rollback.

### Move one approved change to another test sync

Sign in through Console as an owner or admin with operator access. Both syncs must be enabled, isolated Klaviyo test syncs. The target keeps its SQL, warehouse connection, credentials, destination and checkpoint.

1. At the source, open **Draft history** and set **Draft status** to **Approved**. Choose **View draft** for a change that is still in effect, then **Export change**. Save `sync-change.json`.
2. In the target environment, select the sync and open **Draft history**. Under **Draft type**, choose **Import change** and select the **Change file**. A new or replacement mapping requires a **Target warehouse column** from this sync's query. For a removal or a schedule, no column is needed.
3. Choose **Preview change**. Compare **Current here** and **Proposed here**. This step reads the target configuration without querying warehouse rows or changing the sync. Changing the file or column requires a new preview.
4. Choose **Submit for review**. Submission checks a new column against the target warehouse. A second operator in that environment must review the new draft and confirm the decision. If the target has changed, refresh drafts and preview again. Check the resulting setting before the next run.

The file uses `archway.connections.sync-change/v1` and carries one interval, a switch to manual runs, or a field and an instruction to set or remove its mapping. It carries no column names, resource IDs or approval. Treat every file as an unverified proposal. To roll back, submit the previous target setting as a fresh draft and ask another operator to approve it. Removing a mapping leaves previously delivered profile values in place.

### Delete a paused warehouse sync

Use **Pause sync** if you expect to resume from the same checkpoint. Deleting a sync permanently removes its model configuration, checkpoint rows, runs, sync drafts and custom run requests. It disables the source and leaves the dedicated test destination disabled. They remain tied to past events and deliveries. Existing consent decisions and Klaviyo profiles stay unchanged.

1. Sign in through Console as an organization owner or admin with local operator access. Choose a test Warehouse → Klaviyo sync. Settle unresolved deliveries and close pending drafts. Pause the sync and confirm the pause.
2. Select **Review deletion**. Verify the sync name and the four record counts. Resolve any blockers. If you need the history, cancel and leave the sync paused.
3. Type the exact name and choose **Delete sync**. If the review is stale, reload and review the changes. A new sync with the same name gets a new ID and needs its own baseline.
4. If the response was interrupted, choose **Retry deletion**. The same operator can recover the receipt using the original sync ID and deletion revision. A later sync with the same name is independent.

The [CLI and MCP instructions](../packages/mcp/README.md#delete-a-paused-test-sync) use the same API. Read `GET /admin/v1/workspaces/:ws/retl/syncs/:id/retirement`. When `can_delete` is true, confirm with `DELETE` on that same path and a JSON body containing `confirm: true` and the returned `revision`. The separate `sync_revision` identifies the listed configuration. Never fall back to the older generic delete path on an earlier server.

Apply migration `0040_retl_sync_retirements.sql` and update all API instances before enabling this workflow. Back up the receipt table with the retained sources and destinations. During a rollback, keep the migration and a compatible API in place. Older admin servers cannot recover these receipts or export a workspace with retired bindings. Restore from a snapshot only in isolation and reconcile subsequent consent and erasure before any activation. A worker rollback alone does not undo a deletion.

## Compare a Klaviyo list with an audience

In **Audiences & Journeys**, open **Cohort syncs** and choose **Compare list** on a Klaviyo List sync. A signed-in workspace reader can check an enabled or paused sync. The comparison uses the configured list and the same Klaviyo account as the sync. Studio requires Console OIDC. This is a real provider read outside the local fixture. The account needs [list and profile read access](https://developers.klaviyo.com/en/reference/get_profile_ids_for_list).

- **Expected** counts unique Klaviyo profile IDs in the latest saved sync membership. Newly eligible people may still be waiting for materialization. **On list** comes from the Klaviyo pages read during this check.
- **Missing** profiles are expected but absent. **Other members** may come from another source. Check their origin before changing the list. [Removing someone from a list](https://developers.klaviyo.com/en/reference/remove_profiles_from_list) does not unsubscribe that person.
- **Pending** includes work in progress. **Failed** counts deliveries in the dead letter queue. After a lost response, the list can match even while a delivery is pending. Check the outbox before retrying. Comparing neither retries nor acknowledges a delivery.

The comparison reads up to 10,000 local rows and 100 pages of 100 profile IDs. If the local snapshot changes while pages are loading, refresh the syncs and compare again. The provider can change between pages. **Compare again** starts a fresh read and discards the previous result. An incomplete read returns no counts.

The [CLI and MCP commands](../packages/mcp/README.md) read the same summary through `GET /admin/v1/workspaces/:ws/cdp/audience-syncs/:syncId/klaviyo-membership`. The response excludes provider identifiers and cursors.

## Rehearse email and SMS subscriptions

The [Segment Subscribe Profile and Unsubscribe Profile actions](https://www.twilio.com/docs/segment/connections/destinations/catalog/actions-klaviyo) change marketing permission. They are separate from importing a profile, forwarding an event or adding a list member.

Only the local browser fixture injects a subscription receiver for one isolated test workspace. Normal Studio and production deployments do not enable this module. The receiver accepts synthetic addresses only. The fixture never uses a Klaviyo credential.

1. Open a seeded profile in Studio. **Klaviyo subscriptions** compares saved consent with the test receiver separately for email and SMS. Check the endpoint and saved consent status in the profile before reviewing a change. A viewer can compare states.
2. A signed-in Console administrator or owner with operator access can select a ready action. Confirm only the named channel. The server checks the current review again. If the comparison changed, use **Check status** and review the new state.
3. **Pending** means the receiver returned HTTP 202. **Uncertain** means the reply did not establish acceptance. Use **Check status** to read the receiver again. A refresh cannot resubmit a job. A lost reply with no observed effect stays unresolved for investigation.
4. If a grant arrives after a withdrawal, review and confirm the unsubscribe separately. A later grant must never override a receiver opt-out or suppression. Neither action edits the Connections consent ledger.

The fixture exercises one profile and channel per request against the [subscribe](https://developers.klaviyo.com/en/reference/bulk_subscribe_profiles), [unsubscribe](https://developers.klaviyo.com/en/reference/bulk_unsubscribe_profiles) and [profile lookup](https://developers.klaviyo.com/en/reference/get_profiles) shapes for revision `2026-10-15`. It excludes list selection, historical imports, batching, resubscription, actual opt-in messages and delivery. A real subscribe request can clear suppressions or trigger opt-in messages. Keep these tests separate from live account qualification.

### Test API

With the fixture running, read `GET /admin/v1/workspaces/{workspace}/cdp/profiles/{profileId}/klaviyo-subscriptions`. Each channel has saved consent, receiver status, an opaque revision, state, optional action and reason. Submit to the same path with `POST` using just `channel`, `action`, the reviewed `revision` and `confirm: true`. A stale review returns 409. The API never accepts an address or destination URL from that request. See the [CLI and MCP instructions](../packages/mcp/README.md#rehearse-one-klaviyo-subscription).

## Repeat the browser proof

Use Node 24 or 26, pnpm, a disposable PostgreSQL 18 cluster, a built Archway Pixel ESM directory and a local Playwright installation with Chromium. Run from the repository root. The test creates and removes only its generated databases and runs the Next.js development server on loopback. Next may generate its standard app guidance file on first launch.

```sh
pnpm install --frozen-lockfile
pnpm build
export TEST_DATABASE_ADMIN_URL=postgresql://postgres@127.0.0.1:55491/postgres
export PLAYWRIGHT_DIR=/path/to/project-with-playwright-core
export ARCHWAY_PIXEL_DIST=/path/to/pixel/esm
export STUDIO_EVIDENCE_DIR="$(mktemp -d)"
pnpm test:stage1:studio
pnpm test:subscriptions:studio
pnpm test:list:studio
```

To include [Connect's four warehouse reads](../packages/mcp/README.md#read-warehouse-runs-from-connect),
use a trusted local Archway Connect checkout with its built modules and dependencies.
From the same shell, set `CONNECT_ROOT` to its absolute path and run the following with Bun installed.
This loads code from that checkout into the tests. It uses the local Console issuer and loopback server.

```sh
export ARCHWAY_CONNECT_MODULES="$(mktemp -d)"
(cd "${CONNECT_ROOT:?Set CONNECT_ROOT}/dist/lib/connect" && bun build --target=node --format=esm \
  --outdir "$ARCHWAY_CONNECT_MODULES" federation/upstream-client.js federation/namespace.js front-door/meta-tools.js) &&
  node --test --test-concurrency=1 --test-name-pattern='Cancel a warehouse read,|Removing a member' \
    scripts/membership-studio.mjs scripts/stage1-studio.mjs
```

Look for both “Connect admitted four read tools” and “Connect refused both” in the output.
The first checks eleven attempts and the full diagnosis against the API. The second checks that an
existing call and fresh discovery both fail after the test directory withdraws membership.
Without `ARCHWAY_CONNECT_MODULES`, the browser tests skip those Connect assertions.

The list test reads two pages from an isolated receiver after it accepts two additions and loses the acknowledgment. It checks the pending outbox, retry, withdrawal during a read, pause and resume. The 99 unrelated members remain on the list. Use `STUDIO_BROWSER=firefox pnpm test:list:studio` for Firefox.

The subscription test starts its own queue and synthetic profiles. It checks a delayed reply, a lost reply, stale confirmation, withdrawal and a separate approved change through each of CLI and MCP. Inspect `subscriptions.json` for the six requests and independent readbacks. Run `STUDIO_BROWSER=firefox pnpm test:subscriptions:studio` to repeat in Firefox.

The Pixel directory must contain `index.js` and any imported `chunk-*.js` files. A single ESM bundle from `packages/pixel/src/index.ts` also works. Use only a disposable loopback database URL without query parameters. The harness creates a non-superuser test role for row-level security and supplies its own short-lived local Console issuer. No live API keys are needed. To repeat with Playwright Firefox installed, choose a fresh evidence directory and run `STUDIO_BROWSER=firefox pnpm test:stage1:studio`.

The test uses real navigation, signed OIDC login, Studio’s backend proxy, PostgreSQL, collector, worker and scheduler. The clock advances through two schedule windows. Only the test harness substitutes transports. Segment stays in memory. A loopback HTTP receiver handles Klaviyo profile imports and events. An unexpected URL or provider credential lookup fails the test.

The evidence directory contains screenshots, simulated requests in `receipts.json` and 15 independent readbacks in `readback.json`. The first 503 follows a stored event. The retry must leave one copy. A later 503 precedes storage and consent withdrawal on the next page must prevent a retry. The test also checks that Global Privacy Control stops new marketing deliveries, then drops the response to a full opt-out after the collector commits it. Retrying after reload must return a duplicate for that same decision and the database must still show the shopper’s denial.

The warehouse checks cover the silent baseline, a postal-code-only change, a properties-only update after recovery and the identities that must remain absent. The BigQuery fixture returns boolean and integer cells as strings. The receiver checks that they arrive as a boolean and a number. Counts in each readback cover the identities queried at that step.

A two-operator schedule review checks rejection, dismissal, approval, a rollback through the built CLI and MCP, and a pause during confirmation. It checks the effective configuration, all 100 checkpoint rows and the receiver after each step.

The deletion test cancels a review, changes the sync from another session and rejects the stale confirmation. It drops a successful acknowledgement and checks the original receipt after a retry. It also creates a replacement with the same name and verifies that retrying through the CLI and MCP leaves the replacement untouched. A fresh review authorizes the replacement separately. The test receiver checks that only the eligible profile remains.

A separate test holds a local BigQuery fixture response while the operator cancels the run. The first receipt reports `unconfirmed`. The fixture accepts a stop request and still reports the job running before confirming that it stopped. The worker must fail to apply changes. One retry, eight manual repeats and one scheduled run produce one profile. The browser verifies both pages and the cancelled attempt. The CLI and MCP read the same history as the owner API. The test saves the receiver checks under `history-`.

Two isolated workspaces exercise pause and resume. Both change a value after review, reject the stale confirmation and verify that the original checkpoint survives a fresh confirmation. The PostgreSQL case resumes on a 15-minute schedule and the BigQuery fixture resumes manually. Each repeats the run, compares the results, pauses again and checks saved settings through the API, CLI and MCP. The BigQuery case then withdraws consent, resumes and verifies that **Replay all events** blocks the previously delivered update before another run. Their local receipts and readbacks use the prefixes `resume-postgres-` and `resume-bigquery-`.

A separate Studio run enables all five mappings in a new test workspace. It checks both commerce event names before handoff, reads both metrics back from the local receiver, rejects a repeated order, checks that a pending checkout becomes `blocked_consent` after withdrawal and compares the restored settings across the API, CLI and MCP. The extra events go to `commerce-receipts.json` and `commerce-readback.json` so the three-trigger qualification receipt stays separate.

This proof covers a synthetic Segment destination subscriptions export, the version 1 mapping subset and warehouse profile upserts. Full workspace export conversion, arbitrary subscription logic, live cloud warehouses, subscription writes, live provider acceptance and production routing changes are outside this rehearsal.

### Remove a member during an edit

With the same loopback database, built CLI and browser tools, use a fresh evidence directory and run `node --test scripts/membership-studio.mjs`. The test saves one tracking plan edit and opens another. It deactivates the member in a local PostgreSQL directory before the second save. It checks the rejected save and reload, both OIDC scopes, the CLI and MCP exports, a foreign source binding and the remaining owner's view.

The fixture supplies the API verifier's `resolveBinding` and `authorizeOrgScope` callbacks. Both read current membership on each request. A deployment using static store bindings or organization grants alone cannot observe directory removal this way. Verify both callbacks against the identity service used by that deployment.

## Qualify a dedicated Klaviyo test account

This optional command runs separately from Studio. [Klaviyo test accounts](https://developers.klaviyo.com/en/docs/create_a_test_account) share the provider’s production infrastructure. Use only a dedicated, approved test account with all flows in draft. Keep the account isolated throughout the check. Scope the credential to [accounts](https://developers.klaviyo.com/en/reference/get_accounts) and [flows](https://developers.klaviyo.com/en/reference/get_flows) read access, profile and event read/write access and metric read access for the included event metrics. Never inject the credential into the browser test.

In the designated Doppler config, bind `CONNECTIONS_SANDBOX_KLAVIYO_ACCOUNT_ID` to the independently verified test ID and `CONNECTIONS_SANDBOX_KLAVIYO_PRIVATE_API_KEY` to its scoped key. The reader rejects a mismatched ID, a missing or false `test_account` flag, non-draft flows and paginated or ambiguous results.

Run the read-only target check first. Set the project and config explicitly for the selected account.

```sh
check_klaviyo() {
  doppler run --project "$QA_PROJECT" --config "$QA_CONFIG" \
    --only-secrets CONNECTIONS_SANDBOX_KLAVIYO_ACCOUNT_ID,CONNECTIONS_SANDBOX_KLAVIYO_PRIVATE_API_KEY \
    -- node scripts/stage1-qualify.mjs "$@"
}
check_klaviyo --target
```

**The following command writes to Klaviyo.** Use it once with a successful rehearsal completed within 15 minutes. The command checks all 15 browser checkpoints, including the withdrawal after a key change, and confirms the run’s synthetic identities are absent. Older 14-checkpoint files support readback only. It then claims that proof file before sending. Keep the original file and its `.send-claimed` companion together.

```sh
check_klaviyo --send-test "$STUDIO_EVIDENCE_DIR/readback.json"
```

The probe uses the browser run’s time and UUID to generate fresh external IDs and fixed sample data. It sends five [profile imports](https://developers.klaviyo.com/en/reference/create_or_update_profile) and three [event requests](https://developers.klaviyo.com/en/reference/create_event) through the adapter. Two attempts share one event ID. It sends no contact details, captured payloads or subscription changes. This checks provider behavior for the synthetic cases independently of Studio’s test routes.

Use readback after processing, including after an uncertain response. Repeat only the read. A [202 can hide a duplicate or a dropped event](https://developers.klaviyo.com/en/reference/events). A passing read requires four distinct profiles with the expected warehouse values, two matching events on the website profile, no warehouse events and four absent controls, including the customer whose warehouse key changed. Earlier runs have three controls. Stop to investigate any discrepancy. The command leaves the synthetic records in the test account.

```sh
check_klaviyo --readback "$STUDIO_EVIDENCE_DIR/readback.json"
```

## Read a delivery outcome

An accepted delivery counts one destination event. A batch can include
multiple events in a single request. HTTP 202 alone does not confirm that
a record is stored. Check the destination receipt before resolving an
uncertain write.

The Admin API now reports simulated completions as `dry_run` in the event
inspector, delivery list and health counts. Filter by `status=dry_run`
to review them. The worker keeps a terminal row and an attempt record.
Studio excludes rehearsals and `maybe_delivered` from accepted counts,
last success and the success rate. When no accepted or failed outcome
exists, the rate is unavailable. A later verified acceptance supersedes
an earlier simulation.
