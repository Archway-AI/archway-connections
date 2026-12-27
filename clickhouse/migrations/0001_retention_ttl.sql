-- Adds the 13 month retention TTL to `events` and `delivery_log` tables created before the TTL was part of clickhouse/*.sql.
-- applySchema does not read this folder. Run it once by hand against each existing database, for example:
--   clickhouse-client --database connections --multiquery < clickhouse/migrations/0001_retention_ttl.sql
-- Safe to run again: MODIFY TTL sets the same TTL. Each run materializes the TTL, which rewrites parts, so do not run it on a timer.
ALTER TABLE events MODIFY TTL toDateTime(occurred_at) + INTERVAL 13 MONTH DELETE;
ALTER TABLE delivery_log MODIFY TTL toDateTime(created_at) + INTERVAL 13 MONTH DELETE;
