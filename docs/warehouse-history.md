# PostgreSQL warehouse history v1

A trusted Connections host can copy a workspace into a dedicated PostgreSQL 18 warehouse. Each observation records the current profile state, the computed trait cache and known merges. The first capture starts the available history. Changes between captures are visible only in the next observed state. Use a host schedule appropriate to the required freshness and run another capture after a correction, policy change or erasure.

## Install and run

Use the CDP-enabled Connections database as the source. Install or upgrade the destination schema under a non-superuser owner without BYPASSRLS. Use a separate pool for the warehouse. The application host must check the caller’s access to the workspace, destination and selected lists before calling either helper. Scope settings protect against missed filters within the trusted service. Do not give untrusted clients a role that can set those settings directly.

```ts
import {
  WAREHOUSE_HISTORY_V1_SQL, syncWarehouseHistory, readWarehouseHistory,
} from "./packages/server/src/cdp/warehouse-history.ts";

// Run once per warehouse for installation or upgrade.
await warehousePool.query(WAREHOUSE_HISTORY_V1_SQL);

// Run after materializing any computed traits needed for this observation.
const capture = await syncWarehouseHistory(deps, warehousePool, {
  workspaceId, attributes: ["tier", "country"], traits: ["vip_score"],
  identityKinds: ["customer_id"], listIds: [approvedListId],
});
const result = await readWarehouseHistory(warehousePool, workspaceId, capture.observedAt);
```

The host owns scheduling and retries. A failed target transaction leaves its prior snapshot intact. Retry with the same selection. A retry at the same instant replaces that observation atomically. A later run captures the current state. The writer rejects an older clock to prevent labeling current data as an earlier observation. The reader returns the latest committed observation at or before the requested instant, or null before the first capture. An empty observation is authoritative.

## Upgrade warehouses to C0 dual readers

Use the warehouse installer from the Step 5 release that contains the C0 dual-reader helper. Do not use the C6 installer below for this step. Inventory each host's warehouse pools, scheduled jobs and restore targets. Pause captures and run the C0 release's `WAREHOUSE_HISTORY_V1_SQL` as the original warehouse owner on each destination. Send the entire string as one query and retry after a failure. Primary database migrations do not change remote policies.

Using a non-superuser runtime login without BYPASSRLS, verify six active `workspace` policies and a known observation. In separate transactions, set only `app.workspace_id` and then only `archway.workspace_id` to the workspace UUID. Each key must independently expose that observation, including through the traits view. Record each host, target and result before resuming captures. Repeat after restoring an older backup.

## Upgrade warehouses to C6 canonical-only readers

After the Step 5 writer rollback window closes and Step 6 is separately approved, use the C6 installer in this release. Inventory each host's warehouse pools, scheduled jobs and restore targets. Confirm all writers and readers use `app.workspace_id` before installing the C6 helper. The primary database migrations cover only the source. For each existing v1 destination, pause captures and run `await warehousePool.query(WAREHOUSE_HISTORY_V1_SQL)` from the updated module above as the original warehouse owner. The host runs this SQL directly. Send the entire string as one query so PostgreSQL commits the policy changes together. Retry the same call after a failure. It preserves observations and erasure markers.

The helper grants execution to callers with schema access. Keep schema creation rights with the owner. A separate runtime role needs schema usage and its existing table and view privileges. Verify with a non-superuser runtime login without BYPASSRLS.

```sql
SELECT tablename, policyname, qual, with_check, row_security_active(c.oid) AS active
FROM pg_policies JOIN pg_class c
  ON c.relnamespace = schemaname::regnamespace AND c.relname = tablename
WHERE schemaname = 'connections_history_v1'
ORDER BY tablename;
```

Require six active `workspace` policies. Both expressions must compare `workspace_id` with a subquery calling `connections_history_v1.current_workspace_id()`. Confirm a known observation with `app.workspace_id` alone. Verify that setting only `archway.workspace_id` hides all rows, including the traits view, and rejects writes. Record the host, target and verification result before resuming captures. Repeat after restoring an older backup.

Set `app.workspace_id` to the workspace UUID within the transaction. The helper trims whitespace. Missing or blank scope hides all rows and rejects writes. A malformed canonical UUID raises `22P02`. The warehouse ignores `archway.workspace_id`, even when malformed or conflicting, and both system scope flags.

Before rolling back writers, deploy a forward migration restoring dual readers on the primary database and reinstall the dual workspace helper on every warehouse. Verify each key independently on both targets.

## Consumer contract

All relations in `connections_history_v1` use `workspace_id`. Join snapshots on that column and `observed_at`, then join person-level rows on `profile_key`. Treat identifiers and profile keys as sensitive pseudonyms.

| Relation | Grain and interpretation |
| --- | --- |
| snapshots | One committed observation per workspace and instant, with the source Data Graph version and digest |
| profiles | One unsuppressed profile per observation, with scalar attributes and traits as JSON objects |
| traits | One row per exported trait and profile, exposed by a view over profiles with the reader’s row policies |
| identifiers | Each selected customer or external identifier, with its kind and owning profile for that observation |
| memberships | Each selected static list UUID and member profile for that observation |
| merges | The observed source and survivor profile keys, merge time and reason |
| erasures | One durable suppression marker per workspace for every source tombstone or connected alias, across all time |

The profile key and selected fields must pass the Data Graph's warehouse export rules with approved privacy. The source must explicitly allow each requested identity kind. Contact identifiers, nested values and unknown fields stay out of the projection. List and identifier selections default to empty. Narrowing a selection or policy also removes those fields from earlier observations. Denying the profile key removes the workspace's exported profiles and merges. A later grant cannot recover previously removed history.

The writer serializes captures per workspace. It rejects a source with an older Data Graph version or a different published policy at the same version before writing warehouse data. After a restore, reconcile the source policy with the latest accepted version before retrying. It reads one repeatable source snapshot in batches and commits all target relations in one transaction. A source erasure takes effect in this warehouse at the next successful observation. Connections supplies tombstones for both sides of a merge. The target expands those keys through its historical merge and identifier links, retains workspace-specific markers, removes all affected observations and merge links, and rejects their reappearance even after an older source is restored. Keep the marker table with the warehouse during recovery. If both databases are restored to a point before erasure, reconcile the erasure ledger before allowing reads. Existing downstream copies require their own erasure process.

Additive nullable columns and new views may ship within v1. A change to keys, meanings, required columns or time semantics requires a new schema version, marker reconciliation and an explicit consumer migration. Readers should select named columns. This module adds no source migration or background task.

## Verify

Run `node --test packages/server/test/warehouse-history.test.ts` with the repository's disposable PostgreSQL 18 test cluster. The suite exercises admin writes, merging, trait materialization, a real destination, two workspaces, replay from a stale third database, Data Graph restrictions, concurrent attempts and rollback after a target failure.
