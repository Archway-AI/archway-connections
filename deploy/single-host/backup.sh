#!/bin/sh
# Nightly backup: a custom-format Postgres dump of the connections database and a ClickHouse BACKUP of its database, 14 days kept.
# Needs: pg_dump on PATH, curl, DATABASE_URL and CLICKHOUSE_URL in the environment (the systemd unit loads them). Writes under BACKUP_DIR (default /var/backups/connections).
# ClickHouse writes its own backups to the `backups` disk (clickhouse-backups.xml), which maps to CLICKHOUSE_BACKUP_DIR (default /var/backups/clickhouse). That directory must be
# writable by the user running this script, or the 14 day prune below fails (see deploy/single-host/README.md).
# Exit status: 0 only when the dump, the ClickHouse backup and both prunes succeeded. A failed prune is reported on stderr and fails the unit, so it shows in `systemctl status`.
set -eu
umask 077   # a dump holds every event's personal data: owner-only files and folder
BACKUP_DIR="${BACKUP_DIR:-/var/backups/connections}"
CH_BACKUP_DIR="${CLICKHOUSE_BACKUP_DIR:-/var/backups/clickhouse}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
pg_dump --format=custom --file="$BACKUP_DIR/postgres-$STAMP.dump" "$DATABASE_URL"
DB="${CLICKHOUSE_DATABASE:-default}"
# The ClickHouse login goes to curl on stdin as a config file, never as an argument: arguments are readable by other users in `ps` and /proc.
ch_config() {
  if [ -n "${CLICKHOUSE_USER:-}" ]; then
    esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
    printf 'user = "%s:%s"\n' "$(esc "$CLICKHOUSE_USER")" "$(esc "${CLICKHOUSE_PASSWORD:-}")"
  fi
}
ch_config | curl --fail --silent --show-error --config - --data-binary "BACKUP DATABASE \`$DB\` TO Disk('backups', 'connections-$STAMP.zip')" "$CLICKHOUSE_URL/"
status=0
find "$BACKUP_DIR" -name 'postgres-*.dump' -mtime +14 -delete || { echo "backup: could not prune $BACKUP_DIR" >&2; status=1; }
find "$CH_BACKUP_DIR" -name 'connections-*.zip' -mtime +14 -delete || { echo "backup: could not prune $CH_BACKUP_DIR" >&2; status=1; }
if [ "$status" -eq 0 ]; then echo "backup $STAMP done"; fi
exit "$status"
