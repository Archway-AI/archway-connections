# Worker wakeups on PostgreSQL 18

Standalone workers now wake on delivery inserts and poll less while idle.
On a private PostgreSQL 18.7 instance, the listener woke in 2.95 to 10.10 ms across ten inserts.
Median idle SQL calls fell 89.9% and median Node process CPU time fell 90.1% in ten-second trials.

## Measurements

I ran the new test file five times with Node 26.14.0, one enabled destination and a fake vendor.
The worker used a 250 ms poll and a 30 second idle limit for latency tests.
The test times the wake from the start of the INSERT.
Delivery time starts when the database acknowledges the commit and ends when the worker reports success.
The test also checks the vendor receipt and the stored status.

| Measurement | Median | Range |
| --- | ---: | ---: |
| INSERT start to notification | 6.28 ms | 2.95 to 10.10 ms |
| Commit to first delivery | 58.88 ms | 46.08 to 69.32 ms |
| Commit to second delivery | 25.57 ms | 20.07 to 27.70 ms |

An earlier cold run took 187.19 ms to finish delivery.
The automated delivery limit is 500 ms. Wake latency is reported separately.
In a separate run at the full 30 second idle limit, one track request took 22.90 ms to wake the listener and 67.59 ms to finish delivery.

The idle benchmark used a 200 ms poll and a 10 second idle limit.
In each two-second test, cycles fell from 10 to 3 and SQL calls fell from 60 to 18.
That saves 70% while the wait interval doubles.
I also alternated five ten-second runs per mode after warming the process.
Each run started a fresh loop. The poll timer limits how often an idle worker reads the database.

| Ten-second measurement | Fixed polling, median and range | LISTEN, median and range |
| --- | ---: | ---: |
| Destination cycles | 49 in every run | 5 in every run |
| SQL calls including transaction and RLS setup | 297, 294 to 297 | 30 in every run |
| Node process CPU time | 221.36 ms, 208.70 to 470.99 | 21.86 ms, 17.89 to 50.80 |

## Checks and limits

`pnpm typecheck`, `pnpm lint`, `pnpm build` and `pnpm test:source-grep-ratchet` passed.
All eight new tests passed in all five runs.
The 67 existing worker, scheduling and ops tests and 10 migration-order tests passed.
Selected journal, upgrade and FORCE RLS checks passed.
I verified that connections_runtime could execute the function and insert under FORCE RLS.
I terminated the listener backend and verified delivery before and after reconnect.
I also checked that SIGTERM closed the dedicated session and disabling LISTEN opened none.

Run the integration tests with TEST_DATABASE_ADMIN_URL pointing to an isolated PostgreSQL 18 test cluster.

```sh
node --test packages/server/test/opt2-listen-notify-worker.test.ts
```

The standalone worker needs one persistent database session per process.
Set WORKER_LISTEN_NOTIFY=0 for fixed polling. Embedded workers keep their existing poll schedule.
Retries and lease expiry can occur without an insert, so the worker checks the next due time before sleeping.
I did not run the entire repository test suite, the chaos harness or a production deployment.
The CPU figures exclude PostgreSQL and other host processes.
I did not measure migration lock time under production load.

The lane used Codex GPT-6 for implementation and review. Cursor-only tools and cross-vendor review were unavailable.
