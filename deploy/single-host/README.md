# Running Archway Connections on a single Linux host

Postgres 18 (database `connections`), ClickHouse OSS as a native service on 127.0.0.1, and systemd units for the API and N workers, under a dedicated user, reachable only over Tailscale. Nothing here is installed by the repo: the coordinator runs these steps. The code has no host paths: `DATABASE_URL` and `CLICKHOUSE_URL` are the only places a database lives, so a move to managed Postgres changes one line of the env file.

Needs Node 26 or later (the code runs TypeScript directly) and pnpm.

## Install (once)

```sh
# 1. user and directories
sudo useradd --system --create-home --home-dir /opt/connections --shell /usr/sbin/nologin connections
sudo install -d -o connections -g connections /var/log/connections
sudo install -d -m 0700 -o connections -g connections /var/backups/connections
# ClickHouse writes its backups here as `clickhouse`; the backup unit runs as `connections` and deletes the old ones, so the group needs write access (no world access)
sudo install -d -m 2770 -o clickhouse -g connections /var/backups/clickhouse
sudo install -d -m 0750 -o root -g connections /etc/connections

# 2. code
sudo -u connections git clone https://github.com/Archway-AI/archway-connections /opt/connections
cd /opt/connections && sudo -u connections pnpm install --frozen-lockfile

# 3. database: migration owner role and least-privilege NOBYPASSRLS runtime role on Postgres 18
sudo -u postgres psql -c "create role connections login password '<generate one>'"
sudo -u postgres psql -c "create database connections owner connections"
# After applying migrations as `connections`, create the least-privilege `connections_runtime` (API) and `connections_worker` (worker) roles:
sudo -u postgres psql -v ON_ERROR_STOP=1 -d connections -f deploy/single-host/setup-app-role.sql
sudo -u postgres psql -d connections -c "\\password connections_runtime"
sudo -u postgres psql -d connections -c "\\password connections_worker"
# Migration / maintenance DSN (owner):    DATABASE_URL=postgresql://connections:<password>@127.0.0.1:5432/connections
# Runtime HTTP API DSN (NOBYPASSRLS):     DATABASE_URL=postgresql://connections_runtime:<password>@127.0.0.1:5432/connections
# Background worker DSN (NOBYPASSRLS):    DATABASE_URL=postgresql://connections_worker:<password>@127.0.0.1:5432/connections

# 4. ClickHouse from the official apt repository (https://clickhouse.com/docs/install/debian_ubuntu), then bind it to loopback and add the backup disk
sudo apt-get install -y clickhouse-server clickhouse-client
sudo cp deploy/single-host/clickhouse-listen.xml  /etc/clickhouse-server/config.d/connections-listen.xml
sudo cp deploy/single-host/clickhouse-backups.xml /etc/clickhouse-server/config.d/connections-backups.xml
sudo systemctl enable --now clickhouse-server
ss -ltn | grep -E ':(8123|9000)\b'          # both must show 127.0.0.1, not 0.0.0.0
# create the database and a user, then apply the schemas (see docs/clickhouse.md: applySchema)
clickhouse-client --query "CREATE DATABASE IF NOT EXISTS connections"
# CLICKHOUSE_URL=http://127.0.0.1:8123  CLICKHOUSE_DATABASE=connections

# 5. env files: copy the separated role templates and fill values on the host (names only in git)
sudo cp deploy/single-host/connections.env.example /etc/connections/connections.env
sudo cp deploy/single-host/worker.env.example /etc/connections/worker.env
sudo cp deploy/single-host/studio.env.example /etc/connections/studio.env
sudo cp deploy/single-host/migrations.env.example /etc/connections/migrations.env
sudo chown root:connections /etc/connections/connections.env /etc/connections/worker.env /etc/connections/studio.env
sudo chmod 0640 /etc/connections/connections.env /etc/connections/worker.env /etc/connections/studio.env
sudo chown root:root /etc/connections/migrations.env && sudo chmod 0600 /etc/connections/migrations.env
sudoedit /etc/connections/connections.env     # set HOST to this host's Tailscale address and connections_runtime DATABASE_URL
sudoedit /etc/connections/worker.env          # set connections_worker DATABASE_URL
sudoedit /etc/connections/migrations.env      # set owner DATABASE_OWNER_URL (and optional superuser DATABASE_ADMIN_URL)
sudoedit /etc/connections/studio.env          # set APP_ORIGIN, CONNECTIONS_API_URL, CONSOLE_OIDC_*, STUDIO_CSRF_SECRET (never NEXT_PUBLIC_*)

# Validate env separation, run owner migrations + setup-app-role.sql, and stage Studio standalone assets:
sudo /opt/connections/deploy/single-host/deploy-release.sh \
  --check-env \
  --migrations-env /etc/connections/migrations.env \
  --api-env /etc/connections/connections.env \
  --worker-env /etc/connections/worker.env \
  --studio-env /etc/connections/studio.env \
  --migrate
sudo -u connections /opt/connections/deploy/single-host/deploy-release.sh --stage-studio

# 6. units
sudo cp deploy/single-host/connections-api.service deploy/single-host/connections-worker@.service deploy/single-host/connections-studio.service deploy/single-host/connections-backup.service deploy/single-host/connections-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now connections-api
sudo systemctl enable --now connections-worker@1 connections-worker@2
sudo systemctl enable --now connections-studio
sudo systemctl enable --now connections-backup.timer
```

