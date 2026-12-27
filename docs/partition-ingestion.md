# Restartable queue and object ingestion

Use the [partition runner](../packages/server/src/sources/partition.ts) inside a trusted Connections server process. Apply migration `0035_source_partitions.sql` before enabling any readers. It creates one private PostgreSQL checkpoint per workspace, source and partition. Removing the source removes its checkpoints.

The host authenticates to the upstream service and chooses an authorized workspace and enabled HTTP source. It supplies a seekable reader and controls scheduling. Use opaque partition names and version tokens, never credentials, customer identifiers or raw object paths. The host owns its upstream request limits and timeouts. Each run admits at most 100 rows. Each row contains one event of at most 512 KiB with a stable event ID.

## Queue

```ts
import { forecastPartition, openPartition, runPartition } from "./packages/server/src/sources/partition.ts";

const key = { workspaceId, sourceId, partition: "orders-2" };
const state = await openPartition(deps, key, "queue", 10_000, 7);
const forecast = forecastPartition(state, unreadRows);
const result = await runPartition(deps, key, async next => {
  if (next.kind !== "queue") throw new Error("Expected a queue");
  const row = await broker.readAt(next.offset);
  return row === null ? null : { kind: "queue", offset: row.offset, json: row.value };
});
```

`broker` is the host's client. Return the actual offset of the fetched record. The reader must preserve a contiguous offset sequence. A compacted log with gaps needs its own stable contiguous index. Never advance the broker before the database commits. If broker acknowledgement is required, acknowledge only through the position preceding the returned `state.next`. After a crash reopen the same key and seek to the stored position.

## Versioned objects

Open with kind `object` and the starting generation number. Supply a durable manifest enumerating nonempty immutable versions in order. Use the actual generation, opaque version, zero-based row and end-of-version marker. For example, the first of two rows of generation 3 is `{ kind: "object", generation: 3, version: "v11", row: 0, last: false, json }`. The first record pins the version. Once pinned, fetch that version even if another replaces it. A last row advances to the next generation and clears the pin. Changed data needs a new event ID. Preserving IDs on unchanged rows lets ingestion deduplicate them.

The host must retain the previous version until the checkpoint moves past it. If it is lost, surface that failure. Never substitute the latest version or silently relabel its offset. The runner cannot reconstruct undocumented versions from a mutable file.

## Accounting and recovery

One unit means one newly accepted event through this partition. This count is independent of delivery attempts, destination fan-out, consent holds and provider pricing. A duplicate, failed transaction or empty run costs zero units. A four-row backfill with one previously seen event uses three units. `forecastPartition` reports the maximum units for a supplied count of unread rows and whether the current cap could interrupt that work. Metering applies only to the configured partition. It does not invoice a workspace or estimate provider compute or egress.

| Stop | Recovery |
| --- | --- |
| `empty` or `batch` | Poll later or immediately continue from the saved cursor. |
| `budget` | Review the cumulative unit limit. An authorized host may call `setPartitionLimit(deps, key, expectedLimit, newLimit)`. Reopening a partition cannot raise its limit. |
| `contended` | A competing reader advanced the checkpoint. Discard this read and resume from the database. |
| `gap` | Restore the requested offset or pinned object version. |
| `poison` or `blocked` | Inspect the upstream row and relevant policy without copying the payload to the checkpoint. Repair or supply an authorized correction at that position and retry. |

The server reads outside a transaction, then locks the enabled source and the checkpoint. The transaction rechecks the cursor and remaining units. Event storage, pending deliveries, the debit and cursor movement commit together. An already exhausted limit prevents another read, including a possible duplicate. A concurrent limit reduction can prevent an in-progress read from being admitted. Unhandled provider and database errors abort the call. Reopen the partition to see committed progress.

The checkpoint protects committed positions even after event expiry. Across positions, duplicate detection follows normal source and event ID retention. Keep the replay window within that retention period. The worker retains its usual downstream delivery and ambiguous-result handling. Only the host reader speaks to an external broker or object service. Signed webhooks continue through their dedicated connector routes.

## Reproduce locally

With Node 24 and a disposable PostgreSQL 18 test database configured via `TEST_DATABASE_ADMIN_URL`, run the following checks.

```sh
node --test --test-concurrency=1 packages/server/test/partition.test.ts
node --test --test-name-pattern="wires Wave 2B" packages/server/test/integration-wiring-10x.test.ts
```

The first test uses real PostgreSQL transactions, independent connection pools, versioned local files and a fake destination. The second covers a signed Stripe duplicate on the webhook endpoint. Neither test needs a provider account.
