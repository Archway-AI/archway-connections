# Warehouse erasure executors: BigQuery, Snowflake, Databricks

A privacy erasure deletes a person's events from Postgres. The warehouse sinks keep a copy of those events. This module deletes that copy.

`packages/server/src/warehouses/erasure-executors.ts` turns each BigQuery, Snowflake and Databricks destination into an `ErasureSink` (from `packages/server/src/deps.ts`). Each executor runs the sink's own DELETE and waits until the warehouse says it finished.

## What runs

Each executor uses only helpers from `@archwayai/connections-destinations`. Nothing here builds SQL. The person keys travel as SHA-256 hashes in bound parameters, never in the statement text.

| Sink | Statement | API | Waits on |
| --- | --- | --- | --- |
| `bigquery_sink` | `bigQueryErasureSql` (named parameters) | `POST https://bigquery.googleapis.com/bigquery/v2/projects/{projectId}/queries` | `jobComplete: false`: `GET .../queries/{jobId}` until `jobComplete: true` |
| `snowflake_sink` | `snowflakeErasureSql` (bindings) | `POST https://{account}.snowflakecomputing.com/api/v2/statements` | HTTP 202: `GET .../statements/{statementHandle}` until HTTP 200 |
| `databricks_sink` | `databricksErasureSql` (named parameters) | `POST https://{host}/api/2.0/sql/statements`, `wait_timeout: "30s"`, `on_wait_timeout: "CONTINUE"` | `PENDING` or `RUNNING`: `GET .../statements/{statement_id}` until another state |

Before any request, the executor checks the statement's receipt with `verifyErasureReceipt` (Databricks: `verifyDatabricksErasureReceipt`). It also checks that the receipt names this sink and this workspace.

## Names

An executor is named `<type>:<destination id>`, for example `bigquery_sink:0198...`. `lifecycle.ts` looks for that name. When the name is present, the sink's result replaces `warehouse_erasure_sink_not_configured` in the erasure receipt.

## Credentials

| Sink | Credentials |
| --- | --- |
| `bigquery_sink` | `access_token`; or `client_email` and `private_key` (and optionally `private_key_id`) of a service account. The executor signs a JWT and exchanges it at `https://oauth2.googleapis.com/token` for the scope `https://www.googleapis.com/auth/bigquery`. A DELETE needs this scope; the streaming sink's `bigquery.insertdata` scope is not enough. |
| `snowflake_sink` | `programmatic_access_token`, `oauth_token`, or `user` and `private_key` (key-pair JWT), through `snowflakeAuth`. |
| `databricks_sink` | `personal_access_token` (`access_token` is accepted too); or `client_id` and `client_secret` of a service principal, exchanged at `https://{host}/oidc/v1/token` (`client_credentials`, scope `all-apis`). |

Tokens are not cached between erasures.

## Outcomes

An erasure resolves only when the statement finished and succeeded. Every other path throws a `WarehouseErasureError` with a `code`, a `retryable` flag and, for an HTTP answer, a `status`.

| Code | When | Retryable |
| --- | --- | --- |
| `bigquery_streaming_buffer_retry` | BigQuery refused the DELETE because rows are still in the streaming buffer (about the last 30 minutes) | yes |
| `statement_pending` | still running after `maxPolls` polls | yes |
| `statement_canceled` | Databricks `CANCELED` or `CLOSED` | yes |
| `statement_failed` | BigQuery job errors, Snowflake HTTP 422, Databricks `FAILED` | Databricks `[CONCURRENT_*]` / `[DELTA_CONCURRENT_*]` only |
| `invalid_credentials` | HTTP 401 or 403, a refused token exchange, a bad private key | no |
| `http_error` | any other HTTP failure | 408, 429 and 5xx only |
| `network_error` | the request did not complete, or the Databricks host's DNS lookup failed | yes |
| `invalid_response` | an answer without the state or id the executor needs | yes |
| `missing_credentials`, `config_invalid`, `url_not_allowed` | settings problems, including a Databricks host whose DNS answers a private address | no |
| `workspace_mismatch`, `no_person_keys`, `receipt_invalid` | the request does not fit the sink | no |

`lifecycle.ts` keeps the sealed `privacy_erasure_pending_sinks` payload whenever any sink fails, so re-running the erasure request can replay the full expanded key set and deleted `eventIds` later (no automatic background retry sweeper runs yet). `errorLabel` in `safe-error.ts` keeps the class name and the code, for example `WarehouseErasureError bigquery_streaming_buffer_retry`.

The DELETE is idempotent. Running it again after a retryable failure is safe, also when the earlier statement finished after the executor stopped waiting.

## Safety

- **No secrets in errors.** Every thrown message is scrubbed of each credential value, each line of a PEM key, and every token, JWT and Basic header made from them.
- **No vendor messages.** A vendor's error message can quote the statement or a bound value. Only codes are kept: the BigQuery `reason`, the Snowflake `code` and `sqlState`, the Databricks `error_code` and `[ERROR_CLASS]`.
- **Databricks host pinning.** With the global fetch, the executor resolves the host and checks that every A and AAAA record is public (`resolveDatabricksFetch`). It then sends through a fetch pinned to those addresses. A private, loopback or metadata address is refused before any request. The config schema already refuses IP literals and private names.
- **Shared browsers.** With `keepOtherPeople`, `iid:` person keys are left out so another person's rows stay intact, and `lifecycle.ts` passes `done.eventIds` (the exact subject-only rows deleted in Postgres) so `iid:`-only anonymous rows deleted in Postgres are also deleted from BigQuery, Snowflake and Databricks via bound `event_id` parameters.
- **Workspace guard.** With `workspaceId` set, an erasure for another workspace is refused.