Tailscale only: bind the API to the Tailscale address with `HOST` and keep the firewall closed on the public interface (`ufw default deny incoming; ufw allow in on tailscale0`). Do not open 8787, 8123, 9000 or 946x on the public side. Worker metrics bind to 127.0.0.1 unless you set `WORKER_METRICS_HOST`.

## Start, stop, logs

```sh
# Release upgrade: always use deploy-release.sh so owner migrations, setup-app-role.sql re-assertion,
# and Studio standalone `.next/static` staging never drift across releases:
sudo /opt/connections/deploy/single-host/deploy-release.sh --migrate --migrations-env /etc/connections/migrations.env --verify-privileges
sudo -u connections /opt/connections/deploy/single-host/deploy-release.sh --stage-studio
sudo systemctl restart connections-api
sudo systemctl restart connections-worker@{1,2}         # graceful: sends in flight finish, up to WORKER_SHUTDOWN_GRACE_MS
sudo systemctl restart connections-studio
sudo systemctl stop connections-studio connections-worker@{1,2} connections-api
journalctl -u connections-api -f
journalctl -u 'connections-worker@*' -f                 # one JSON line per event; no secrets or request bodies
```

More throughput: `systemctl enable --now connections-worker@3`. Rows have one claimant, so workers do not need to know about each other.

## Checks

```sh
curl -s http://127.0.0.1:9464/healthz                   # loop alive
curl -s http://127.0.0.1:9464/readyz                    # database reachable and taking work
curl -s http://127.0.0.1:9464/metrics | grep -E 'queue_depth|lag_seconds|dead_letters|breaker_state'
curl -s -H "Authorization: Bearer $CONNECTIONS_ADMIN_KEY" http://$HOST:8787/metrics
```

Alert on `connections_queue_lag_seconds` above a few minutes, `connections_dead_letters` above 0 and `connections_breaker_state` of 2. With Slack configured, the workers send these warnings once per cooldown.

### Workspace alerts

Give each workspace owner a private Slack incoming webhook. Set `CONNECTIONS_WS_<WORKSPACE_ID>_ALERTS_SLACK_WEBHOOK_URL` in the worker secret environment, using the uppercase workspace UUID with underscores in place of hyphens. Restart all workers with the same routes. Keep these URLs out of workspace exports.

A single workspace route switches **all** alert kinds to workspace routing. Missing routes fail closed and retry on a later evaluation. The worker sends IDs, status and measurements to owners and omits custom names, event data, queries and exception text. With no workspace routes, `SLACK_WEBHOOK_URL` selects the existing shared operations channel across all workspaces. Shared queue warnings can include destination names. Leave both settings unset to disable notifications.

Every `ALERT_INTERVAL_MS` (default 30 seconds), the worker checks for changes. A sustained incident opens once, including across worker restarts. Each notification describes the state at the last check. Workers deliver incident changes before queue warnings, with up to four workspaces at a time. Each workspace receives its changes in sequence. The shared channel remains serial. Slow webhooks can delay the next check. Delivery processing runs independently.

