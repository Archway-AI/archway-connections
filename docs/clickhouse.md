# ClickHouse: the analytics copy

Postgres stays the system of record and the delivery queue. ClickHouse OSS holds a copy for analytics: post-consent events, and the delivery log. Nothing in Connections reads ClickHouse to decide what to send, so ClickHouse can be down for maintenance without losing anything: deliveries to the `clickhouse` destination retry, and the log export and backfill catch up later.

## Tables (`clickhouse/*.sql`, applied by `applySchema`)

| Table | Engine, key | Holds |
| --- | --- | --- |
| `events` | `ReplacingMergeTree(version)`, `ORDER BY (workspace_id, event_id)`, `PARTITION BY toYYYYMM(occurred_at)`, 13 month TTL | One row per event: ids, name, type, times, source, environment, effective consent scope, trust, `person_keys`, identity ids, page and campaign fields, the `_ga` id, other click ids as `click_ids_json`, `currency`, `value_minor`, `order_id`, `items_json`, `properties_json` |
| `delivery_log` | `ReplacingMergeTree`, `ORDER BY id`, 13 month TTL | The Postgres `delivery_log` columns (ids, outcome, attempt, response status, error, duration) and `http` as a JSON string. No `response_excerpt`: a vendor's answer can echo what was sent |

`applySchema(target)` (exported from `@archwayai/connections-destinations`) creates the database (default `connections`) and runs each file over HTTP. Every statement is `IF NOT EXISTS`, so it is safe to run again. Both sink commands run it first. Both tables use `ReplacingMergeTree`, `LowCardinality`, and `Nullable` for optional fields; `events` adds monthly partitioning (`PARTITION BY toYYYYMM(occurred_at)`) and `items_json` as a JSON string, while `delivery_log` stays intentionally unpartitioned to preserve the crash-safe `max(id)` watermark.

**No raw personal data.** The `events` row has no traits, no ip, and no email, phone, name or address: `properties` and the page and referrer query strings are cleaned of those keys at any depth, and a value that is an email address is replaced. `person_keys` holds `em:<sha256>`, `ph:<sha256>`, `uid:<user id>` and `iid:<instance id>` (see `personKeys` in the spec). Only the keys are cleaned, not free text: a custom event that puts a name inside a note field would keep it. The destination's category is `analytics`, so the router already blocks `unknown` and `denied` events.

## Settings and how deduplication works

Each batch is one `INSERT INTO <database>.<table> FORMAT JSONEachRow` over HTTP with `async_insert=1`, `wait_for_async_insert=1` (a failed flush returns an error, so the worker retries), `async_insert_deduplicate=1` and `insert_deduplication_token=<token>`.

- **Token:** a SHA-256 of the sorted `event_id:trust` pairs in the batch (`batchToken`). The adapter contract has no claimed-batch id, and a worker maps again on a retry, so any id from the queue would not be stable. A content hash is: the same events always give the same token, from any worker, retry or backfill run. Trust is part of it so that the verified server copy of an order, which shares the browser copy's `event_id`, is not dropped as a repeat.
- **ClickHouse side:** a single-node MergeTree table ignores the token unless `non_replicated_deduplication_window` is set, so `events.sql` and `delivery_log.sql` set it to 1000. The window covers the last 1000 inserts per table. An identical batch inside it is dropped; a replay older than that is inserted again.
- **After a merge:** `ReplacingMergeTree` keeps the row with the highest `version`, which is `trust * 1e13 + received_at in epoch milliseconds`. The server copy of an order beats the browser copy whichever arrives first, and at equal trust the later copy wins. Until a merge has run, read with `FINAL`. `OPTIMIZE TABLE events FINAL` forces it.
- **Known limit:** the same `event_id` at the same trust inside the window is treated as a repeat even if its content changed. A replay that must change content has to wait until 1000 other inserts have passed, or truncate the table first. Dedup state lives with the data parts, so erasing and then re-sending the same batch inside the window can also be dropped.
- **Month partitions:** two copies of one event with `occurred_at` in different months are different partitions and are never merged together. Rare, and the reader should use `argMax` per event if it matters.

