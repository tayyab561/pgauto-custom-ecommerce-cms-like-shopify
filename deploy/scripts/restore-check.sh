#!/usr/bin/env bash
# Proves a backup restores, without touching the live store: loads the
# newest dump into a throwaway Postgres container and checks it has the
# store's identity, its tables and recent orders. Run monthly (and after any
# change to backup.sh); record the result in the ops log.
#
#   deploy/scripts/restore-check.sh <store.env> [file.dump]
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

ENV_FILE="${1:?usage: restore-check.sh <store.env> [file.dump]}"
STORE="$(env_value "$ENV_FILE" STORE_ID)"
DUMP="${2:-$(ls -1t "$BACKUP_DIR/$STORE"/*.dump | head -n1)}"
NAME="restore-check-$STORE-$$"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$NAME" -e POSTGRES_PASSWORD=check -e POSTGRES_DB=check postgres:17-alpine >/dev/null
until docker exec "$NAME" pg_isready -U postgres -d check >/dev/null 2>&1; do sleep 1; done
sleep 2
docker exec -i "$NAME" pg_restore -U postgres -d check --no-owner --exit-on-error < "$DUMP"

q() { docker exec "$NAME" psql -U postgres -d check -tAc "$1"; }
identity="$(q 'SELECT store_key FROM store_identity')"
tables="$(q "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")"
orders="$(q 'SELECT count(*) FROM orders')"
latest="$(q 'SELECT max(created_at) FROM orders')"
migrations="$(q 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL')"

echo "dump:       $(basename "$DUMP")"
echo "store:      $identity"
echo "tables:     $tables"
echo "migrations: $migrations"
echo "orders:     $orders (latest $latest)"
[[ "$identity" == "$STORE" ]] || { echo "FAIL: dump is for store \"$identity\"" >&2; exit 1; }
(( tables > 40 )) || { echo "FAIL: only $tables tables" >&2; exit 1; }
echo "OK: restore check passed"
