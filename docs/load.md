# Load and chaos proof

Claim: with workers killed mid-send, vendors failing, and the database restarted and killed, every event reaches every destination, none is lost, none is counted twice, and delivery lag stays bounded. This page says how that was tested, what the numbers were, and what the test does not show.

## Result: 1,000,000 events, 4 destinations (4,000,000 deliveries)

Run at `053c6e9`, before the independent review of 6 Dec 2026 and its fixes. The fixes changed code this run exercised: ingest (one unstorable event no longer fails its batch), the worker (a re-check of the row before every send, no resend after a lost answer for an event the vendor cannot dedupe, consent withdrawal) and the public API (the rate limit is now one write to Postgres per request). **The 1,000,000 and 100,000 event runs were not repeated on the fixed code.** Their numbers describe the older code; the fixed code is covered by the test suite, not by this proof. Raw summary: `docs/load-1m-summary.json`.

| Check | Result |
| --- | --- |
| Events accepted by the API | 1,000,000 of 1,000,000 (392 requests were retried by the producers during outages; none rejected) |
| Events stored with a full fan-out (4 delivery rows) | 1,000,000 |
| Deliveries delivered in the database | 4,000,000 |
| Dead letters, not delivered | 0, 0 |
| Lost at vendors (a vendor never received the event) | 0 on all four vendors |
| Effective deliveries at vendors (distinct event ids) | 1,000,000 per vendor |
| Raw receipts above one per event (resends) | 41,055, all explained (see below) |
| Resends with `attempts <= 1`, or arriving after the database confirmed delivery | 0, 0 |
| Per-person order violations (Klaviyo-style profile before event) | 0 |
| Max delivery lag (age of the oldest pending delivery) | 50.9 s, during a 40 s outage of one vendor and its breaker cool-down. p50 0.25 s, p95 3.0 s. After ingest ended: 0 s |
| Ingest | 550 events/s sustained over 1,818 s (8 producers, 2 API processes, 100 events per `POST /v1/batch`) |
| Delivery throughput | 2,188 deliveries/s overall; 545 per worker on average (4 workers, counted over the time each was alive); best 30 s window 4,618/s total, 1,154/s per worker |
| Backlog after ingest ended | cleared in 10 s |

Faults injected during the run: 3% 5xx, 2% 429 with `Retry-After`, 0.5% timeouts where the vendor never processed the request, 0.5% timeouts where it did, 0.5% 5xx after processing; a 20 s outage of vendor A (at 15%), a 40 s outage of vendor C (at 35%) and a 20 s 429 storm on vendor D (at 50%); 34 `SIGKILL` and 11 `SIGTERM` of worker processes (each is respawned); one clean database restart (2 s down) and one `docker kill` of Postgres with `SIGKILL` (35 s down, then crash recovery). Workers ran with a 15 s lease, 2 s to 20 s retry backoff, concurrency 8 per destination and a breaker that opens after 5 failures in a row. These short values make faults visible in a 30 minute run. The production defaults are in `deploy/single-host/connections.env.example` and `packages/server/src/worker.ts`.

Smaller runs, same harness: `docs/load-100k-summary.json` (100,000 events, baseline run, same invariants held: 0 lost, 0 unexplained resends, ingest 701 events/s, 585 deliveries/s per worker).

## What "no double delivery" means here

A vendor cannot be made exactly-once from outside: a request can time out after the vendor processed it, and the only safe answer is to send it again. So the guarantee has two parts.

1. Every delivery carries a stable event id, and a vendor that dedupes on it counts a resend once. The harness's four fake vendors model that. Real vendors differ, so the worker only resends after a lost answer what the vendor can dedupe:
   - Meta dedupes on `event_id` plus event name (the same pair within 48 hours, first copy kept; retries can run for 14 days, so a late resend can fall outside that window). Archway sends `event_id` on every Meta event and keeps resending: Meta is treated as idempotent.
   - GA4 has no event-level dedup key. It dedupes only a `purchase` with the same `transaction_id` for the same user, with no documented window. So a `purchase` is resent after a lost answer. Any other GA4 event is not: the delivery becomes `maybe_delivered` and stays that way until an operator replays it with mode `all`. The same holds after a worker crash that left the send marker set. An answer that proves the request never left the machine (connection refused, DNS failure) or a vendor error status is a definite failure and is retried as before.
   - Klaviyo events carry `unique_id`, which Klaviyo dedupes on.
   Not checked against the real vendors: the dedup windows of GA4, Klaviyo and Data Manager.
