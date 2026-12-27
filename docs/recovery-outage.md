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

Apply migration `0034_pruned_backfills.sql` before starting the new replay and cleanup code. Keep that schema in place during a worker rollback. Run only the compatible administrative and cleanup code. Older versions ignore the extra evidence or fail to record it.

A normal failed-only replay uses the destination's cleanup timestamp. For an event outside that interval, cleanup also records the relevant destination ID on the retained event. This covers backfills, clock skew and a second source with the same delivery key. Expiring or erasing the event removes that evidence. Cleanup skips a locked destination or delivery for a later pass. A deliberate replay of all events can still cause a second effect.

The change is prospective. For deliveries already removed before the upgrade, reconcile historical sends with receipts before retrying a date range that predates destination creation. A missing historical delivery row alone cannot prove that nothing was sent.

## Rehearse the attribution and warehouse migration histories

Use this drill when a warehouse build has migrations through sync retirement but lacks the earlier attribution index. The normal startup check must still reject a database with a missing migration. Keep the source available for rollback. Restore the application rows to a fresh database with the complete migration history.

Use three trusted checkouts with dependencies installed. The first has the warehouse migrations through 0040, the second has the upstream attribution index and object feeds, and the proposal combines both histories. Run this command with `TEST_DATABASE_ADMIN_URL` pointing to a disposable PostgreSQL 18 cluster on 127.0.0.1. It must use the postgres database with no password or query string.

```sh
node scripts/recovery-transition.mjs /path/to/warehouse-build /path/to/attribution-build /path/to/proposal
```

The four cases cover core and CDP installations. They create synthetic databases and remove only their own fixtures. The upstream database follows the normal migration path. The warehouse database stays intact. The new database runs the complete core journal. For CDP, it first installs the warehouse build's optional tables. The drill copies application rows with a data-only dump and a single restore transaction. Neither migration journal is imported. The proposed build then backfills the profile links for existing object records. Running this step before copying the records can leave a linked object marked as public.

Check the table fingerprints, journal timestamps and SQL hashes, row security, two restarts, consent, erasure and sync readback. The drill uses test-only credentials and an in-memory dump limited to 16 MiB. It does not switch traffic or handle writes arriving during a copy. Production cutover requires a separate plan for writer exclusion and recovery.
