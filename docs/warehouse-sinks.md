# Warehouse event sinks: BigQuery, Snowflake, S3 / R2 / GCS

Three destinations stream post-consent events into a warehouse or a data lake. They follow the [ClickHouse](clickhouse.md) sink's rules on privacy and deduplication, and they all store one row shape.

| Type | Label | Writes | Batch | Requests a second |
| --- | --- | --- | --- | --- |
| `bigquery_sink` | BigQuery Event Sink | `tabledata.insertAll` streaming insert | 500 | 10 |
| `snowflake_sink` | Snowflake Event Sink | one parameterized `MERGE` through the SQL API v2 | 500 | 5 |
| `object_storage_sink` | S3 / R2 / GCS Data Lake & Iceberg Sink | one gzip NDJSON object per batch, plus a manifest | 1000 | 10 |

The code is in `packages/destinations/src/warehouse-sinks/`. `WAREHOUSE_SINK_ADAPTERS` holds the three adapters by type. It is not yet in the package's `ADAPTERS` map: the integration wave adds it there, so until then no worker delivers to these types.

## The row

Every sink stores `WarehouseEventRow` (`common.ts`). The column registry `WAREHOUSE_COLUMNS` drives the row, all three DDLs and the Snowflake MERGE, so the sinks cannot drift apart.

| Column | Holds |
| --- | --- |
| `insert_id` | `sha256(workspace_id:source:event_id:trust)` |
| `schema_version` | `1` |
| `workspace_id`, `event_id`, `event_name`, `type`, `source`, `environment` | as on the event |
| `occurred_at`, `received_at` | RFC 3339 UTC timestamps. `received_at` is the worker's clock when it maps the event |
| `consent_scope`, `trust` | the effective scope (`analytics` or `marketing`) and source trust (server 2, browser 1) |
| `row_version` | `trust * 1e13 + received_at` in epoch ms |
| `user_hash`, `instance_hash`, `session_hash` | workspace-scoped SHA-256 of the user, instance and session ids |
| `person_key_hashes` | workspace-scoped SHA-256 of each person key (`em:…`, `ph:…`, `uid:…`, `iid:…`), for erasure |
| `page_url`, `page_path`, `referrer`, `referrer_origin`, `locale`, `timezone`, `utm_*` | page and campaign fields, cleaned |
| `click_id_types` | which click ids the event carried (`gclid`, `fbp`), never their values |
| `currency`, `value_minor`, `order_id`, `item_count` | money fields |
| `items_json`, `properties_json` | cleaned items and properties, as JSON text |

**No raw personal data.** The row never holds traits, ip or user agent. Properties and items lose identity keys (email, phone, names, address parts, birth date, gender, ip, user agent, forwarded addresses) at any depth, and a value shaped like an email becomes `[email]`. Page and referrer URLs lose identity and click-id query parameters, email-shaped values, embedded credentials and the fragment. Only keys are cleaned, not free text: a custom event that writes a name into a note field keeps it.

**Hashes are scoped to the workspace.** Each hash is `sha256("archway.warehouse.v1:<workspace_id>:<kind>:<value>")`. The same customer hashes differently in two workspaces, so tables cannot be joined across tenants.

**Gates.** `map()` skips an event when:

- it has no workspace (`tenant_id`);
- its effective consent scope is `unknown` or `denied` (the category is `analytics`; the router checks this too);
- `properties.retl_sync` is set. Reverse ETL output came from a warehouse, and sending it back would loop.

## Deduplication and trust

- `insert_id` is stable for one copy of one event. The browser and server copies of one order get different ids, so neither is dropped as a repeat of the other.
- `row_version` puts trust first: a server copy outranks any browser copy, and at equal trust the later copy wins.
- The batch token is a SHA-256 over the batch's sorted insert ids. The same events give the same token on every retry, in any order.

How each sink uses them:

- **BigQuery** sends `insertId` per row. BigQuery deduplicates on it for about a minute, best effort, so a duplicate can still land. Read the latest row per event:

  ```sql
  SELECT * FROM `project.dataset.events`
  QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, event_id ORDER BY row_version DESC) = 1
  ```

