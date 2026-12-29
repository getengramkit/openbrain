#!/usr/bin/env bash
# Dumps the openbrain database, proves the dump restores, copies it to $OPENBRAIN_BACKUP_DIR and keeps the
# newest $KEEP dumps. The dumps are not encrypted: point $OPENBRAIN_BACKUP_DIR at storage you trust.
# Without it, dumps go to a private Keybase folder if Keybase is installed, else to ~/openbrain-backups.
set -euo pipefail

cd "$(dirname "$0")/.."
if [ -n "${OPENBRAIN_BACKUP_DIR:-}" ]; then
  DEST="$OPENBRAIN_BACKUP_DIR"
elif command -v keybase > /dev/null 2>&1; then
  DEST="/keybase/private/$(keybase whoami)/openbrain-backups"
else
  DEST="$HOME/openbrain-backups"
fi
KEEP="${KEEP:-30}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

psql_live() { docker compose exec -T db psql -U postgres -d openbrain -tAc "$1"; }

# Memories are append-only, so a good dump holds at least this many.
before="$(psql_live 'select count(*) from memory')"
docker compose exec -T db pg_dump -U postgres -Fc openbrain > "$tmp/openbrain.dump"

scripts/restore-check.sh "$tmp/openbrain.dump" "$before"

# With OPENBRAIN_BACKUP_SSH set (ssh options and destination, e.g. "-i ~/.ssh/key admin@host"), DEST is a
# path on that host and the dump is relayed over ssh; otherwise DEST is local.
on_dest() {
  if [ -n "${OPENBRAIN_BACKUP_SSH:-}" ]; then
    # shellcheck disable=SC2086 # OPENBRAIN_BACKUP_SSH holds several ssh arguments
    ssh -o BatchMode=yes $OPENBRAIN_BACKUP_SSH "$1"
  else
    sh -c "$1"
  fi
}
file="$DEST/openbrain-$stamp.dump"
on_dest "mkdir -p '$DEST'" < /dev/null
on_dest "cat > '$file'" < "$tmp/openbrain.dump"
size="$(wc -c < "$tmp/openbrain.dump" | tr -d ' ')"
[ "$(on_dest "wc -c < '$file'" < /dev/null | tr -d ' ')" = "$size" ] || { echo "copy to $file is incomplete" >&2; exit 1; }
echo "backed up $before+ memories to $file ($(du -h "$tmp/openbrain.dump" | cut -f1))"

# Dump names sort by time; remove all but the newest $KEEP.
on_dest "ls -1 '$DEST'/openbrain-*.dump" < /dev/null | sort -r | tail -n "+$((KEEP + 1))" | while read -r old; do on_dest "rm -- '$old'" < /dev/null; done