## API

```ts
createBigQueryErasureSink(opts: BigQueryErasureSinkOptions): ErasureSink
createSnowflakeErasureSink(opts: SnowflakeErasureSinkOptions): ErasureSink
createDatabricksErasureSink(opts: DatabricksErasureSinkOptions): ErasureSink
```

The options are:

- `destinationId`.
- `workspaceId` (optional guard).
- `config`: the sink's config. It is checked with `bigQuerySinkConfig`, `snowflakeSinkConfig` or `databricksSinkConfig`, and a bad config throws `config_invalid` at once.
- `credentials`.
- `onReceipt` (optional).
- The runtime fields `fetch`, `now`, `sleep`, `pollIntervalMs` (default 1000), `maxPolls` (default 10), `timeoutMs` (per request, default 60 000) and `lookup` (DNS for the Databricks check).

`onReceipt` is called once per finished erasure with a `WarehouseErasureExecutionReceipt`:

```ts
{ sink, destinationId, receipt, statementId?, jobId?, rowsDeleted?, executedAt }
```

`receipt` holds hashes only, so it can be logged and kept. `rowsDeleted` is set when the warehouse reports it: BigQuery `numDmlAffectedRows`, Snowflake `stats.numRowsDeleted`, or the Databricks result row.

### More than 1,000 event ids

One statement binds at most 1,000 event ids. A longer list runs as one statement per 1,000, one after another. The person keys go in the first statement only. An erasure of 1,000 event ids or fewer runs one statement, and its receipt has exactly the fields above.

With more than one statement, the receipt changes like this:

```ts
{ sink, destinationId, receipt, chunkCount, chunkReceipts, jobIds? | statementIds?, jobId? | statementId?, rowsDeleted?, executedAt }
```

- `receipt` covers every person key and every event id. `receipt.event_id_hashes.length` equals the number of event ids. It is built and verified before the first statement runs. Its `statement_sha256` is the hash of the DELETE for the whole list, which is never sent as one statement.
- `chunkCount` is the number of statements that ran.
- `chunkReceipts` holds each statement's verified receipt, in the order they ran. Each `statement_sha256` matches the statement that was sent.
- `jobIds` (BigQuery) or `statementIds` (Snowflake, Databricks) holds every id, in the order the statements ran. These lists are the full record. `jobId` and `statementId` keep the first statement's id.
- `rowsDeleted` is the sum over the statements that reported a count.
- Every receipt from one erasure shares one `requested_at`.

If a later statement fails, the erasure throws and `onReceipt` is not called. The statements that already ran stay done. Running the erasure again is safe.

```ts
createWorkspaceWarehouseErasureRunner({ credentials, ...runtime })
  ({ workspaceId, destinations, personKeys, eventIds?, keepOtherPeople? }) => Promise<Record<string, { ok, error?, receipt? }>>
```

The runner runs the erasure on each `bigquery_sink`, `snowflake_sink` and `databricks_sink` destination, one after another. For each one it:

1. reads that destination's credentials with `deps.credentials.get`, asking for the sink adapter's `credentialKeys`;
2. checks the config with the sink's schema;
3. runs the executor.

The result is keyed `<type>:<id>`. `error` is a code and maybe a status, such as `missing_credentials`, `config_invalid` or `bigquery_streaming_buffer_retry HTTP 400`. Other types are left out, `object_storage_sink` included, so `lifecycle.ts` still reports `object_storage_rewrite_pending` for object storage.

## Wiring and opt-in activation

Set `CONNECTIONS_AUTO_WAREHOUSE_ERASURE=1` (mapped to `deps.autoWarehouseErasure`, default `false`) to run `createWorkspaceWarehouseErasureRunner` automatically inside `erasePerson` in `packages/server/src/lifecycle.ts` for any BigQuery, Snowflake, or Databricks destination that does not already have an explicit sink registered in `deps.erasureSinks`.

## Not covered

- **Background retry sweeper.** `lifecycle.ts` retains the encrypted `privacy_erasure_pending_sinks` row when any sink returns `partial`, so re-issuing the erasure request retries cleanly, but there is no background retry sweeper yet.
- **Receipt persistence.** `lifecycle.ts` records per-sink `ok`/`error` status in `erasure_receipts.sinks`; individual `WarehouseErasureExecutionReceipt` payloads are delivered to `onReceipt` when calling an executor directly and are not yet stored as separate database columns by `lifecycle.ts`.
- **Workspace erasure.** There is no `eraseWorkspace`, because no sink helper deletes a whole workspace. A workspace erasure stays blocked on these sinks.
- **Object storage.** `object_storage_sink` objects (NDJSON or Parquet) are not rewritten; `lifecycle.ts` continues to report `object_storage_rewrite_pending`.
- **Live warehouses.** The vendor APIs are tested against scripted responses and against local HTTP servers on `127.0.0.1` that copy each API's routes and answers (`loopback HTTP digital-twin E2E` in `packages/server/test/warehouse-erasure-executors.test.ts`). They are not tested against live warehouses.