2. Every resend must have a reason the database can show. A raw receipt above the first is explained when the delivery row records `attempts >= 2`. It is a bug when `attempts <= 1`, or when a receipt arrives after `delivered_at` was committed.

In the run, 41,055 raw receipts were resends: timeouts where the vendor processed the request but the answer was lost (about 0.5% of requests) and rows whose worker was killed after the vendor processed them and before the result was written. Each had `attempts >= 2`. None arrived after a confirmed delivery.

Commit order and the lease. A delivery is committed `delivered` after the vendor answers, in one write that checks the row still holds its lease token. A worker that dies between the vendor answering and that write leaves the row `in_flight` with its send marker set; another worker claims it when the lease expires (`WORKER_LEASE_MS`, 15 s in the harness, 5 minutes in production). If the vendor can dedupe the item, the claimant sends it again. If it cannot (a GA4 event with no `transaction_id`), the claimant does not send: the row becomes `maybe_delivered` and waits for an operator's replay. That resend is a receipt before `delivered_at` exists, which is why the rule above counts receipts after the commit, not after the vendor answer. A worker whose lease expired mid-send cannot write a result any more: its late write matches no row.

What the delivery throughput figures mean. The 1 million run and the 100,000 run were limited by ingest (about 700 events/s through two API processes), not by the workers: the queue was nearly empty most of the time and drained within seconds of the last event. The per-worker deliveries/s figures are what the workers did while fed at ingest speed, and not their capacity. Workers were not measured under a standing backlog.

## How it works

`pnpm chaos -- --events 1000000` (`packages/server/chaos/`):

- Fake vendors run in one separate process. They hold typed-array ledgers (event id to receipt count) so 4 million ids fit in memory, and they inject the faults above at random per request (the outages and storms start at fixed progress points).
- The API (2 processes) and workers (4 processes) are the real `main.ts` and `worker-main.ts` code paths, started as children. The orchestrator kills and respawns workers on a timer.
- Producers (8) send through real HTTP `POST /v1/batch` and retry every failure until accepted. This is the path a source uses.
- A sampler reads queue gauges and vendor counters every 10 s: lag per destination, pending, processed.
- At the end it reconciles: counts rows and statuses in Postgres, compares each vendor's ledger with the delivery rows, and checks per-person order in the vendor ledger (a profile call must arrive before that person's events). The process exits non-zero if any invariant fails.
- Postgres is a container you start yourself: `docker run -d --name connections-chaos-pg -p 127.0.0.1:54419:5432 -e POSTGRES_PASSWORD=... postgres:18`, with `-c shared_buffers=1GB -c max_wal_size=8GB -c checkpoint_timeout=15min -c max_connections=200` as the settings used here, then `pnpm chaos -- --events N --pg-container connections-chaos-pg`. Remove it afterwards. Output goes to `~/Projects/artifacts/archway-connections/chaos-<label>-<time>/` (summary, timeline, process logs).

## Limits of this proof

- One machine (Apple M2 Max, 12 cores, 64 GB) ran Postgres in Docker, 2 API processes, 4 workers, 8 producers and the fake vendors. They shared CPU. The numbers show relative behaviour and correctness, not what a droplet will do. Ingest, not delivery, was the limit (550 events/s with 8 producers). Deliveries kept up with ingest.
- Real vendors rate-limit harder and answer more slowly than the fakes. Per-destination concurrency and token buckets cap what workers send. The harness gave each destination a concurrency of 8 and no token-bucket rate, so the bucket was not under test here; it is covered by tests (`packages/server/test/worker-ops.test.ts`).
- The `docker kill` of Postgres tests crash recovery of a single node. It does not test a disk that loses fsynced writes, a failover, or a network partition.
- "Lag" is the age of the oldest pending delivery per destination. During a vendor outage that lag grows by design (the breaker holds that destination); the bound shown is that other destinations stay near zero and the backlog clears within seconds of the vendor returning. The 50.9 s peak is the 40 s outage plus the breaker's open time.
- The run exercises delivery. Retention, erasure and the ClickHouse copy are tested separately (`packages/server/test/lifecycle.test.ts`, `docs/clickhouse.md`); they were not running during the 1M run.
- Table sizes at the end (about 3.6 KB per delivery with its log rows): `deliveries` 2.5 GB, `delivery_log` 2.0 GB, `events` 1.0 GB. Plan retention (`RETENTION_*_DAYS`) with that in mind: 4 million deliveries is about 5.6 GB in Postgres before pruning.
