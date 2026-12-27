# Warehouse audiences: holdouts, exclusions, consent and frequency caps

`compileWarehouseAudience(dialect, ir, graph, binding, options)` in `packages/cdp/src/warehouse-audience.ts` turns AudienceIR into one read-only `SELECT` that returns a `profile_id` column. It runs inside the customer's warehouse. Every value is a bound parameter, and every table and column name is checked against the Data Graph identifier rule.

## Dialects

| Dialect | Identifiers | Markers | Driver |
| --- | --- | --- | --- |
| `bigquery` | `` `project.dataset.table` `` | `@p1` | `BigQueryWarehouseDriver` |
| `snowflake` | `"DB"."SCHEMA"."table"` | `?`, positional in SQL order | `SnowflakeWarehouseDriver` |
| `databricks` | `` `catalog`.`schema`.`table` `` | `:p1` | `DatabricksWarehouseDriver` |
| `redshift` | `"db"."schema"."table"` | `:p1` | `RedshiftWarehouseDriver` |

`EXTERNAL_WAREHOUSE_KINDS` still lists the first three. `WAREHOUSE_AUDIENCE_DIALECTS` adds `redshift`. Snowflake SQL is built with named markers and rewritten to `?` once the statement is complete, so `parameters` is always in SQL order.

## Table bindings

`WarehouseBinding` names the namespace and, optionally, three tables in it. A driver takes them from `runtime.tables`:

```ts
new SnowflakeWarehouseDriver(config, {
  tables: { audienceMembershipsTable: "audience_memberships", consentLedgerTable: "consent_ledger", consentWithdrawalsTable: "consent_withdrawals" },
});
```

| Binding | Columns read | Needed by |
| --- | --- | --- |
| `audienceMembershipsTable` | `workspace_id`, `audience_id`, `profile_id`, `status` | `excludeAudienceIds` |
| `consentLedgerTable` | `workspace_id`, `profile_id`, `channel`, `purpose`, `status`, `source`, `effective_at` | `consent` conditions; later grants in `reconcileConsentWithdrawals` |
| `consentWithdrawalsTable` | `workspace_id`, `profile_id`, `scope`, `effective_at` | `consent` conditions, `reconcileConsentWithdrawals` |

A feature whose table is not bound throws `AudienceCompileError`. Nothing is compiled without it. The query only filters on these tables and never selects a column from them.

## Options

| Option | Rule |
| --- | --- |
| `holdout` | `{ pct, salt, arm }`. `pct` is 0 to 100, `salt` is 1 to 128 characters, `arm` is `holdout` or `treatment`. |
| `excludeAudienceIds` | At most `MAX_EXCLUDE_AUDIENCE_IDS` (50) ids matching `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`. Duplicates are dropped. |
| `audienceMemberships` | `published` or `rebuilding`. When set, excluded ids are lowercased, as in Postgres. |
| `reconcileConsentWithdrawals` | `true` adds the withdrawal anti-join below. |
| `nowIso` | Upper bound for consent rows, withdrawals and rolling event windows. Defaults to the current time. |

## Holdouts

A profile's bucket is the unsigned 32-bit big-endian prefix of `SHA-256(salt || ':' || profile_id)`, mod 10,000. This is the bucket the Postgres and ClickHouse drivers use, so a profile lands in the same arm everywhere. The threshold is `bps = Math.round(pct * 100)`. The holdout arm keeps `bucket < bps` and the treatment arm keeps `bucket >= bps`. Salt and `bps` are bound.

| Dialect | Bucket expression |
| --- | --- |
| BigQuery | `MOD(CAST(CONCAT('0x', SUBSTR(TO_HEX(SHA256(CONCAT(@salt, ':', CAST(id AS STRING)))), 1, 8)) AS INT64), 10000)` |
| Snowflake | `MOD(TO_NUMBER(SUBSTR(SHA2(CONCAT(?, ':', CAST(id AS VARCHAR)), 256), 1, 8), 'XXXXXXXX'), 10000)` |
| Databricks | `MOD(CAST(CONV(SUBSTR(SHA2(CONCAT(:salt, ':', CAST(id AS STRING)), 256), 1, 8), 16, 10) AS BIGINT), 10000)` |
| Redshift | `MOD(STRTOL(SUBSTRING(SHA2(CONCAT(:salt, CONCAT(':', CAST(id AS VARCHAR))), 256), 1, 8), 16), 10000)` |

