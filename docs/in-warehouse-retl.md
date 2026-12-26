# In-warehouse Reverse ETL, Mode 3 audiences and CRM object actions

The local Reverse ETL runner (`retl/runner.ts`) loads a whole model into Connections and diffs it against `retl_sync_state` in Postgres. That caps a model at 50,000 rows. The modules here move the diff into the customer's warehouse and stream only the changes out:

| Module | What it does |
| --- | --- |
| `warehouses/in-warehouse-diff.ts` | Plans and runs a hash diff inside the warehouse, for Postgres, ClickHouse, BigQuery, Snowflake, Databricks and Redshift. |
| `warehouses/warehouse-materialize.ts` | Mode 3. Computes an AudienceIR audience with a salted holdout inside the warehouse and emits entered and exited cohort deltas. |
| `warehouses/redshift.ts` | Redshift Data API driver with its own SigV4 signer and the shared read-only SQL guard. |
| `retl/object-actions.ts` | Maps rows to HubSpot, Salesforce and Klaviyo records and syncs them, behind the privacy firewall and the consent gate. |
| `warehouses/scale-routes.ts` | `mountWarehouseScaleRoutes(admin, deps, workspaceOf)`, the admin routes below. The server mounts these routes in `app.ts`. |

## In-warehouse hash diff

`planInWarehouseDiff(spec)` returns an `InWarehouseDiffPlan`. The plan is plain SQL that you can read, and nothing has run yet. It uses two tables in a namespace you choose:

- `archway_retl_state (sync_id, primary_key_hash, row_hash, last_consent_scope, updated_at)`. This is all the state there is: no raw key, no column values.
- `archway_retl_stage (sync_id, primary_key_hash, row_hash, consent_scope)`. This run's snapshot, cleared when the run commits.

`runInWarehouseDiff(executor, plan, { dryRun, pageSize, onBatch })` runs one transaction:

1. Create both tables if missing, then stage the model as hashes. The row hash covers the sorted hash columns and the consent scope.
2. Refuse null or duplicate primary keys.
3. Count added, updated, removed and unchanged rows. At 5,000 or more staged rows, PostgreSQL first refreshes statistics on sync IDs and primary key hashes in both tables. Fresh syncs can otherwise trigger repeated full scans before autovacuum updates the estimates.
4. Stream changes in bounded pages ordered by `primary_key_hash` (default 5,000 rows). An added or updated change carries only `selectColumns`: the primary key, the hash columns and the consent column. A removed change carries hashes only, because the state keeps no raw key.
5. Apply updates, remove missing keys in `diff` mode and clear the stage. PostgreSQL prunes before insertion to avoid scanning a new baseline for removals.

A dry run executes the same steps and then rolls back, so nothing changes. If `onBatch` throws, the whole run rolls back and the next run streams the same changes again. Downstream delivery should therefore be idempotent per change, as the event ids of the local runner are. The modes behave like the local runner: `insert_only` ignores updates, `upsert` ignores removals, and `diff` emits removals.

| Dialect | Hash | Commit | Executor |
| --- | --- | --- | --- |
| postgres | `encode(sha256(convert_to(..)), 'hex')` | `INSERT .. ON CONFLICT`, `NOT EXISTS` anti-join | `postgresInWarehouseExecutor(client)` |
| redshift | `SHA2(.., 256)` | `MERGE` | `RedshiftWarehouseDriver#executor()` (one Data API session) |
| snowflake | `SHA2(CONCAT_WS(CHR(31), ..), 256)` | `MERGE` | plan only |
| bigquery | `TO_HEX(SHA256(ARRAY_TO_STRING(..)))` | `MERGE` | plan only |
| databricks | `sha2(concat_ws(char(31), ..), 256)` | `MERGE` (Delta) | plan only |
| clickhouse | `lower(hex(SHA256(arrayStringConcat(..))))` | `DELETE` + `INSERT` (MergeTree) | plan only |

The model SQL goes through the same read-only guard as Reverse ETL. ClickHouse and Postgres use `validateReadOnlySql`. The HTTP warehouses use the stricter `validateWarehouseSql`. Identifiers, the sync id and the page cursor must match strict patterns before they are written into SQL. Only planner output is typed `ManagedSql`, and only `ManagedSql` reaches the write path of an executor.

