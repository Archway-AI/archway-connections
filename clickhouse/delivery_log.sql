-- A watermark copy of the append-only Postgres delivery_log, keyed by its bigint identity `id` (see packages/server/src/sinks/clickhouse-log.ts).
-- The watermark is max(id) of this table. A row copied twice collapses at merge (same id, same content), so a re-run is harmless.
-- No personal data: event_id, ids and outcomes only. `response_excerpt` is left out on purpose (a vendor's answer can echo what was sent).
-- Not partitioned on purpose: one insert is one part, so a crash cannot leave a later month's rows without the earlier month's, and max(id) stays a safe watermark.
-- Retention: rows are deleted 13 months after `created_at`. A table created before this TTL existed gets it from clickhouse/migrations/0001_retention_ttl.sql.
CREATE TABLE IF NOT EXISTS delivery_log
(
    id UInt64,
    workspace_id UUID,
    destination_id UUID,
    delivery_id UUID,
    event_id String,
    attempt UInt32,
    outcome LowCardinality(String),
    response_status Nullable(Int32),
    error Nullable(String),
    duration_ms Nullable(Int32),
    http Nullable(String),
    created_at DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree
ORDER BY id
TTL toDateTime(created_at) + INTERVAL 13 MONTH DELETE
SETTINGS non_replicated_deduplication_window = 1000;