| Incident | Opens when | Recovers when |
| --- | --- | --- |
| `delivery_throttled` | A vendor rate-limit pause holds pending deliveries | The destination is enabled, the pause ended and no pending, in-flight or dead-letter rows remain |
| `destination_stopped` | A disabled destination has pending deliveries | The same queue conditions hold |
| `sync_failed` | An enabled warehouse sync last ran with an error | A successful run covers the current sync revision |

A failed upstream alerts on the failed sync. Blocked descendants have no new failure to report. PostgreSQL stores each confirmed phase and leases a change for 60 seconds so competing workers can share the check. If a webhook accepts a message but the worker loses its acknowledgment, a retry can duplicate that message. A pause that starts and ends between evaluations can go unobserved.

## Row Level Security and least-privilege runtime role

PostgreSQL 18 Row Level Security is enabled and forced across all workspace-scoped core, optional CDP, and compliance tables:

1. **Migration `0024_workspace_force_rls.sql` (Step 1):** Installs `public.archway_apply_workspace_rls()`, enables RLS with fail-closed `USING`/`WITH CHECK` policies on core and optional CDP tables, and sets `security_invoker = true` on security-sensitive views.
2. **Migration `0025_enable_force_rls.sql` (Step 2 — active automatically):** Invokes `public.archway_apply_workspace_rls()` and `public.archway_force_workspace_rls()`, enforcing `FORCE ROW LEVEL SECURITY` on all core and optional CDP tables (including table-owner connections) now that runtime HTTP routes, workers, CLIs, and backup scripts establish explicit transaction-local RLS scope. `runCdpMigrations()` automatically forces RLS on newly migrated CDP tables whenever `workspaces` is forced.
3. **Migration `0026_compliance_certificates.sql`:** Enables and forces RLS on `compliance_erasure_certificates` and `compliance_erasure_fanout` and updates `public.archway_force_workspace_rls()` dynamically across every RLS-enabled `public` table.
4. **Migration `0047_rls_helpers_and_worker_role.sql`:** Installs conflict-rejecting dual-GUC helpers `public.archway_workspace_id()` and `public.archway_is_system_scope()` (database-role gated to `connections_worker`, owner, or superuser — denying `connections_runtime`), narrow `SECURITY DEFINER` pre-auth lookup helpers, and upgrades all workspace policies to `(SELECT public.archway_workspace_id())` / `(SELECT public.archway_is_system_scope())`.
5. **Migration `0048_canonical_scope_writers.sql`:** Replaces the nine pre-auth routines. They reject active legacy scope, including `archway.system_scope=0`.
6. **Migration `0049_retire_legacy_guc_readers.sql`:** Replaces both primary readers with canonical-only readers and removes the legacy guards from the nine pre-auth routines.

