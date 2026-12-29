#!/usr/bin/env bash
# Restores a dump into a throwaway Postgres and checks it is usable.
#   scripts/restore-check.sh <dump> [minimum memory count]
set -euo pipefail

dump="$1"
min="${2:-1}"
cd "$(dirname "$0")/.."
name="openbrain-restore-check-$$"

docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=check -e APP_DB_PASSWORD=check \
  -v "$PWD/db/init:/docker-entrypoint-initdb.d:ro" pgvector/pgvector:pg18 > /dev/null
trap 'docker stop "$name" > /dev/null' EXIT

for _ in $(seq 60); do
  docker logs "$name" 2>&1 | grep -q 'PostgreSQL init process complete' && docker exec "$name" pg_isready -q -U postgres && break
  sleep 1
done

docker exec -i "$name" pg_restore -U postgres -d openbrain --exit-on-error < "$dump"

q() { docker exec "$name" psql -U postgres -d openbrain -tAc "$1"; }
count="$(q 'select count(*) from memory')"
triggers="$(q "select count(*) from pg_trigger where tgrelid = 'memory'::regclass and tgname in ('memory_immutable', 'memory_no_truncate')")"

if (( count < min )); then echo "restore check failed: $count memories, expected at least $min" >&2; exit 1; fi
if (( triggers != 2 )); then echo "restore check failed: immutability triggers missing" >&2; exit 1; fi
echo "restore check ok: $count memories, immutability triggers present"
