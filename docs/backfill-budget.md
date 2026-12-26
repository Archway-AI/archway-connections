# Budget a PostgreSQL to ClickHouse backfill

Use the existing sink environment with an isolated database and workspace. The estimate reads PostgreSQL, applies erasure, withdrawal, integration and mapping checks, and computes the uncompressed JSONEachRow body size. It does not connect to ClickHouse or apply schema changes. PostgreSQL reads still use resources.

```sh
pnpm sink:backfill -- --workspace test-shop --from 2026-12-01 --to 2026-12-08 --estimate
```

Read the final JSON line. The selected range includes the start and excludes the end. If the range is empty, the estimate returns zero and a null checkpoint. Otherwise copy the `resume` value into the following command for a **write**. Authorize the target and number of attempted inserts first.

```sh
pnpm sink:backfill -- --workspace test-shop --from 2026-12-01 --to 2026-12-08 --max-rows 200 --resume "$CHECKPOINT"
```

Each execution has its own row allowance. Zero pauses without contacting ClickHouse. A positive allowance can apply the sink schema and send up to that many eligible insert rows. The allowance limits attempted insert rows. PostgreSQL reads, ClickHouse confirmation reads and erasure reconciliation are separate. Unbounded calls without these flags keep their previous behavior.

| Result | Meaning |
|---|---|
| `read` | Source rows evaluated. A page may fetch more rows than the cap permits processing. |
| `eligible` | Rows passing the current policy and mapping checks. Repeating an event ID on one source leaves one stored event. Separate sources may each store a copy. |
| `estimatedPayloadBytes` | UTF-8 bytes for the estimate's insert batches. Batch boundaries and consent changes can change this value at execution. |
| `attemptedRows` | Rows submitted to the adapter during this invocation. A repeated insert consumes another allowance. |
| `skippedConfirmed` | Eligible rows already present at the same or higher version. These consume no insert allowance. The offline estimate does not query this count. |
| `sent` and `batches` | Rows and batches acknowledged by the sink and reconciled for concurrent erasures. ClickHouse can acknowledge a duplicate without adding a new row. |
| `providerCost` | Always null. Charges, physical bytes scanned, compression, transport overhead and provider compute are unknown. |

## Resume safely

1. A final `paused` result includes a checkpoint after the last processed row. Resume only with a fresh explicit allowance. A `complete` result has no continuation. A pause means the allowance is spent. Remaining records may all be ineligible.
2. Retain the JSON progress log. If the process stops during an insert, resume from the `resume` value of that `backfill attempt`. It points immediately before the in-flight page. A later completed batch supersedes it. Each bounded execution reads the current maximum ClickHouse version for eligible event IDs in that workspace and table. The read returns positions and versions only. A missing or older version can be written after a fresh withdrawal and erasure check. Missing, incomplete or invalid readback stops the page before insert. Fix read access and use the same checkpoint.
3. Keep workspace, time bounds, target URL, database and table unchanged. The checksum catches accidental mismatches. Treat the checkpoint as local operational state. It grants no access. The high-water ID excludes later IDs. It does not freeze late commits, changes to existing events or new withdrawals. Every execution checks consent again. Reconcile late arrivals separately.

A bounded writer now needs `SELECT` access to the target workspace IDs, event IDs and versions. A simultaneous live write can still arrive after the confirmation check. The versioned table resolves overlap. Bounded insert tokens include each row's stored version so a newer copy from a second source can replace an older copy at the same trust. An unchanged bounded retry keeps its token because the version uses the PostgreSQL receipt time. Live and unbounded writes keep their original token format. An insertion acknowledgement does not prove that a specific event was retained. Use `FINAL` for operator verification.

For an intentional repeat, add `--resend-confirmed` to an authorized `--max-rows` write. This bypasses confirmation, preserves consent and erasure checks, and still uses insert deduplication. Leave the flag off during recovery.

The limit applies to one process invocation. Concurrent invocations and restarts have separate allowances. Use one writer per operation and record its last acknowledged checkpoint. There is no shared spending ledger or automatic monetary limit.