Use deterministic SQL. The PostgreSQL executor takes a transaction-scoped advisory lock for the state table and sync ID. A competing run fails before staging. The model and payload use one repeatable-read snapshot. A single cursor fetches bounded pages, and a changed payload that no longer matches its staged hash aborts the run. A concurrent change appears in the next run. An unchanged snapshot skips the payload query. Executors without a cursor use keyset queries and require a stable source for the entire run.

Use the same PostgreSQL client inside `onBatch` to enqueue local delivery intents in the same transaction. If interrupted, the next run recomputes uncommitted pages. External side effects cannot be rolled back by this transaction. Read current consent again before delivery.

## Mode 3 audience materialization

`compileAudienceMembers(dialect, ir, graph, binding)` compiles AudienceIR for BigQuery, Snowflake, Databricks, Redshift or Postgres. The shared compiler checks every column against both the `segmentation` and `warehouse_export` policies and refuses on any failure. For Postgres and Redshift, the module takes the compiler's double-quoted Snowflake form and rewrites the placeholders, the timestamp casts and `contains`. It checks that each rewrite applied.

Holdouts are computed in SQL as `first 32 bits of MD5("<salt>:<profile_id>") mod 10000 < bps`. Every dialect computes the same bucket, and so does the JavaScript twin `holdoutBucket(salt, id)`. A holdout therefore stays the same when an audience moves to another warehouse. `FARM_FINGERPRINT` was rejected because it exists only in BigQuery.

- `previewWarehouseMaterialization(query, members, holdout, { pageSize, maxPages, cursor })` is read-only. It pages member ids with their buckets through the existing drivers and returns `members`, `held_out`, `eligible`, and a `next_cursor` to resume from.
- `planWarehouseMaterialization` and `runWarehouseMaterialization(executor, plan, { runKey, onBatch })` keep `archway_audience_state (audience_id, profile_id, held_out, updated_at)` in the warehouse. Each run stages the members and computes changes with a `FULL OUTER JOIN`. It then emits `CohortDeltaBatch` pages (`entered`, `exited`, `heldOut`, `nextCursor`) and commits, all in one transaction. The idempotency keys are derived from the audience, action, profile and `runKey`, so a retried run produces the same keys. The state stores opaque profile ids so that exits can be named. It stores no contact data.

## Redshift driver

