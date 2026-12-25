#!/usr/bin/env bash
set -euo pipefail
umask 077
DATA_DIR="${SMDR_DATA_DIR:-/var/lib/smdr-insight}"
DB_FILE="${DATA_DIR}/smdr-insight.db"
BACKUP_DIR="${DATA_DIR}/backups"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_FILE="${BACKUP_DIR}/smdr-insight-${STAMP}.db"
if [[ ! -f "$DB_FILE" ]]; then
  echo "ERROR: Database file not found at ${DB_FILE}" >&2
  exit 1
fi
mkdir -p "$BACKUP_DIR"
ESCAPED_BACKUP_FILE="${BACKUP_FILE//\'/\'\'}"
sqlite3 "$DB_FILE" ".backup '${ESCAPED_BACKUP_FILE}'"
find "$BACKUP_DIR" -name "smdr-insight-*.db" -mtime +30 -delete
echo "Backup written: ${BACKUP_FILE}"
