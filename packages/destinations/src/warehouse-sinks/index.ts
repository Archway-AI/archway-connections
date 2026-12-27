import type { DestinationAdapter } from "@archwayai/connections-sdk";
import { bigQuerySinkAdapter } from "./bigquery-sink.ts";
import { databricksSinkAdapter } from "./databricks-sink.ts";
import { objectStorageSinkAdapter } from "./object-storage-sink.ts";
import { snowflakeSinkAdapter } from "./snowflake-sink.ts";

export {
  batchToken as warehouseBatchToken, classifyWarehouseError, cleanUrl, erasureHashes, erasureInsertIds, erasureReceipt, insertId, mapWarehouseRow, personKeyHash,
  rowVersion as warehouseRowVersion, scopedHash, stripPii, verifyErasureReceipt, WAREHOUSE_COLUMNS, WAREHOUSE_SCHEMA_VERSION,
} from "./common.ts";
export type { ColumnKind, WarehouseErasure, WarehouseErasureReceipt, WarehouseErasureSqlOptions, WarehouseEventRow, WarehouseSinkType } from "./common.ts";
export { bigQueryErasureSql, bigQueryEventsTableDdl, bigQueryInsertAllUrl, bigQuerySinkAdapter, bigQuerySinkConfig } from "./bigquery-sink.ts";
export type { BigQueryQueryParameter, BigQuerySinkConfig } from "./bigquery-sink.ts";
export { snowflakeAuth, snowflakeErasureSql, snowflakeEventsTableDdl, snowflakeMergeSql, snowflakeSinkAdapter, snowflakeSinkConfig, snowflakeStatementsUrl } from "./snowflake-sink.ts";
export type { SnowflakeBindings, SnowflakeSinkConfig } from "./snowflake-sink.ts";
export { awsUriEncode, buildObjectBatch, icebergEventsTableDdl, objectStorageEndpointProblem, objectStorageSinkAdapter, objectStorageSinkConfig, resolveObjectStorageEndpointFetch, signV4 } from "./object-storage-sink.ts";
export type { ObjectBatch, ObjectStorageSinkConfig, SigV4Input } from "./object-storage-sink.ts";
export { openPartitionCatalog } from "./partition-catalog.ts";
export * from "./parquet-writer.ts";
export * from "./iceberg-catalog.ts";
export * from "./databricks-sink.ts";

/** The warehouse sinks by `type`, for the package's ADAPTERS map. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const WAREHOUSE_SINK_ADAPTERS: Record<string, DestinationAdapter<any>> = {
  [bigQuerySinkAdapter.type]: bigQuerySinkAdapter,
  [snowflakeSinkAdapter.type]: snowflakeSinkAdapter,
  [objectStorageSinkAdapter.type]: objectStorageSinkAdapter,
  [databricksSinkAdapter.type]: databricksSinkAdapter,
};
