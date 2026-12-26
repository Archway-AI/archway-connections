# PostgreSQL warehouse history v1

A trusted Connections host can copy a workspace into a dedicated PostgreSQL 18 warehouse. Each observation records the current profile state, the computed trait cache and known merges. The first capture starts the available history. Changes between captures are visible only in the next observed state. Use a host schedule appropriate to the required freshness and run another capture after a correction, policy change or erasure.

## Install and run

Use the CDP-enabled Connections database as the source. Install the schema once in an empty destination under a non-superuser owner without BYPASSRLS. Use a separate pool for the warehouse. The application host must check the caller’s access to the workspace, destination and selected lists before calling either helper. Scope settings protect against missed filters within the trusted service. Do not give untrusted clients a role that can set those settings directly.

```ts
import {
  WAREHOUSE_HISTORY_V1_SQL, syncWarehouseHistory, readWarehouseHistory,
} from "./packages/server/src/cdp/warehouse-history.ts";

// One-time installation on the warehouse only.
await warehousePool.query(WAREHOUSE_HISTORY_V1_SQL);

// Run after materializing any computed traits needed for this observation.
const capture = await syncWarehouseHistory(deps, warehousePool, {
  workspaceId, attributes: ["tier", "country"], traits: ["vip_score"],
  identityKinds: ["customer_id"], listIds: [approvedListId],
});
const result = await readWarehouseHistory(warehousePool, workspaceId, capture.observedAt);
```

The host owns scheduling and retries. A failed target transaction leaves its prior snapshot intact. Retry with the same selection. A retry at the same instant replaces that observation atomically. A later run captures the current state. The writer rejects an older clock to prevent labeling current data as an earlier observation. The reader returns the latest committed observation at or before the requested instant, or null before the first capture. An empty observation is authoritative.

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
