# Open table formats: Parquet, Iceberg v2, Delta Lake, Databricks SQL

Three modules carry warehouse rows into open table formats. None of them has a dependency outside Node.

| File | What it does |
| --- | --- |
| `parquet-writer.ts` | Writes Apache Parquet files from `WarehouseEventRow`s and reads a file's footer back. |
| `iceberg-catalog.ts` | Builds Iceberg v2 table metadata and Delta Lake commit logs for those files, with additive schema evolution. |
| `databricks-sink.ts` | `databricks_sink`: a destination that MERGEs each batch into a Unity Catalog table through the Statement Execution API. |

The modules live in `packages/destinations/src/warehouse-sinks/` and are exported from `@archwayai/connections-destinations`. `databricks_sink` is registered in `WAREHOUSE_SINK_ADAPTERS` / `ADAPTERS`, included in `WarehouseSinkType`, and tracked by server privacy erasure in `packages/server/src/lifecycle.ts` (reporting `partial` when no erasure sink is wired). `object_storage_sink` uses the Parquet, Iceberg v2 and Delta Lake writers when its config asks for them: see [Object storage sink output](#object-storage-sink-output-parquet-iceberg-v2-delta). No background server job compacts the per-batch commits into a catalog yet.

The rows are the same rows every warehouse sink stores (see [warehouse-sinks.md](warehouse-sinks.md)). They come from `mapWarehouseRow`, so they hold no raw identity data.

## Parquet writer

`encodeWarehouseParquet(rows, options?)` returns `{ bytes, batchToken, rows }`. `inspectParquetFooter(bytes)` returns `{ version, numRows, columns, rowGroups, keyValueMetadata, footerLength }`.

**Layout.** `PAR1`, then one column chunk per column per row group, then the `FileMetaData` in Thrift compact protocol, a 4-byte little-endian footer length, and `PAR1`. Each column chunk is one `DATA_PAGE` (v1): repetition levels, then definition levels, each as a 4-byte length and the RLE/bit-packed hybrid, then `PLAIN` values.

**Types.**

| Column kind | Parquet |
| --- | --- |
| `string` | `BYTE_ARRAY`, `STRING` |
| `int64` | `INT64` |
| `timestamp` | `INT64`, `TIMESTAMP(isAdjustedToUTC = true, MICROS)`: epoch microseconds, UTC (Iceberg v2 `timestamptz` spec) |
| `json` | `BYTE_ARRAY`, `JSON`: the same JSON text the row holds |
| `string_array` | the three-level `LIST`: `optional group (LIST) { repeated group list { required binary element (STRING) } }` |

A required column has no levels. A nullable column has definition levels. A list has both kinds of level, so a null list, an empty list and a list of values stay distinct.

**Options.**

- `compression`: `"UNCOMPRESSED"` (default) or `"GZIP"` (`node:zlib`). With GZIP each page body is compressed.
- `extraColumns`: columns added by schema evolution. They follow the warehouse columns and are always nullable. A row without a value stores null.
- `fieldIds`: field ids to stamp on the schema. Pass `icebergFieldIds(metadata)` so Iceberg maps columns by id.
- `rowGroupRows`: rows per row group. The default is 65 536.

**Metadata.** Each row group keeps per-column statistics: null counts for all columns, and min/max for low-cardinality strings, integers, and timestamps (omitted for JSON and high-cardinality URL, order, and UTM columns so raw URLs and order IDs are not stored in footer bounds). `key_value_metadata` holds `archway.format = archway.warehouse_parquet.v1`, `archway.schema_version` and `archway.batch_token`.

**Determinism.** Rows are sorted by `insert_id` before writing, so a batch gives the same bytes whatever order it arrived in. The batch token is `warehouseBatchToken` over the same rows.

**Refusals.** The writer throws on an empty batch, a value that does not fit its column (a non-integer, an unparsable timestamp, a missing required value), and an added column that is unsafe. An added column needs a lower-case identifier that is not taken, a known kind, and must be nullable. It must not name identity data: the name is checked against the same list `stripPii` removes, so `email` or `client_ip` is refused. An added column's string value that looks like an email is refused too.

## Iceberg v2 metadata

**`buildIcebergTableMetadata({ tableUuid, location, now, extraColumns? })`** builds a new table's metadata:

- `format-version: 2`.
- Field ids are assigned the way Iceberg assigns fresh ids. Top-level columns get 1..35 in `WAREHOUSE_COLUMNS` order. Then each list's `element-id` follows (36 for `person_key_hashes`, 37 for `click_id_types`). `last-column-id` is 37.
- Types: `string`, `long`, `timestamptz`, and `list<string>` with required elements. JSON columns are `string`.
- The partition spec is `workspace_id` (identity), `dt` (`day(occurred_at)`) and `hr` (`hour(occurred_at)`), with partition field ids 1000 to 1002. This matches the object storage sink's Hive layout.
- `location` must be `s3://`, `s3a://`, `gs://`, `r2://` or `abfss://`, with a plain path.

**`evolveIcebergSchema(metadata, desired, now)`** takes the full desired column list. It accepts only additions: new nullable columns at the end, with fresh ids after `last-column-id`. It throws `SchemaEvolutionError` and changes nothing when a column is dropped, renamed, given another column's id or an id the table never assigned, changes type (`long` to `string`, `string` to `list<string>`), or changes nullability. It returns the same object when nothing is new, so a second run is a no-op. Older schemas stay in `schemas`.

**`buildIcebergSnapshotCommit(metadata, { dataFiles: [{ bytes }], now })`** builds one append snapshot from Parquet files. It reads each file's footer, so the data file entries come from the file itself:

- `record-count`, `file-size-in-bytes`, `file-format: PARQUET`.
- `partition`: the workspace id, then days and hours since the epoch. The file's `workspace_id` and `occurred_at` statistics must fall in one workspace and one hour; otherwise the commit throws.
- `value-counts` and `null-value-counts` by field id. A list column is keyed by its element id.
- `file-path`: `<location>/data/workspace_id=<ws>/dt=YYYY-MM-DD/hr=HH/<batch_token>.parquet`.

The commit also refuses a file that names a column the schema lacks, a file without a required column, a file the writer did not produce, and the same file twice.

The snapshot id is 52 bits of `sha256(table_uuid:commit_key)`, where `commit_key` is a hash of the files' sorted batch tokens. The summary keeps `archway.commit-key`. Committing the same files again returns `already_committed: true` with the metadata unchanged. `commit_sha256` is SHA-256 over the canonical JSON of the whole commit (sorted keys at every depth).

This module does not write Avro. The loader writes the manifest and the manifest list at `snapshot["manifest-list"]` (or hands `data_files` to a REST catalog's append), then swaps in `commit.metadata`.

**`verifyIcebergMetadata(metadata)`** returns `{ ok, problems }`. It checks the format version, the UUID, unique field ids within `1..last-column-id`, that a field id keeps one name across all schemas (and a name keeps one id), partition sources and transforms, the sort order, and snapshot lineage: parents exist, sequence numbers grow, and `refs.main` is the current snapshot. **`verifyIcebergCommit(commit)`** also recomputes the digest and checks the record counts.

## Delta Lake transaction log

**`deltaTableMetaData({ tableId, now, extraColumns? })`** builds the `metaData` action of a new table:

- `columnMapping.mode = "name"`. Every field carries `delta.columnMapping.id` (1, 2, …) and `delta.columnMapping.physicalName`. The physical name is the column name, so Delta reads the Parquet files as written.
- Partition columns are `workspace_id`, `dt` (`date`) and `hr` (`integer`). `dt` and `hr` exist only as partition values; they are not in the Parquet files.

**`evolveDeltaSchema(metaData, desired)`** follows the same rules as Iceberg, with Delta types (`long`, `timestamp`, `array<string>`). It also refuses `dt` and `hr` in `desired`. It returns the same object when nothing is new.

**`buildDeltaCommitLog({ version, metaData?, dataFiles, now })`** returns `{ version, path, text, sha256, dataFiles }`:

- `path` is `_delta_log/<20-digit version>.json`. Write it only if absent: that write is the Delta commit.
- `text` is newline-delimited JSON. It holds `commitInfo`; then `protocol` (`minReaderVersion 2`, `minWriterVersion 5`, which column mapping needs) at version 0; then `metaData` at version 0 or whenever you pass one; then one `add` per file.
- Each `add` has a relative Hive-style `path`, string `partitionValues`, `size`, `modificationTime`, `dataChange: true`, and `stats` JSON with `numRecords` and per-column `nullCount` from the footer.
- The same inputs give the same bytes.

**`verifyDeltaCommitLog(text, { version, metaData? })`** returns `{ ok, problems }`. It checks that each line holds one known action, protocol and metaData exist at version 0, the column mapping is complete and unique, partition columns are in the schema, and each `add` has a relative path that does not escape the table and does not repeat, partition values that match, a positive size, `dataChange`, and `numRecords`.

## Object storage sink output: Parquet, Iceberg v2, Delta

`object_storage_sink` (S3, R2, GCS) takes two config fields on every provider:

| Field | Values | Default |
| --- | --- | --- |
| `fileFormat` | `"ndjson_gz"`, `"parquet"` | `"ndjson_gz"` |
| `tableFormat` | `"manifest_only"`, `"iceberg_v2"`, `"delta"` | `"manifest_only"` |

`iceberg_v2` and `delta` need `fileFormat: "parquet"`. Any other pairing fails config validation with `iceberg_v2 and delta table formats require fileFormat 'parquet'`. A stored config without the fields keeps the defaults, and its NDJSON objects and manifests are byte-for-byte what they were before.

Each batch is one (workspace, day, hour) partition. `{base}` is the prefix and a slash, or nothing when the prefix is empty. The sink uploads the data object first, then at most one artifact:

| `fileFormat` / `tableFormat` | Data object | Artifact |
| --- | --- | --- |
| `ndjson_gz` / `manifest_only` | `{base}workspace_id={ws}/dt={dt}/hr={hr}/{token}.ndjson.gz` (`application/gzip`) | `{base}_manifests/dt={dt}/{token}.manifest.json`, when `writeManifest` |
| `parquet` / `manifest_only` | `{base}workspace_id={ws}/dt={dt}/hr={hr}/{token}.parquet` (`application/vnd.apache.parquet`) | the same manifest with `file_format: "PARQUET"`, when `writeManifest` |
| `parquet` / `iceberg_v2` | the same `.parquet` object | `{base}_iceberg_commits/dt={dt}/{token}.iceberg.json` (`application/json`) |
| `parquet` / `delta` | the same `.parquet` object | `{base}_delta_commits/dt={dt}/{token}.delta.json` (`application/x-ndjson`) |

`writeManifest` controls the manifest only. The Iceberg and Delta artifacts are always written, because they are what the table format is for.

**Parquet.** Rows are sorted by `insert_id` and written with `encodeWarehouseParquet(rows, { compression: "GZIP" })`. The footer keeps no min/max for URL, order, UTM or JSON columns, so neither does any artifact built from it. With `iceberg_v2`, the file also carries the table's Iceberg field ids.

**Iceberg artifact.** The JSON is a `buildIcebergSnapshotCommit` result for a table rooted at the prefix (`s3://bucket/prefix`). The snapshot reads the uploaded Parquet bytes, so record counts, null counts and the `TIMESTAMP_MICROS` partition values come from the file. One field changes: `data_files[].file-path` is the object's real location, not `<location>/data/...`, because the sink keeps the Hive layout. Iceberg accepts absolute data file paths. `commit_sha256` is recomputed after that change, so `verifyIcebergCommit` passes. The loader turns the artifact into Avro manifests or a REST catalog append.

**Delta artifact.** The text is a `buildDeltaCommitLog` version 0 for a table rooted at the prefix: `commitInfo`, `protocol`, `metaData`, then one `add` whose `path` is the data key relative to the prefix. A loader renumbers the actions when it appends them to `_delta_log`, or compacts many artifacts into one commit.

**Retries.** The table id comes from the table root. Every timestamp in an artifact is the batch's latest `occurred_at`, not the send time. So a retry of the same events writes the same keys and the same bytes. A failed artifact upload fails the batch as a retry, and the retry uploads both objects again.

**Test mode.** `testMode` sends nothing. The dry-run record holds `file_format`, `table_format`, `key`, `rows`, `bytes`, `batch_token`, and `artifacts` (`role`, `key`, `bytes`).

**Failures.** A batch the writer cannot encode fails with code `encode_failed`, which drops it: a retry would fail the same way. The error names the formats, never a value. Every other result goes through `sinkScrubber`, as for NDJSON.

## Databricks SQL sink (`databricks_sink`)

**Config** (`databricksSinkConfig`):

| Field | Rule |
| --- | --- |
| `host` | `https://` origin of the workspace: a public DNS name on port 443, with no credentials, path, query or fragment. Private, loopback, metadata and IP-literal hosts are refused. |
| `warehouseId` | the SQL warehouse id |
| `catalog`, `schema`, `table` | unquoted identifiers; `table` defaults to `events`. They are backtick-quoted in SQL. |
| `tableFormat` | `"delta"` (default) or `"iceberg"` |
| `autoEvolveSchema` | `false` by default. When true, the MERGE runs `WITH SCHEMA EVOLUTION`. |
| `timeoutMs` | 5 000 to 300 000; default 30 000 |

**Credentials.** Use `personal_access_token`, or a service principal's `client_id` and `client_secret`. The sink exchanges the client credentials for an OAuth token at `https://<host>/oidc/v1/token` (`client_credentials`, scope `all-apis`). It caches the token until a minute before it expires, and drops it after a 401.

**SQL helpers.**

- `databricksEventsTableDdl(config, extraColumns?)` returns `CREATE TABLE IF NOT EXISTS ... USING DELTA` or `USING ICEBERG`, with every warehouse column, `CLUSTER BY (workspace_id, occurred_at)`, and table properties. A Delta table gets name column mapping.
- `databricksSchemaEvolutionSql(config, addedColumns)` returns `ALTER TABLE ... ADD COLUMNS (...)`. The added columns follow the Parquet writer's rules for added columns.
- `databricksMergeSql(config, rows, extraColumns?)` returns `{ sql, parameters }`. The rows, sorted by `insert_id` and cut to the known columns, travel as one `:rows` STRING parameter. The statement reads them with `inline(from_json(:rows, 'ARRAY<STRUCT<...>>'))`. It keeps one row per `(workspace_id, insert_id)` and replaces a stored row only when `s.row_version > t.row_version`. The statement text holds only checked identifiers and fixed types, so no event value can change it.
- `databricksErasureSql(config, workspaceId, personKeys, requestedAt)` returns `DELETE FROM ... WHERE workspace_id = :workspace_id AND arrays_overlap(person_key_hashes, from_json(:person_key_hashes, 'ARRAY<STRING>'))`, its parameters, and a receipt. The receipt is `DatabricksErasureReceipt` (`sink: "databricks_sink"`), with the same fields and digest layout as `erasureReceipt` in `common.ts`. So `verifyErasureReceipt` accepts it once the sink type joins `WarehouseSinkType`. Until then, use `verifyDatabricksErasureReceipt`.

**Send.** The sink POSTs the MERGE to `/api/2.0/sql/statements`. It sends `wait_timeout` (10 s with the default budget; `0s` under 10 s) and `on_wait_timeout: CONTINUE`. A `PENDING` or `RUNNING` statement is polled at `GET /api/2.0/sql/statements/{id}`, with waits from 250 ms doubling to 2 s. If the statement still runs at `timeoutMs`, the sink cancels it and asks for a retry. The MERGE is idempotent, so every retry is safe.

| Outcome | Worker action |
| --- | --- |
| `SUCCEEDED` | ok |
| still running at the timeout, `CANCELED`, `CLOSED`, a failed poll, a network error | retry |
| `FAILED` with `[DELTA_CONCURRENT_*]`, `[CONCURRENT_*]`, `[DELTA_METADATA_CHANGED]` | retry |
| `FAILED` with a missing table, schema, catalog or column, or missing permissions | reauth (park the destination) |
| any other `FAILED` | drop |
| HTTP 401 / 403; 404 `RESOURCE_DOES_NOT_EXIST` (unknown warehouse); a bad host or missing credentials | reauth |
| HTTP 429 / 5xx (with `Retry-After`) | retry |
| other HTTP 4xx | drop |

**Safety.**

- With the production fetch, the sink resolves the host and checks that every A and AAAA record is public. Then it sends through a fetch pinned to those addresses (`resolveDatabricksFetch`), so DNS rebinding cannot send the token to a private address.
- Test mode (`dryRun`) makes no request and no DNS lookup.
- Records keep only error codes and statement states, never a Databricks message, which can quote SQL or bound values. Every result passes through `sinkScrubber` with the token and the Basic header.

`createDatabricksSinkAdapter({ sleep, clock, lookup })` builds the adapter with injected waits, clock and DNS for tests. `databricksSinkAdapter` is the default instance.

## Not covered

- No Avro manifests for Iceberg; the loader or a REST catalog writes them.
- No compaction of per-batch Iceberg or Delta artifacts into a live table; a loader does that.
- Warehouse erasure for Parquet objects is not automated: see [warehouse-erasure.md](warehouse-erasure.md).
- No Delta checkpoints or `txn` actions; a log of JSON commits is valid without them.
- The Databricks sink does not create or alter the table on its own. Run the DDL once. Run `databricksSchemaEvolutionSql`, or set `autoEvolveSchema`, when columns are added.
- The Databricks API behaviour is tested against scripted responses, not a live workspace.