- **Snowflake** merges on `(workspace_id, event_id)` and replaces a stored row only with a higher `row_version`. The table holds one row per event, and running a batch twice changes nothing.
- **Object storage** names each object by its batch token, and sorts rows by `insert_id` inside it. A retry overwrites the same object with the same events. Two batches can still hold copies of one event, so read the latest copy with the same window. Engines without `QUALIFY` (Trino, Spark) put `ROW_NUMBER()` in a subquery and keep row 1.

## BigQuery

Config: `projectId`, `datasetId`, `tableId` (default `events`).

Credentials, either:

- `access_token`: a short-lived OAuth token, used as given; or
- `client_email` and `private_key` (and optional `private_key_id`) of a service account. The sink signs an RS256 JWT for the `bigquery.insertdata` scope and exchanges it at `https://oauth2.googleapis.com/token`. The token is cached under a digest of the credential until a minute before it expires. A 401 from BigQuery drops the cached token.

Each batch is one `POST …/projects/{projectId}/datasets/{datasetId}/tables/{tableId}/insertAll` with `skipInvalidRows: true` and `ignoreUnknownValues: false`.

**Partial failures.** A 200 can carry `insertErrors`. Only the rows named there fail. The other rows are stored and reported ok. A row with reason `invalid` is dropped. A row with reason `stopped`, `backendError`, `internalError` or `timeout` is retried.

**Errors.** 401 and 403 reauth, except a 403 `rateLimitExceeded` or `quotaExceeded`, which retries. 429 and 5xx retry. 400 and 404 drop. Only the error reason is logged, because the message can quote a value.

`bigQueryEventsTableDdl(projectId, datasetId, tableId)` returns the `CREATE TABLE`, partitioned by `DATE(occurred_at)` and clustered by `workspace_id, event_name`.

## Snowflake

Config: `account` (the stem before `.snowflakecomputing.com`, such as `myorg-myaccount` or `xy12345.us-east-2.aws`), `database`, `schema`, `table` (default `EVENTS`), and optional `warehouse` and `role`.

The account must match `^[a-z0-9][a-z0-9_-]{1,63}(?:\.[a-z0-9-]+)*$` and must not contain `snowflakecomputing`. The host is always `https://{account}.snowflakecomputing.com`. A config never supplies a URL, so it cannot point the sink at another server. A stored config that no longer passes fails as a settings problem (reauth) and sends nothing.

Credentials, the first that is set:

1. `programmatic_access_token`;
2. `oauth_token`;
3. `user` and `private_key` (and optional `private_key_passphrase`): a key-pair JWT with `iss = ACCOUNT.USER.SHA256:<public key fingerprint>` and `sub = ACCOUNT.USER`.

**No SQL injection.** The statement text holds only identifiers that passed `^[A-Za-z_][A-Za-z0-9_$]{0,254}$`. The whole batch travels as one bound `TEXT` value, a JSON array, that the statement reads with `PARSE_JSON(?)`. Every batch to one table sends the same statement text.

**Answers.** 200 is ok. 202 means the statement is still running. The sink retries it, because the MERGE is safe to run twice. 401 and 403 reauth, 429 and 5xx retry, 400 and 422 drop. Only the Snowflake error code and SQL state are logged.

`snowflakeEventsTableDdl(database, schema, table)` returns the `CREATE TABLE`, clustered by `(workspace_id, TO_DATE(occurred_at))`. `snowflakeMergeSql` returns the MERGE.

## S3, R2 and GCS

Config, by `provider`:

| Provider | Fields | Host |
| --- | --- | --- |
| `s3` | `bucket`, `region`, optional `endpoint` | `https://{bucket}.s3.{region}.amazonaws.com`, or the endpoint, path-style |
| `r2` | `accountId` (32 hex characters), `bucket` | `https://{accountId}.r2.cloudflarestorage.com/{bucket}`, region `auto` |
| `gcs` | `bucket` | `https://storage.googleapis.com/upload/storage/v1/b/{bucket}/o?uploadType=media` |

All take `prefix` (default `archway/events`) and `writeManifest` (default `true`).