## The two sink commands

Both read `DATABASE_URL` and `CLICKHOUSE_URL`, and `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` and `CLICKHOUSE_DATABASE` when set.

```sh
pnpm sink:backfill --from 2026-12-01 --to 2026-12-07 --workspace <id or slug> --batch 1000
pnpm sink:export-log                  # new delivery_log rows since max(id) in ClickHouse
pnpm sink:export-log --from-id 0      # re-copy everything; changes nothing that is already right
```

The standalone backfill checks [per-message destination controls](segment-integrations.md) and counts ClickHouse opt-outs under `skippedIntegration` after consent checks. It writes directly to the configured warehouse, independently of destination source lists and event predicates. Use [source-scoped destination replay](destinations-and-retl.md#connecting-selected-sources-to-a-destination) when those filters must apply.

- `sink:backfill` reads Postgres `events` in id order (UUIDv7, so time order) with `occurred_at` in `[from, to)`, applies the router's consent rule (only scopes that satisfy `analytics`), maps with the adapter's own `map()` and sends with its own `send()`, so a backfilled row has the shape of a live one. Backfilled versions come from the stored event (trust and the Postgres `received_at`), never the clock. A live row's `received_at`, and so its version, is the worker's clock at send time (the worker passes its own `now` to `map()`), so a live row outranks its backfilled twin at equal trust. Run it any number of times: an identical batch is dropped by its token, and a different batch size gives duplicates that collapse at merge (`FINAL` shows one row per event).
- `sink:export-log` (`exportDeliveryLog`) is a watermark copy. The watermark is `max(id)` read from ClickHouse, so there is no Postgres table and a crashed run resumes where the last insert landed. Postgres hands out ids at insert time but shows them at commit time, so a slow transaction can commit id 7 after id 8 was copied. The export therefore copies only rows older than 30 seconds (`--settle-seconds`) and stops at the first row that is not settled. If you doubt a range, `--from-id 0` re-copies it.
- Run `sink:export-log` every minute or so from a timer. Nothing here starts it; calling it from the worker is the lane owner's choice.

## Retention

Both tables delete rows 13 months after their time column. ClickHouse applies the TTL as parts merge.

```sql
TTL toDateTime(occurred_at) + INTERVAL 13 MONTH DELETE   -- events
TTL toDateTime(created_at) + INTERVAL 13 MONTH DELETE    -- delivery_log
```

`applySchema` only creates missing tables, so a table created before the TTL was in the DDL keeps no TTL. Run [`clickhouse/migrations/0001_retention_ttl.sql`](../clickhouse/migrations/0001_retention_ttl.sql) once against each existing database. `applySchema` does not read that folder. Running it again sets the same TTL, but each run rewrites parts, so do not put it on a timer.

`delivery_log` is not partitioned on purpose (one insert is one part, so `max(id)` stays a safe watermark), so its TTL rewrites parts at merge. For `events`, `ALTER TABLE events MODIFY SETTING ttl_only_drop_parts = 1` makes expired month partitions drop whole, which is cheaper. It is not set by default. Postgres retention is separate.

**Fewer skip rows.** Routing writes a Postgres `delivery_log` row (and so a ClickHouse one, after `sink:export-log`) for every `skipped` delivery. A destination that skips most events makes most of the log. Set `CONNECTIONS_LOG_SKIPPED_DELIVERIES=0` to stop writing those rows. The `deliveries` row still records the skip and its reason, so dedup and the server-copy upgrade work as before. `blocked_consent` rows are always logged: they are the consent audit trail. Skips the worker records at send time are still logged.

## Erasure

`eraseFromClickHouse(target, { workspaceId, personKeys, eventIds?, purge? })` in `packages/server/src/sinks/clickhouse-log.ts`:

1. Finds the person's `event_id`s: `events` rows whose `person_keys` hold any key (`hasAny`), plus the ids the caller passes.
2. Deletes the `delivery_log` rows of those events (the log has no person key, only `event_id`, so it is found through the events).
3. Deletes the `events` rows, last, so a run that dies half way still finds the events and can repeat. Repeating is safe.
4. With `purge` (the default) runs `ALTER TABLE ... APPLY DELETED MASK`, so the rows leave the disk and not only the query results.

Each `DELETE FROM` is a lightweight delete sent with `lightweight_deletes_sync=2` and `mutations_sync=2`, so it returns when the delete is complete. Long key lists split into batches of 500, values are escaped, and a clause with no values is dropped (an empty `IN ()` is a syntax error). Deletion runs leaves first (`delivery_log`, keyed by `event_id`) and the row that holds the person keys (`events`) last, so a retry after a crash still locates and deletes every dependent row. It returns a receipt (`events`, `deliveryLogRows`, `deletes`, `purged`) for the caller to record. Deleting the Postgres rows and queued deliveries is the caller's job; this function only touches ClickHouse. Do that first, and cancel the person's pending deliveries, or the data comes back: a pending `clickhouse` delivery or a backfill re-inserts the event, and deleting the newest `delivery_log` rows lowers `max(id)`, so the next export copies the Postgres rows again.

An event with no identifier has no person key; pass its id in `eventIds`.

## Running it

**Laptop and CI (Docker).**

```sh
docker compose up -d --wait clickhouse      # 127.0.0.1:18123 (HTTP) and :19000 (native); user connections, password dev, database connections
export CLICKHOUSE_URL=http://127.0.0.1:18123 CLICKHOUSE_USER=connections CLICKHOUSE_PASSWORD=dev
pnpm check                                  # the ClickHouse tests run against TEST_CLICKHOUSE_URL (default http://127.0.0.1:18123)
```

Without ClickHouse the ClickHouse suites skip with a message and `pnpm check` still passes. The tests make one database per file and drop it.

**Droplet (native, no Docker).** The droplet runs ClickHouse from the official apt repository (<https://clickhouse.com/docs/install/debian_ubuntu>; not run for this change). Nothing in the code depends on `docker-compose.yml`. Keep it on loopback:

```xml
<!-- /etc/clickhouse-server/config.d/listen.xml -->
<clickhouse><listen_host>127.0.0.1</listen_host></clickhouse>
```

Create a `connections` user with a password from the secret store (`<password_sha256_hex>` in `users.d/connections.xml`, `<networks><ip>127.0.0.1</ip></networks>`, `<access_management>1</access_management>` only if the tests or admin tooling will create databases). Then set `CLICKHOUSE_URL=http://127.0.0.1:8123`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` for the worker and the sink commands, and `CONNECTIONS_CLICKHOUSE_USER` and `CONNECTIONS_CLICKHOUSE_PASSWORD` for the destination. Run `pnpm sink:export-log` once: it applies the schema.

## The destination

Create a destination of type `clickhouse` through the admin API. Config: `url` (default `CLICKHOUSE_URL`; any other value must have the origin of `CLICKHOUSE_URL` or one listed in `CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS`, comma separated, or the admin API answers 400 and the worker parks the destination, because events and the ClickHouse login go to that server), `database` (`connections`), `table` (`events`). Credentials `user` and `password` come from the credential source, per `credential_ref` (`CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_CLICKHOUSE_USER`, `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_CLICKHOUSE_PASSWORD`; there is no name without a ref). Limits: 1000 events per request, 5 requests a second. Test mode is a dry run. Errors: 5xx, 429, 408 and network errors retry; 401 and 403 park the destination for new credentials; other 4xx drop (a bad schema or an unknown table), and a rejected batch is then resent one event at a time by the worker. Deviation from "allow empty credentials for a local server": the worker asks the credential source for both keys and `EnvCredentialSource` treats a missing or empty value as missing, so a destination with no `user` and `password` parks as reauth. Give the ClickHouse user a password. Making keys optional needs a change in the SDK or the worker (for example `optionalCredentialKeys`). `send()` itself accepts no credentials and sends no auth headers; the sink commands and backfill do the same.