The Databricks `BIGINT` cast keeps `MOD` numeric under ANSI mode. Redshift nests `CONCAT` because it takes two arguments. When `bps` is 0 the holdout arm compiles to `1 = 0` and the treatment arm to `1 = 1`. When `bps` is 10,000 the arms swap. Neither case binds the salt.

## Exclusions

```sql
NOT EXISTS (SELECT 1 FROM memberships ex
  WHERE ex.workspace_id = p.workspace_id AND ex.profile_id = p.<pk>
    AND ex.audience_id IN (:ids) AND ex.status IN ('member'))
```

With `audienceMemberships: "rebuilding"` the status list is `('member', 'rebuilding')`. While dependencies rebuild, a profile in either the published or the staged membership stays excluded.

## Consent conditions

A `consent` node needs both consent tables. Its latest ledger row per profile and purpose, up to `nowIso`, must have the node's status. On messaging channels (email, sms, push, whatsapp) a cookie row (`source = 'v1_consent'`) that is not a grant is ignored, so it cannot hide an explicit row.

A `subscribed` node also checks withdrawals up to `nowIso`, with the Postgres driver's rules:

| Node | Withdrawals that end the grant | Grant survives when |
| --- | --- | --- |
| `purpose: "analytics"`, or channel `analytics` without a purpose | `denied`, `unknown` | grant time `>=` withdrawal time |
| any other purpose, such as `marketing` on `ads` | `denied`, `unknown`, `analytics` | grant time `>` withdrawal time |
| no purpose | by each row's purpose, as above | as above |

On a messaging channel only a cookie grant can be withdrawn. An explicit opt-in stands until an explicit unsubscribe.

## Withdrawal reconciliation

`reconcileConsentWithdrawals: true` excludes a profile whose latest `denied` or `unknown` withdrawal, up to `nowIso`, is not followed by a later `subscribed` ledger row. Without a bound ledger no grant can supersede a withdrawal, so every such profile is excluded. Both sides are workspace-scoped LEFT JOIN anti-joins.

## Frequency caps

`evaluateFrequencyCap(policy, priorSends, candidate)` in `packages/cdp/src/frequency-cap.ts` is pure. It reads no clock. It returns `{ allowed: true }` or `{ allowed: false, reason, retryAfterSec, matchedRuleId? }`.

| Check | Rule |
| --- | --- |
| `channel_cap`, `global_cap` | A rule counts sends in `[at - windowSec, at]` on its scope (`all_channels` or one channel). The start is inclusive. `retryAfterSec` is when enough sends leave the window. |
| `cooldown` | `cooldownSec.all_channels` or `cooldownSec.<channel>` after the last non-transactional send. |
| `quiet_hours` | `startHour` (inclusive) to `endHour` (exclusive) in an IANA `timezone`. A start after the end wraps past midnight. The wait counts real seconds across DST changes. |

A transactional candidate skips quiet hours, cooldowns and every rule with `allowTransactionalOverride: true`. Those rules also do not count transactional sends. Sends after the candidate are ignored. When several checks block, the verdict reports the longest wait. Evaluate again at that time, because another check may still apply. An invalid policy, including an unknown timezone or equal start and end hours, throws `FrequencyCapError`. Nothing is allowed on bad input.

## Event-triggered entry and exit

`evaluateEventEntryExit(policy, activeRuns, event, context?)` applies one event to a journey's runs and returns `{ exits, entry, activeRuns }`.

Exits run first. A run of this journey and profile exits on the first exit rule, in policy order, whose event name and `propertyEquals` match. A rule with `matchCorrelationKey` also needs the event's value for that key to equal the value the run stored at entry. A missing or null value never matches. An event older than a run's entry does not exit it. `exits` is sorted by run id.

Entry then checks, in order: the event name, `propertyEquals`, a replay of the same event (`duplicate_event`), `maxConcurrentRuns`, `reentryCooldownSec` from the latest entry (active runs and `context.lastEnteredAt`), and the optional `frequencyCap` precheck at the event time with `context.priorSends`. A new run's id is `<journeyId>:<eventId>`, and it stores only the properties that exit rules correlate on.

## Verification

`packages/server/test/warehouse-audiences-w2b.test.ts` runs the Redshift SQL on PostgreSQL 18 with `SHA2` and `STRTOL` shims and checks exclusions, consent, reconciliation and the holdout bucket against seeded rows and the JavaScript bucket. The BigQuery, Snowflake and Databricks forms are checked as SQL text and as the requests their drivers send. They have not been run on those warehouses.