Credentials: S3 and R2 take `access_key_id`, `secret_access_key` and optional `session_token`, and sign with AWS Signature Version 4 (no SDK; the signer passes the AWS test-suite and S3 documentation vectors). GCS takes `access_token`, or `client_email` and `private_key` of a service account, exchanged like BigQuery's for the `devstorage.read_write` scope.

**Custom S3 endpoints.** An `endpoint` (MinIO, another S3-compatible store) must be an https origin with no path, query, fragment or credentials. Its origin must be listed in `CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS` (comma separated). Private, loopback, link-local and metadata hosts are refused even when listed. Before uploading via the default transport, the sink resolves the endpoint's DNS A/AAAA records, refuses any private/reserved address, pins both data and manifest PUTs to the validated public IP(s), and refuses HTTP 3xx redirects without following them. The origin check runs when a destination is saved and again on every send.

**Layout.** One batch is one object:

```
{prefix}/workspace_id={ws}/dt=YYYY-MM-DD/hr=HH/{batch_token}.ndjson.gz
{prefix}/_manifests/dt=YYYY-MM-DD/{batch_token}.manifest.json
```

The adapter's `groupKey` keeps each batch inside one (workspace, day, hour) partition, by `occurred_at` in UTC.

**Manifest.** A JSON file with the schema version, the batch token, the data file's location, format, compression, record count, size and SHA-256, the partition values, the partition spec (`workspace_id` identity, `occurred_at` day and hour), and the min and max `occurred_at`. It holds no wall-clock time, so the same batch gives the same manifest. A loader can use it to commit the file to an Iceberg table and to check the bytes.

**Two requests per batch.** The data object goes first, then the manifest. The adapter contract expects one request per batch, so set `writeManifest: false` if that matters. If the manifest write fails, the batch is retried and both objects are written again. A manifest never names a missing object.

**Errors.** 401 and 403 reauth, 429 and 5xx retry, other 4xx drop. Only the S3 `<Code>` or the GCS error reason is logged.

`icebergEventsTableDdl(catalog, namespace, table, location)` returns an Iceberg v2 `CREATE TABLE` in Spark SQL (`USING iceberg`, `PARTITIONED BY (workspace_id, days(occurred_at))`). Load the NDJSON objects into it with Spark, for example `INSERT INTO lake.archway.events SELECT … FROM json.\`s3://bucket/archway/events/workspace_id=…/dt=…\``. Trino, Athena, DuckDB and Snowflake then read the table through its catalog.

## Erasure

`bigQueryErasureSql(projectId, datasetId, tableId, workspaceId, personKeys)` and `snowflakeErasureSql(database, schema, table, workspaceId, personKeys)` return:

- `sql`: a DELETE of the rows whose `person_key_hashes` overlap the person's key hashes, in one workspace;
- `params`: BigQuery named query parameters, or Snowflake SQL API bindings. No value is written into the SQL text;
- `receipt`: a `WarehouseErasureReceipt` with the sink, workspace, table, sorted key hashes, a SHA-256 of the statement, the request time and a `receipt_id`. `verifyErasureReceipt` recomputes the id, so an edited receipt fails. The receipt holds hashes only and can be logged.

`personKeys` are the keys the erasure subsystem already holds (`em:<sha256>`, `uid:<id>`, …). An empty list throws: a DELETE with no person must never run.

Known limits:

- BigQuery refuses DML on rows still in the streaming buffer, about the last 30 minutes. Run the DELETE again after that window.
- NDJSON objects in a bucket cannot be edited row by row. Rows hold hashes, not raw identity data, but an object that holds an erased person's hashes stays until it is rewritten or expires. Give the landing prefix a bucket lifecycle rule (for example 30 days) and erase from the Iceberg table, which supports `DELETE`.

## Test mode

Test mode is a dry run for all three sinks. Nothing leaves the process, no token is requested, and every item is reported ok with one summary record of the request that would have been made.

## Tests

`node --test "packages/destinations/src/warehouse-sinks/**/*.test.ts"` runs the unit tests and the contract fixtures in `packages/destinations/fixtures/{bigquery_sink,snowflake_sink,object_storage_sink}/`.
