# Rehearse a worker rollback after losing a primary

Use Node 24 or newer and PostgreSQL 18 command-line tools on a trusted, isolated development machine. Start at the root of this checkout. Pass a trusted previous checkout with its own workspace links and dependencies. The drill imports code from both directories and refuses identical worker files.

```sh
node scripts/recovery-outage.mjs /absolute/path/to/previous-checkout
```

The script starts two disposable PostgreSQL clusters in succession under a private temporary directory. Both use loopback trust for synthetic fixtures. It also starts a separate loopback HTTP receiver. No service configuration, existing database, provider account or production credential is required. Keep the test directory private. It contains a synthetic database dump.

1. The primary sends a genuine backfill and expires its delivery record. The receiver accepts a second event but withholds the acknowledgement. A third event is waiting.
2. The drill backs up every application schema while that request is in flight. It exits the sender and stops the primary cluster before starting the standby. A fresh credential replaces the first credential at the receiver.
3. The standby restores the dump into an empty database. It compares all application table counts and delivery states. An older worker using a restricted database role sends the waiting record and sets the interrupted delivery aside.
4. The operator API settles the interrupted delivery from an independently fetched, account-specific receipt. The drill checks the audit entry, verifies that the current worker finds no more work and counts three effects across the whole exercise.

This rehearses **worker-only** rollback with an externally enforced single sender on one host. The sender uses a test adapter. The exercise cannot establish automatic regional fencing, full image rollback, recovery objectives or provider behavior. In particular, a version that predates rehearsal routes must never receive those routes.

## Retention during a rollback

Apply migration `0033_pruned_backfills.sql` before starting the new replay and cleanup code. Keep that schema in place during a worker rollback. Run only the compatible administrative and cleanup code. Older versions ignore the extra evidence or fail to record it.

A normal failed-only replay uses the destination's cleanup timestamp. For an event outside that interval, cleanup also records the relevant destination ID on the retained event. This covers backfills, clock skew and a second source with the same delivery key. Expiring or erasing the event removes that evidence. Cleanup skips a locked destination or delivery for a later pass. A deliberate replay of all events can still cause a second effect.

The change is prospective. For deliveries already removed before the upgrade, reconcile historical sends with receipts before retrying a date range that predates destination creation. A missing historical delivery row alone cannot prove that nothing was sent.