Before applying `0048`, follow the [deployment and rollback order](../../docs/database.md#deployment-and-rollback). Upgrade each warehouse to C0 and drain dual writers first. Before deploying this release or applying `0049`, obtain separate Step 6 approval and wait for the Step 5 writer rollback window to close. Pending migrations apply automatically.

- **Deployment order:** Apply migrations using the `connections` table-owner DSN first (or a one-shot migration job), then run `connections-api` as `connections_runtime` and `connections-worker@*` as `connections_worker` (both `NOBYPASSRLS`) with `CONNECTIONS_MIGRATE=0`. Before switching `/etc/connections/connections.env` off the owner role, put the owner-role `DATABASE_URL` in `/etc/connections/backup.env` (`root:root`, mode `0600`) so `connections-backup.service` can dump `drizzle.*` and `public.cdp_schema_migrations` while keeping owner credentials unreadable by the `connections` runtime user (systemd loads `EnvironmentFile=` as root before dropping privileges to `User=connections`).
- **Fail-closed default:** When `connections_runtime`, `connections_worker`, or the table owner connects without setting a transaction-local scope, `SELECT`/`UPDATE`/`DELETE` return 0 rows and `INSERT` raises SQLSTATE `42501`.
- **Workspace scope:** `runWithWorkspaceScope` and `withWorkspaceScope` set only `app.workspace_id` to the workspace UUID and `app.system_scope` to `0` in the transaction. Use a clean connection. The scope writers reject nonblank legacy scope.
- **System scope:** Authorized workers set `app.workspace_id` to an empty string and `app.system_scope` to `1` in the transaction. PostgreSQL denies system scope to `connections_runtime` even with the flag set.
- **Role separation:** Keep schema ownership and migrations on the `connections` owner role, run HTTP API traffic as `connections_runtime`, and run background workers as `connections_worker` (both provisioned by `deploy/single-host/setup-app-role.sql` with DML only on application tables, `USAGE, SELECT` on sequences, no `TRUNCATE`, no DDL, and no access to migration metadata tables or RLS administration functions). Re-run `setup-app-role.sql` idempotently after enabling optional CDP migrations.
- **Database TEMP:** Role setup revokes `TEMP` on the database from `PUBLIC` and both Connections logins. The `PUBLIC` revocation affects every role using a shared database; other applications that need temporary tables require explicit grants to their own roles.
- **Deferred CDP:** Run role setup again after applying CDP migrations to reconcile new views to `SELECT` only. PostgreSQL applies the future-table defaults to newly created views too, so the rerun removes their inherited write grants while retaining defaults for future tables.

## Backup and restore

Check every dump source, including each entry in `BACKUP_DATABASE_URLS`. Use the C5 scripts only for sources at `0047` or later with canonical policies. Older policies can silently filter all rows. Use the matching historical backup job for older sources. Both scripts set `-c app.system_scope=1` for each `pg_dump --enable-row-security` process. Keep both `app.*` and `archway.*` scope settings out of `PGOPTIONS` and connection defaults. URI `options` can override that process setting and the scripts reject them. After a restore drill, compare per-workspace row counts and content against the source.

`connections-backup.timer` runs `backup.sh` nightly: a custom-format `pg_dump` into `/var/backups/connections` (files readable by their owner only) and a ClickHouse `BACKUP DATABASE` into `/var/backups/clickhouse`, 14 days kept. Copy both directories off the host: a backup on the same disk is not a backup.

Because `connections_runtime` intentionally has no access to migration metadata (`drizzle.*`, `public.cdp_schema_migrations`), keep `/etc/connections/backup.env` (`root:root`, mode `0600`) holding the `connections` owner-role `DATABASE_URL` whenever `/etc/connections/connections.env` uses `connections_runtime`. systemd reads `EnvironmentFile=` as root before launching `backup.sh` as `User=connections`, so mode `0600` prevents the API or worker process from reading owner credentials off disk while allowing full database dumps to succeed cleanly.

### Encrypted off-box backups and restore verification drills

For encrypted off-box PostgreSQL backups with automated restore checks, install `offbox-backup.service` and `offbox-backup.timer`, which invoke `deploy/single-host/offbox-backup-and-restore-drill.sh --verify-restore`:

1. **Generate an `age` keypair off-box** (on a workstation or secrets vault — never store the private key on the database host):
   ```sh
   age-keygen -o connections-backup.key
   # Keep connections-backup.key strictly off-box; copy ONLY the `age1...` public key to the host.
   ```
2. **Create `/etc/connections/offbox-backup.env` (`root:connections`, mode `0640`)**:
   ```sh
   # Single-database host:
   DATABASE_URL=postgresql://connections:<password>@127.0.0.1:5432/connections

   # Or back up multiple PostgreSQL databases on the same host in one consistent stamped run
   # (newline-separated `name=dsn` entries; when set, overrides DATABASE_URL):
   # BACKUP_DATABASE_URLS="connections=postgresql://connections:<password>@127.0.0.1:5432/connections
   # companion_app=postgresql://companion:<password>@127.0.0.1:5432/companion_app"

   # Public recipient key ONLY (or AGE_RECIPIENTS_FILE=/etc/connections/age-recipients.txt)
   AGE_RECIPIENT=age1examplepublicrecipientkey...

   # S3-compatible off-box bucket (uses `aws s3 cp` or `rclone copyto`; optional custom endpoint)
   OFFBOX_S3_URI=s3://example-backups-bucket/postgres
   # OFFBOX_S3_ENDPOINT=https://s3.example-provider.invalid
   # OFFBOX_UPLOADER=auto   # auto | aws | rclone

   BACKUP_DIR=/var/backups/connections/offbox
   RETENTION_DAYS=14

   # Optional ephemeral verification database for live restore drills under --verify-restore:
   # RESTORE_TEST_DATABASE_URL=postgresql://restore_drill:<password>@127.0.0.1:5432/restore_verify
   ```
3. **Validate the configuration safely with `--dry-run` before enabling the timer**:
   ```sh
   sudo -u connections sh -c 'set -a && . /etc/connections/offbox-backup.env && /opt/connections/deploy/single-host/offbox-backup-and-restore-drill.sh --dry-run --verify-restore'
   ```
   `--dry-run` validates database names, DSN syntax, URI password redaction (rejecting query-parameter passwords and private keys), `age` recipient format, and uploader configuration without touching Postgres or remote storage.
4. **Install and enable the systemd timer**:
   ```sh
   sudo cp deploy/single-host/offbox-backup.service deploy/single-host/offbox-backup.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now offbox-backup.timer
   ```

Each run writes `<BACKUP_DIR>/<stamp>/<name>.dump.age` plus `<BACKUP_DIR>/<stamp>/SHA256SUMS` (mode `0600` inside `0700` directories), uploads every encrypted archive first and `SHA256SUMS` last, and prunes local stamps older than `RETENTION_DAYS`. With `--verify-restore`, every dump is checked with `pg_restore --list` before encryption (and when `RESTORE_TEST_DATABASE_URL` is configured, restored into that ephemeral database, checked for non-empty user tables, and cleaned up immediately).

### Periodic off-box restore drill (on a separate machine holding the `age` private key)

```sh
aws s3 cp --recursive s3://example-backups-bucket/postgres/<stamp> ./restore-drill/<stamp>
(cd ./restore-drill/<stamp> && sha256sum -c SHA256SUMS)
age -d -i /secure/offline/connections-backup.key ./restore-drill/<stamp>/connections.dump.age > ./restore-drill/connections.dump
pg_restore --list ./restore-drill/connections.dump > /dev/null
pg_restore --clean --if-exists --no-owner --no-privileges --dbname "$DRILL_DATABASE_URL" ./restore-drill/connections.dump
rm -f ./restore-drill/connections.dump
```

The scripts exit non-zero when a dump, restore check, encryption step, upload, ClickHouse backup, or prune fails, so `systemctl status` shows it. The ClickHouse login reaches curl on stdin, not on its command line, and both `backup.sh` and `offbox-backup-and-restore-drill.sh` move any embedded `:password@` segment from PostgreSQL URIs into `PGPASSWORD` before invoking libpq tools so passwords never appear in process `argv`. On a host with other users, still keep `/proc` hidden (`hidepid`) or use a password-free DSN with `~/.pgpass` (and avoid passing `?password=` in query parameters).

**Erasure and backups.** An erased person stays in every backup taken before the erasure until that backup is pruned, up to 14 days (more for copies taken off the host). Nothing re-applies erasures after a restore: after any restore, run again every erasure requested since the dump's timestamp (keep the requests; the receipts table is restored back to the dump too). This is a known gap, not a solved one.

```sh
pg_restore --clean --if-exists --dbname "$DATABASE_URL" /var/backups/connections/postgres-<stamp>.dump
clickhouse-client --query "RESTORE DATABASE connections FROM Disk('backups', 'connections-<stamp>.zip')"
```

Postgres is the system of record. ClickHouse can be rebuilt from it: `pnpm sink:backfill` for events and `pnpm sink:export-log -- --from-id 0` for the delivery log (both safe to repeat).

## Data lifecycle

`PRUNE_INTERVAL_MS` makes each worker prune old rows hourly (`RETENTION_*_DAYS`); `pnpm prune` runs one pass by hand. Erasure: `POST /admin/v1/workspaces/<slug>/erasures {email|phone|user_id|instance_id, reference}` removes the person from Postgres and ClickHouse and stores a receipt of hashes.