`redshiftConfigSchema` is strict. It takes `region` (`^[a-z]{2}-[a-z]+-\d$`); either `clusterIdentifier` with `dbUser`, or `workgroupName` for Serverless; `database`, `schema`, `accessKeyId` and `secretAccessKey`; an optional `sessionToken`; and `timeoutMs` of 30 s or less. The driver builds the origin `https://redshift-data.<region>.amazonaws.com` from the region alone. It signs each request with SigV4 (checked against AWS's published `get-vanilla` vector) and calls `ExecuteStatement`, then `DescribeStatement`, then the `GetStatementResult` pages. The byte, request and row budgets are the same as for the other drivers. Seal credentials with `sealRedshiftConnection` and store them as `retl_redshift/sealed_credentials`.

## CRM object actions

`ObjectSyncSpec`:

- `target`: one of `hubspot_contact | hubspot_company | hubspot_deal | salesforce_contact | salesforce_account | klaviyo_profile`.
- `sync_mode`: one of `upsert | insert_only | update_only | mirror_delete`.
- The other fields are `model`, `match_key`, `field_mappings`, `delete_behavior` and `consent`.

`runObjectActions` enforces two checks:

1. **Privacy firewall.** It checks every mapped source column with `evaluateColumnAccess(graph, model, column, "external_destination")`. A `sync_blocked`, `redacted`, `blocked` or unregistered column fails the whole spec before any record is planned. The route answers 422.
2. **Consent gate.** Each written record goes through `applyConsentGate`, and only the gated traits are sent. A record whose scope is below the target's requirement is `blocked`. The requirement is `analytics` for CRM objects and `marketing` for Klaviyo. A delete carries only the match key and skips the gate, so a withdrawal can still remove the record.

Vendor failures are classified as follows. 401 and 403 are `reauth`, and the run makes no further calls. 408, 425, 429, 5xx and network errors are `retry`. Any other 4xx is `rejected`. Reports carry a 16-hex hash of each match value and never the raw values.

Vendor notes:

- HubSpot upserts with `batch/upsert` and an `idProperty`. That property must be unique on the HubSpot side, which `email` is for contacts. `mirror_delete` archives.
- Salesforce upserts through sObject Collections, by an External ID field. Match values are escaped in SOQL. `mirror_delete` deletes.
- Klaviyo uses the destination adapter’s revision and `profile-import` for upserts. A target field of the form `properties.<name>` maps to a custom property. Update-only requires exactly one matching profile. Multiple matches and a next page both stop the update.
- Every `mirror_delete` row needs an explicit flag. True, 1, t, yes and y request removal. False, 0, f, no and n request upsert. Missing or ambiguous flags stop the whole batch before dispatch. Conflicting operations on the same eligible key also stop the batch. A missing row in a snapshot never requests deletion on its own.
- Klaviyo mirror removal requests [permanent profile deletion](https://developers.klaviyo.com/en/reference/request_profile_deletion) by email or phone number. An external ID is invalid for this operation. An `ok` result with `deletion_requested` records submission only. Verify completion separately before considering reinsertion, which requires fresh marketing permission. Use list membership operations to remove someone from a list while keeping the profile.

### Review an email change across Klaviyo test accounts

Use `runKlaviyoEmailChange` in a trusted server job for one warehouse row. The generic Admin and MCP previews remain offline. This separate operation reads the provider on preview and requires an explicit apply. Supply the workspace's graph, an `update_only` Klaviyo profile spec matching `external_id` with one `email` mapping, and a fresh row with marketing consent.

1. Resolve each binding server-side from the authorized workspace. Pass distinct `destinationId`, `accountId` and `runtime` values in `destinations`. Each credential needs `accounts:read` and `profiles:read`. An update also requires `profiles:write`.
2. Omit `dryRun` to preview. The operation [verifies each test account](https://developers.klaviyo.com/en/reference/get_accounts) before sending any row values. It [looks up the external ID and proposed email separately](https://developers.klaviyo.com/en/reference/get_profiles). A missing profile stays missing. A second owner, ambiguous lookup or incomplete page prevents a write. Each result names a local destination ID and omits raw identifiers and profile values.
3. After operator approval, pass each approved destination's `review_digest` back as its `reviewDigest` and set `dryRun: false`. A digest detects changes to the binding, profile ID or old and new addresses. It confers no permission. Recheck authorization and load current consent before applying.
4. The operation repeats the reads and [updates only the reviewed profile's email by profile ID](https://developers.klaviyo.com/en/reference/update_profile). It checks the saved email on the same profile by external ID before reporting success. A lost or unreadable update response, transient write error, failed verification request or mismatched readback returns `blocked` with `unconfirmed_update`. Reconcile the account before continuing. It never creates or merges a profile. Repeating a completed change reports `unchanged`.

The lookups and update are separate requests. A competing edit can still occur after the final read. Inspect a rejected write such as HTTP 409 or an uncertain transport result in that account before retrying. Review again against current data. Other accounts settle independently.

## Admin routes

| Route | Body | Result |
| --- | --- | --- |
| `POST /workspaces/:ws/retl/in-warehouse-plan` | `sync_id`, `dialect`, `state_namespace`, `model_sql`, `primary_key_column`, `hash_columns`, `consent_column?`, `default_consent_scope`, `sync_mode`, `page_size` | The plan and the SQL for its first page |
| `POST /workspaces/:ws/cdp/audiences/warehouse-materialize` (CDP only) | `connection_ref`, `driver` (`bigquery`, `snowflake`, `databricks` or `redshift`), `audience_id`, `ir`, `holdout {bps, salt}`, `page_size`, `max_pages`, `cursor?`, `state_namespace?` | Read-only preview counts, a resumable cursor, and the stateful plan when `state_namespace` is given |
| `POST /workspaces/:ws/retl/object-actions/preview` | `spec`, `rows` (≤ 200) | A dry-run report. Returns 422 with `violations` when the firewall refuses a column |

## Not yet wired

- The admin planning route only returns SQL. Enabling a schedule on a regular sync does not grant warehouse write access.
- The cohort sync outbox does not consume `CohortDeltaBatch` yet. Until it does, do not commit a stateful materialization from a route, because the deltas would be lost.
- Only Postgres and Redshift have write executors. Snowflake, BigQuery, Databricks and ClickHouse are plan-only until their drivers can run managed statements.
- `scale-routes.ts` repeats the credential unsealing from `connections.ts`, because that file was out of scope. Move it there when Redshift joins `EXTERNAL_WAREHOUSE_KINDS`.
