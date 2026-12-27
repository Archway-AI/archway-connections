-- The analytics copy of post-consent events. Postgres stays the system of record.
-- Never holds raw email, phone, name, address or ip: `person_keys` carries the hashes, and traits are not stored at all.
-- Dedup: ReplacingMergeTree keeps the row with the highest `version` per (workspace_id, event_id). Read with FINAL (or argMax) until a merge has run.
-- `version` = trust * 1e13 + received_at in epoch milliseconds, so a verified server copy (trust 2) always beats a browser copy (trust 1) and, at equal trust, the later copy wins.
-- `non_replicated_deduplication_window` is what makes insert_deduplication_token work on a single node: without it ClickHouse ignores the token.
-- Retention: rows are deleted 13 months after `occurred_at`. A table created before this TTL existed gets it from clickhouse/migrations/0001_retention_ttl.sql.
CREATE TABLE IF NOT EXISTS events
(
    workspace_id UUID,
    event_id String,
    version UInt64,
    event_name LowCardinality(String),
    type LowCardinality(String),
    occurred_at DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    source LowCardinality(String),
    environment LowCardinality(String),
    consent_scope LowCardinality(String),
    trust UInt8,
    person_keys Array(String),
    instance_id Nullable(String),
    session_id Nullable(String),
    user_id Nullable(String),
    page_url Nullable(String),
    page_path Nullable(String),
    referrer Nullable(String),
    referrer_origin Nullable(String),
    user_agent Nullable(String),
    locale Nullable(String),
    timezone Nullable(String),
    utm_source Nullable(String),
    utm_medium Nullable(String),
    utm_campaign Nullable(String),
    utm_term Nullable(String),
    utm_content Nullable(String),
    ga Nullable(String),
    click_ids_json String DEFAULT '{}',
    currency Nullable(String),
    value_minor Nullable(Int64),
    order_id Nullable(String),
    item_count Nullable(UInt32),
    items_json String DEFAULT '[]',
    properties_json String DEFAULT '{}',
    INDEX person_keys_bf person_keys TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (workspace_id, event_id)
TTL toDateTime(occurred_at) + INTERVAL 13 MONTH DELETE
SETTINGS non_replicated_deduplication_window = 1000;
