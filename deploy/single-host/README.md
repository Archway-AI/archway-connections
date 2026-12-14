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

# 3. database: a role and a database on the existing Postgres 18
sudo -u postgres psql -c "create role connections login password '<generate one>'"
sudo -u postgres psql -c "create database connections owner connections"
# DATABASE_URL=postgresql://connections:<password>@127.0.0.1:5432/connections

# 4. ClickHouse from the official apt repository (https://clickhouse.com/docs/install/debian_ubuntu), then bind it to loopback and add the backup disk
sudo apt-get install -y clickhouse-server clickhouse-client
sudo cp deploy/single-host/clickhouse-listen.xml  /etc/clickhouse-server/config.d/connections-listen.xml
sudo cp deploy/single-host/clickhouse-backups.xml /etc/clickhouse-server/config.d/connections-backups.xml
sudo systemctl enable --now clickhouse-server
ss -ltn | grep -E ':(8123|9000)\b'          # both must show 127.0.0.1, not 0.0.0.0
# create the database and a user, then apply the schemas (see docs/clickhouse.md: applySchema)
clickhouse-client --query "CREATE DATABASE IF NOT EXISTS connections"
# CLICKHOUSE_URL=http://127.0.0.1:8123  CLICKHOUSE_DATABASE=connections

# 5. env file: copy the template and fill the values (names only in git)
sudo cp deploy/single-host/connections.env.example /etc/connections/connections.env
sudo chown root:connections /etc/connections/connections.env && sudo chmod 0640 /etc/connections/connections.env
sudoedit /etc/connections/connections.env     # set HOST to this host's Tailscale address

# 6. units
sudo cp deploy/single-host/connections-api.service deploy/single-host/connections-worker@.service deploy/single-host/connections-backup.service deploy/single-host/connections-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now connections-api
sudo systemctl enable --now connections-worker@1 connections-worker@2
sudo systemctl enable --now connections-backup.timer
```

Tailscale only: bind the API to the Tailscale address with `HOST` and keep the firewall closed on the public interface (`ufw default deny incoming; ufw allow in on tailscale0`). Do not open 8787, 8123, 9000 or 946x on the public side. Worker metrics bind to 127.0.0.1 unless you set `WORKER_METRICS_HOST`.

## Start, stop, logs

```sh
sudo systemctl restart connections-api                  # migrations run here
sudo systemctl restart connections-worker@{1,2}         # graceful: sends in flight finish, up to WORKER_SHUTDOWN_GRACE_MS
sudo systemctl stop connections-worker@{1,2} connections-api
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

Alert on `connections_queue_lag_seconds` above a few minutes, `connections_dead_letters` above 0 and `connections_breaker_state` of 2. With `SLACK_WEBHOOK_URL` set, the workers send those three themselves, once per cooldown.

## Backup and restore

`connections-backup.timer` runs `backup.sh` nightly: a custom-format `pg_dump` into `/var/backups/connections` (files readable by their owner only) and a ClickHouse `BACKUP DATABASE` into `/var/backups/clickhouse`, 14 days kept. Copy both directories off the host (restic, rsync to another machine): a backup on the same disk is not a backup.

The script exits non-zero when the dump, the ClickHouse backup or either prune fails, so `systemctl status connections-backup.service` shows it. The ClickHouse login reaches curl on stdin, not on its command line, and `backup.sh` moves any embedded `:password@` segment from `DATABASE_URL` into `PGPASSWORD` before invoking `pg_dump` so the password does not appear in `pg_dump` argv. On a host with other users, still keep `/proc` hidden (`hidepid`) or use a password-free `DATABASE_URL` with `~/.pgpass` (and avoid passing `?password=` in query parameters).

**Erasure and backups.** An erased person stays in every backup taken before the erasure until that backup is pruned, up to 14 days (more for copies taken off the host). Nothing re-applies erasures after a restore: after any restore, run again every erasure requested since the dump's timestamp (keep the requests; the receipts table is restored back to the dump too). This is a known gap, not a solved one.

```sh
pg_restore --clean --if-exists --dbname "$DATABASE_URL" /var/backups/connections/postgres-<stamp>.dump
clickhouse-client --query "RESTORE DATABASE connections FROM Disk('backups', 'connections-<stamp>.zip')"
```

Postgres is the system of record. ClickHouse can be rebuilt from it: `pnpm sink:backfill` for events and `pnpm sink:export-log -- --from-id 0` for the delivery log (both safe to repeat).

## Data lifecycle

`PRUNE_INTERVAL_MS` makes each worker prune old rows hourly (`RETENTION_*_DAYS`); `pnpm prune` runs one pass by hand. Erasure: `POST /admin/v1/workspaces/<slug>/erasures {email|phone|user_id|instance_id, reference}` removes the person from Postgres and ClickHouse and stores a receipt of hashes.
